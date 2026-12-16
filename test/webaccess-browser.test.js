// WebAccess ハンドル保存/復元/権限の headless Chrome 実測。
// 実ピッカー UI は headless では操作できないため、OPFS ディレクトリ
// ハンドルをピッカー代替として pickAndSave → restore → デーモンへ
// mount-webaccess → 読み書き往復を確認する。showDirectoryPicker
// 自体の挙動（AbortError 等）も記録する。QA ブラウザが無ければ skip。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

const projectRoot = new URL('..', import.meta.url).pathname
const qaBrowserPath = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide/scripts/qa-browser.mjs')
const hasQaBrowser = existsSync(qaBrowserPath)

const PAGE = `<!doctype html>
<meta charset="utf-8">
<script type="module">
import {
  pickAndSaveDirectoryHandle, restoreDirectoryHandle
} from '/src/vfs/backend-webaccess.js'
import { AsyncFsClient } from '/src/vfs/clients.js'

window.__result = null
try {
  const out = {}
  out.hasPicker = typeof showDirectoryPicker === 'function'
  // headless では実ピッカーは開けない（AbortError になる実測記録）
  try {
    await showDirectoryPicker()
    out.pickerOutcome = 'opened'
  } catch (e) {
    out.pickerOutcome = e.name
  }
  // OPFS サブディレクトリをピッカー代替として保存→復元
  const root = await navigator.storage.getDirectory()
  const sub = await root.getDirectoryHandle('webaccess-test', { create: true })
  const picked = await pickAndSaveDirectoryHandle('ext-test',
    { picker: async () => sub })
  out.pickedName = picked?.name
  const restored = await restoreDirectoryHandle('ext-test', { request: false })
  out.restoredName = restored.handle?.name
  out.permission = restored.permission
  out.sameEntry = await restored.handle.isSameEntry(sub)

  // デーモンへ mount-webaccess して読み書き往復
  const daemonWorker = new Worker(
    '/src/workers/vfs-daemon.worker.js', { type: 'module' })
  await new Promise((resolve) => {
    daemonWorker.addEventListener('message', (e) => {
      if (e.data.type === 'ready') resolve()
    })
  })
  const channel = new MessageChannel()
  daemonWorker.postMessage({ type: 'attach', port: channel.port2 },
    [channel.port2])
  const fs = new AsyncFsClient(channel.port1, '/home/user/workspace')
  await new Promise((resolve, reject) => {
    const onMessage = (e) => {
      if (e.data.type === 'mounted' && e.data.path === '/mnt/ext') {
        daemonWorker.removeEventListener('message', onMessage); resolve()
      } else if (e.data.type === 'daemon-error') {
        reject(new Error(e.data.message))
      }
    }
    daemonWorker.addEventListener('message', onMessage)
    daemonWorker.postMessage({
      type: 'mount-webaccess', path: '/mnt/ext', handle: restored.handle
    })
  })
  await fs.writeFile('/mnt/ext/hello.txt',
    new TextEncoder().encode('webaccess-hello'))
  out.readBack = new TextDecoder().decode(
    await fs.readFile('/mnt/ext/hello.txt'))
  out.entries = (await fs.readdir('/mnt/ext')).map((e) => e.name)
  window.__result = out
} catch (e) {
  window.__result = { error: String(e?.stack ?? e) }
}
</script>`

test('webaccess: headless Chrome 保存/復元/mount 往復',
  { skip: !hasQaBrowser && 'qa-browser not found', timeout: 180000 },
  async () => {
    const types = {
      '.html': 'text/html', '.js': 'text/javascript',
      '.mjs': 'text/javascript', '.json': 'application/json'
    }
    const server = createServer((req, res) => {
      const path = normalize(decodeURIComponent(req.url.split('?')[0]))
      const headers = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin'
      }
      if (path === '/') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/html' })
          .end(PAGE)
        return
      }
      const file = join(projectRoot, path)
      if (!file.startsWith(projectRoot) || !existsSync(file)) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        ...headers,
        'Content-Type': types[extname(file)] ?? 'application/octet-stream'
      }).end(readFileSync(file))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    let browser
    const logs = []
    try {
      const { launchQaBrowser } = await import(qaBrowserPath)
      const launched = await launchQaBrowser({
        proxy: '',
        args: ['--proxy-bypass-list=127.0.0.1,localhost']
      })
      browser = launched.browser
      const page = launched.page
      page.on('console', (m) => logs.push(m.text()))
      page.on('pageerror', (e) => logs.push('pageerror: ' + e))
      await page.goto(`http://127.0.0.1:${port}/`,
        { waitUntil: 'load', timeout: 60000 })
      await page.waitForFunction(() => window.__result !== null,
        null, { timeout: 120000 })
      const result = await page.evaluate(() => window.__result)
      console.log('webaccess-browser', JSON.stringify(result))
      assert.equal(result.error, undefined,
        result.error + '\n' + logs.join('\n'))
      assert.equal(result.hasPicker, true)
      assert.equal(result.pickedName, 'webaccess-test')
      assert.equal(result.restoredName, 'webaccess-test')
      assert.equal(result.sameEntry, true)
      assert.equal(result.readBack, 'webaccess-hello')
      assert.ok(result.entries.includes('hello.txt'))
    } finally {
      await browser?.close().catch(() => {})
      server.close()
    }
  })
