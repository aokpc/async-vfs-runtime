// threading シム（Pyodide JSPI stack switching による協調実行）の
// 実 Pyodide 検証。Node worker_threads 上で実 python.worker.js を動かす。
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

const THREADING_CODE = `
import threading
import time

print("main", threading.current_thread().name,
      threading.main_thread() is threading.current_thread(), flush=True)

# --- 2 スレッドの交互進行（sleep で切り替わる） ---
order = []
def worker(name):
    for i in range(3):
        order.append(f"{name}{i}")
        time.sleep(0.01)
    order.append(f"{name}done")
ta = threading.Thread(target=worker, args=("A",), name="worker-a")
tb = threading.Thread(target=worker, args=("B",), name="worker-b")
ta.start(); tb.start()
print("active", threading.active_count(),
      sorted(t.name for t in threading.enumerate()), flush=True)
ta.join(); tb.join()
print("order", " ".join(order), flush=True)
print("alive-after-join", ta.is_alive(), tb.is_alive(),
      threading.active_count(), flush=True)

# --- Lock 競合と timeout ---
lock = threading.Lock()
counter = [0]
def bump():
    for _ in range(50):
        with lock:
            counter[0] += 1
        time.sleep(0)
threads = [threading.Thread(target=bump) for _ in range(4)]
for t in threads: t.start()
for t in threads: t.join()
print("counter", counter[0], flush=True)
lock.acquire()
print("lock-timeout", lock.acquire(timeout=0.05), lock.locked(),
      flush=True)
lock.release()
print("lock-after-release", lock.acquire(blocking=False), flush=True)
lock.release()

# --- RLock 再入 / Event / Condition / Semaphore / Barrier ---
rlock = threading.RLock()
with rlock:
    with rlock:
        print("rlock-reentrant", rlock._is_owned(), flush=True)
event = threading.Event()
def setter():
    time.sleep(0.02)
    event.set()
threading.Thread(target=setter, daemon=True).start()
print("event-wait", event.wait(30), event.is_set(), flush=True)
print("event-timeout", threading.Event().wait(0.03), flush=True)

cond = threading.Condition()
items = []
def producer():
    for i in range(3):
        with cond:
            items.append(i)
            cond.notify()
        time.sleep(0.01)
def consumer():
    got = []
    while len(got) < 3:
        with cond:
            cond.wait_for(lambda: len(items) > 0)
            got.append(items.pop(0))
    print("cond-got", got, flush=True)
tc = threading.Thread(target=consumer)
tp = threading.Thread(target=producer)
tc.start(); tp.start(); tc.join(); tp.join()

sem = threading.Semaphore(2)
print("sem", sem.acquire(blocking=False), sem.acquire(blocking=False),
      sem.acquire(timeout=0.03), flush=True)
sem.release(); sem.release()
try:
    threading.BoundedSemaphore(1).release()
except ValueError:
    print("bounded-sem-value-error", flush=True)

barrier = threading.Barrier(3)
seen = []
def at_barrier():
    idx = barrier.wait(30)
    seen.append(idx)
bts = [threading.Thread(target=at_barrier) for _ in range(2)]
for t in bts: t.start()
print("barrier-main-idx", barrier.wait(30), flush=True)
for t in bts: t.join()
print("barrier-seen", sorted(seen), flush=True)

# --- local / subclass / Timer / 例外 ---
tls = threading.local()
tls.value = "main"
def tls_worker():
    tls.value = "sub"
    time.sleep(0.01)
    print("tls-sub", tls.value, flush=True)
tt = threading.Thread(target=tls_worker)
tt.start(); tt.join()
print("tls-main", tls.value, flush=True)

class MyThread(threading.Thread):
    def run(self):
        print("subclass-run", self.name, flush=True)
mt = MyThread(name="my-thread")
mt.start(); mt.join()

timer_fired = []
timer = threading.Timer(0.02, lambda: timer_fired.append(1))
timer.start(); timer.join()
print("timer", timer_fired, flush=True)

errors = []
threading.excepthook = lambda args: errors.append(
    (args.thread.name, str(args.exc_value)))
def boom():
    raise ValueError("kaboom")
bt = threading.Thread(target=boom, name="boom-thread")
bt.start(); bt.join()
print("excepthook", errors, flush=True)

# --- queue.Queue 連携（stdlib queue はシム threading を使う） ---
import queue
q = queue.Queue()
def q_producer():
    for i in range(3):
        q.put(i)
        time.sleep(0.01)
    q.put(None)
threading.Thread(target=q_producer, daemon=True).start()
got = []
while True:
    item = q.get(timeout=30)
    if item is None:
        break
    got.append(item)
print("queue-got", got, flush=True)

# --- _thread / logging / ThreadPoolExecutor 互換 ---
import _thread
low_done = []
_thread.start_new_thread(lambda: low_done.append(1), ())
time.sleep(0.05)
print("low-level-thread", low_done, flush=True)
import logging
logging.basicConfig(level=logging.INFO)
logging.getLogger("t").info("log-line")
print("logging-ok", flush=True)
from concurrent.futures.thread import ThreadPoolExecutor
with ThreadPoolExecutor(max_workers=2) as pool:
    futs = [pool.submit(lambda x: (time.sleep(0.01), x * x)[1], i)
            for i in range(4)]
    print("executor", [f.result(timeout=30) for f in futs], flush=True)

# --- join timeout / 非 daemon は main 終了後も待たれる ---
slow_done = []
def slow():
    time.sleep(0.05)
    slow_done.append(1)
    print("slow-done", flush=True)
st = threading.Thread(target=slow)
st.start()
st.join(timeout=0.01)
print("join-timeout-alive", st.is_alive(), slow_done, flush=True)
# join せずに main を終える: worker が非 daemon 完了を待つはず
print("main-end", flush=True)
`

const SECOND_RUN_CODE = `
import threading
# 前 run の daemon / 状態が漏れていないこと
print("second-active", threading.active_count(),
      threading.current_thread().name, flush=True)
done = []
t = threading.Thread(target=lambda: done.append(1))
t.start(); t.join()
print("second-thread", done, flush=True)
# daemon スレッドを残して終了（次が無くても exit が返ること）
import time
threading.Thread(target=lambda: time.sleep(30), daemon=True).start()
print("second-end", flush=True)
`

const GUI_CODE = `
import threading
import time
import tkinter as tk

ticks = [0]
stop = threading.Event()
def ticker():
    while not stop.is_set():
        ticks[0] += 1
        time.sleep(0.005)
threading.Thread(target=ticker, daemon=True).start()

root = tk.Tk()
root.title("thread-gui")
root.geometry("200x100")
tk.Label(root, text="gui").pack()
root.after(2000, root.destroy)
root.mainloop()
stop.set()
print("gui-ticks", ticks[0] >= 2, ticks[0], flush=True)
print("gui-done", flush=True)
`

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

async function makeHarness() {
  const shimDir = new URL('../src/display/python-shim/', import.meta.url)
  const shimSources = {}
  for (const name of ['_avfs_threading.py', 'threading.py', '_thread.py', 'queue.py',
    '_avfs_display.py', 'cv2.py', 'tkinter.py', 'opencv_imshow.py',
    'PySide6/__init__.py', 'PySide6/QtCore.py', 'PySide6/QtGui.py',
    'PySide6/QtWidgets.py', 'PySide6/QtQml.py', 'PySide6/QtQuick.py']) {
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

  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
    await vfs.mkdir(root, dir)
  }
  const daemon = new VfsDaemon(vfs)

  const stdout = []
  const waiters = []
  let exitMsg = null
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
        throw new Error(`timeout waiting for ${what}\n` + stdout.join(''))
      }
      await new Promise((resolve) => {
        waiters.push(resolve)
        setTimeout(resolve, 100)
      })
    }
  }

  async function run(code, display = null) {
    exitMsg = null
    const sab = createSyncChannel()
    daemon.attachSyncChannel(sab)
    const fsChannel = new MessageChannel()
    daemon.attachPort(fsChannel.port2)
    worker.postMessage({
      type: 'init',
      code,
      cwd: '/',
      sab,
      fsPort: fsChannel.port1,
      stdinSab: null,
      ...(display != null ? { display } : {}),
      options: {
        pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
        pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
        shimSources
      }
    }, [fsChannel.port1])
    await waitFor(() => exitMsg != null, 'exit')
    return exitMsg
  }

  return { worker, stdout, run, saw: (t) => stdout.join('').includes(t) }
}

test('threading シム: 協調スレッド・同期プリミティブ・queue・warm 再利用',
  { skip: !hasPyodide && 'pyodide local assets not found', timeout: 600000 },
  async () => {
    const h = await makeHarness()
    try {
      const exit = await h.run(THREADING_CODE)
      assert.equal(exit.code, 0, h.stdout.join(''))
      const out = h.stdout.join('')
      assert.match(out, /main MainThread True/)
      // 交互進行: A0 B0 A1 B1 ... の順（sleep で切り替わる）
      assert.match(out, /order A0 B0 A1 B1 A2 B2 Adone Bdone/)
      assert.match(out, /active 3 \['MainThread', 'worker-a', 'worker-b'\]/)
      assert.match(out, /alive-after-join False False 1/)
      assert.match(out, /counter 200/)
      assert.match(out, /lock-timeout False True/)
      assert.match(out, /lock-after-release True/)
      assert.match(out, /rlock-reentrant True/)
      assert.match(out, /event-wait True True/)
      assert.match(out, /event-timeout False/)
      assert.match(out, /cond-got \[0, 1, 2\]/)
      assert.match(out, /sem True True False/)
      assert.match(out, /bounded-sem-value-error/)
      // 到着順は不定（main が先着し得る）。index 集合が 0,1,2 であること
      const barrierIdx = [...out.matchAll(/barrier-(?:main-idx|seen) (\d+|\[\d+, \d+\])/g)]
        .flatMap((m) => m[1].match(/\d+/g).map(Number))
      assert.deepEqual(barrierIdx.sort(), [0, 1, 2], out)
      assert.match(out, /tls-sub sub/)
      assert.match(out, /tls-main main/)
      assert.match(out, /subclass-run my-thread/)
      assert.match(out, /timer \[1\]/)
      assert.match(out, /excepthook \[\('boom-thread', 'kaboom'\)\]/)
      assert.match(out, /queue-got \[0, 1, 2\]/)
      assert.match(out, /low-level-thread \[1\]/)
      assert.match(out, /logging-ok/)
      assert.match(out, /executor \[0, 1, 4, 9\]/)
      assert.match(out, /join-timeout-alive True \[\]/)
      // 非 daemon slow の完了を待ってから exit（main-end の後）
      assert.ok(out.indexOf('main-end') < out.indexOf('slow-done'), out)

      // warm 再利用: 状態が漏れず、daemon を残しても exit が返る
      const exit2 = await h.run(SECOND_RUN_CODE)
      assert.equal(exit2.code, 0, h.stdout.join(''))
      assert.match(h.stdout.join(''), /second-active 1 MainThread/)
      assert.match(h.stdout.join(''), /second-thread \[1\]/)
      assert.match(h.stdout.join(''), /second-end/)
    } finally {
      await h.worker.terminate()
    }
  })

test('threading シム: tk mainloop 中もスレッドが進む',
  { skip: !hasPyodide && 'pyodide local assets not found', timeout: 600000 },
  async () => {
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const poolSab = new SharedArrayBuffer(16 * 1024 * 1024)
    const channel = createSabChannel({
      buffers: [{ handle: 1, sab: poolSab }]
    })
    attachSabChannel(compositor, channel)
    const h = await makeHarness()
    try {
      const exit = await h.run(GUI_CODE, {
        c2s: channel.c2s, s2c: channel.s2c, poolSab, poolHandle: 1
      })
      assert.equal(exit.code, 0, h.stdout.join(''))
      assert.match(h.stdout.join(''), /gui-ticks True \d+/)
      assert.match(h.stdout.join(''), /gui-done/)
    } finally {
      await h.worker.terminate()
    }
  })
