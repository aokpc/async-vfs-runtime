// Python シム（cv2.imshow / tkinter / PySide6）GUI 応答速度 probe。
// 実 Pyodide + 実 python.worker.js（Node worker_threads）+ メインスレッド
// コンポジタ（canvas スタブ）。入力はコンポジタへの合成イベントで注入し、
// 注入時刻 -> putImageData（画面反映）/ ACK stdout 到着 を測る。
// 使い方: TMPDIR=$PWD/.scratch node scripts/probe-gui-latency-python.mjs [N]
// 既存実装は変更しない（present/receive はラップして時間だけ記録）。
import { Worker } from 'node:worker_threads'
import { loadavg } from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Compositor } from '../src/display/compositor.js'
import { createSabChannel, attachSabChannel } from '../src/display/transport.js'
import { createSyncChannel } from '../src/vfs/protocol.js'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'

const N = Number(process.argv[2] ?? 15)
const PYODIDE_DIR = new URL('../../browser-ide-qa-assets/pyodide/', import.meta.url)
if (!existsSync(new URL('pyodide.mjs', PYODIDE_DIR))) {
  console.error('pyodide local assets not found'); process.exit(1)
}
const epochNow = () => performance.timeOrigin + performance.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rand = (a, b) => a + Math.random() * (b - a)

function stats(name, xs) {
  if (!xs.length) { console.log(`RESULT ${name} n=0`); return }
  const s = [...xs].sort((a, b) => a - b)
  const med = s[Math.floor(s.length / 2)]
  const p90 = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length
  console.log(`RESULT ${name} n=${xs.length} med=${med.toFixed(2)} ` +
    `mean=${mean.toFixed(2)} min=${s[0].toFixed(2)} p90=${p90.toFixed(2)} ` +
    `max=${s[s.length - 1].toFixed(2)} ms`)
  console.log(`  raw: ${xs.map((x) => x.toFixed(1)).join(' ')}`)
}

// ---- Python 側コード -------------------------------------------------
const PYTHON_CODE = `
import time, statistics
N = ${N}
def stat(name, xs):
    xs = sorted(xs)
    print(f"PYSTAT {name} n={len(xs)} med={statistics.median(xs):.3f} "
          f"mean={statistics.mean(xs):.3f} min={xs[0]:.3f} "
          f"max={xs[-1]:.3f} ms", flush=True)

import _avfs_display as disp
# poll_events 素の周期（threading 無し）
t0 = time.perf_counter()
for _ in range(2000): disp.poll_events(0)
stat("poll0-per-call", [(time.perf_counter()-t0)*1000/2000])
stat("poll10-timeout", [ (lambda a: (disp.poll_events(10),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(30)])
stat("poll50-timeout", [ (lambda a: (disp.poll_events(50),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(10)])
stat("sleep50", [ (lambda a: (time.sleep(0.05),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(10)])
_a=time.perf_counter(); _s=0
for _i in range(1000000): _s+=_i
stat("cpu-loop-1e6", [(time.perf_counter()-_a)*1000])

import cv2
RED = bytes([0, 0, 255] * 320 * 240)    # BGR
BLUE = bytes([255, 0, 0] * 320 * 240)
RED640 = bytes([0, 0, 255] * 640 * 480)
BLUE640 = bytes([255, 0, 0] * 640 * 480)
cv2.imshow("cv2probe", RED, shape=(240, 320, 3))
for name, img, shape in [("imshow320x240", BLUE, (240,320,3)),
                         ("imshow640x480", BLUE640, (480,640,3))]:
    xs = []
    for i in range(12):
        a = time.perf_counter(); cv2.imshow("cv2probe", img, shape=shape)
        xs.append((time.perf_counter()-a)*1000)
    stat(name, xs)
for name, fn in [
    ("to-bgra320x240", lambda: cv2._to_bgra(BLUE, (240,320,3))),
    ("to-bgra640x480", lambda: cv2._to_bgra(BLUE640, (480,640,3)))]:
    xs = []
    for i in range(12):
        a = time.perf_counter(); fn(); xs.append((time.perf_counter()-a)*1000)
    stat(name, xs)
for name, w, h in [("drawWindow320x240", 320, 240),
                   ("drawWindow640x480", 640, 480)]:
    wid = disp.create_window(w, h, name)
    img = bytes([255,0,0,255] * w * h)
    xs = []
    for i in range(12):
        a = time.perf_counter(); disp.draw_window(wid, img)
        xs.append((time.perf_counter()-a)*1000)
    stat(name, xs)
    disp.destroy_window(wid)
# 仮説検証: Python bytes -> JS Uint8Array 変換経路の差
try:
    from js import Uint8Array as _U8
    _bgra = bytes([255,0,0,255] * 320 * 240)
    xs = []
    for i in range(12):
        a = time.perf_counter(); _U8.new(_bgra)
        xs.append((time.perf_counter()-a)*1000)
    stat("js-Uint8Array.new(bytes320)", xs)
    _wid = disp.create_window(320, 240, "dwjs")
    _arr = _U8.new(_bgra)
    xs = []
    for i in range(12):
        a = time.perf_counter(); disp.draw_window(_wid, _arr)
        xs.append((time.perf_counter()-a)*1000)
    stat("drawWindow320x240-jsarray", xs)
    disp.destroy_window(_wid)
except Exception as e:
    print(f"JSARRAY-ERR {e}", flush=True)
cv2.imshow("cv2probe", RED, shape=(240, 320, 3))
cv2.waitKey(100)  # release イベント backlog を排出
stat("waitKey1-timeout", [ (lambda a: (cv2.waitKey(1),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(100)])
stat("waitKey10-timeout", [ (lambda a: (cv2.waitKey(10),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(30)])

# cv2 キー入力 -> imshow 切替
state = [False]
def toggle_cv2(tag, i):
    a = time.perf_counter()
    state[0] = not state[0]
    cv2.imshow("cv2probe", BLUE if state[0] else RED, shape=(240,320,3))
    print(f"HANDLER {tag} {(time.perf_counter()-a)*1000:.3f}", flush=True)
    print(f"ACK {tag} {i}", flush=True)
print("READY cv2key", flush=True)
for i in range(N):
    cv2.waitKey(0)
    toggle_cv2("cv2key", i)
# cv2 マウス callback（waitKey(50) ループ中）
count = [0]
def on_mouse(ev, x, y, flags, param):
    if ev == cv2.EVENT_LBUTTONDOWN and count[0] < N:
        toggle_cv2("cv2mouse", count[0]); count[0] += 1
cv2.setMouseCallback("cv2probe", on_mouse)
print("READY cv2mouse", flush=True)
while count[0] < N:
    cv2.waitKey(50)
cv2.destroyAllWindows()

# tkinter クリック/キー -> Canvas 色切替 + after(10) 周期
import tkinter as tk
def run_tk(tag, clicks, keys):
    root = tk.Tk(); root.title(tag); root.geometry("320x240")
    canvas = tk.Canvas(root, width=320, height=180, bg="red")
    canvas.pack(fill="x")
    rect = canvas.create_rectangle(0, 0, 320, 180, fill="red", outline="")
    st = {"blue": False, "n": 0}
    def toggle():
        a = time.perf_counter()
        st["blue"] = not st["blue"]
        canvas.itemconfig(rect, fill="blue" if st["blue"] else "red")
        print(f"HANDLER {tag} {(time.perf_counter()-a)*1000:.3f}", flush=True)
        print(f"ACK {tag} {st['n']}", flush=True); st["n"] += 1
        if st["n"] >= clicks + keys: root.after(1500, root.destroy)
    btn = tk.Button(root, text="toggle", command=toggle)
    btn.pack(fill="x")
    root.bind("<Key>", lambda e: toggle())  # <KeyPress> は root へ伝播しない
    ticks = []
    def tick():
        ticks.append(time.perf_counter())
        if len(ticks) < 31: root.after(10, tick)
        else:
            iv = [(ticks[i+1]-ticks[i])*1000 for i in range(len(ticks)-1)]
            stat(tag + "-after10-interval", iv)
    root.after(10, tick)
    root.update_idletasks()
    print(f"GEOM {tag} {btn.x} {btn.y} {btn.width} {btn.height}", flush=True)
    print(f"READY {tag}", flush=True)
    root.mainloop()
run_tk("tk", N, N)

# PySide6 クリック/キー -> paintEvent 色切替 + QTimer(10) 周期
import sys
from PySide6.QtWidgets import QApplication, QWidget, QPushButton, QVBoxLayout
from PySide6.QtCore import QTimer
from PySide6.QtGui import QPainter, QColor
app = QApplication(sys.argv)
class Win(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("qtprobe"); self.resize(320, 240)
        self.blue = False; self.n = 0
        layout = QVBoxLayout(self)
        self.canvas = QWidget(); self.canvas.setFixedSize(300, 170)
        layout.addWidget(self.canvas)
        self.btn = QPushButton("toggle"); layout.addWidget(self.btn)
        self.btn.clicked.connect(self.toggle)
        orig_paint = self.canvas.paintEvent
        def paint(ev):
            p = QPainter(self.canvas)
            p.fillRect(0, 0, 300, 170,
                       QColor(0, 0, 255) if self.blue else QColor(255, 0, 0))
        self.canvas.paintEvent = paint
    def toggle(self, *_):
        a = time.perf_counter()
        self.blue = not self.blue
        self.canvas.update()
        print(f"HANDLER qt {(time.perf_counter()-a)*1000:.3f}", flush=True)
        print(f"ACK qt {self.n}", flush=True); self.n += 1
        if self.n >= 2 * N: app.quit()
    def keyPressEvent(self, ev):
        self.toggle()
win = Win(); win.show()
ticks = []
timer = QTimer()
def qtick():
    ticks.append(time.perf_counter())
    if len(ticks) >= 31:
        timer.stop()
        iv = [(ticks[i+1]-ticks[i])*1000 for i in range(len(ticks)-1)]
        stat("qt-QTimer10-interval", iv)
timer.timeout.connect(qtick); timer.start(10)
ax, ay = win.btn._abs_pos()
print(f"GEOM qt {ax} {ay} {win.btn.width()} {win.btn.height()}", flush=True)
print("READY qt", flush=True)
app.exec()

# 描画 commit -> canvas 提示（直接 draw_window、epoch 時刻を刻む）
for w, h, tag in [(320, 240, "commit320x240"), (640, 480, "commit640x480")]:
    win_id = disp.create_window(w, h, tag)
    red = bytes([0, 0, 255, 255] * w * h)   # BGRA
    blue = bytes([255, 0, 0, 255] * w * h)
    for i in range(30):
        print(f"COMMIT {tag} {i} {time.time()*1000:.3f}", flush=True)
        disp.draw_window(win_id, blue if i % 2 == 0 else red)
        time.sleep(0.05)
    disp.destroy_window(win_id)
print("DONE commit", flush=True)

# threading 共存（ticker 並行）: poll 上限 5ms + yield の周期と入力遅延
import threading
tick_count = [0]; stop = [False]
def ticker():
    while not stop[0]:
        tick_count[0] += 1
        time.sleep(0.001)
th = threading.Thread(target=ticker, daemon=True); th.start()
time.sleep(0.2)
print(f"THREADS active={threading.active_count()}", flush=True)
stat("poll-inf-capped5-thr", [ (lambda a: (disp.poll_events(-1),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(30)])
stat("poll100-capped5-thr", [ (lambda a: (disp.poll_events(100),
     (time.perf_counter()-a)*1000)[1])(time.perf_counter())
     for _ in range(10)])
cv2.imshow("cv2probe", RED, shape=(240, 320, 3))
state[0] = False
print("READY cv2key-thr", flush=True)
for i in range(N):
    cv2.waitKey(0)
    toggle_cv2("cv2key-thr", i)
cv2.destroyAllWindows()
before = tick_count[0]; t_start = time.perf_counter()
run_tk("tk-thr", N, 0)
elapsed = time.perf_counter() - t_start
print(f"TICKER during-tk-thr count={tick_count[0]-before} "
      f"elapsed={elapsed:.2f}s rate={(tick_count[0]-before)/elapsed:.0f}/s",
      flush=True)
stop[0] = True
print("ALLDONE", flush=True)
`

// ---- ホスト側ハーネス -------------------------------------------------
const compositor = new Compositor({ width: 1024, height: 768 })
const frames = [] // {t, x, y, w, h, sample:[r,g,b]}
compositor.ctx = {
  fillStyle: null,
  fillRect() {},
  createImageData(w, h) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
  },
  putImageData(image, x, y) {
    const sx = Math.min(160, image.width - 1)
    const sy = Math.min(90, image.height - 1)
    const o = (sy * image.width + sx) * 4
    frames.push({
      t: epochNow(), x, y, w: image.width, h: image.height,
      sample: [image.data[o], image.data[o + 1], image.data[o + 2]]
    })
  }
}
// present / receive の所要時間を記録（ラップのみ）
const presentMs = []
const origPresent = compositor.present.bind(compositor)
compositor.present = () => {
  const a = performance.now(); origPresent()
  presentMs.push(performance.now() - a)
}

const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
const { connection } = attachSabChannel(compositor, channel)
const receiveMs = []
const origReceive = connection.receive.bind(connection)
connection.receive = (chunk) => {
  const a = performance.now(); origReceive(chunk)
  receiveMs.push(performance.now() - a)
}

const shimDir = new URL('../src/display/python-shim/', import.meta.url)
const shimSources = {}
for (const name of ['_avfs_threading.py', 'threading.py', '_thread.py',
  'queue.py', '_avfs_display.py', 'cv2.py', 'tkinter.py', 'opencv_imshow.py',
  'PySide6/__init__.py', 'PySide6/QtCore.py', 'PySide6/QtGui.py',
  'PySide6/QtWidgets.py', 'PySide6/QtQml.py', 'PySide6/QtQuick.py']) {
  shimSources[name] = readFileSync(new URL(name, shimDir), 'utf8')
}

const workerUrl = new URL('../src/workers/python.worker.js', import.meta.url)
const worker = new Worker(`
  const { parentPort, workerData } = require('node:worker_threads')
  globalThis.self = {
    addEventListener: (type, fn) => {
      if (type === 'message') parentPort.on('message', (data) => fn({ data }))
    },
    postMessage: (msg) => parentPort.postMessage(msg)
  }
  import(workerData.workerUrl).then(() => {
    parentPort.postMessage({ type: 'harness-ready' })
  })
`, { eval: true, workerData: { workerUrl: workerUrl.href } })

const lines = [] // {t, text}
let lineBuf = ''
let exitMsg = null
const waiters = []
worker.on('message', (msg) => {
  if (msg.type === 'stdout' || msg.type === 'stderr') {
    lineBuf += msg.type === 'stderr' ? 'STDERR: ' + msg.data : msg.data
    let idx
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      lines.push({ t: epochNow(), text: lineBuf.slice(0, idx) })
      lineBuf = lineBuf.slice(idx + 1)
    }
  }
  if (msg.type === 'exit') exitMsg = msg
  for (const wake of waiters.splice(0)) wake()
})
async function waitFor(pred, what, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout: ${what}\n` +
        lines.map((l) => l.text).join('\n'))
    }
    await new Promise((r) => { waiters.push(r); setTimeout(r, 20) })
  }
}
const findLine = (re) => lines.find((l) => re.test(l.text))
const ackTime = (tag, i) =>
  lines.find((l) => l.text === `ACK ${tag} ${i}`)?.t

const isBlue = (f) => f.sample[2] > 200 && f.sample[0] < 80
const isRed = (f) => f.sample[0] > 200 && f.sample[2] < 80

// 1 フェーズ分: inject(i) を N 回、画面反映と ACK までの遅延を測る
async function measurePhase(name, tag, startIndex, count, inject, invert = false) {
  const screen = []
  const ack = []
  for (let k = 0; k < count; k++) {
    const i = startIndex + k
    if (k > 0) await waitFor(() => ackTime(tag, i - 1) != null, `ACK ${tag} ${i - 1}`)
    await sleep(rand(15, 75)) // poll 位相を散らす
    const expectBlue = ((i % 2 === 0) !== invert) // 初期赤 -> 偶数回目で青
    const frameCursor = frames.length
    const t0 = epochNow()
    inject()
    await waitFor(() => frames.slice(frameCursor).some(
      (f) => f.w >= 300 && (expectBlue ? isBlue(f) : isRed(f))),
      `frame ${name} ${i}`, 30000)
    const frame = frames.slice(frameCursor).find(
      (f) => f.w >= 300 && (expectBlue ? isBlue(f) : isRed(f)))
    screen.push(frame.t - t0)
    await waitFor(() => ackTime(tag, i) != null, `ACK ${tag} ${i}`, 30000)
    ack.push(ackTime(tag, i) - t0)
  }
  stats(`${name} input->screen`, screen)
  stats(`${name} input->ack-stdout`, ack)
}

function surface(title) {
  const s = compositor.surfaces.find((x) => x.title === title && x.mapped)
  if (!s) throw new Error(`surface ${title} not found: ` +
    compositor.surfaces.map((x) => x.title).join(','))
  return s
}
const clickAt = (s, x, y) => () => {
  compositor.pointerMotion(s.x + x, s.y + y)
  compositor.pointerButton(0x110, true)
  compositor.pointerButton(0x110, false)
}
const keyQ = (s) => () => {
  compositor.pointerMotion(s.x + 160, s.y + 90)
  compositor.key(16, true)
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
  console.log(`INFO loadavg start ${loadavg().map((x) => x.toFixed(2)).join(' ')}`)
  const tInit = epochNow()
  worker.postMessage({
    type: 'init', code: PYTHON_CODE, cwd: '/', sab, fsPort,
    stdinSab: null,
    display: { c2s: channel.c2s, s2c: channel.s2c, poolSab, poolHandle: 1 },
    options: {
      pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
      pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
      shimSources
    }
  }, [fsPort])

  await waitFor(() => findLine(/^READY cv2key$/), 'READY cv2key')
  console.log(`INFO pyodide-load+internal-polls+imshow-stats ` +
    `${(epochNow() - tInit).toFixed(0)} ms`)
  for (const l of lines.filter((x) => x.text.startsWith('PYSTAT'))) {
    console.log(l.text)
  }
  let cv2s = surface('cv2probe')
  await measurePhase('cv2 waitKey(0) key', 'cv2key', 0, N, keyQ(cv2s))

  await waitFor(() => findLine(/^READY cv2mouse$/), 'READY cv2mouse')
  cv2s = surface('cv2probe')
  await measurePhase('cv2 mouse-cb in waitKey(50) loop', 'cv2mouse', 0, N,
    clickAt(cv2s, 160, 120), true) // cv2key 15回で青が初期状態

  await waitFor(() => findLine(/^READY tk$/), 'READY tk')
  const tkGeom = findLine(/^GEOM tk /).text.split(' ').slice(2).map(Number)
  const tks = surface('tk')
  console.log(`INFO tk button geom ${tkGeom.join(' ')} surface ${tks.x},${tks.y}`)
  await measurePhase('tk button click', 'tk', 0, N,
    clickAt(tks, tkGeom[0] + tkGeom[2] / 2, tkGeom[1] + tkGeom[3] / 2))
  await measurePhase('tk key', 'tk', N, N, keyQ(tks))

  await waitFor(() => findLine(/^READY qt$/), 'READY qt')
  const qtGeom = findLine(/^GEOM qt /).text.split(' ').slice(2).map(Number)
  const qts = surface('qtprobe')
  console.log(`INFO qt button geom ${qtGeom.join(' ')} surface ${qts.x},${qts.y}`)
  await measurePhase('qt button click', 'qt', 0, N,
    clickAt(qts, qtGeom[0] + qtGeom[2] / 2, qtGeom[1] + qtGeom[3] / 2))
  await measurePhase('qt key', 'qt', N, N, keyQ(qts))

  await waitFor(() => findLine(/^DONE commit$/), 'DONE commit')
  for (const [tag, w] of [['commit320x240', 320], ['commit640x480', 640]]) {
    const commits = lines.filter((l) => l.text.startsWith(`COMMIT ${tag} `))
      .map((l) => Number(l.text.split(' ')[3]))
    const cand = frames.filter((f) => f.w === w)
    const lat = []
    let cursor = 0
    commits.forEach((ct, i) => {
      const expectBlue = i % 2 === 0
      while (cursor < cand.length &&
             !(cand[cursor].t >= ct - 1 &&
               (expectBlue ? isBlue(cand[cursor]) : isRed(cand[cursor])))) {
        cursor++
      }
      if (cursor < cand.length) { lat.push(cand[cursor].t - ct); cursor++ }
    })
    stats(`${tag} drawWindow-call->putImageData`, lat)
  }

  await waitFor(() => findLine(/^READY cv2key-thr$/), 'READY cv2key-thr')
  cv2s = surface('cv2probe')
  await measurePhase('cv2 waitKey(0) key +ticker-thread', 'cv2key-thr', 0, N,
    keyQ(cv2s))

  await waitFor(() => findLine(/^READY tk-thr$/), 'READY tk-thr')
  const tkThrGeom = findLine(/^GEOM tk-thr /).text.split(' ').slice(2).map(Number)
  const tkThrs = surface('tk-thr')
  await measurePhase('tk button click +ticker-thread', 'tk-thr', 0, N,
    clickAt(tkThrs, tkThrGeom[0] + tkThrGeom[2] / 2,
      tkThrGeom[1] + tkThrGeom[3] / 2))

  await waitFor(() => exitMsg != null, 'exit')
  console.log(`INFO exit code=${exitMsg.code}`)
  for (const l of lines) {
    if (/^(PYSTAT|THREADS|TICKER|STDERR)/.test(l.text)) console.log(l.text)
  }
  for (const tag of ['cv2key', 'cv2mouse', 'tk', 'qt', 'cv2key-thr', 'tk-thr']) {
    const xs = lines.filter((l) => l.text.startsWith(`HANDLER ${tag} `))
      .map((l) => Number(l.text.split(' ')[2]))
    if (xs.length) stats(`handler-duration ${tag} (python-side)`, xs)
  }
  console.log(`INFO loadavg end ${loadavg().map((x) => x.toFixed(2)).join(' ')}`)
  stats('compositor present() duration (all)', presentMs)
  stats('connection.receive() duration (all)', receiveMs)
} finally {
  await worker.terminate()
}
