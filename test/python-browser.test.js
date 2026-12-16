// Python 表示シムの headless Chrome 実ブラウザ検証。
// 実 canvas へコンポジタを attach し、Python Worker（実 Pyodide）から
// cv2.imshow と tkinter（日本語ラベル）を描画して canvas ピクセルを読む。
// Pyodide ローカル資産 / QA ブラウザが無い環境では skip する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

const projectRoot = new URL('..', import.meta.url).pathname
const pyodideDir = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide-qa-assets/pyodide')
const hasPyodide = existsSync(join(pyodideDir, 'pyodide.mjs'))
const qaBrowserPath = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide/scripts/qa-browser.mjs')
const hasQaBrowser = existsSync(qaBrowserPath)

const PAGE = `<!doctype html>
<meta charset="utf-8">
<canvas id="display" width="800" height="600"></canvas>
<script type="module">
import { Compositor } from '/src/display/compositor.js'
import { createSabChannel, attachSabChannel }
  from '/src/display/transport.js'
import { createSyncChannel } from '/src/vfs/protocol.js'

window.__result = null
try {
  const canvas = document.getElementById('display')
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.attachCanvas(canvas)
  const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
  const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
  attachSabChannel(compositor, channel)

  const daemonWorker = new Worker(
    '/src/workers/vfs-daemon.worker.js', { type: 'module' })
  await new Promise((resolve) => {
    daemonWorker.addEventListener('message', (e) => {
      if (e.data.type === 'ready') resolve()
    })
  })
  const sab = createSyncChannel()
  const fsChannel = new MessageChannel()
  daemonWorker.postMessage(
    { type: 'attach', sab, port: fsChannel.port2 }, [fsChannel.port2])

  const worker = new Worker(
    '/src/workers/python.worker.js', { type: 'module' })
  const stdout = []
  const exitPromise = new Promise((resolve) => {
    worker.addEventListener('message', (e) => {
      if (e.data.type === 'stdout') stdout.push(e.data.data)
      if (e.data.type === 'stderr') stdout.push('STDERR: ' + e.data.data)
      if (e.data.type === 'exit') resolve(e.data)
    })
  })
  const code = \`
import cv2
import tkinter as tk
raw = bytes([0, 0, 255] * 100 * 60)
cv2.imshow("browser-img", raw, shape=(60, 100, 3))
print("imshow-done", flush=True)
print(f"waitKey={cv2.waitKey(300)}", flush=True)
cv2.destroyAllWindows()
root = tk.Tk()
root.title("browser-tk")
root.geometry("320x160")
tk.Label(root, text="日本語ブラウザ").pack()
canvas = tk.Canvas(root, width=320, height=80, bg="white")
canvas.pack()
canvas.create_rectangle(10, 10, 70, 60, fill="red")
root.after(1500, root.destroy)
print("tk-ready", flush=True)
root.mainloop()
print("all-done", flush=True)
\`
  worker.postMessage({
    type: 'init', code, cwd: '/', sab, fsPort: fsChannel.port1,
    stdinSab: null,
    display: { c2s: channel.c2s, s2c: channel.s2c, poolSab, poolHandle: 1 },
    options: {
      pyodideUrl: '/__assets__/pyodide/pyodide.mjs',
      pyodideIndexURL: '/__assets__/pyodide/'
    }
  }, [fsChannel.port1])

  // tk ウィンドウが描かれるまで待って canvas ピクセルを読む
  const deadline = Date.now() + 240000
  let red = 0
  let dark = 0
  let maxRed = 0
  let maxDark = 0
  while (Date.now() < deadline) {
    const ctx = canvas.getContext('2d')
    const data = ctx.getImageData(0, 0, 800, 600).data
    red = 0; dark = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80) red++
      if (data[i] < 80 && data[i + 1] < 80 && data[i + 2] < 80) dark++
    }
    maxRed = Math.max(maxRed, red)
    maxDark = Math.max(maxDark, dark)
    if (stdout.join('').includes('tk-ready') && red > 1000) break
    await new Promise((r) => setTimeout(r, 250))
  }
  const exit = await exitPromise
  window.__result = {
    coi: crossOriginIsolated, red: maxRed, dark: maxDark,
    stdout: stdout.join(''), exitCode: exit.code,
    surfaces: compositor.surfaces.map((s) => s.title)
  }
} catch (e) {
  window.__result = { error: String(e?.stack ?? e) }
}
</script>`

test('python 表示シム: headless Chrome 実 canvas 描画',
  {
    skip: (!hasPyodide || !hasQaBrowser) && 'pyodide/qa-browser not found',
    timeout: 600000
  },
  async () => {
    const types = {
      '.html': 'text/html', '.js': 'text/javascript',
      '.mjs': 'text/javascript', '.json': 'application/json',
      '.wasm': 'application/wasm', '.zip': 'application/zip',
      '.py': 'text/plain'
    }
    const server = createServer((req, res) => {
      const path = normalize(decodeURIComponent(req.url.split('?')[0]))
      let file = null
      if (path.startsWith('/__assets__/pyodide/')) {
        file = join(pyodideDir, path.slice('/__assets__/pyodide/'.length))
      } else if (path !== '/') {
        file = join(projectRoot, path)
        if (!file.startsWith(projectRoot)) {
          res.writeHead(403).end()
          return
        }
      }
      const headers = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin'
      }
      if (file == null) {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/html' })
          .end(PAGE)
        return
      }
      if (!existsSync(file)) { res.writeHead(404).end(); return }
      res.writeHead(200, {
        ...headers,
        'Content-Type': types[extname(file)] ?? 'application/octet-stream'
      }).end(readFileSync(file))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    let browser
    try {
      const { launchQaBrowser } = await import(qaBrowserPath)
      const launched = await launchQaBrowser({
        proxy: '', // 全てローカル資産のため中継プロキシ不要
        args: ['--proxy-bypass-list=127.0.0.1,localhost']
      })
      browser = launched.browser
      const page = launched.page
      const logs = []
      page.on('console', (msg) => logs.push(msg.text()))
      page.on('pageerror', (err) => logs.push('pageerror: ' + err))
      await page.goto(`http://127.0.0.1:${port}/`,
        { waitUntil: 'load', timeout: 60000 })
      await page.waitForFunction(() => window.__result !== null,
        null, { timeout: 300000 })
      const result = await page.evaluate(() => window.__result)
      assert.equal(result.error, undefined,
        result.error + '\n' + logs.join('\n'))
      assert.equal(result.coi, true)
      assert.equal(result.exitCode, 0, result.stdout)
      assert.ok(result.stdout.includes('imshow-done'), result.stdout)
      assert.ok(result.stdout.includes('waitKey=-1'), result.stdout)
      assert.ok(result.stdout.includes('all-done'), result.stdout)
      // cv2 赤画像 + tk 赤矩形、日本語ラベル等の黒ピクセル
      assert.ok(result.red > 1000, 'red pixels: ' + JSON.stringify(result))
      assert.ok(result.dark > 50, `dark pixels: ${result.dark}`)
    } finally {
      await browser?.close().catch(() => {})
      server.close()
    }
  })
