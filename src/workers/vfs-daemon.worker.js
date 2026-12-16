// VFS デーモン Worker。マウントを所有し、全プロセスへ FS を提供する。
//
// 永続化バックエンドの選択:
// 1. OPFS（sync access handle をこの Worker が所有）＋チャンク化保存
// 2. OPFS が使えなければ IndexedDB＋チャンク化保存へ明示フォールバック
// 3. どちらも無ければメモリ（揮発）
// OPFS が空で IndexedDB に既存データがある場合は初回に移行する。
import { AsyncVFS } from '../vfs/core.js'
import { VfsDaemon } from '../vfs/daemon.js'
import { IndexedDbBackend } from '../vfs/backend-indexeddb.js'
import { MemoryBackend } from '../vfs/backend-memory.js'
import {
  ChunkedBackend, IndexedDbChunkStore, MemoryChunkStore
} from '../vfs/backend-chunked.js'
import { OpfsBackend } from '../vfs/backend-opfs.js'
import { WebAccessProvider } from '../vfs/backend-webaccess.js'
import { OverlayProvider, parseTar, staticTree } from '../vfs/backend-overlay.js'

async function selectBackend() {
  const { backend: opfs, reason } = await OpfsBackend.openWithReason()
  if (opfs != null) {
    const chunked = new ChunkedBackend({ meta: opfs, chunks: opfs.chunkStore })
    // sync handle の排他ロック確認を兼ねて一度読む。
    // 別タブのデーモンが所有している場合は IndexedDB へ落とす。
    let existing
    try {
      existing = await chunked.load()
    } catch (e) {
      console.warn(`OPFS locked or unreadable (${e?.message ?? e}); falling back to IndexedDB`)
      opfs.close()
      return selectIndexedDbOrMemory()
    }
    // IndexedDB からの初回移行（OPFS が空のときだけ）
    if (typeof indexedDB !== 'undefined') {
      try {
        if (existing.length === 0) {
          const legacy = new ChunkedBackend({
            meta: new IndexedDbBackend('async-vfs-runtime'),
            chunks: new IndexedDbChunkStore()
          })
          const records = await legacy.load()
          for (const rec of records) await chunked.put(rec)
          if (records.length > 0) {
            return { backend: chunked, name: `opfs (migrated ${records.length} records from indexeddb)` }
          }
        }
      } catch (e) {
        console.warn('indexeddb -> opfs migration skipped:', e)
      }
    }
    return { backend: chunked, name: 'opfs' }
  }
  console.warn(`OPFS unavailable (${reason}); falling back to IndexedDB`)
  return selectIndexedDbOrMemory()
}

function selectIndexedDbOrMemory() {
  if (typeof indexedDB !== 'undefined') {
    return {
      backend: new ChunkedBackend({
        meta: new IndexedDbBackend('async-vfs-runtime'),
        chunks: new IndexedDbChunkStore()
      }),
      name: 'indexeddb'
    }
  }
  return {
    backend: new ChunkedBackend({
      meta: new MemoryBackend(), chunks: new MemoryChunkStore()
    }),
    name: 'memory'
  }
}

const { backend, name: backendName } = await selectBackend()
const vfs = new AsyncVFS({ backend })
await vfs.init()

// 初期ディレクトリ
const root = vfs.createSession()
for (const dir of ['/home', '/home/user', '/home/user/workspace', '/tmp', '/mnt']) {
  try { await vfs.mkdir(root, dir) } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
}

const daemon = new VfsDaemon(vfs)
const detachBySab = new Map()

async function ensureMountPoint(path) {
  const parts = path.split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    try { await vfs.mkdir(root, cur) } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  try {
    if (msg.type === 'attach') {
      const detachers = []
      if (msg.sab != null) detachers.push(daemon.attachSyncChannel(msg.sab, msg.grants))
      if (msg.port != null) detachers.push(daemon.attachPort(msg.port, msg.grants))
      if (msg.sab != null) detachBySab.set(msg.sab, detachers)
    } else if (msg.type === 'detach') {
      const detachers = detachBySab.get(msg.sab) ?? []
      detachBySab.delete(msg.sab)
      for (const detach of detachers) await detach()
    } else if (msg.type === 'mount-webaccess') {
      // handle: メインスレッドで権限取得済みの DirectoryHandle
      await ensureMountPoint(msg.path)
      const provider = new WebAccessProvider(msg.handle)
      await provider.ensurePermission(true)
      vfs.mount(msg.path, provider)
      if (msg.pollMs !== 0) provider.startPolling(msg.pollMs ?? 3000)
      self.postMessage({ type: 'mounted', path: msg.path, kind: 'webaccess' })
    } else if (msg.type === 'mount-overlay') {
      await ensureMountPoint(msg.path)
      const lower = msg.tarBytes != null
        ? parseTar(new Uint8Array(msg.tarBytes))
        : staticTree(msg.tree ?? {})
      const upper = new AsyncVFS({
        backend: typeof indexedDB !== 'undefined'
          ? new ChunkedBackend({
            meta: new IndexedDbBackend(msg.upperDbName ?? 'async-vfs-overlay-upper'),
            chunks: new IndexedDbChunkStore(
              `${msg.upperDbName ?? 'async-vfs-overlay-upper'}-chunks`)
          })
          : new MemoryBackend()
      })
      const provider = new OverlayProvider({ lower, upper })
      await provider.init()
      vfs.mount(msg.path, provider)
      self.postMessage({ type: 'mounted', path: msg.path, kind: 'overlay' })
    } else if (msg.type === 'unmount') {
      vfs.unmount(msg.path)
      self.postMessage({ type: 'unmounted', path: msg.path })
    } else if (msg.type === 'gc') {
      const removed = await backend.gc?.() ?? 0
      self.postMessage({ type: 'gc-done', removed })
    }
  } catch (e) {
    self.postMessage({
      type: 'daemon-error', for: msg.type,
      code: e?.code ?? 'EIO', message: String(e?.message ?? e)
    })
  }
})

self.postMessage({ type: 'ready', backend: backendName })
