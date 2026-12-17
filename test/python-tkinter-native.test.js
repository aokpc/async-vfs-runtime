// 本家 tkinter（Tcl/Tk 9.0 + XWayland シム）と現行シムの切替検証。
// 実 python.worker.js を Node worker_threads で動かす。native 使用
// 後は worker 非再利用（reusable:false）になるため、worker A で
// native、worker B で shim → native（同一 worker 切替）を検証する。
// Pyodide ローカル資産か tkinter 資産が無い環境では skip する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Compositor } from '../src/display/compositor.js'
import { XWaylandShim } from '../src/display/xwayland-shim.js'
import { createPythonDisplay } from '../src/display/python-display.js'
import { createSyncChannel } from '../src/vfs/protocol.js'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'

const PYODIDE_DIR = new URL(
  '../../browser-ide-qa-assets/pyodide/', import.meta.url)
const SO_URL = new URL(
  '../assets/tkinter/_tkinter.cpython-314-wasm32-emscripten.so',
  import.meta.url)
const ZIP_URL = new URL('../assets/tkinter/tk-assets.zip', import.meta.url)
const hasAssets = existsSync(new URL('pyodide.mjs', PYODIDE_DIR)) &&
  existsSync(SO_URL) && existsSync(ZIP_URL)

function stubCtx() {
  return {
    fillStyle: null,
    images: [],
    fillRect() {},
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) }
  }
}

const NATIVE_CODE = `
import json, tkinter as tk
from tkinter import ttk
print("tk-file", tk.__file__, flush=True)
root = tk.Tk()
root.title("native-tk")
root.geometry("320x240")
label = tk.Label(root, text="Native Tk")
label.pack(pady=8)
state = {"clicks": 0}
def on_click():
    state["clicks"] += 1
    label.config(text=f"Clicked {state['clicks']}")
    print("native-clicked", state["clicks"], flush=True)
button = tk.Button(root, text="Click me", command=on_click)
button.pack(pady=4)
canvas = tk.Canvas(root, width=100, height=50, bg="white")
canvas.create_rectangle(5, 5, 45, 45, fill="red")
canvas.pack()
entry = tk.Entry(root)
entry.insert(0, "entry-ok")
entry.pack()
ttk.Label(root, text="ttk-label").pack()
def report():
    root.update_idletasks()
    print("GEOMETRY " + json.dumps({
        "btn_x": button.winfo_rootx() - root.winfo_rootx(),
        "btn_y": button.winfo_rooty() - root.winfo_rooty(),
        "btn_w": button.winfo_width(), "btn_h": button.winfo_height(),
        "entry": entry.get(),
    }), flush=True)
root.after(200, report)
root.after(30000, root.destroy)
print("native-ready", flush=True)
root.mainloop()
print("native-done clicks=", state["clicks"], flush=True)
`

const SHIM_CODE = `
import tkinter as tk
print("tk-file", tk.__file__, flush=True)
root = tk.Tk()
root.title("shim-tk")
root.geometry("300x200")
label = tk.Label(root, text="shim")
label.pack()
button = tk.Button(root, text="OK",
                   command=lambda: print("shim-clicked", flush=True))
button.pack()
root.update_idletasks()
print("geom", button.x, button.y, button.width, button.height,
      flush=True)
print("shim-ready", flush=True)
root.after(30000, root.destroy)
root.mainloop()
print("shim-done", flush=True)
`

test('python tkinter 本家/シム切替: native描画・クリック、shim切替、shim→native切替',
  { skip: !hasAssets && 'pyodide/tkinter assets not found', timeout: 600000 },
  async () => {
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const xwaylandShim = new XWaylandShim(compositor)

    const shimDir = new URL('../src/display/python-shim/', import.meta.url)
    const shimSources = {}
    for (const name of ['_avfs_threading.py', 'threading.py',
      '_thread.py', 'queue.py', '_avfs_display.py', 'cv2.py', 'tkinter.py',
      'opencv_imshow.py',
      'PySide6/__init__.py', 'PySide6/QtCore.py',
      'PySide6/QtGui.py', 'PySide6/QtWidgets.py',
      'PySide6/QtQml.py', 'PySide6/QtQuick.py']) {
      shimSources[name] = readFileSync(new URL(name, shimDir), 'utf8')
    }
    const tkinterAssets = {
      so: new Uint8Array(readFileSync(SO_URL)),
      zip: new Uint8Array(readFileSync(ZIP_URL))
    }

    const workerUrl = new URL(
      '../src/workers/python.worker.js', import.meta.url)
    const makeWorker = () => new Worker(`
      const { parentPort, workerData } = require('node:worker_threads')
      globalThis.self = {
        addEventListener: (type, fn) => {
          if (type === 'message') {
            parentPort.on('message', (data) => fn({ data }))
          }
        },
        postMessage: (msg) => parentPort.postMessage(msg)
      }
      import(workerData.workerUrl).then(() => {
        parentPort.postMessage({ type: 'harness-ready' })
      })
    `, { eval: true, workerData: { workerUrl: workerUrl.href } })

    const stdout = []
    let exitMsg = null
    const waiters = []
    let worker = makeWorker()
    const attach = (w) => w.on('message', (msg) => {
      if (msg.type === 'stdout') stdout.push(msg.data)
      if (msg.type === 'stderr') stdout.push('STDERR: ' + msg.data)
      if (msg.type === 'exit') exitMsg = msg
      for (const wake of waiters.splice(0)) wake()
    })
    attach(worker)
    const saw = (text) => stdout.join('').includes(text)
    const waitFor = async (predicate, what) => {
      const deadline = Date.now() + 240000
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`timeout waiting for ${what}\n` +
            stdout.join(''))
        }
        await new Promise((resolve) => {
          waiters.push(resolve)
          setTimeout(resolve, 100)
        })
      }
    }

    const vfs = new AsyncVFS({ backend: new MemoryBackend() })
    await vfs.init()
    const rootSession = vfs.createSession()
    for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
      await vfs.mkdir(rootSession, dir)
    }
    const daemon = new VfsDaemon(vfs)

    async function runOnce(code, mode) {
      const display = createPythonDisplay(compositor, xwaylandShim, {
        env: { AVFS_TKINTER: mode }
      })
      const sab = createSyncChannel()
      daemon.attachSyncChannel(sab)
      const fsChannel = new MessageChannel()
      daemon.attachPort(fsChannel.port2)
      exitMsg = null
      worker.postMessage({
        type: 'init',
        code,
        cwd: '/',
        sab,
        fsPort: fsChannel.port1,
        stdinSab: null,
        env: { AVFS_TKINTER: mode, DISPLAY: ':0' },
        display: display.spec.workerDisplay,
        options: {
          pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
          pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
          shimSources,
          tkinterAssets
        }
      }, [fsChannel.port1])
      return display
    }

    try {
      // --- native 1 回目 ---
      let display = await runOnce(NATIVE_CODE, 'native')
      await waitFor(() => saw('GEOMETRY '), 'native geometry')
      assert.ok(saw('tk-file /tkassets/tkinter/__init__.py'),
        'native tkinter package loaded:\n' + stdout.join(''))
      const geoLine = stdout.join('').split('\n')
        .find((l) => l.startsWith('GEOMETRY '))
      const geo = JSON.parse(geoLine.slice('GEOMETRY '.length))
      assert.equal(geo.entry, 'entry-ok')
      await waitFor(() => compositor.surfaces.some(
        (s) => s.title === 'native-tk' && s.mapped), 'native surface')
      const nativeSurface = compositor.surfaces
        .find((s) => s.title === 'native-tk')
      compositor.present()
      assert.ok(nativeSurface.pixels?.some((v) => v !== 0),
        'native surface has pixels')
      const cx = nativeSurface.x + geo.btn_x + Math.floor(geo.btn_w / 2)
      const cy = nativeSurface.y + geo.btn_y + Math.floor(geo.btn_h / 2)
      compositor.pointerMotion(cx, cy)
      await new Promise((r) => setTimeout(r, 100))
      compositor.pointerButton(0x110, true)
      await new Promise((r) => setTimeout(r, 100))
      compositor.pointerButton(0x110, false)
      await waitFor(() => saw('native-clicked 1'), 'native click')
      compositor.closeSurface(nativeSurface)
      await waitFor(() => exitMsg != null, 'native exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
      assert.ok(saw('native-done clicks= 1'))
      assert.equal(exitMsg.reusable, false,
        'native 使用後は worker 非再利用')
      display.close()
      await worker.terminate()
      worker = makeWorker()
      attach(worker)

      // --- shim（新 worker、既定） ---
      stdout.length = 0
      display = await runOnce(SHIM_CODE, 'shim')
      await waitFor(() => saw('shim-ready'), 'shim ready')
      assert.ok(saw('tk-file /avfs-shims/tkinter.py'),
        'shim tkinter loaded:\n' + stdout.join(''))
      await waitFor(() => compositor.surfaces.some(
        (s) => s.title === 'shim-tk' && s.mapped), 'shim surface')
      const shimSurface = compositor.surfaces
        .find((s) => s.title === 'shim-tk')
      const geom = stdout.join('').match(/geom (\d+) (\d+) (\d+) (\d+)/)
      assert.ok(geom, 'shim geometry:\n' + stdout.join(''))
      const sx = shimSurface.x + Number(geom[1]) + Number(geom[3]) / 2
      const sy = shimSurface.y + Number(geom[2]) + Number(geom[4]) / 2
      compositor.pointerMotion(sx, sy)
      await new Promise((r) => setTimeout(r, 100))
      compositor.pointerButton(0x110, true)
      await new Promise((r) => setTimeout(r, 100))
      compositor.pointerButton(0x110, false)
      await waitFor(() => saw('shim-clicked'), 'shim click')
      compositor.closeSurface(shimSurface)
      await waitFor(() => exitMsg != null, 'shim exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
      assert.equal(exitMsg.reusable, true, 'shim は worker 再利用可')
      display.close()

      // --- native（shim と同一 worker から切替） ---
      stdout.length = 0
      display = await runOnce(NATIVE_CODE, 'native')
      await waitFor(() => saw('GEOMETRY '), 'native-after-shim geometry')
      assert.ok(saw('tk-file /tkassets/tkinter/__init__.py'))
      await waitFor(() => compositor.surfaces.some(
        (s) => s.title === 'native-tk' && s.mapped), 'native-after-shim surface')
      const native2 = compositor.surfaces
        .filter((s) => s.title === 'native-tk').at(-1)
      compositor.closeSurface(native2)
      await waitFor(() => exitMsg != null, 'native-after-shim exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
      display.close()
    } finally {
      await worker.terminate()
    }
  })
