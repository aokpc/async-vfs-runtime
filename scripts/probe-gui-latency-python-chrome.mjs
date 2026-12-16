// Python tkinter シム GUI 応答速度 probe（headless Chrome 実 canvas 1 項目）。
// test/python-browser.test.js と同じ配信方式。ページ内でクリック注入し、
// 注入 -> putImageData / 注入 -> rAF でピクセル変化観測 を測る。
// 使い方: TMPDIR=$PWD/.scratch node scripts/probe-gui-latency-python-chrome.mjs
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { loadavg } from 'node:os'

const projectRoot = new URL('..', import.meta.url).pathname
const pyodideDir = join(process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide-qa-assets/pyodide')
const qaBrowserPath = join(process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide/scripts/qa-browser.mjs')

const PAGE = `<!doctype html>
<meta charset="utf-8">
<canvas id="display" width="1024" height="768"></canvas>
<script type="module">
import { Compositor } from '/src/display/compositor.js'
import { createSabChannel, attachSabChannel } from '/src/display/transport.js'
import { createSyncChannel } from '/src/vfs/protocol.js'

window.__result = null
try {
  const canvas = document.getElementById('display')
  const compositor = new Compositor({ width: 1024, height: 768 })
  compositor.attachCanvas(canvas)
  const frames = []
  const origPut = compositor.ctx.putImageData.bind(compositor.ctx)
  compositor.ctx.putImageData = (image, x, y) => {
    const sx = Math.min(160, image.width - 1)
    const sy = Math.min(90, image.height - 1)
    const o = (sy * image.width + sx) * 4
    frames.push({ t: performance.now(), w: image.width,
      sample: [image.data[o], image.data[o + 2]] })
    origPut(image, x, y)
  }
  const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
  const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
  attachSabChannel(compositor, channel)
  const daemonWorker = new Worker('/src/workers/vfs-daemon.worker.js',
    { type: 'module' })
  await new Promise((resolve) => {
    daemonWorker.addEventListener('message', (e) => {
      if (e.data.type === 'ready') resolve()
    })
  })
  const sab = createSyncChannel()
  const fsChannel = new MessageChannel()
  daemonWorker.postMessage({ type: 'attach', sab, port: fsChannel.port2 },
    [fsChannel.port2])
  const worker = new Worker('/src/workers/python.worker.js', { type: 'module' })
  const lines = []
  let buf = ''
  const exitPromise = new Promise((resolve) => {
    worker.addEventListener('message', (e) => {
      if (e.data.type === 'stdout' || e.data.type === 'stderr') {
        buf += e.data.data
        let i
        while ((i = buf.indexOf('\\n')) >= 0) {
          lines.push(buf.slice(0, i)); buf = buf.slice(i + 1)
        }
      }
      if (e.data.type === 'exit') resolve(e.data)
    })
  })
  const N = 15
  const code = \`
import tkinter as tk
root = tk.Tk(); root.title("tkchrome"); root.geometry("320x240")
canvas = tk.Canvas(root, width=320, height=180, bg="red")
canvas.pack(fill="x")
rect = canvas.create_rectangle(0, 0, 320, 180, fill="red", outline="")
st = {"blue": False, "n": 0}
def toggle():
    st["blue"] = not st["blue"]
    canvas.itemconfig(rect, fill="blue" if st["blue"] else "red")
    print(f"ACK {st['n']}", flush=True); st["n"] += 1
    if st["n"] >= \${N}: root.after(1500, root.destroy)
btn = tk.Button(root, text="toggle", command=toggle)
btn.pack(fill="x")
root.update_idletasks()
print(f"GEOM {btn.x} {btn.y} {btn.width} {btn.height}", flush=True)
print("READY", flush=True)
root.mainloop()
print("DONE", flush=True)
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

  const waitFor = async (pred, what) => {
    const deadline = Date.now() + 240000
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('timeout ' + what + ' ' + lines.join('|'))
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  await waitFor(() => lines.includes('READY'), 'READY')
  const geom = lines.find((l) => l.startsWith('GEOM ')).split(' ').slice(1).map(Number)
  const surf = compositor.surfaces.find((s) => s.title === 'tkchrome')
  const ctx = canvas.getContext('2d')
  const putLat = []
  const rafLat = []
  for (let i = 0; i < N; i++) {
    if (i > 0) await waitFor(() => lines.includes('ACK ' + (i - 1)), 'ACK')
    await new Promise((r) => setTimeout(r, 15 + Math.random() * 60))
    const expectBlue = i % 2 === 0
    const cursor = frames.length
    const t0 = performance.now()
    compositor.pointerMotion(surf.x + geom[0] + geom[2] / 2,
      surf.y + geom[1] + geom[3] / 2)
    compositor.pointerButton(0x110, true)
    compositor.pointerButton(0x110, false)
    await waitFor(() => frames.slice(cursor).some((f) => f.w >= 300 &&
      (expectBlue ? f.sample[1] > 200 : f.sample[0] > 200)), 'frame ' + i)
    const frame = frames.slice(cursor).find((f) => f.w >= 300 &&
      (expectBlue ? f.sample[1] > 200 : f.sample[0] > 200))
    putLat.push(frame.t - t0)
    // rAF で実 canvas ピクセルが切り替わって見えるまで
    const px = surf.x + 160
    const py = surf.y + 90
    await new Promise((resolve) => {
      const check = () => {
        const d = ctx.getImageData(px, py, 1, 1).data
        if (expectBlue ? d[2] > 200 : d[0] > 200) resolve()
        else requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    })
    rafLat.push(performance.now() - t0)
  }
  const exit = await exitPromise
  window.__result = { putLat, rafLat, exitCode: exit.code, lines,
    coi: crossOriginIsolated, surf: [surf.x, surf.y], geom }
} catch (e) {
  window.__result = { error: String(e?.stack ?? e) }
}
</script>`

const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm',
  '.zip': 'application/zip', '.py': 'text/plain'
}
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(req.url.split('?')[0]))
  let file = null
  if (path.startsWith('/__assets__/pyodide/')) {
    file = join(pyodideDir, path.slice('/__assets__/pyodide/'.length))
  } else if (path !== '/') {
    file = join(projectRoot, path)
    if (!file.startsWith(projectRoot)) { res.writeHead(403).end(); return }
  }
  const headers = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin'
  }
  if (file == null) {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html' }).end(PAGE)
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
console.log(`INFO loadavg start ${loadavg().map((x) => x.toFixed(2)).join(' ')}`)
let browser
try {
  const { launchQaBrowser } = await import(qaBrowserPath)
  const launched = await launchQaBrowser({
    proxy: '', args: ['--proxy-bypass-list=127.0.0.1,localhost']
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
  if (result.error) throw new Error(result.error + '\n' + logs.join('\n'))
  const stats = (name, xs) => {
    const s = [...xs].sort((a, b) => a - b)
    console.log(`RESULT ${name} n=${xs.length} ` +
      `med=${s[Math.floor(s.length / 2)].toFixed(2)} ` +
      `min=${s[0].toFixed(2)} max=${s[s.length - 1].toFixed(2)} ms`)
    console.log(`  raw: ${xs.map((x) => x.toFixed(1)).join(' ')}`)
  }
  stats('chrome tk click input->putImageData', result.putLat)
  stats('chrome tk click input->rAF-pixel', result.rafLat)
  console.log(`INFO exit=${result.exitCode} coi=${result.coi} ` +
    `surf=${result.surf} geom=${result.geom}`)
  console.log(`INFO loadavg end ${loadavg().map((x) => x.toFixed(2)).join(' ')}`)
} finally {
  await browser?.close().catch(() => {})
  server.close()
}
