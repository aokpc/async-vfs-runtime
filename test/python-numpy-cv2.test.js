// numpy / opencv 実物による画像表示の実 Pyodide 検証。
// wheel は pyodide ローカル資産（browser-ide-qa-assets/pyodide/）に
// 置かれたものを使う。無い環境では skip する。
// - 実 numpy 配列 → cv2 シム imshow
// - 実 opencv（cv2）で描画した配列 → cv2 シム imshow
//   （実 cv2 の highgui imshow 自体の可否も記録する）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Compositor } from '../src/display/compositor.js'
import {
  createSabChannel, attachSabChannel
} from '../src/display/transport.js'
import { createSyncChannel } from '../src/vfs/protocol.js'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'

const PYODIDE_DIR = new URL(
  '../../browser-ide-qa-assets/pyodide/', import.meta.url)
const hasAssets = existsSync(new URL('pyodide.mjs', PYODIDE_DIR)) &&
  existsSync(new URL(
    'numpy-2.4.6-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
    PYODIDE_DIR)) &&
  existsSync(new URL(
    'opencv_python-4.11.0.86-cp314-cp314-pyemscripten_2026_0_wasm32.whl',
    PYODIDE_DIR))

function stubCtx() {
  return {
    fillStyle: null,
    images: [],
    fillRect() {},
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    }
  }
}

const PYTHON_CODE = `
import pyodide_js
await pyodide_js.loadPackage('numpy')
import numpy as np
import cv2  # シム
print(f"numpy={np.__version__} shim={cv2.__version__}", flush=True)

# --- 実 numpy 配列 → シム imshow ---
img = np.zeros((48, 64, 3), dtype=np.uint8)
img[:, :32] = (255, 0, 0)    # BGR 青
img[:, 32:] = (0, 0, 255)    # BGR 赤
img[10:20, 10:20] = (0, 255, 0)  # 緑の矩形
cv2.imshow("np", img)
print("np-imshow-done", flush=True)
print(f"np-waitKey={cv2.waitKey(10000)}", flush=True)
cv2.destroyAllWindows()

# --- グレースケール ---
gray = np.full((16, 16), 128, dtype=np.uint8)
cv2.imshow("gray", gray)
print(f"gray-waitKey={cv2.waitKey(200)}", flush=True)
cv2.destroyAllWindows()

# --- 実 opencv + opencv_imshow ---
await pyodide_js.loadPackage('opencv-python')
from opencv_imshow import imshow
import cv2 as real_cv2  # パッチ済み実 cv2
print(f"real-cv2={real_cv2.__version__}", flush=True)
canvas = np.zeros((60, 80, 3), dtype=np.uint8)
real_cv2.rectangle(canvas, (5, 5), (35, 35), (255, 0, 0), -1)
real_cv2.circle(canvas, (60, 30), 12, (0, 0, 255), -1)
real_cv2.putText(canvas, "CV", (40, 55),
                 real_cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 1)
print(f"real-drawn px={canvas[10,10].tolist()} {canvas[30,60].tolist()}",
      flush=True)
imshow("real", canvas)
print("real-imshow-done", flush=True)
print(f"real-waitKey={real_cv2.waitKey(10000)}", flush=True)
real_cv2.destroyAllWindows()
print("all-done", flush=True)
`

test('python numpy/opencv 実物: 配列生成→シム imshow→ピクセル、waitKey',
  { skip: !hasAssets && 'pyodide/numpy/opencv local assets not found',
    timeout: 300000 },
  async () => {
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
    const channel = createSabChannel({
      buffers: [{ handle: 1, sab: poolSab }]
    })
    attachSabChannel(compositor, channel)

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

    const workerUrl = new URL(
      '../src/workers/python.worker.js', import.meta.url)
    const worker = new Worker(`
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
    worker.on('message', (msg) => {
      if (msg.type === 'stdout') stdout.push(msg.data)
      if (msg.type === 'stderr') stdout.push('STDERR: ' + msg.data)
      if (msg.type === 'exit') exitMsg = msg
      for (const wake of waiters.splice(0)) wake()
    })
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
    const saw = (text) => stdout.join('').includes(text)
    const pxOf = (w, h, x, y) => {
      const image = compositor.ctx.images
        .filter((i) => i.image.width === w && i.image.height === h)
        .at(-1)?.image
      assert.ok(image, `frame ${w}x${h} drawn`)
      return [...image.data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)]
    }
    const pressQ = async (title) => {
      await waitFor(
        () => compositor.surfaces.some(
          (s) => s.title === title && s.mapped),
        `${title} surface mapped`)
      const surface = compositor.surfaces.find((s) => s.title === title)
      compositor.pointerMotion(surface.x + 1, surface.y + 1)
      compositor.key(16, true) // KEY_Q
      compositor.key(16, false)
    }

    try {
      const vfs = new AsyncVFS({ backend: new MemoryBackend() })
      await vfs.init()
      const root = vfs.createSession()
      for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
        await vfs.mkdir(root, dir)
      }
      const daemon = new VfsDaemon(vfs)
      const sab = createSyncChannel()
      daemon.attachSyncChannel(sab)
      const fsChannel = new MessageChannel()
      daemon.attachPort(fsChannel.port2)
      const fsPort = fsChannel.port1
      worker.postMessage({
        type: 'init',
        code: PYTHON_CODE,
        cwd: '/',
        sab,
        fsPort,
        stdinSab: null,
        display: {
          c2s: channel.c2s, s2c: channel.s2c, poolSab, poolHandle: 1
        },
        options: {
          pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
          pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
          shimSources
        }
      }, [fsPort])

      await waitFor(() => saw('np-imshow-done'), 'numpy imshow')
      await pressQ('np')
      // 左 BGR(255,0,0)=青、右 BGR(0,0,255)=赤、緑矩形
      assert.deepEqual(pxOf(64, 48, 5, 5), [0, 0, 255, 255])
      assert.deepEqual(pxOf(64, 48, 40, 5), [255, 0, 0, 255])
      assert.deepEqual(pxOf(64, 48, 15, 15), [0, 255, 0, 255])
      await waitFor(() => saw('np-waitKey=113'), 'numpy waitKey q')
      await waitFor(() => saw('gray-waitKey=-1'), 'gray waitKey timeout')
      assert.deepEqual(pxOf(16, 16, 8, 8), [128, 128, 128, 255])

      await waitFor(() => saw('real-imshow-done'), 'real opencv imshow')
      await pressQ('real')
      // rectangle BGR(255,0,0)=青、circle BGR(0,0,255)=赤
      assert.deepEqual(pxOf(80, 60, 10, 10), [0, 0, 255, 255])
      assert.deepEqual(pxOf(80, 60, 60, 30), [255, 0, 0, 255])
      await waitFor(() => saw('real-waitKey=113'), 'real waitKey q')
      await waitFor(() => exitMsg != null, 'exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
      assert.ok(saw('numpy=2.4.6'), stdout.join(''))
      assert.ok(saw('real-cv2=4.11.0'), stdout.join(''))
      assert.ok(saw('all-done'), stdout.join(''))
      console.log(stdout.join(''))
    } finally {
      await worker.terminate()
    }
  })
