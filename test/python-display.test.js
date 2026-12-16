// Python cv2.imshow / tkinter シムの実 Pyodide 検証。
// Node worker_threads 上で実 python.worker.js を動かし、メインスレッドの
// コンポジタ（canvas スタブ）へ SAB リングで接続する。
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
import cv2
import tkinter as tk

# --- cv2.imshow: BGR bytes + shape ---
w, h = 8, 4
raw = bytearray()
for y in range(h):
    for x in range(w):
        raw += bytes((255, 0, 0)) if x < w // 2 else bytes((0, 0, 255))
cv2.imshow("img", bytes(raw), shape=(h, w, 3))
print("imshow-done", flush=True)
key = cv2.waitKey(10000)
print(f"waitKey={key}", flush=True)
cv2.destroyAllWindows()

# --- cv2 waitKey タイムアウト ---
cv2.imshow("img2", bytes([128] * 16), shape=(4, 4))
print(f"waitKey-timeout={cv2.waitKey(200)}", flush=True)
cv2.destroyAllWindows()

# --- tkinter: Canvas + Button ---
root = tk.Tk()
root.title("tk-test")
root.geometry("300x200")
canvas = tk.Canvas(root, width=300, height=140, bg="white")
canvas.pack(fill="both", expand=True)
canvas.create_rectangle(10, 10, 60, 60, fill="red", outline="black")
canvas.create_oval(80, 10, 130, 60, fill="blue")
canvas.create_line(10, 80, 130, 80, fill="green", width=3)
canvas.create_text(70, 110, text="HELLO", fill="black")
clicked = []
def on_click():
    clicked.append(1)
    print("button-clicked", flush=True)
    root.destroy()
button = tk.Button(root, text="OK", command=on_click)
button.pack(fill="x")
entry = tk.Entry(root)
entry.pack(fill="x")
entry.insert(0, "abc")
print(f"entry={entry.get()}", flush=True)
root.after(8000, root.destroy)
print("tk-ready", flush=True)
root.mainloop()
print(f"tk-done clicked={len(clicked)}", flush=True)

# --- cv2 トラックバー ---
cv2.namedWindow("tb", cv2.WINDOW_NORMAL)
tb_values = []
cv2.createTrackbar("level", "tb", 10, 100,
                   lambda v: tb_values.append(v))
img = bytes([0, 0, 255] * 200 * 100)
cv2.imshow("tb", img, shape=(100, 200, 3))
print(f"tb-ready pos={cv2.getTrackbarPos('level', 'tb')}", flush=True)
key = cv2.waitKey(15000)
print(f"tb-done key={key} pos={cv2.getTrackbarPos('level', 'tb')} "
      f"values={tb_values}", flush=True)
cv2.destroyAllWindows()

# --- tk 日本語 / ttk / メニュー / PhotoImage ---
from tkinter import ttk
root2 = tk.Tk()
root2.title("tk2-test")
root2.geometry("320x240")
menubar = tk.Menu(root2)
file_menu = tk.Menu(menubar)
def on_quit():
    print("menu-quit", flush=True)
    root2.destroy()
file_menu.add_command(label="Quit", command=on_quit)
file_menu.add_separator()
file_menu.add_command(label="Noop", command=lambda: None)
menubar.add_cascade(label="File", menu=file_menu)
root2.config(menu=menubar)
jp = tk.Label(root2, text="日本語テスト")
jp.pack()
ttk_entry = ttk.Entry(root2)
ttk_entry.insert(0, "ttk")
ttk_entry.pack(fill="x")
photo = tk.PhotoImage(
    data="iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAE0lEQVR4nGP4z8DAAMb/ISQcAQCNjAz0cmFHxwAAAABJRU5ErkJggg==")
print(f"photo {photo.width()}x{photo.height()}", flush=True)
canvas2 = tk.Canvas(root2, width=320, height=80, bg="white")
canvas2.pack()
canvas2.create_image(10, 10, image=photo.zoom(10), anchor="nw")
canvas2.create_text(160, 50, text="漢字かな", fill="black")
ttk_button = ttk.Button(root2, text="ttk-button",
                        command=lambda: print("ttk-clicked", flush=True))
ttk_button.pack(fill="x")
print(f"tk2-ready ttk={ttk_entry.get()}", flush=True)
root2.after(15000, root2.destroy)
root2.mainloop()
print("tk2-done", flush=True)

# --- tk スクロールバー / 多段メニュー / Toplevel / 常用漢字グリフ ---
print(f"jp-glyphs {len(tk._JP_CHARS)}", flush=True)
root3 = tk.Tk()
root3.title("tk3-test")
root3.geometry("380x320")
menubar3 = tk.Menu(root3)
file3 = tk.Menu(menubar3)
recent3 = tk.Menu(file3)
deep3 = tk.Menu(recent3)
def on_deep():
    print("deep-run", flush=True)
    root3.destroy()
deep3.add_command(label="Run", command=on_deep)
recent3.add_cascade(label="Deep", menu=deep3)
file3.add_cascade(label="Recent", menu=recent3)
file3.add_command(label="Noop", command=lambda: None)
menubar3.add_cascade(label="File", menu=file3)
root3.config(menu=menubar3)
jp3 = tk.Label(root3, text="鬱漢字テスト")
jp3.pack()
frame3 = tk.Frame(root3)
frame3.pack(fill="x")
canvas3 = tk.Canvas(frame3, width=240, height=130, bg="white",
                    scrollregion=(0, 0, 480, 480))
canvas3.create_rectangle(10, 10, 60, 60, fill="red")
canvas3.create_rectangle(300, 300, 360, 360, fill="blue")
vsb3 = tk.Scrollbar(frame3, orient="vertical", command=canvas3.yview)
canvas3.configure(yscrollcommand=vsb3.set)
canvas3.pack(side="left", fill="both", expand=True)
vsb3.pack(side="right", fill="y")
canvas3.bind("<Button-1>", lambda e: print(
    f"canvas3-yview {canvas3.yview()[0]:.3f} sb={vsb3.get()[0]:.3f}",
    flush=True))
list3 = tk.Listbox(root3, height=70)
for i in range(30):
    list3.insert("end", f"item{i}")
list3.pack(fill="x")
list3.yview_moveto(0.5)
list3.bind("<<ListboxSelect>>", lambda e: print(
    f"list3-select {list3.curselection()} {list3.get(list3.curselection()[0])}",
    flush=True))
text3 = tk.Text(root3, height=50)
text3.insert("1.0", "\\n".join(f"line{i}" for i in range(20)))
text3.pack(fill="x")
text3.yview_moveto(0.5)
print(f"text3-yview {text3.yview()[0]:.3f} list3-yview "
      f"{list3.yview()[0]:.3f}", flush=True)
sub3 = tk.Toplevel(root3)
sub3.title("tk3-sub")
sub3.geometry("200x100")
tk.Button(sub3, text="SubOK",
          command=lambda: print("sub-clicked", flush=True)).pack(fill="x")
root3.update_idletasks()
for name3, w3 in [("canvas3", canvas3), ("vsb3", vsb3),
                  ("list3", list3)]:
    print(f"geom3 {name3} {w3.x} {w3.y} {w3.width} {w3.height}",
          flush=True)
print("tk3-ready", flush=True)
root3.after(20000, root3.destroy)
root3.mainloop()
print("tk3-done", flush=True)
`

test('python cv2/tkinter シム: imshow→ピクセル、waitKey、tk 描画とクリック',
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
    for (const name of ['_avfs_threading.py', 'threading.py',
      '_thread.py', 'queue.py', '_avfs_display.py', 'cv2.py', 'tkinter.py',
      'opencv_imshow.py',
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
      // worker_threads はリスナ登録前のメッセージを保持する
      // 実 VFS デーモン（python.worker は /home /tmp /mnt をマウントする）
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

      // imshow の描画を確認してから 'q' キーを送る
      await waitFor(() => saw('imshow-done'), 'imshow')
      await waitFor(
        () => compositor.surfaces.some((s) => s.title === 'img' && s.mapped),
        'img surface mapped')
      const imgSurface = compositor.surfaces.find((s) => s.title === 'img')
      // 左半分 BGR(255,0,0)=青、右半分 BGR(0,0,255)=赤
      const img = compositor.ctx.images
        .filter((i) => i.image.width === 8).at(-1).image
      assert.deepEqual([...img.data.subarray(0, 4)], [0, 0, 255, 255])
      assert.deepEqual([...img.data.subarray(4 * 4, 4 * 4 + 4)],
        [255, 0, 0, 255])

      compositor.pointerMotion(imgSurface.x + 1, imgSurface.y + 1)
      compositor.key(16, true) // KEY_Q
      compositor.key(16, false)
      await waitFor(() => saw('waitKey=113'), 'waitKey q')
      await waitFor(() => saw('waitKey-timeout=-1'), 'waitKey timeout')

      // tkinter ウィンドウの描画を確認してボタンをクリック
      await waitFor(() => saw('tk-ready'), 'tk ready')
      await waitFor(
        () => compositor.surfaces.some(
          (s) => s.title === 'tk-test' && s.mapped),
        'tk surface mapped')
      // Canvas の赤矩形ピクセル（surface 内 20,20 付近）
      const tkImage = compositor.ctx.images
        .filter((i) => i.image.width === 300 && i.image.height === 200)
        .at(-1)?.image
      assert.ok(tkImage, 'tk frame drawn')
      const px = (x, y) =>
        [...tkImage.data.subarray((y * 300 + x) * 4, (y * 300 + x) * 4 + 4)]
      assert.deepEqual(px(20, 20), [255, 0, 0, 255]) // 赤矩形
      assert.deepEqual(px(105, 35), [0, 0, 255, 255]) // 青楕円

      const tkSurface = compositor.surfaces
        .find((s) => s.title === 'tk-test')
      // Button は Canvas(140) の下、pack(fill=x)。中心付近をクリック
      compositor.pointerMotion(tkSurface.x + 150, tkSurface.y + 152)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)

      await waitFor(() => saw('button-clicked'), 'button click')

      // cv2 トラックバー: 画像100pxの下のバー右寄りをクリック
      await waitFor(() => saw('tb-ready pos=10'), 'trackbar ready')
      const tbSurface = compositor.surfaces.find((s) => s.title === 'tb')
      assert.ok(tbSurface, 'trackbar surface')
      compositor.pointerMotion(tbSurface.x + 180, tbSurface.y + 114)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)
      compositor.key(16, true) // KEY_Q
      compositor.key(16, false)
      await waitFor(() => saw('tb-done'), 'trackbar done')
      const tbMatch = stdout.join('').match(/tb-done key=113 pos=(\d+)/)
      assert.ok(tbMatch && +tbMatch[1] > 50,
        'trackbar pos moved: ' + stdout.join(''))

      // tk2: 日本語/ttk/PhotoImage 描画とメニュー操作
      await waitFor(() => saw('tk2-ready ttk=ttk'), 'tk2 ready')
      assert.ok(saw('photo 4x2'), stdout.join(''))
      await waitFor(
        () => compositor.ctx.images.some(
          (i) => i.image.width === 320 && i.image.height === 240),
        'tk2 frame')
      const tk2Image = compositor.ctx.images
        .filter((i) => i.image.width === 320 && i.image.height === 240)
        .at(-1)?.image
      assert.ok(tk2Image, 'tk2 frame drawn')
      const px2 = (x, y) =>
        [...tk2Image.data.subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 4)]
      // 日本語ラベル領域（menubar22 + label）に黒ピクセルがある
      let jpDark = 0
      for (let y = 22; y < 48; y++) {
        for (let x = 80; x < 240; x++) {
          if (px2(x, y)[0] < 80) jpDark++
        }
      }
      assert.ok(jpDark > 50, `japanese glyph pixels: ${jpDark}`)
      const tk2Surface = compositor.surfaces
        .find((s) => s.title === 'tk2-test')
      // メニューバー File を開いて Quit をクリック
      compositor.pointerMotion(tk2Surface.x + 20, tk2Surface.y + 11)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)
      await new Promise((resolve) => setTimeout(resolve, 300))
      compositor.pointerMotion(tk2Surface.x + 30, tk2Surface.y + 33)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)
      await waitFor(() => saw('menu-quit'), 'menu quit')

      // tk3: グリフ数、Toplevel、スクロールバー、Listbox、多段メニュー
      await waitFor(() => saw('tk3-ready'), 'tk3 ready')
      assert.ok(saw('jp-glyphs 2335'), stdout.join(''))
      assert.ok(saw('text3-yview 0.500'), stdout.join(''))
      const geom3 = {}
      for (const m of stdout.join('').matchAll(
        /geom3 (\w+) (\d+) (\d+) (\d+) (\d+)/g)) {
        geom3[m[1]] = { x: +m[2], y: +m[3], w: +m[4], h: +m[5] }
      }
      assert.ok(geom3.canvas3 && geom3.vsb3 && geom3.list3,
        'geom3 printed: ' + stdout.join(''))
      const tk3Surface = compositor.surfaces
        .find((s) => s.title === 'tk3-test')
      const subSurface = compositor.surfaces
        .find((s) => s.title === 'tk3-sub')
      assert.ok(tk3Surface && subSurface, 'tk3 + toplevel surfaces')
      const click3 = (surface, x, y) => {
        compositor.pointerMotion(surface.x + x, surface.y + y)
        compositor.pointerButton(0x110, true)
        compositor.pointerButton(0x110, false)
      }
      // Toplevel のボタン
      click3(subSurface, 100, 14)
      await waitFor(() => saw('sub-clicked'), 'toplevel button')
      // スクロールバー下側の溝をクリックしてページ送り
      click3(tk3Surface, geom3.vsb3.x + geom3.vsb3.w / 2,
        geom3.vsb3.y + geom3.vsb3.h - 24)
      await new Promise((resolve) => setTimeout(resolve, 300))
      // Canvas をクリックして yview を報告させる
      click3(tk3Surface, geom3.canvas3.x + 20, geom3.canvas3.y + 20)
      await waitFor(() => saw('canvas3-yview'), 'canvas scroll')
      const yv = stdout.join('').match(/canvas3-yview ([0-9.]+)/)
      assert.ok(yv && +yv[1] > 0.1, 'canvas scrolled: ' + stdout.join(''))
      // Listbox の表示行をクリックして選択
      click3(tk3Surface, geom3.list3.x + 30, geom3.list3.y + 10)
      await waitFor(() => saw('list3-select'), 'listbox select')
      // 多段メニュー File > Recent > Deep > Run
      click3(tk3Surface, 20, 11)
      await new Promise((resolve) => setTimeout(resolve, 300))
      click3(tk3Surface, 30, 33)
      await new Promise((resolve) => setTimeout(resolve, 300))
      click3(tk3Surface, 130, 33)
      await new Promise((resolve) => setTimeout(resolve, 300))
      click3(tk3Surface, 220, 33)
      await waitFor(() => saw('deep-run'), 'deep menu run')
      await waitFor(() => saw('tk3-done'), 'tk3 done')
      await waitFor(() => exitMsg != null, 'exit')
      assert.equal(exitMsg.code, 0, stdout.join(''))
      assert.ok(saw('entry=abc'), stdout.join(''))
      assert.ok(saw('tk-done clicked=1'), stdout.join(''))
    } finally {
      await worker.terminate()
    }
  })
