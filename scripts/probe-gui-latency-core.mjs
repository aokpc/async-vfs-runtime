// GUI 応答速度計測 probe（担当: コンポジタ単体 / JS 参照クライアント /
// C/WASI / ELF-blink）。既存実装は変更せず、公開 API と canvas スタブの
// putImageData 時刻・compositor.onRender 時刻で測る。
//
// 使い方:
//   TMPDIR=$PWD/.scratch/gui-latency-core node scripts/probe-gui-latency-core.mjs core
//   TMPDIR=$PWD/.scratch/gui-latency-core node scripts/probe-gui-latency-core.mjs cwasi
//   TMPDIR=$PWD/.scratch/gui-latency-core node scripts/probe-gui-latency-core.mjs elf
//   （引数なし = core + cwasi + elf）
//
// 条件: canvas スタブ（createImageData は実確保、putImageData は記録のみ。
// 実 canvas の GPU/ラスタライズ費用は含まない）。VM 共有 CPU・競合下の値。
// 各条件 warmup 後 N 回、中央値と min-max（と p95）を出す。

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Compositor } from '../src/display/compositor.js'
import { WaylandClient, loopbackEndpoint } from '../src/display/client.js'
import {
  createSabChannel, attachSabChannel, sabClientEndpoint,
  createDisplayArena, attachMessagePort, messagePortClientEndpoint
} from '../src/display/transport.js'

const root = new URL('..', import.meta.url).pathname
const scratch = join(root, '.scratch/gui-latency-core')
mkdirSync(scratch, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => performance.now()

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  const median = n % 2 ? sorted[(n - 1) / 2]
    : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
  return {
    n, median, min: sorted[0], max: sorted[n - 1],
    p95: sorted[Math.min(n - 1, Math.floor(n * 0.95))]
  }
}

function report(label, values, unit = 'ms') {
  const s = stats(values)
  const f = (v) => unit === 'ms' ? v.toFixed(3) : (v * 1000).toFixed(1)
  console.log(
    `${label}: n=${s.n} median=${f(s.median)}${unit} ` +
    `min=${f(s.min)} max=${f(s.max)} p95=${f(s.p95)}`)
  return s
}

/** putImageData 時刻を記録する canvas ctx スタブ（画像は保持しない）。 */
function stubCtx() {
  return {
    fillStyle: null, strokeStyle: null, font: null,
    textBaseline: null, lineWidth: 1,
    puts: [], // {t, x, y, w, h}
    fillRect() {},
    fillText() {},
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
    moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {},
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) {
      this.puts.push({ t: now(), x, y, w: image.width, h: image.height })
    }
  }
}

function solidPixels(width, height, [r, g, b, a]) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  const u32 = new Uint32Array(pixels.buffer)
  u32.fill((a << 24) | (b << 16) | (g << 8) | r)
  return pixels
}

// ---------------------------------------------------------------- (6)(4)
async function makeLoopbackWin(width, height, { shared = false } = {}) {
  const compositor = new Compositor({ width: 1024, height: 640 })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel(
    { width, height, title: 'probe', shared })
  win.draw(solidPixels(width, height, [10, 20, 30, 255]))
  await sleep(5)
  compositor.ctx.puts.length = 0
  return { compositor, client, win }
}

/** (6) commit→描画完了。pool は事前充填し、attach/damage/frame/commit
 *  のみを計測区間に入れる（クライアント描画費用を除く）。 */
async function measureCommit(width, height, { shared, damage = null, iters }) {
  const { compositor, client, win } = await makeLoopbackWin(
    width, height, { shared })
  const stride = width * 4
  const pool32 = new Uint32Array(
    win.poolData.buffer, win.poolData.byteOffset, width * height * 2)
  const syncTimes = [] // commit リクエスト処理が戻るまで（同期部）
  const putTimes = [] // 最後の putImageData まで
  const presentTimes = [] // present 完了（onRender）まで
  const frameTimes = [] // frame callback 受信まで
  for (let i = 0; i < iters + 10; i++) {
    const buf = i % 2
    pool32.fill(i % 2 ? 0xff00ff00 : 0xffff0000,
      buf * width * height, (buf + 1) * width * height)
    compositor.ctx.puts.length = 0
    let frameT = null
    const presented = new Promise((resolve) => {
      compositor.onRender = () => resolve(now())
    })
    const t0 = now()
    client.request(win.surfaceId, 'attach', [win.bufferIds[buf], 0, 0])
    if (damage) {
      client.request(win.surfaceId, 'damage',
        [damage.x, damage.y, damage.width, damage.height])
    } else {
      client.request(win.surfaceId, 'damage', [0, 0, width, height])
    }
    win.frame(() => { frameT = now() })
    client.request(win.surfaceId, 'commit')
    const tSync = now()
    const tPresent = await presented
    if (i < 10) continue
    syncTimes.push(tSync - t0)
    const puts = compositor.ctx.puts
    putTimes.push((puts.length ? puts[puts.length - 1].t : tPresent) - t0)
    presentTimes.push(tPresent - t0)
    frameTimes.push((frameT ?? tPresent) - t0)
    void stride
  }
  const tag = `${width}x${height} ${shared ? 'SAB' : 'ArrayBuffer'}` +
    (damage ? ` damage${damage.width}x${damage.height}` : ' 全面damage')
  console.log(`[6] commit→描画 ${tag} (buffer=${width * height * 4}B)`)
  report('  同期部(attach..commit処理)', syncTimes)
  report('  →putImageData完了', putTimes)
  report('  →present完了(onRender)', presentTimes)
  report('  →frame callback受信', frameTimes)
}

/** (6) 入力配送オーバーヘッド（ループバック、同期配送）。 */
async function measureInputDelivery() {
  const width = 320, height = 200
  const { compositor, win } = await makeLoopbackWin(width, height)
  const surface = compositor.surfaces[0]
  const cx = surface.x + width / 2
  const cy = surface.y + height / 2
  let handlerT = null
  win.onPointer('motion', () => { handlerT = now() })
  win.onPointer('button', (serial, time, button, state) => {
    if (state === 1) handlerT = now()
  })
  win.onKey(() => { handlerT = now() })
  compositor.pointerMotion(cx, cy)
  await sleep(5)

  const iters = 200
  // motion: ハンドラ到達 / 呼び出し復帰 / カーソル再描画 microtask 完了
  const mHandler = [], mReturn = [], mRender = []
  for (let i = 0; i < iters + 20; i++) {
    handlerT = null
    const t0 = now()
    compositor.pointerMotion(cx + (i % 2), cy)
    const tRet = now()
    await Promise.resolve() // requestRender の microtask の後
    const tRender = now()
    if (i < 20) continue
    mHandler.push(handlerT - t0)
    mReturn.push(tRet - t0)
    mRender.push(tRender - t0)
  }
  console.log('[6] 入力配送 pointerMotion (320x200, loopback)')
  report('  →motionハンドラ', mHandler, 'us')
  report('  →呼び出し復帰', mReturn, 'us')
  report('  →カーソル再描画完了', mRender, 'us')

  // button press: ハンドラ到達 / present 完了（requestPresent 経由）
  const bHandler = [], bPresent = []
  for (let i = 0; i < 100 + 10; i++) {
    handlerT = null
    const presented = new Promise((resolve) => {
      compositor.onRender = () => resolve(now())
    })
    const t0 = now()
    compositor.pointerButton(0x110, true)
    const tPresent = await presented
    compositor.pointerButton(0x110, false)
    await sleep(0)
    if (i < 10) continue
    bHandler.push(handlerT - t0)
    bPresent.push(tPresent - t0)
  }
  console.log('[6] 入力配送 pointerButton press (320x200, loopback)')
  report('  →buttonハンドラ', bHandler, 'us')
  report('  →present完了', bPresent)

  // key: ハンドラ到達のみ（再描画なし）
  const kHandler = []
  for (let i = 0; i < iters + 20; i++) {
    handlerT = null
    const t0 = now()
    compositor.key(30, i % 2 === 0)
    if (i < 20) continue
    kHandler.push(handlerT - t0)
  }
  console.log('[6] 入力配送 key (loopback)')
  report('  →keyハンドラ', kHandler, 'us')
}

/** (4) JS クライアント: 入力→ハンドラで再描画→present 完了。 */
async function measureJsInputRedraw(width, height,
  { shared = false, prefilled = false, iters = 100 } = {}) {
  const { compositor, client, win } = await makeLoopbackWin(
    width, height, { shared })
  const surface = compositor.surfaces[0]
  const pixels = solidPixels(width, height, [200, 30, 30, 255])
  const pool32 = new Uint32Array(
    win.poolData.buffer, win.poolData.byteOffset, width * height * 2)
  pool32.fill(0xff1e1ec8)
  let handlerT = null, drawDoneT = null, buf = 0
  win.onPointer('button', (serial, time, button, state) => {
    if (state !== 1) return
    handlerT = now()
    if (prefilled) {
      buf = 1 - buf
      client.request(win.surfaceId, 'attach', [win.bufferIds[buf], 0, 0])
      client.request(win.surfaceId, 'damage', [0, 0, width, height])
      client.request(win.surfaceId, 'commit')
    } else {
      win.draw(pixels)
    }
    drawDoneT = now()
  })
  compositor.pointerMotion(surface.x + width / 2, surface.y + height / 2)
  await sleep(5)
  const toHandler = [], toDraw = [], toPresent = [], toPut = []
  for (let i = 0; i < iters + 10; i++) {
    handlerT = drawDoneT = null
    compositor.ctx.puts.length = 0
    const presented = new Promise((resolve) => {
      compositor.onRender = () => resolve(now())
    })
    const t0 = now()
    compositor.pointerButton(0x110, true)
    const tPresent = await presented
    compositor.pointerButton(0x110, false)
    await sleep(0)
    if (i < 10) continue
    toHandler.push(handlerT - t0)
    toDraw.push(drawDoneT - t0)
    const puts = compositor.ctx.puts.filter(
      (p) => p.w === width && p.h === height)
    toPut.push((puts.length ? puts[puts.length - 1].t : tPresent) - t0)
    toPresent.push(tPresent - t0)
  }
  console.log(`[4] JS入力→再描画 ${width}x${height} loopback ` +
    `${shared ? 'SAB' : 'ArrayBuffer'}${prefilled ? ' 事前充填attach/commitのみ' : ' win.draw'}`)
  report('  →ハンドラ', toHandler, 'us')
  report('  →draw/commit復帰', toDraw)
  report('  →putImageData完了', toPut)
  report('  →present完了', toPresent)
}

/** (4) SAB / MessagePort 輸送での JS 入力→再描画（非同期ポンプ経由）。 */
async function measureJsTransportRedraw(kind, width = 320, height = 200,
  iters = 50) {
  const compositor = new Compositor({ width: 1024, height: 640 })
  compositor.ctx = stubCtx()
  let endpoint
  let channelSab = null
  if (kind === 'sab') {
    // client の pool ハンドル 1 を事前登録（client 側 poolData とは別実体。
    // コンポジタが読む側を不透明色で充填しておく）
    channelSab = new SharedArrayBuffer(width * height * 4 * 2)
    new Uint32Array(channelSab).fill(0xff1e1ec8)
    const channel = createSabChannel({
      buffers: [{ handle: 1, sab: channelSab }]
    })
    attachSabChannel(compositor, channel)
    endpoint = sabClientEndpoint(channel)
  } else {
    const { port1, port2 } = new MessageChannel()
    attachMessagePort(compositor, port1)
    endpoint = messagePortClientEndpoint(port2)
  }
  const client = new WaylandClient(endpoint)
  const win = await client.createToplevel(
    { width, height, title: 'probe', shared: kind === 'sab' })
  const pixels = solidPixels(width, height, [200, 30, 30, 255])
  win.draw(pixels)
  await sleep(20)
  const surface = compositor.surfaces[0]
  let handlerT = null, drawDoneT = null
  win.onPointer('button', (serial, time, button, state) => {
    if (state !== 1) return
    handlerT = now()
    win.draw(pixels)
    drawDoneT = now()
  })
  compositor.pointerMotion(surface.x + width / 2, surface.y + height / 2)
  await sleep(20)
  const toHandler = [], toDraw = [], toPresent = []
  for (let i = 0; i < iters + 5; i++) {
    handlerT = drawDoneT = null
    compositor.ctx.puts.length = 0
    // button 自身の requestPresent（カーソル/タスクバー）が先に発火する
    // ため、surface サイズの putImageData を含む present を待つ
    const presented = new Promise((resolve) => {
      compositor.onRender = () => {
        if (compositor.ctx.puts.some((p) => p.w === width && p.h === height)) {
          resolve(now())
        }
      }
    })
    const t0 = now()
    compositor.pointerButton(0x110, true)
    const tPresent = await Promise.race([
      presented,
      sleep(5000).then(() => { throw new Error(`${kind} present timeout`) })
    ])
    compositor.pointerButton(0x110, false)
    await sleep(2)
    if (i < 5) continue
    toHandler.push(handlerT - t0)
    toDraw.push(drawDoneT - t0)
    toPresent.push(tPresent - t0)
  }
  console.log(`[4] JS入力→再描画 ${width}x${height} ${kind} win.draw`)
  report('  →ハンドラ', toHandler)
  report('  →draw復帰', toDraw)
  report('  →present完了', toPresent)
  endpoint.close?.()
}

async function runCore() {
  console.log(`loadavg=${(await import('node:os')).loadavg().map(
    (v) => v.toFixed(2)).join(',')} node=${process.version}`)
  for (const [w, h] of [[64, 48], [320, 200], [800, 450]]) {
    await measureCommit(w, h, { shared: false, iters: 100 })
    await measureCommit(w, h, { shared: true, iters: 100 })
  }
  await measureCommit(800, 450, {
    shared: false, damage: { x: 0, y: 0, width: 32, height: 32 }, iters: 100
  })
  await measureCommit(800, 450, {
    shared: true, damage: { x: 0, y: 0, width: 32, height: 32 }, iters: 100
  })
  await measureInputDelivery()
  await measureJsInputRedraw(320, 200, {})
  await measureJsInputRedraw(320, 200, { shared: true })
  await measureJsInputRedraw(320, 200, { prefilled: true })
  await measureJsInputRedraw(800, 450, { iters: 60 })
  await measureJsTransportRedraw('sab')
  try {
    await measureJsTransportRedraw('messageport')
  } catch (e) {
    console.log(`[4] messageport 計測不可: ${e.message}`)
  }
}

// ---------------------------------------------------------------- (2) C/WASI
const CWASI_SOURCE = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wayland-client.h"

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
static struct wl_seat *seat;
static struct wl_surface *surface;
static int configured, frame_done, button_presses;

static void registry_global(void *data, struct wl_registry *registry,
                            uint32_t name, const char *interface,
                            uint32_t version) {
  (void)data;
  if (!strcmp(interface, "wl_compositor"))
    compositor = wl_registry_bind(registry, name,
                                  &wl_compositor_interface, version);
  else if (!strcmp(interface, "wl_shm"))
    shm = wl_registry_bind(registry, name, &wl_shm_interface, version);
  else if (!strcmp(interface, "xdg_wm_base"))
    wm_base = wl_registry_bind(registry, name, &xdg_wm_base_interface,
                               version);
  else if (!strcmp(interface, "wl_seat"))
    seat = wl_registry_bind(registry, name, &wl_seat_interface, version);
}
static const struct wl_registry_listener registry_listener = {
  .global = registry_global
};
static void xdg_configure(void *data, struct xdg_surface *xs,
                          uint32_t serial) {
  (void)data;
  xdg_surface_ack_configure(xs, serial);
  configured = 1;
}
static const struct xdg_surface_listener xdg_surface_listener = {
  .configure = xdg_configure
};
static void frame_done_cb(void *data, struct wl_callback *cb,
                          uint32_t time) {
  (void)data; (void)cb; (void)time;
  frame_done = 1;
}
static const struct wl_callback_listener frame_listener = {
  .done = frame_done_cb
};
static void pointer_button(void *data, struct wl_pointer *p,
                           uint32_t serial, uint32_t time,
                           uint32_t button, uint32_t state) {
  (void)data; (void)p; (void)serial; (void)time; (void)button;
  if (state == WL_POINTER_BUTTON_STATE_PRESSED) button_presses++;
}
static const struct wl_pointer_listener pointer_listener = {
  .button = pointer_button
};

static int width, height;
static uint32_t *pixels;
static struct wl_buffer *buffers[2];
static int current;

static void draw_and_commit(uint32_t color) {
  int i = current;
  current = 1 - i;
  uint32_t *px = pixels + (size_t)i * width * height;
  for (int p = 0; p < width * height; p++) px[p] = color;
  wl_surface_attach(surface, buffers[i], 0, 0);
  wl_surface_damage(surface, 0, 0, width, height);
  frame_done = 0;
  struct wl_callback *frame = wl_surface_frame(surface);
  wl_callback_add_listener(frame, &frame_listener, NULL);
  wl_surface_commit(surface);
}

int main(int argc, char **argv) {
  width = argc > 1 ? atoi(argv[1]) : 320;
  height = argc > 2 ? atoi(argv[2]) : 200;
  int iterations = argc > 3 ? atoi(argv[3]) : 50;
  struct wl_display *display = wl_display_connect(NULL);
  if (!display) { printf("no display\\n"); fflush(stdout); return 2; }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  if (wl_display_roundtrip(display) < 0) return 1;
  if (!compositor || !shm || !wm_base || !seat) return 1;
  struct wl_pointer *pointer = wl_seat_get_pointer(seat);
  wl_pointer_add_listener(pointer, &pointer_listener, NULL);
  struct wl_keyboard *keyboard = wl_seat_get_keyboard(seat);
  (void)keyboard;
  surface = wl_compositor_create_surface(compositor);
  struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm_base, surface);
  xdg_surface_add_listener(xs, &xdg_surface_listener, NULL);
  struct xdg_toplevel *toplevel = xdg_surface_get_toplevel(xs);
  xdg_toplevel_set_title(toplevel, "cwasi-latency");
  while (!configured) {
    if (wl_display_dispatch(display) < 0) return 1;
  }
  int stride = width * 4;
  void *data = NULL;
  struct wl_shm_pool *pool =
      avfs_shm_create_pool(shm, stride * height * 2, &data);
  if (!pool || !data) { printf("pool fail\\n"); fflush(stdout); return 1; }
  pixels = data;
  for (int i = 0; i < 2; i++)
    buffers[i] = wl_shm_pool_create_buffer(
        pool, i * stride * height, width, height, stride,
        WL_SHM_FORMAT_ARGB8888);
  draw_and_commit(0xff204060u);
  while (!frame_done) {
    if (wl_display_dispatch(display) < 0) return 1;
  }
  printf("READY\\n");
  fflush(stdout);
  for (int i = 0; i < iterations; i++) {
    int target = button_presses + 1;
    while (button_presses < target) {
      if (wl_display_dispatch(display) < 0) return 1;
    }
    draw_and_commit(i % 2 ? 0xff00ff00u : 0xffff0000u);
    while (!frame_done) {
      if (wl_display_dispatch(display) < 0) return 1;
    }
    draw_and_commit(i % 2 ? 0xffff0000u : 0xff00ff00u);
    while (!frame_done) {
      if (wl_display_dispatch(display) < 0) return 1;
    }
    printf("DONE %d\\n", i);
    fflush(stdout);
  }
  printf("ALLDONE\\n");
  fflush(stdout);
  return 0;
}
`

async function makeManager() {
  const { AsyncVFS } = await import('../src/vfs/core.js')
  const { MemoryBackend } = await import('../src/vfs/backend-memory.js')
  const { VfsDaemon } = await import('../src/vfs/daemon.js')
  const { ProcessManager } = await import('../src/process/manager.js')
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const rootSession = vfs.createSession()
  await vfs.mkdir(rootSession, '/home')
  await vfs.mkdir(rootSession, '/home/user')
  await vfs.mkdir(rootSession, '/tmp')
  await vfs.mkdir(rootSession, '/mnt')
  const daemon = new VfsDaemon(vfs)
  const detach = new Map()
  const daemonPort = {
    postMessage(msg) {
      if (msg.type === 'attach') {
        detach.set(msg.sab, [
          daemon.attachSyncChannel(msg.sab),
          daemon.attachPort(msg.port)
        ])
      } else if (msg.type === 'detach') {
        for (const fn of detach.get(msg.sab) ?? []) fn()
        detach.delete(msg.sab)
      }
    }
  }
  return new ProcessManager({
    daemonPort,
    workerUrls: { wasi: 'wasi.worker.js' },
    warmPool: {},
    workerFactory: (url) => {
      const worker = new Worker(`
        import { parentPort } from 'node:worker_threads'
        globalThis.self = {
          addEventListener: (type, fn) =>
            parentPort.on('message', (data) => fn({ data })),
          postMessage: (msg) => parentPort.postMessage(msg)
        }
        await import('file://${join(root, 'src/workers', url)}')
      `, { eval: true, type: 'module' })
      return {
        addEventListener: (type, fn) => {
          if (type === 'message') worker.on('message', (data) => fn({ data }))
          else if (type === 'error') worker.on('error', fn)
        },
        removeEventListener: () => {},
        postMessage: (msg, transfer) => worker.postMessage(msg, transfer),
        terminate: () => worker.terminate()
      }
    }
  })
}

function compileCwasi() {
  const sysroot = join(root, 'forks/clang/probe/sysroot')
  const src = join(scratch, 'cwasi-latency.c')
  const out = join(scratch, 'cwasi-latency.wasm')
  writeFileSync(src, CWASI_SOURCE)
  execFileSync('clang', [
    '--target=wasm32-unknown-wasip1',
    `--sysroot=${sysroot}`,
    '-resource-dir', sysroot,
    `-I${join(sysroot, 'include/wasm32-wasip1')}`,
    `-I${join(sysroot, 'include')}`,
    `-I${join(root, 'src/guest')}`,
    `-L${join(sysroot, 'lib/wasm32-wasip1')}`,
    '-O2',
    '-o', out, src, join(root, 'src/guest/wayland-client.c')
  ], { stdio: 'pipe', env: { ...process.env, TMPDIR: scratch } })
  return readFileSync(out)
}

/** 行単位 stdout 待ち合わせ。DONE/READY 行の到着時刻を記録する。 */
function lineWaiter() {
  let buf = ''
  const lines = [] // {line, t}
  const waiters = []
  return {
    push(chunk) {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        lines.push({ line, t: now() })
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].pred(line)) {
            const w = waiters.splice(i, 1)[0]
            w.resolve(lines[lines.length - 1])
          }
        }
      }
    },
    wait(pred, timeoutMs = 30000) {
      const found = lines.find((l) => pred(l.line))
      if (found) return Promise.resolve(found)
      return Promise.race([
        new Promise((resolve) => waiters.push({ pred, resolve })),
        sleep(timeoutMs).then(() => {
          throw new Error(`line wait timeout; lines=${JSON.stringify(lines.slice(-5))}`)
        })
      ])
    },
    lines
  }
}

async function measureCwasi(manager, wasmBytes, width, height, iters) {
  const compositor = new Compositor({ width: 1024, height: 640 })
  compositor.ctx = stubCtx()
  const arena = createDisplayArena(8 * 1024 * 1024)
  const channel = createSabChannel({ arena })
  attachSabChannel(compositor, channel)
  const waiter = lineWaiter()
  let out = ''
  const proc = await manager.spawn({
    runtime: 'wasi',
    cwd: '/home/user',
    argv: ['cwasi-latency', String(width), String(height), String(iters)],
    wasmBytes,
    display: { channel, buffers: [] },
    onStdout: (d) => { out += d; waiter.push(d) },
    onStderr: (d) => { out += `[stderr]${d}` }
  })
  try {
    await waiter.wait((l) => l === 'READY', 60000)
    const surface = compositor.surfaces[0]
    compositor.pointerMotion(surface.x + width / 2, surface.y + height / 2)
    await sleep(20)
    const firstPut = [], secondPut = [], doneLine = []
    for (let i = 0; i < iters; i++) {
      compositor.ctx.puts.length = 0
      const t0 = now()
      compositor.pointerButton(0x110, true)
      const done = await waiter.wait((l) => l === `DONE ${i}`, 30000)
      compositor.pointerButton(0x110, false)
      await sleep(2)
      const puts = compositor.ctx.puts.filter(
        (p) => p.w === width && p.h === height)
      if (puts.length < 2) {
        throw new Error(`iter ${i}: surface puts=${puts.length} out=${out}`)
      }
      firstPut.push(puts[0].t - t0)
      secondPut.push(puts[1].t - t0)
      doneLine.push(done.t - t0)
    }
    const result = await Promise.race([
      proc.exit,
      sleep(10000).then(() => { throw new Error(`exit timeout: ${out}`) })
    ])
    console.log(`[2] C/WASI 入力→再描画→frame cb→再描画 ${width}x${height} ` +
      `arena SAB, exit=${result.code}`)
    report('  入力→1回目putImageData', firstPut)
    report('  入力→2回目putImageData(frame cb後)', secondPut)
    report('  入力→DONE行(2回目frame cb受信+printf)', doneLine)
  } finally {
    proc.kill()
  }
}

async function runCwasi() {
  const wasmBytes = compileCwasi()
  const only = process.argv[3]
  const sizes = [[64, 48], [320, 200], [800, 450]]
    .filter(([w]) => only == null || String(w) === only)
  // 同一プロセスで display 付き wasi クライアントを2回目に起動すると
  // wire decode が RangeError で落ちる（実測、manager 作り直しでも再現。
  // 単独起動では各サイズ正常）。サイズごとに子プロセスで測る。
  if (only == null) {
    for (const [w] of sizes) {
      // 上記クラッシュは間欠的（320x200 で約1/5）なので最大3回試行する
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          execFileSync(process.execPath,
            [new URL(import.meta.url).pathname, 'cwasi', String(w)],
            { stdio: 'inherit', env: process.env })
          break
        } catch {
          console.log(`[2] cwasi ${w} attempt ${attempt} crashed, retrying`)
          if (attempt === 3) throw new Error(`cwasi ${w} failed 3 times`)
        }
      }
    }
    return
  }
  const manager = await makeManager()
  for (const [w, h] of sizes) await measureCwasi(manager, wasmBytes, w, h, 50)
}

// ---------------------------------------------------------------- (3) ELF
async function measureElf(width, height, iters) {
  const { createX86Emulator } =
    await import('../forks/blink/blink-js/dist/index.mjs')
  const { waylandUnixSocketHost } = await import('../src/runtimes/elf.js')
  const elfPath = join(scratch, 'probe-elf-client')
  execFileSync('gcc', [
    '-static', '-O2', '-o', elfPath,
    join(root, 'scripts/probe-gui-latency-elf-client.c')
  ], { stdio: 'pipe', env: { ...process.env, TMPDIR: scratch } })
  const elfBytes = readFileSync(elfPath)
  const compositor = new Compositor({ width: 1024, height: 640 })
  compositor.ctx = stubCtx()
  const emulator = await createX86Emulator()
  const waiter = lineWaiter()
  let out = ''
  emulator.on('stdout', (b) => {
    const s = new TextDecoder().decode(b)
    out += s
    waiter.push(s)
  })
  emulator.on('stderr', (b) => {
    out += '[stderr] ' + new TextDecoder().decode(b)
  })
  // ゲストが Running の間だけ run() で駆動するポンプ。
  // 入力注入時は endpoint.send が同期再開するので、ここは
  // スライス切れで Running のまま戻った場合の継続用。
  let pumping = true
  let pumpRunCalls = 0
  const pump = (async () => {
    while (pumping) {
      const status = emulator.getStatus()
      if (status === 0) break // Terminated
      if (status === 1) {
        pumpRunCalls++
        await emulator.run(2_000_000_000)
      } else await sleep(1)
    }
  })()
  try {
    const hostItem = waylandUnixSocketHost(
      () => emulator, '/run/user/1000/wayland-0', compositor)
    const host = emulator.registerUnixSocketHost(
      hostItem.path, hostItem.onConnect)
    if (host == null) throw new Error('registerUnixSocketHost failed')
    await emulator.loadExecutable(elfBytes, {
      argv0: './probe-elf-client',
      arguments: [String(width), String(height), String(iters)],
      env: { WAYLAND_DISPLAY: '/run/user/1000/wayland-0' }
    })
    emulator.initialize(0)
    await waiter.wait((l) => l === 'READY', 120000)
    const surface = compositor.surfaces[0]
    compositor.pointerMotion(surface.x + width / 2, surface.y + height / 2)
    await sleep(20)
    const firstPut = [], secondPut = [], doneLine = [], instr = []
    for (let i = 0; i < iters; i++) {
      compositor.ctx.puts.length = 0
      const instr0 = emulator.getInstructionsExecuted?.() ?? 0n
      const t0 = now()
      compositor.pointerButton(0x110, true)
      const done = await waiter.wait((l) => l === `DONE ${i}`, 60000)
      instr.push(Number((emulator.getInstructionsExecuted?.() ?? 0n) - instr0))
      compositor.pointerButton(0x110, false)
      await sleep(2)
      const puts = compositor.ctx.puts.filter(
        (p) => p.w === width && p.h === height)
      if (puts.length < 2) {
        throw new Error(`iter ${i}: surface puts=${puts.length} out=${out}`)
      }
      firstPut.push(puts[0].t - t0)
      secondPut.push(puts[1].t - t0)
      doneLine.push(done.t - t0)
    }
    console.log(`[3] ELF/blink 入力→再描画→frame cb→再描画 ${width}x${height} ` +
      'AF_UNIX+memfd MAP_SHARED')
    report('  入力→1回目putImageData', firstPut)
    report('  入力→2回目putImageData(frame cb後)', secondPut)
    report('  入力→DONE行(2回目frame cb受信+printf)', doneLine)
    const si = stats(instr)
    console.log(`  guest命令数/往復 median=${si.median} min=${si.min} ` +
      `max=${si.max} pumpRunCalls=${pumpRunCalls}`)
    host.close()
  } finally {
    pumping = false
    await Promise.race([pump, sleep(2000)])
    emulator.dispose()
  }
}

async function runElf() {
  const only = process.argv[3]
  const sizes = [[160, 100, 50], [320, 200, 50], [800, 450, 30]]
    .filter(([w]) => only == null || String(w) === only)
  for (const [w, h, n] of sizes) await measureElf(w, h, n)
}

const mode = process.argv[2] ?? 'all'
if (mode === 'core' || mode === 'all') await runCore()
if (mode === 'cwasi' || mode === 'all') await runCwasi()
if (mode === 'elf' || mode === 'all') await runElf()
console.log('probe done')
process.exit(0)
