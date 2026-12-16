// Java (OpenJDK 21 Zero / Emscripten, emscripten-forge prelinked runtime)
// アダプタ。createOpenJDK21Module を直接呼び、preRun で共有 VFS を
// Emscripten カスタム FS 型としてマウントしてから callMain する。
//
// 前提:
// - 実行スレッドは Worker であること。Emscripten の syscall は pthread から
//   モジュールの main thread へ proxy されるため、カスタム FS 型の
//   コールバックはこのスレッドで実行される。SAB SyncFsClient の
//   Atomics.wait が使えるのは Worker 内だけ。
// - EXIT_RUNTIME=1 のため 1 インスタンス = 1 回の callMain。終了後は
//   Worker ごと破棄する（warm pool の再利用は不可、事前取得のみ）。
// - 資産（openjdk21.js / .wasm / openjdk21-jre.json / -jre.data.gz）は
//   同一ディレクトリに置き、scriptUrl で openjdk21.js を指す。
//   取得手順は docs/java-openjdk.md 参照。
import { createEmscriptenFsType } from './python.js'
import { createXWaylandBackend } from '../display/java-xwayland-backend.js'

const factoryCache = new Map()

async function loadFactory(scriptUrl, fetchImpl) {
  if (!factoryCache.has(scriptUrl)) {
    const res = await fetchImpl(scriptUrl)
    if (!res.ok) throw new Error(`java: ${scriptUrl} の取得に失敗 (${res.status})`)
    const code = await res.text()
    // openjdk21.js は MODULARIZE factory を var 宣言する古典スクリプト。
    // module Worker 内では importScripts が使えないため Function で評価する。
    // pthread worker は mainScriptUrlOrBlob から古典 Worker として起動され、
    // スクリプト末尾の isPthread 判定で自ら再入する。
    const factory = new Function(`${code}\n;return createOpenJDK21Module;`)()
    if (typeof factory !== 'function') {
      throw new Error('java: createOpenJDK21Module が見つかりません')
    }
    factoryCache.set(scriptUrl, factory)
  }
  return factoryCache.get(scriptUrl)
}

/**
 * OpenJDK ランタイムをロードし、共有 VFS をマウントした状態で返す。
 * callMain はまだ呼ばれていない（JRE 展開はロード時に完了する）。
 *
 * @param {object} options
 * @param {string} options.scriptUrl openjdk21.js の URL
 * @param {object} options.fsSync 同期FSクライアント
 * @param {Array<{path:string, root?:string}>} [options.mounts]
 * @param {string} [options.cwd] ゲスト側カレントディレクトリ
 * @param {object} [options.env] javaEnv へ渡す環境変数
 * @param {(line:string)=>void} [options.print] stdout（行単位）
 * @param {(line:string)=>void} [options.printErr] stderr（行単位）
 * @param {number} [options.pthreadPoolSize]
 * @param {number} [options.initialMemory] bytes
 * @param {boolean} [options.javaFS] false で JRE 展開（58MB 取得＋
 *   67MB MEMFS 展開）を無効化する。その場合は mounts に /java を
 *   含め、共有 VFS 側へ JRE イメージを事前配置しておくこと
 * @param {(timings:object)=>void} [options.onTiming] 起動内訳の通知
 * @param {boolean} [options.mmap] 既定 true。共有 VFS 上ファイルの
 *   mmap をコピーベース擬似実装で受ける（lib/modules の jimage mmap 等）。
 *   false だと mmap は ENODEV
 * @param {(stats:object)=>void} [options.onFsTrace] FS 操作集計の通知
 *   （2000 操作ごと）。JRE-on-VFS の切り分け用
 * @param {Function} [options.factory] テスト用 factory 差し替え
 * @param {Function} [options.fetchImpl] テスト用 fetch 差し替え
 * @returns {Promise<{module:object, FS:object, heapBytes:()=>number,
 *   run:(args:string[])=>Promise<number>}>}
 */
export async function loadJavaRuntime(options) {
  const {
    scriptUrl, fsSync,
    mounts = [{ path: '/home' }, { path: '/tmp' }, { path: '/mnt' }],
    cwd = '/home/user/workspace',
    env = {}, print, printErr, pthreadPoolSize, initialMemory,
    maxHeap = '256m', javaFS, onTiming, mmap = true, onFsTrace,
    display = null,
    factory: factoryOverride, fetchImpl = fetch
  } = options
  if (scriptUrl == null && factoryOverride == null) {
    throw new TypeError('loadJavaRuntime: scriptUrl が必要です')
  }
  if (fsSync == null) throw new TypeError('loadJavaRuntime: fsSync が必要です')
  const tStart = performance.now()
  const factory = factoryOverride ?? await loadFactory(scriptUrl, fetchImpl)
  const factoryScriptMs = Math.round(performance.now() - tStart)
  const base = scriptUrl != null ? new URL('.', scriptUrl).href : ''

  let resolveExit
  const exitPromise = new Promise((r) => (resolveExit = r))
  let exited = false

  // GUI 表示: Worker 内で XWayland バックエンドを動かし、X プロトコル
  // バイト列を MessagePort で main thread のシムへ中継する。
  // これで GUI でも Worker 実行（kill 可能）になる。
  let displayBackend = null
  if (display?.port != null) {
    const port = display.port
    displayBackend = createXWaylandBackend({
      width: display.width, height: display.height,
      send: (bytes) => {
        const copy = new Uint8Array(bytes)
        port.postMessage(copy, [copy.buffer])
      }
    })
    port.onmessage = (event) => {
      const data = event.data
      if (data?.type === 'close') return
      displayBackend.onServerBytes(
        data instanceof Uint8Array ? data : new Uint8Array(data))
    }
    port.start?.()
  } else if (display?.compositor != null) {
    displayBackend = createXWaylandBackend({ compositor: display.compositor })
  }

  const moduleArg = {
    mainScriptUrlOrBlob: scriptUrl,
    locateFile: (path) => (base ? new URL(path, base).href : path),
    ...(displayBackend ? {
      x11WasmCreateBackend: (m) => {
        displayBackend.attachModule(m)
        return displayBackend
      },
      x11WasmDocumentTitle: false
    } : {}),
    javaEnv: {
      DISPLAY: displayBackend ? ':0' : '', HOME: '/home/user', ...env
    },
    print: (line) => print?.(String(line)),
    printErr: (line) => printErr?.(String(line)),
    onExit: (code) => {
      exited = true
      resolveExit(code ?? 0)
    },
    preRun: [(Module) => {
      const FS = Module.FS
      let sync = fsSync
      if (onFsTrace != null) {
        const stats = { ops: 0, readBytes: 0, writeBytes: 0, byOp: {},
          last: null }
        sync = new Proxy(fsSync, {
          get(target, prop) {
            const value = target[prop]
            if (typeof value !== 'function') return value
            return (...args) => {
              let result
              try {
                result = value.apply(target, args)
              } catch (e) {
                if (typeof args[0] === 'string') {
                  onFsTrace({ pathError: `${prop}(${args[0]})`,
                    code: e?.code ?? String(e) })
                }
                throw e
              }
              stats.ops++
              stats.byOp[prop] = (stats.byOp[prop] ?? 0) + 1
              if (prop === 'pread' || prop === 'read' ||
                  prop === 'readFile') {
                stats.readBytes += result?.length ?? 0
              }
              if (prop === 'pwrite' || prop === 'write') {
                stats.writeBytes += result ?? 0
              }
              stats.last = `${prop}(${args.slice(0, 2).join(',')})`
              if ((prop === 'pread' || prop === 'read') &&
                  (args[2] ?? args[1]) > 65536) {
                onFsTrace({ bigRead: stats.last,
                  got: result?.length, ops: stats.ops,
                  readBytes: stats.readBytes })
              }
              if (typeof args[0] === 'string' &&
                  args[0].includes('/java')) {
                onFsTrace({ pathOp: stats.last, ops: stats.ops,
                  result: result != null && typeof result === 'object' &&
                    !(result instanceof Uint8Array)
                    ? { kind: result.kind, mode: result.mode,
                        size: result.size, ino: result.ino }
                    : result })
              }
              if (stats.ops % 200 === 0) {
                onFsTrace({ ...stats, byOp: { ...stats.byOp } })
              }
              return result
            }
          }
        })
      }
      // _emscripten_builtin_memalign は Module へ export されていない
      // （実測 undefined）。そのまま {module} を渡すと mmap が ENODEV に
      // なり、JVM は lib/modules の jimage mmap 失敗で renderer ごと
      // 落ちる。_malloc＋手動 64KiB アラインで確保経路を供給する。
      let mmapOptions = {}
      if (mmap && typeof Module._malloc === 'function') {
        const rawByPtr = new Map()
        mmapOptions = {
          mmapAlloc: (size) => {
            const raw = Module._malloc(size + 65536)
            if (!raw) return 0
            const ptr = Math.ceil(raw / 65536) * 65536
            rawByPtr.set(ptr, raw)
            return ptr
          },
          heapU8: () => Module.HEAPU8,
          mmapFree: (ptr) => {
            const raw = rawByPtr.get(ptr)
            if (raw != null) {
              rawByPtr.delete(ptr)
              Module._free(raw)
            }
          }
        }
      }
      const type = createEmscriptenFsType(FS, sync, mmapOptions)
      FS.filesystems.AVFS = type
      for (const mount of mounts) {
        try { FS.mkdirTree(mount.path) } catch { /* 既存ならそのまま */ }
        FS.mount(type, { root: mount.root ?? mount.path }, mount.path)
      }
      try { FS.chdir(cwd) } catch { /* cwd が無い場合は HOME のまま */ }
    }]
  }
  if (javaFS === false) moduleArg.javaFS = false
  if (pthreadPoolSize != null) moduleArg.pthreadPoolSize = pthreadPoolSize
  if (initialMemory != null) moduleArg.INITIAL_MEMORY = initialMemory

  const tFactory = performance.now()
  const module = await factory(moduleArg)
  const timings = {
    factoryScriptMs,
    moduleMs: Math.round(performance.now() - tFactory),
    javaFS: javaFS !== false,
    memalign: typeof module._emscripten_builtin_memalign,
    malloc: typeof module._malloc,
    heapU8: module.HEAPU8?.length ?? null
  }
  onTiming?.(timings)
  return {
    module,
    displayBackend,
    timings,
    FS: module.FS,
    heapBytes: () =>
      module.HEAPU8?.buffer?.byteLength ??
      module.wasmMemory?.buffer?.byteLength ?? 0,
    /** java ランチャ引数で実行し、終了コードを返す。1回だけ呼べる。 */
    async run(args = []) {
      if (exited) throw new Error('java: 既に終了したランタイムは再実行できません')
      const argv = [...args]
      if (displayBackend &&
          !argv.some((a) => a.startsWith('-Dswing.bufferPerWindow='))) {
        argv.unshift('-Dswing.bufferPerWindow=false')
      }
      if (!argv.some((a) => a.startsWith('-Duser.dir='))) {
        argv.unshift(`-Duser.dir=${cwd}`)
      }
      // Ergonomics の既定 heap は wasm ヒープを大きく膨らませるため上限を付ける
      if (maxHeap != null && !argv.some((a) => a.startsWith('-Xmx'))) {
        argv.unshift(`-Xmx${maxHeap}`)
      }
      try {
        module.callMain(argv)
      } catch (e) {
        // EXIT_RUNTIME の ExitStatus は onExit 経由で解決する。
        if (!exited && e?.name !== 'ExitStatus') throw e
      }
      return exitPromise
    }
  }
}

/**
 * JRE 展開回避（javaFS:false＋共有 VFS /java）の spawn options。
 * 前提: VFS デーモンへ /java に JRE overlay がマウント済みであること
 * （mountJreOverlay）。tar は forks/openjdk/probe/make-jre-tar.mjs で
 * 生成する（ディレクトリ mode 755 必須: 644 だと JVM が
 * boot class path 設定に失敗する、実測）。
 */
export function javaVfsJreOptions() {
  return {
    javaFS: false,
    mounts: [{ path: '/home' }, { path: '/tmp' },
      { path: '/mnt' }, { path: '/java' }]
  }
}

/**
 * JRE tar を VFS デーモンの /java へ overlay マウントする。
 * daemonPort はデーモン Worker（postMessage 可能なもの）。
 * tarBytes は transfer される。
 */
export function mountJreOverlay(daemonPort, tarBytes, {
  path = '/java', upperDbName = 'async-vfs-java-upper'
} = {}) {
  return new Promise((resolve, reject) => {
    const onMsg = (e) => {
      if (e.data.type === 'mounted' && e.data.path === path) {
        daemonPort.removeEventListener('message', onMsg)
        resolve()
      } else if (e.data.type === 'daemon-error') {
        daemonPort.removeEventListener('message', onMsg)
        reject(new Error(e.data.message))
      }
    }
    daemonPort.addEventListener('message', onMsg)
    daemonPort.postMessage(
      { type: 'mount-overlay', path, tarBytes, upperDbName }, [tarBytes])
  })
}

/** 資産を事前取得して HTTP キャッシュを温める（warm pool 用）。 */
export async function prefetchJavaAssets(scriptUrl, fetchImpl = fetch) {
  const base = new URL('.', scriptUrl).href
  const names = [
    'openjdk21.js', 'openjdk21.wasm',
    'openjdk21-jre.json', 'openjdk21-jre.data.gz'
  ]
  const sizes = await Promise.all(names.map(async (name) => {
    const res = await fetchImpl(new URL(name, base).href)
    if (!res.ok) throw new Error(`java: ${name} の取得に失敗 (${res.status})`)
    return (await res.arrayBuffer()).byteLength
  }))
  return sizes.reduce((a, b) => a + b, 0)
}
