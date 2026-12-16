// Python PySide6 互換シムの実 Pyodide 検証。
// Node worker_threads 上で実 python.worker.js を動かし、メインスレッドの
// コンポジタ（canvas スタブ）へ SAB リングで接続する。
// パッケージは共有 VFS の /home/user/PySide6 へ置いて sys.path で
// 読む（python.worker.js のシム設置リストにも含まれるが、
// ここでは作業ツリーの最新ファイルを直接検証する）。
// Pyodide ローカル資産が無い環境では skip する。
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
const hasPyodide = existsSync(new URL('pyodide.mjs', PYODIDE_DIR))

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

const PYTHON_CODE = `
import sys
sys.path.insert(0, '/home/user')
from PySide6.QtWidgets import (
    QApplication, QWidget, QLabel, QPushButton, QLineEdit,
    QVBoxLayout, QHBoxLayout, QCheckBox, QComboBox, QSlider,
    QProgressBar, QMessageBox, QSizePolicy)
from PySide6.QtCore import Qt, QTimer
from PySide6.QtGui import QPainter, QColor

app = QApplication(sys.argv)

class Canvas(QWidget):
    def paintEvent(self, event):
        p = QPainter(self)
        p.fillRect(0, 0, 60, 40, QColor(255, 0, 0))
        p.setPen(QColor(0, 0, 255))
        p.drawRect(70, 0, 50, 40)
        p.drawLine(0, 50, 120, 50)
        p.setPen(QColor(0, 0, 0))
        p.drawText(0, 75, "HELLO")

win = QWidget()
win.setWindowTitle("qt-test")
win.resize(300, 420)
layout = QVBoxLayout(win)
label = QLabel("count=0")
label.setAlignment(Qt.AlignCenter)
label.setStyleSheet(
    "QLabel { color: red; background-color: #00ff00; }")
layout.addWidget(label)
canvas = Canvas()
canvas.setFixedSize(280, 90)
layout.addWidget(canvas)
entry = QLineEdit()
entry.setPlaceholderText("type here")
layout.addWidget(entry)
row = QHBoxLayout()
button = QPushButton("Increment")
quit_button = QPushButton("Quit")
row.addWidget(button)
row.addWidget(quit_button)
layout.addLayout(row)
check = QCheckBox("有効")
check.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Fixed)
combo = QComboBox()
combo.addItems(["alpha", "beta"])
slider = QSlider()
slider.setRange(0, 10)
slider.setValue(3)
progress = QProgressBar()
progress.setValue(40)
layout.addWidget(check)
layout.addWidget(combo)
layout.addWidget(slider)
layout.addWidget(progress)
check.toggled.connect(
    lambda v: print(f"check toggled={v}", flush=True))
combo.currentTextChanged.connect(
    lambda t: print(f"combo text={t}", flush=True))
slider.valueChanged.connect(
    lambda v: print(f"slider value={v}", flush=True))
print(f"widgets check={check.isChecked()} combo={combo.currentText()} "
      f"slider={slider.value()} progress={progress.value()}",
      flush=True)

state = {"count": 0, "timer": 0}
def on_click():
    state["count"] += 1
    label.setText(f"count={state['count']}")
    print(f"clicked count={state['count']} entry={entry.text()}", flush=True)
button.clicked.connect(on_click)
quit_button.clicked.connect(app.quit)
entry.returnPressed.connect(
    lambda: print(f"return entry={entry.text()}", flush=True))

def on_timer():
    state["timer"] += 1
    print(f"timer {state['timer']}", flush=True)
    if state["timer"] >= 2:
        timer.stop()
timer = QTimer()
timer.timeout.connect(on_timer)
timer.start(300)
QTimer.singleShot(100, lambda: print("singleShot", flush=True))

win.show()
for name, w in [("label", label), ("canvas", canvas), ("entry", entry),
                ("button", button), ("quit", quit_button),
                ("check", check), ("combo", combo), ("slider", slider)]:
    ax, ay = w._abs_pos()
    print(f"geom {name} {ax} {ay} {w.width()} {w.height()}", flush=True)
print("qt-ready", flush=True)
code = app.exec()
print(f"qt-done code={code} count={state['count']}", flush=True)

# QMessageBox: タイマで OK ボタンを自動クリック
def auto_ok():
    def find(w):
        if isinstance(w, QPushButton) and w.text() == "OK":
            return w
        for child in w._child_widgets:
            found = find(child)
            if found is not None:
                return found
        return None
    for w in list(app._windows.values()):
        button = find(w)
        if button is not None:
            button.click()
            return
    QTimer.singleShot(200, auto_ok)
QTimer.singleShot(500, auto_ok)
result = QMessageBox.information(None, "info", "日本語メッセージ")
print(f"messagebox result={result} ok={QMessageBox.Ok}", flush=True)

# --- モデル/ビュー、メニュー、sizePolicy 制約、QML ---
from PySide6.QtWidgets import (
    QMainWindow, QMenu, QListView, QTableView)
from PySide6.QtGui import QAction, QStandardItem, QStandardItemModel
from PySide6.QtQml import QQmlApplicationEngine

main = QMainWindow()
main.setWindowTitle("qt2-test")
main.resize(420, 460)
file_menu = main.menuBar().addMenu("File")
open_action = QAction("Open", main)
open_action.triggered.connect(
    lambda: print("menu-open", flush=True))
file_menu.addAction(open_action)
recent_menu = QMenu("Recent", main)
deep_action = QAction("Deep", main)
deep_action.triggered.connect(
    lambda: print("menu-deep", flush=True))
recent_menu.addAction(deep_action)
file_menu.addMenu(recent_menu)

central = QWidget()
clayout = QVBoxLayout(central)
model = QStandardItemModel()
for name in ["apple", "banana", "cherry"]:
    model.appendRow(QStandardItem(name))
list_view = QListView()
list_view.setModel(model)
list_view.clicked.connect(
    lambda idx: print(f"list-clicked {idx.row()} {idx.data()}",
                      flush=True))
clayout.addWidget(list_view)
table_model = QStandardItemModel(2, 2)
table_model.setItem(0, 0, QStandardItem("a0"))
table_model.setItem(0, 1, QStandardItem("b0"))
table_model.setItem(1, 0, QStandardItem("a1"))
table_model.setItem(1, 1, QStandardItem("b1"))
table_view = QTableView()
table_view.setModel(table_model)
table_view.clicked.connect(
    lambda idx: print(f"table-clicked {idx.row()} {idx.column()} "
                      f"{idx.data()}", flush=True))
clayout.addWidget(table_view)
# sizePolicy 最小/最大制約: 最大幅 120 のラベルは広がらない
capped = QLabel("capped")
capped.setMaximumWidth(120)
capped.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Fixed)
clayout.addWidget(capped)
main.setCentralWidget(central)
main.show()
print(f"model rows={model.rowCount()} data={model.data(model.index(1, 0))} "
      f"table={table_model.data(table_model.index(1, 1))}", flush=True)
for name, w in [("listview", list_view), ("tableview", table_view),
                ("capped", capped)]:
    ax, ay = w._abs_pos()
    print(f"geom2 {name} {ax} {ay} {w.width()} {w.height()}", flush=True)
print("qt2-ready", flush=True)

# QML: Window + Rectangle + Button（クリックでカウンタ更新）
engine = QQmlApplicationEngine()
ok = engine.loadData(b"""
import QtQuick
import QtQuick.Controls
Window {
    width: 260; height: 160; visible: true; title: "qml-test"
    property int count: 0
    Rectangle { anchors.fill: parent; color: "red" }
    Text { id: label; text: "count=" + count; x: 10; y: 10 }
    Button {
        text: "QmlOK"; x: 10; y: 60; width: 120; height: 36
        onClicked: { count++; console.log("qml-clicked " + count) }
    }
}
""")
print(f"qml ok={ok} roots={len(engine.rootObjects())} "
      f"warnings={engine.warnings()}", flush=True)
QTimer.singleShot(20000, app.quit)
app._exit_code = None  # 1回目の exec 終了状態をリセット
code2 = app.exec()
print(f"qt2-done code={code2}", flush=True)

# --- QScrollArea / QTabWidget ---
from PySide6.QtWidgets import QScrollArea, QTabWidget

win3 = QWidget()
win3.setWindowTitle("qt3-test")
win3.resize(360, 440)
layout3 = QVBoxLayout(win3)
tabs = QTabWidget()
tabs.setTabsClosable(True)
page1 = QWidget()
playout1 = QVBoxLayout(page1)
playout1.addWidget(QLabel("page-one"))
one_button = QPushButton("OneBtn")
one_button.clicked.connect(
    lambda: print("tab-one-btn", flush=True))
playout1.addWidget(one_button)
playout1.addStretch(1)
page2 = QWidget()
playout2 = QVBoxLayout(page2)
playout2.addWidget(QLabel("page-two"))
two_button = QPushButton("TwoBtn")
two_button.clicked.connect(
    lambda: print("tab-two-btn", flush=True))
playout2.addWidget(two_button)
playout2.addStretch(1)
tabs.addTab(page1, "One")
tabs.addTab(page2, "Two")
tabs.currentChanged.connect(
    lambda i: print(f"tab-current {i} {tabs.tabText(i)}", flush=True))
tabs.tabCloseRequested.connect(
    lambda i: print(f"tab-close-req {i} count={tabs.count()}",
                    flush=True))
layout3.addWidget(tabs)

scroll = QScrollArea()
scroll.setWidgetResizable(True)
scroll.setFixedHeight(150)
content = QWidget()
clayout3 = QVBoxLayout(content)
for i in range(20):
    clayout3.addWidget(QLabel(f"row{i}"))
deep_button = QPushButton("DeepBtn")
deep_button.clicked.connect(
    lambda: print("scroll-deep-btn", flush=True))
clayout3.addWidget(deep_button)
scroll.setWidget(content)
scroll.verticalScrollBar().valueChanged.connect(
    lambda v: print(f"scroll-value {v}", flush=True))
layout3.addWidget(scroll)
quit3_button = QPushButton("Quit3")
quit3_button.clicked.connect(app.quit)
layout3.addWidget(quit3_button)
win3.show()
vbar = scroll.verticalScrollBar()
print(f"scroll-info vmax={vbar.maximum()} page={vbar.pageStep()} "
      f"viewport={scroll._viewport_size[0]}x{scroll._viewport_size[1]} "
      f"showv={scroll._show_v} showh={scroll._show_h}", flush=True)
tab2_rect = tabs.tabBar().tabRect(1)
close_rect = tabs.tabBar()._close_rect(tabs.tabBar()._tab_rects()[0])
thumb_pos, thumb_len = vbar._thumb()
for name, w in [("tabs", tabs), ("scroll", scroll), ("vbar", vbar),
                ("onebtn", one_button), ("twobtn", two_button),
                ("deepbtn", deep_button), ("quit3", quit3_button)]:
    ax, ay = w._abs_pos()
    print(f"geom3 {name} {ax} {ay} {w.width()} {w.height()}",
          flush=True)
tabs_ax, tabs_ay = tabs._abs_pos()
print(f"geom3 tab2 {tabs_ax + tab2_rect.x()} {tabs_ay + tab2_rect.y()} "
      f"{tab2_rect.width()} {tab2_rect.height()}", flush=True)
print(f"geom3 close0 {tabs_ax + close_rect[0]} "
      f"{tabs_ay + close_rect[1]} {close_rect[2]} {close_rect[3]}",
      flush=True)
vbar_ax, vbar_ay = vbar._abs_pos()
print(f"geom3 vthumb {vbar_ax} {vbar_ay + thumb_pos} "
      f"{vbar.width()} {thumb_len}", flush=True)
print("qt3-ready", flush=True)
QTimer.singleShot(60000, app.quit)
app._exit_code = None
code3 = app.exec()
print(f"qt3-done code={code3} tab={tabs.currentIndex()} "
      f"scroll={vbar.value()}", flush=True)

# --- QThread（threading 協調実行への接続） ---
from PySide6.QtCore import QObject, QThread, Signal

gui_thread = QThread.currentThread()
print(f"qthread gui={gui_thread is QThread.currentThread()} "
      f"ideal={QThread.idealThreadCount() > 0}", flush=True)

# Direct / Queued 明示接続
class Emitter(QObject):
    sig = Signal(int)
emitter = Emitter()
conn_log = []
emitter.sig.connect(
    lambda v: conn_log.append(f"direct{v}"), Qt.DirectConnection)
emitter.sig.connect(
    lambda v: conn_log.append(f"queued{v}"), Qt.QueuedConnection)
emitter.sig.emit(1)
print(f"conn immediate={conn_log}", flush=True)
app.processEvents()
print(f"conn after-process={conn_log}", flush=True)

# ワーカースレッド計算 → progress/result を queued で GUI 更新
win4 = QWidget()
win4.setWindowTitle("qt4-test")
win4.resize(320, 200)
layout4 = QVBoxLayout(win4)
label4 = QLabel("progress=0")
layout4.addWidget(label4)
quit4_button = QPushButton("Quit4")
quit4_button.clicked.connect(app.quit)
layout4.addWidget(quit4_button)
win4.show()

class CalcThread(QThread):
    progress = Signal(int)
    result = Signal(int)
    def run(self):
        print(f"calc in-worker="
              f"{QThread.currentThread() is self}", flush=True)
        total = 0
        for i in range(1, 11):
            total += i
            self.progress.emit(i * 10)
            QThread.msleep(30)
        self.result.emit(total)

calc = CalcThread()
def on_progress(v):
    label4.setText(f"progress={v}")
    print(f"progress {v} gui="
          f"{QThread.currentThread() is gui_thread}", flush=True)
calc.progress.connect(on_progress)
calc.result.connect(
    lambda v: print(f"calc result={v} label={label4.text()}",
                    flush=True))
calc.finished.connect(
    lambda: print("calc finished", flush=True))
calc.finished.connect(app.quit)
calc.start()
print(f"calc running={calc.isRunning()}", flush=True)
QTimer.singleShot(60000, app.quit)
app._exit_code = None
code4 = app.exec()
print(f"qt4-exec-done code={code4} label={label4.text()} "
      f"calc-finished={calc.isFinished()}", flush=True)

# moveToThread + 既定 run() のイベントループ + QTimer 帰属
class TickWorker(QObject):
    done = Signal(int)
    def start_ticks(self):
        self.count = 0
        self.timer = QTimer()
        self.timer.timeout.connect(self.tick)
        self.timer.start(20)
    def tick(self):
        self.count += 1
        print(f"tick {self.count} in-worker="
              f"{QThread.currentThread() is tick_thread}",
              flush=True)
        if self.count >= 3:
            self.timer.stop()
            self.done.emit(self.count)
            QThread.currentThread().quit()

tick_worker = TickWorker()
tick_thread = QThread()
tick_worker.moveToThread(tick_thread)
tick_thread.started.connect(tick_worker.start_ticks)
tick_worker.done.connect(
    lambda v: print(f"tick done={v} gui="
                    f"{QThread.currentThread() is gui_thread}",
                    flush=True))
tick_thread.start()
print(f"tick wait={tick_thread.wait(30000)}", flush=True)
app.processEvents()

# 複数スレッド + wait timeout + 中断要求
class LoopThread(QThread):
    def run(self):
        while not self.isInterruptionRequested():
            QThread.msleep(10)
        print("loop interrupted", flush=True)

loops = [LoopThread() for _ in range(3)]
for loop in loops:
    loop.start()
QThread.msleep(100)
print(f"loops running={[loop.isRunning() for loop in loops]} "
      f"wait-timeout={loops[0].wait(50)}", flush=True)
for loop in loops:
    loop.requestInterruption()
print(f"loops wait={[loop.wait(30000) for loop in loops]}",
      flush=True)
print("qt4-done", flush=True)
`

test('python PySide6 シム: 表示→ピクセル、クリック、QTimer、QPainter',
  { skip: !hasPyodide && 'pyodide local assets not found', timeout: 600000 },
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
    for (const name of ['_avfs_display.py', 'cv2.py', 'tkinter.py',
      'opencv_imshow.py',
      '_avfs_threading.py', 'threading.py', '_thread.py', 'queue.py',
      'PySide6/__init__.py', 'PySide6/QtCore.py',
      'PySide6/QtGui.py', 'PySide6/QtWidgets.py',
      'PySide6/QtQml.py', 'PySide6/QtQuick.py']) {
      shimSources[name] = readFileSync(new URL(name, shimDir), 'utf8')
    }

    const workerUrl = new URL('../src/workers/python.worker.js', import.meta.url)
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

    try {
      const vfs = new AsyncVFS({ backend: new MemoryBackend() })
      await vfs.init()
      const root = vfs.createSession()
      for (const dir of ['/home', '/home/user', '/tmp', '/mnt',
        '/home/user/PySide6']) {
        await vfs.mkdir(root, dir)
      }
      // PySide6 パッケージを共有 VFS へ置く（worker 配線未実施の代替）
      for (const name of ['__init__.py', 'QtCore.py', 'QtGui.py',
        'QtWidgets.py', 'QtQml.py', 'QtQuick.py']) {
        const text = readFileSync(
          new URL(`PySide6/${name}`, shimDir), 'utf8')
        const handle = await vfs.open(root, `/home/user/PySide6/${name}`,
          { create: true, write: true })
        await vfs.write(root, handle, new TextEncoder().encode(text))
        await vfs.close(root, handle)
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

      await waitFor(() => saw('qt-ready'), 'qt ready')
      await waitFor(
        () => compositor.surfaces.some(
          (s) => s.title === 'qt-test' && s.mapped),
        'qt surface mapped')
      await waitFor(() => saw('singleShot'), 'singleShot timer')
      await waitFor(() => saw('timer 2'), 'QTimer interval')

      // QPainter 描画ピクセル確認（300x260 フレーム）
      const frame = () => compositor.ctx.images
        .filter((i) => i.image.width === 300 && i.image.height === 420)
        .at(-1)?.image
      assert.ok(frame(), 'qt frame drawn')
      const px = (x, y) =>
        [...frame().data.subarray((y * 300 + x) * 4, (y * 300 + x) * 4 + 4)]
      // レイアウト: margins 9、label 高さ約24+spacing6 → canvas は y≈39 から
      // 赤 fillRect(0,0,60,40) の内側、青 drawRect 枠
      let redFound = false
      let blueFound = false
      for (let y = 0; y < 420 && !(redFound && blueFound); y++) {
        for (let x = 0; x < 300; x++) {
          const [r, g, b] = px(x, y)
          if (r === 255 && g === 0 && b === 0) redFound = true
          if (r === 0 && g === 0 && b === 255) blueFound = true
        }
      }
      assert.ok(redFound, 'QPainter fillRect red pixel')
      assert.ok(blueFound, 'QPainter drawRect blue pixel')

      const surface = compositor.surfaces.find((s) => s.title === 'qt-test')
      const geom = {}
      for (const m of stdout.join('').matchAll(
        /geom (\w+) (\d+) (\d+) (\d+) (\d+)/g)) {
        geom[m[1]] = {
          x: +m[2], y: +m[3], w: +m[4], h: +m[5],
          cx: +m[2] + (+m[4] >> 1), cy: +m[3] + (+m[5] >> 1)
        }
      }
      assert.ok(geom.entry && geom.button && geom.quit,
        'geometry printed: ' + stdout.join(''))
      const clickAt = (x, y) => {
        compositor.pointerMotion(surface.x + x, surface.y + y)
        compositor.pointerButton(0x110, true)
        compositor.pointerButton(0x110, false)
      }

      // QLineEdit をクリックして "hi" + Enter
      // entry は canvas(90) の下: y ≈ 39+90+6=135 から高さ28+余白配分
      clickAt(geom.entry.cx, geom.entry.cy)
      for (const code of [35, 23]) { // KEY_H, KEY_I
        compositor.key(code, true)
        compositor.key(code, false)
      }
      compositor.key(28, true) // KEY_ENTER
      compositor.key(28, false)
      await waitFor(() => saw('return entry=hi'), 'line edit return')

      // Increment ボタン（左半分、下部）をクリック
      clickAt(geom.button.cx, geom.button.cy)
      await waitFor(() => saw('clicked count=1 entry=hi'), 'button click')

      // QCheckBox / QComboBox / QSlider をクリック
      assert.ok(saw('widgets check=False combo=alpha slider=3 progress=40'),
        stdout.join(''))
      clickAt(geom.check.x + 9, geom.check.cy)
      await waitFor(() => saw('check toggled=True'), 'checkbox toggle')
      clickAt(geom.combo.cx, geom.combo.cy)
      await waitFor(() => saw('combo text=beta'), 'combobox cycle')
      clickAt(geom.slider.x + geom.slider.w - 10, geom.slider.cy)
      await waitFor(() => saw('slider value='), 'slider move')

      // Quit ボタン（右半分）で exec 終了
      clickAt(geom.quit.cx, geom.quit.cy)
      await waitFor(() => saw('qt-done code=0 count=1'), 'qt done')
      await waitFor(() => saw('messagebox result=1024 ok=1024'),
        'messagebox')

      // qt2: モデル/ビュー、メニュー、sizePolicy、QML
      await waitFor(() => saw('qt2-ready'), 'qt2 ready')
      assert.ok(saw('model rows=3 data=banana table=b1'), stdout.join(''))
      await waitFor(() => saw('qml ok=True roots=1'), 'qml load')
      const geom2 = {}
      for (const m of stdout.join('').matchAll(
        /geom2 (\w+) (\d+) (\d+) (\d+) (\d+)/g)) {
        geom2[m[1]] = { x: +m[2], y: +m[3], w: +m[4], h: +m[5] }
      }
      assert.ok(geom2.listview && geom2.tableview && geom2.capped,
        'geom2 printed: ' + stdout.join(''))
      assert.ok(geom2.capped.w <= 120,
        `sizePolicy max width clamp: ${geom2.capped.w}`)
      const mainSurface = compositor.surfaces
        .find((s) => s.title === 'qt2-test')
      const qmlSurface = compositor.surfaces
        .find((s) => s.title === 'qml-test')
      assert.ok(mainSurface && qmlSurface, 'qt2 + qml surfaces')
      const click2 = (surface, x, y) => {
        compositor.pointerMotion(surface.x + x, surface.y + y)
        compositor.pointerButton(0x110, true)
        compositor.pointerButton(0x110, false)
      }
      // QML ウィンドウが前面で重なるため、クリック前に前面化する
      compositor.raiseSurface(mainSurface)
      // QListView 2行目、QTableView (1,1) セル
      click2(mainSurface, geom2.listview.x + 30, geom2.listview.y + 36)
      await waitFor(() => saw('list-clicked 1 banana'), 'list click')
      click2(mainSurface, geom2.tableview.x + geom2.tableview.w / 2 + 20,
        geom2.tableview.y + 24 + 36)
      await waitFor(() => saw('table-clicked 1 1 b1'), 'table click')
      // メニュー File > Open
      click2(mainSurface, 20, 12)
      await new Promise((resolve) => setTimeout(resolve, 300))
      click2(mainSurface, 40, 40)
      await waitFor(() => saw('menu-open'), 'menu open')
      // QML ボタン
      compositor.raiseSurface(qmlSurface)
      click2(qmlSurface, 70, 78)
      await waitFor(() => saw('qml-clicked 1'), 'qml button')
      // メニュー File > Recent > Deep（サブメニュー）
      compositor.raiseSurface(mainSurface)
      click2(mainSurface, 20, 12)
      await new Promise((resolve) => setTimeout(resolve, 300))
      compositor.pointerMotion(mainSurface.x + 40, mainSurface.y + 64)
      await new Promise((resolve) => setTimeout(resolve, 300))
      click2(mainSurface, 220, 64)
      await waitFor(() => saw('menu-deep'), 'menu deep')
      await waitFor(() => saw('qt2-done'), 'qt2 done')

      // qt3: QTabWidget / QScrollArea
      await waitFor(() => saw('qt3-ready'), 'qt3 ready')
      const scrollInfo = stdout.join('').match(
        /scroll-info vmax=(\d+) page=(\d+) viewport=(\d+)x(\d+) showv=(\w+) showh=(\w+)/)
      assert.ok(scrollInfo, 'scroll-info printed: ' + stdout.join(''))
      const vmax = +scrollInfo[1]
      assert.ok(vmax > 0, `scroll vmax ${vmax}`)
      assert.equal(+scrollInfo[2], +scrollInfo[4],
        'pageStep equals viewport height')
      assert.equal(scrollInfo[5], 'True', 'vertical bar shown')
      assert.equal(scrollInfo[6], 'False', 'horizontal bar hidden')
      const geom3 = {}
      for (const m of stdout.join('').matchAll(
        /geom3 (\w+) (-?\d+) (-?\d+) (\d+) (\d+)/g)) {
        geom3[m[1]] = {
          x: +m[2], y: +m[3], w: +m[4], h: +m[5],
          cx: +m[2] + (+m[4] >> 1), cy: +m[3] + (+m[5] >> 1)
        }
      }
      assert.ok(geom3.tabs && geom3.scroll && geom3.vbar &&
        geom3.tab2 && geom3.close0 && geom3.vthumb &&
        geom3.deepbtn && geom3.quit3,
        'geom3 printed: ' + stdout.join(''))
      const win3Surface = compositor.surfaces
        .find((s) => s.title === 'qt3-test')
      assert.ok(win3Surface, 'qt3 surface')
      compositor.raiseSurface(win3Surface)
      const click3 = (x, y) => click2(win3Surface, x, y)
      // 表示中ページ（One）のボタン
      click3(geom3.onebtn.cx, geom3.onebtn.cy)
      await waitFor(() => saw('tab-one-btn'), 'tab one button')
      // タブ Two へ切り替え、非表示ページのボタンは届かず Two 側が反応
      click3(geom3.tab2.cx, geom3.tab2.cy)
      await waitFor(() => saw('tab-current 1 Two'), 'tab switch')
      click3(geom3.twobtn.cx, geom3.twobtn.cy)
      await waitFor(() => saw('tab-two-btn'), 'tab two button')
      // 閉じるボタンは要求のみでタブは消えない
      click3(geom3.close0.cx, geom3.close0.cy)
      await waitFor(() => saw('tab-close-req 0 count=2'),
        'tab close request')
      // ホイールでスクロール（delta 100 → 3 ノッチ × singleStep 20）
      compositor.pointerMotion(
        win3Surface.x + geom3.scroll.cx,
        win3Surface.y + geom3.scroll.cy)
      compositor.pointerAxis(0, 100)
      await waitFor(() => saw('scroll-value 60'), 'wheel scroll')
      // つまみドラッグでさらにスクロール
      compositor.pointerMotion(
        win3Surface.x + geom3.vthumb.cx,
        win3Surface.y + geom3.vthumb.cy)
      compositor.pointerButton(0x110, true)
      compositor.pointerMotion(
        win3Surface.x + geom3.vthumb.cx,
        win3Surface.y + geom3.vthumb.cy + 40)
      compositor.pointerButton(0x110, false)
      await waitFor(() => {
        const values = [...stdout.join('').matchAll(
          /scroll-value (\d+)/g)].map((m) => +m[1])
        return values.some((v) => v > 60)
      }, 'thumb drag scroll')
      // 最下部までホイールして深部ボタンをクリック
      compositor.pointerMotion(
        win3Surface.x + geom3.scroll.cx,
        win3Surface.y + geom3.scroll.cy)
      for (let i = 0; i < 12; i++) compositor.pointerAxis(0, 100)
      await waitFor(() => saw(`scroll-value ${vmax}`),
        'scroll to bottom')
      click3(geom3.deepbtn.x + 20, geom3.deepbtn.y - vmax + 10)
      await waitFor(() => saw('scroll-deep-btn'), 'deep button')
      // ピクセル確認: スクロールバーつまみ色が vbar 領域にある
      const frame3 = compositor.ctx.images
        .filter((i) => i.image.width === 360 && i.image.height === 440)
        .at(-1)?.image
      assert.ok(frame3, 'qt3 frame drawn')
      let thumbFound = false
      for (let y = geom3.vbar.y; y < geom3.vbar.y + geom3.vbar.h &&
          !thumbFound; y++) {
        for (let x = geom3.vbar.x; x < geom3.vbar.x + geom3.vbar.w;
            x++) {
          const i = (y * 360 + x) * 4
          if (frame3.data[i] === 190 && frame3.data[i + 1] === 190 &&
              frame3.data[i + 2] === 190) thumbFound = true
        }
      }
      assert.ok(thumbFound, 'scrollbar thumb pixel')
      click3(geom3.quit3.cx, geom3.quit3.cy)
      await waitFor(() => saw('qt3-done code=0 tab=1'),
        'qt3 done')

      // qt4: QThread（queued 配送で GUI 更新、moveToThread、
      // QTimer 帰属、複数スレッド、中断要求）
      await waitFor(() => saw('qt4-done'), 'qt4 done')
      assert.ok(saw('qthread gui=True ideal=True'), stdout.join(''))
      assert.ok(saw("conn immediate=['direct1']"), stdout.join(''))
      assert.ok(
        saw("conn after-process=['direct1', 'queued1']"),
        stdout.join(''))
      assert.ok(saw('calc in-worker=True'), stdout.join(''))
      assert.ok(saw('calc running=True'), stdout.join(''))
      for (const v of [10, 50, 100]) {
        assert.ok(saw(`progress ${v} gui=True`), stdout.join(''))
      }
      assert.ok(saw('calc result=55 label=progress=100'),
        stdout.join(''))
      assert.ok(saw('calc finished'), stdout.join(''))
      assert.ok(
        saw('qt4-exec-done code=0 label=progress=100 ' +
          'calc-finished=True'),
        stdout.join(''))
      assert.ok(saw('tick 3 in-worker=True'), stdout.join(''))
      assert.ok(saw('tick wait=True'), stdout.join(''))
      assert.ok(saw('tick done=3 gui=True'), stdout.join(''))
      assert.ok(
        saw('loops running=[True, True, True] wait-timeout=False'),
        stdout.join(''))
      assert.ok(saw('loops wait=[True, True, True]'),
        stdout.join(''))
      await waitFor(() => exitMsg != null, 'exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
    } finally {
      await worker.terminate()
    }
  })
