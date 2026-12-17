// pygame-ce 配線の headless Chrome 実ブラウザ検証。
// 実 pygame-ce（Pyodide 公式パッケージ）を Python Worker で読み込み、
// display.set_mode / draw / sprite / font / flip が Wayland
// コンポジタ canvas へ描かれ、マウス・キー入力と close が
// pygame イベントとして届くことを確認する。
// Pyodide ローカル資産（pygame-ce wheel 含む）/ QA ブラウザが
// 無い環境では skip する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

const projectRoot = new URL('..', import.meta.url).pathname
const pyodideDir = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide-qa-assets/pyodide')
const hasPyodide = existsSync(join(pyodideDir, 'pyodide.mjs')) &&
  existsSync(join(pyodideDir,
    'pygame_ce-2.5.7-cp314-cp314-pyemscripten_2026_0_wasm32.whl'))
const qaBrowserPath = join(
  process.env.HOME ?? '/home/hatch',
  'workspace/browser-ide/scripts/qa-browser.mjs')
const hasQaBrowser = existsSync(qaBrowserPath)

const PAGE = `<!doctype html>
<meta charset="utf-8">
<canvas id="display" width="800" height="600" tabindex="0"></canvas>
<script type="module">
import { Compositor } from '/src/display/compositor.js'
import { createPythonDisplay } from '/src/display/python-display.js'
import { createSyncChannel } from '/src/vfs/protocol.js'

window.__result = null
try {
  const canvas = document.getElementById('display')
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.attachCanvas(canvas)
  const display = createPythonDisplay(compositor, null)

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
import pygame
print("version", pygame.version.ver, flush=True)
print("init", pygame.init(), flush=True)
screen = pygame.display.set_mode((320, 240))
pygame.display.set_caption("pygame-test")
class Box(pygame.sprite.Sprite):
    def __init__(self):
        super().__init__()
        self.image = pygame.Surface((40, 40))
        self.image.fill((0, 0, 255))
        self.rect = self.image.get_rect(topleft=(200, 150))
group = pygame.sprite.Group(Box())
font = pygame.font.Font(None, 32)
clock = pygame.time.Clock()
seen = set()
for frame in range(600):
    screen.fill((255, 0, 0))
    pygame.draw.rect(screen, (0, 255, 0), (10, 10, 60, 60))
    group.draw(screen)
    screen.blit(font.render("Hello", True, (255, 255, 255)), (20, 100))
    pygame.display.flip()
    for ev in pygame.event.get():
        print("event", ev.type, getattr(ev, "key", ""), getattr(ev, "button", ""), flush=True)
        seen.add(ev.type)
        if ev.type == pygame.KEYDOWN:
            print("key", ev.key, repr(ev.unicode), pygame.key.get_pressed()[pygame.K_a], flush=True)
        if ev.type == pygame.MOUSEBUTTONDOWN:
            print("mouse", ev.pos, pygame.mouse.get_pos(), pygame.mouse.get_pressed(), flush=True)
        if ev.type == pygame.QUIT:
            print("quit-seen", flush=True)
            frame = 9999
            break
    if frame > 9000:
        break
    clock.tick(60)
print("seen", sorted(seen), flush=True)
pygame.quit()
print("all-done", flush=True)
\`
  worker.postMessage({
    type: 'init', code, cwd: '/', sab, fsPort: fsChannel.port1,
    stdinSab: null,
    display: display.spec.workerDisplay,
    options: {
      pyodideUrl: '/__assets__/pyodide/pyodide.mjs',
      pyodideIndexURL: '/__assets__/pyodide/'
    }
  }, [fsChannel.port1])

  // ウィンドウが map されたらクリック + キー入力、描画ピクセル確認後に close
  const deadline = Date.now() + 240000
  let injected = false
  let closed = false
  let maxRed = 0
  let maxGreen = 0
  let maxBlue = 0
  while (Date.now() < deadline) {
    const ctx = canvas.getContext('2d')
    const data = ctx.getImageData(0, 0, 800, 600).data
    let red = 0, green = 0, blue = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80) red++
      if (data[i] < 80 && data[i + 1] > 200 && data[i + 2] < 80) green++
      if (data[i] < 80 && data[i + 1] < 80 && data[i + 2] > 200) blue++
    }
    maxRed = Math.max(maxRed, red)
    maxGreen = Math.max(maxGreen, green)
    maxBlue = Math.max(maxBlue, blue)
    const surface = compositor.surfaces.find((s) => s.mapped && s.hasContent)
    const out = stdout.join('')
    if (!injected && surface && red > 1000) {
      injected = true
      const cx = surface.x + surface.width / 2
      const cy = surface.y + surface.height / 2
      canvas.dispatchEvent(new MouseEvent('mousemove',
        { clientX: cx, clientY: cy, bubbles: true }))
      canvas.dispatchEvent(new MouseEvent('mousedown',
        { clientX: cx, clientY: cy, button: 0, bubbles: true }))
      canvas.dispatchEvent(new MouseEvent('mouseup',
        { clientX: cx, clientY: cy, button: 0, bubbles: true }))
      canvas.dispatchEvent(new KeyboardEvent('keydown',
        { code: 'KeyA', bubbles: true }))
      canvas.dispatchEvent(new KeyboardEvent('keyup',
        { code: 'KeyA', bubbles: true }))
    }
    if (injected && !closed && out.includes('key ') &&
        out.includes('mouse ')) {
      closed = true
      compositor.closeSurface(surface)
    }
    if (out.includes('all-done')) break
    await new Promise((r) => setTimeout(r, 200))
  }
  const exit = await exitPromise
  window.__result = {
    coi: crossOriginIsolated, red: maxRed, green: maxGreen, blue: maxBlue,
    stdout: stdout.join(''), exitCode: exit.code,
    surfaces: compositor.surfaces.map((s) => s.title)
  }
} catch (e) {
  window.__result = { error: String(e?.stack ?? e) }
}
</script>`

test('pygame-ce: headless Chrome 実 canvas 描画 + 入力 + close',
  {
    skip: (!hasPyodide || !hasQaBrowser) && 'pyodide/qa-browser not found',
    timeout: 600000
  },
  async () => {
    const types = {
      '.html': 'text/html', '.js': 'text/javascript',
      '.mjs': 'text/javascript', '.json': 'application/json',
      '.wasm': 'application/wasm', '.zip': 'application/zip',
      '.py': 'text/plain', '.whl': 'application/octet-stream'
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
        proxy: '',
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
      assert.ok(result.stdout.includes('version 2.5.7'), result.stdout)
      assert.ok(result.stdout.includes('key 97'), result.stdout)
      assert.ok(result.stdout.includes('mouse ('), result.stdout)
      assert.ok(result.stdout.includes('quit-seen'), result.stdout)
      assert.ok(result.stdout.includes('all-done'), result.stdout)
      assert.ok(result.red > 1000, 'red: ' + JSON.stringify(result))
      assert.ok(result.green > 1000, 'green: ' + JSON.stringify(result))
      assert.ok(result.blue > 500, 'blue: ' + JSON.stringify(result))
    } finally {
      await browser?.close().catch(() => {})
      server.close()
    }
  })
