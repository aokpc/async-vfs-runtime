import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { AsyncVFS } from '../src/vfs/core.js'
import { MemoryBackend } from '../src/vfs/backend-memory.js'
import { VfsDaemon } from '../src/vfs/daemon.js'
import { ProcessManager } from '../src/process/manager.js'
import { Compositor } from '../src/display/compositor.js'
import {
  createSabChannel, attachSabChannel, createDisplayArena,
  createDisplayArenaSet
} from '../src/display/transport.js'

const root = new URL('..', import.meta.url).pathname
const sysroot = join(root, 'forks/clang/probe/sysroot')

const C_SOURCE = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wayland-client.h"

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
static struct wl_seat *seat;
static struct wl_surface *surface;
static struct xdg_surface *xdg_surface;
static int configured, frame_done, got_button, got_key, got_motion;

static void registry_global(void *data, struct wl_registry *registry,
                            uint32_t name, const char *interface,
                            uint32_t version) {
  (void)data;
  printf("global %s v%u\\n", interface, version);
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
  printf("configure %u\\n", serial);
}
static const struct xdg_surface_listener xdg_surface_listener = {
  .configure = xdg_configure
};

static void frame_done_cb(void *data, struct wl_callback *cb,
                          uint32_t time) {
  (void)data; (void)cb;
  frame_done = 1;
  printf("frame %u\\n", time);
}
static const struct wl_callback_listener frame_listener = {
  .done = frame_done_cb
};

static void pointer_motion(void *data, struct wl_pointer *p, uint32_t time,
                           wl_fixed_t x, wl_fixed_t y) {
  (void)data; (void)p; (void)time;
  got_motion = 1;
  printf("motion %.1f %.1f\\n", wl_fixed_to_double(x),
         wl_fixed_to_double(y));
}
static void pointer_button(void *data, struct wl_pointer *p,
                           uint32_t serial, uint32_t time,
                           uint32_t button, uint32_t state) {
  (void)data; (void)p; (void)serial; (void)time;
  if (state == WL_POINTER_BUTTON_STATE_PRESSED) got_button = 1;
  printf("button %u %u\\n", button, state);
}
static const struct wl_pointer_listener pointer_listener = {
  .motion = pointer_motion,
  .button = pointer_button
};

static void keyboard_key(void *data, struct wl_keyboard *kb,
                         uint32_t serial, uint32_t time, uint32_t key,
                         uint32_t state) {
  (void)data; (void)kb; (void)serial; (void)time;
  if (state == WL_KEYBOARD_KEY_STATE_PRESSED) got_key = 1;
  printf("key %u %u\\n", key, state);
}
static const struct wl_keyboard_listener keyboard_listener = {
  .key = keyboard_key
};

int main(void) {
  struct wl_display *display = wl_display_connect(NULL);
  if (!display) { printf("no display\\n"); return 2; }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  if (wl_display_roundtrip(display) < 0) { printf("roundtrip fail\\n"); return 1; }
  if (!compositor || !shm || !wm_base || !seat) {
    printf("missing globals\\n"); return 1;
  }
  struct wl_pointer *pointer = wl_seat_get_pointer(seat);
  wl_pointer_add_listener(pointer, &pointer_listener, NULL);
  struct wl_keyboard *keyboard = wl_seat_get_keyboard(seat);
  wl_keyboard_add_listener(keyboard, &keyboard_listener, NULL);

  surface = wl_compositor_create_surface(compositor);
  xdg_surface = xdg_wm_base_get_xdg_surface(wm_base, surface);
  xdg_surface_add_listener(xdg_surface, &xdg_surface_listener, NULL);
  struct xdg_toplevel *toplevel = xdg_surface_get_toplevel(xdg_surface);
  xdg_toplevel_set_title(toplevel, "c-client");
  while (!configured) {
    if (wl_display_dispatch(display) < 0) { printf("dispatch fail\\n"); return 1; }
  }

  const int width = 64, height = 48, stride = width * 4;
  void *pixels = NULL;
  struct wl_shm_pool *pool =
      avfs_shm_create_pool(shm, stride * height, &pixels);
  if (!pool || !pixels) { printf("pool fail\\n"); return 1; }
  uint32_t *px = pixels;
  for (int y = 0; y < height; y++)
    for (int x = 0; x < width; x++)
      px[y * width + x] = x < width / 2 ? 0xffff0000u : 0xff00ff00u;
  struct wl_buffer *buffer = wl_shm_pool_create_buffer(
      pool, 0, width, height, stride, WL_SHM_FORMAT_ARGB8888);
  wl_surface_attach(surface, buffer, 0, 0);
  wl_surface_damage(surface, 0, 0, width, height);
  struct wl_callback *frame = wl_surface_frame(surface);
  wl_callback_add_listener(frame, &frame_listener, NULL);
  wl_surface_commit(surface);
  while (!frame_done) {
    if (wl_display_dispatch(display) < 0) { printf("dispatch fail\\n"); return 1; }
  }
  printf("drawn\\n");
  fflush(stdout);
  while (!got_button || !got_key) {
    if (wl_display_dispatch(display) < 0) { printf("dispatch fail\\n"); return 1; }
  }
  printf("done motion=%d\\n", got_motion);
  wl_display_disconnect(display);
  return 0;
}
`

function compileC(source = C_SOURCE, { extraSources = [], extraFlags = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'avfs-wayland-c-'))
  const src = join(dir, 'main.c')
  const out = join(dir, 'main.wasm')
  writeFileSync(src, source)
  execFileSync('clang', [
    '--target=wasm32-unknown-wasip1',
    `--sysroot=${sysroot}`,
    '-resource-dir', sysroot,
    `-I${join(sysroot, 'include/wasm32-wasip1')}`,
    `-I${join(sysroot, 'include')}`,
    `-I${join(root, 'src/guest')}`,
    `-L${join(sysroot, 'lib/wasm32-wasip1')}`,
    ...extraFlags,
    '-o', out, src, join(root, 'src/guest/wayland-client.c'),
    ...extraSources.map((name) => join(root, 'src/guest', name))
  ], { stdio: 'pipe' })
  return readFileSync(out)
}

async function makeManager() {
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

function stubCtx() {
  return {
    fillStyle: null,
    fills: [],
    images: [],
    fillRect(x, y, w, h) { this.fills.push([x, y, w, h]) },
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('C/WASI: wayland-client スタブで描画・入力・frame callback',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const wasmBytes = compileC()
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    // wl_shm pool 用バッファを事前登録してチャネルを渡す
    const buffers = [{ handle: 1, sab: new SharedArrayBuffer(64 * 48 * 4) }]
    const channel = createSabChannel({ buffers })
    attachSabChannel(compositor, channel)

    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi',
      cwd: '/home/user',
      argv: ['main'],
      wasmBytes,
      display: { channel, buffers },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    try {
      // 描画完了（frame callback 受信）まで待つ
      for (let i = 0; i < 300 && !out.includes('drawn'); i++) await sleep(100)
      assert.ok(out.includes('global wl_compositor'), out)
      assert.ok(out.includes('global xdg_wm_base'), out)
      assert.ok(out.includes('configure'), out)
      assert.ok(out.includes('frame '), out)
      assert.ok(out.includes('drawn'), out)

      const surface = compositor.surfaces[0]
      assert.equal(surface.title, 'c-client')
      assert.equal(surface.mapped, true)
      const image = compositor.ctx.images.at(-1).image
      assert.equal(image.width, 64)
      assert.equal(image.height, 48)
      assert.deepEqual([...image.data.subarray(0, 4)], [255, 0, 0, 255])
      const right = (32) * 4
      assert.deepEqual(
        [...image.data.subarray(right, right + 4)], [0, 255, 0, 255])

      // 入力注入: motion / button / key
      compositor.pointerMotion(surface.x + 10, surface.y + 5)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)
      compositor.key(30, true)
      compositor.key(30, false)

      const result = await Promise.race([
        proc.exit,
        sleep(10000).then(() => { throw new Error(`timeout: ${out}`) })
      ])
      assert.equal(result.code, 0, out)
      assert.ok(out.includes('motion 10.0 5.0'), out)
      assert.ok(out.includes('button 272 1'), out)
      assert.ok(out.includes('key 30 1'), out)
      assert.ok(out.includes('done motion=1'), out)
    } finally {
      proc.kill()
    }
  })

test('C/WASI: display 無しでは wl_display_connect が NULL',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const wasmBytes = compileC()
    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi',
      cwd: '/home/user',
      argv: ['main'],
      wasmBytes,
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    const result = await Promise.race([
      proc.exit,
      sleep(10000).then(() => { throw new Error(`timeout: ${out}`) })
    ])
    assert.equal(result.code, 2, out)
    assert.ok(out.includes('no display'), out)
  })

const C_SOURCE2 = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include "wayland-client.h"

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
static struct wl_seat *seat;
static int globals, configured, frame_done, got_button;

/* 汎用 listener（生成コード風） */
static void registry_global(void *data, struct wl_registry *registry,
                            uint32_t name, const char *interface,
                            uint32_t version) {
  (void)data;
  globals++;
  printf("global %s v%u\\n", interface, version); fflush(stdout);
  /* wl_proxy_marshal_flags で bind する */
  struct wl_proxy **slot = NULL;
  const struct wl_interface *iface = NULL;
  if (!strcmp(interface, "wl_compositor")) {
    slot = (struct wl_proxy **)&compositor; iface = &wl_compositor_interface;
  } else if (!strcmp(interface, "wl_shm")) {
    slot = (struct wl_proxy **)&shm; iface = &wl_shm_interface;
  } else if (!strcmp(interface, "xdg_wm_base")) {
    slot = (struct wl_proxy **)&wm_base; iface = &xdg_wm_base_interface;
  } else if (!strcmp(interface, "wl_seat")) {
    slot = (struct wl_proxy **)&seat; iface = &wl_seat_interface;
  }
  if (slot)
    *slot = wl_proxy_marshal_flags((struct wl_proxy *)registry, 0,
                                   iface, version, 0,
                                   name, iface->name, version, NULL);
}
static void (*registry_impl[])(void) = {
  (void (*)(void))registry_global, NULL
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
static void frame_cb(void *data, struct wl_callback *cb, uint32_t t) {
  (void)data; (void)cb; (void)t; frame_done = 1;
}
static const struct wl_callback_listener frame_listener = { .done = frame_cb };
static void pointer_button(void *data, struct wl_pointer *p,
                           uint32_t serial, uint32_t time,
                           uint32_t button, uint32_t state) {
  (void)data; (void)p; (void)serial; (void)time; (void)button;
  if (state == WL_POINTER_BUTTON_STATE_PRESSED) got_button = 1;
}
static const struct wl_pointer_listener pointer_listener = {
  .button = pointer_button
};

int main(void) {
  struct wl_display *display = wl_display_connect(NULL);
  if (!display) { printf("no display\\n"); return 2; }
  printf("fd %d\\n", wl_display_get_fd(display));

  /* registry を専用キューへ。既定キューの dispatch では配送されない */
  struct wl_event_queue *queue = wl_display_create_queue(display);
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_proxy_set_queue((struct wl_proxy *)registry, queue);
  if (wl_proxy_add_listener((struct wl_proxy *)registry,
                            registry_impl, NULL) != 0) return 1;
  wl_proxy_set_user_data((struct wl_proxy *)registry, (void *)42);
  printf("userdata %d version %u iface %s\\n",
         (int)(long)wl_proxy_get_user_data((struct wl_proxy *)registry),
         wl_proxy_get_version((struct wl_proxy *)registry),
         wl_proxy_get_interface((struct wl_proxy *)registry));
  /* roundtrip は既定キューだけ進めるので global はまだ来ない */
  if (wl_display_roundtrip(display) < 0) return 1;
  printf("after roundtrip globals %d\\n", globals); fflush(stdout);
  if (globals != 0) { printf("queue leak\\n"); return 1; }
  while (!compositor || !shm || !wm_base || !seat) {
    if (wl_display_dispatch_queue(display, queue) < 0) return 1;
  }
  printf("globals %d\\n", globals); fflush(stdout);

  /* 未知インターフェース / opcode は明示エラー */
  static const struct wl_interface bogus = { "wl_bogus", 1, 0, NULL, 0, NULL };
  errno = 0;
  struct wl_proxy *bad = wl_proxy_create((struct wl_proxy *)compositor,
                                         &bogus);
  printf("bogus %p errno %d\\n", (void *)bad, errno);
  if (bad || errno != ENOTSUP) return 1;
  errno = 0;
  bad = wl_proxy_marshal_flags((struct wl_proxy *)compositor, 99,
                               &wl_surface_interface, 4, 0, NULL);
  printf("bad opcode %p errno %d\\n", (void *)bad, errno);
  if (bad || errno != ENOTSUP) return 1;

  struct wl_pointer *pointer = wl_seat_get_pointer(seat);
  wl_pointer_add_listener(pointer, &pointer_listener, NULL);

  /* create_surface を汎用 marshal で */
  struct wl_surface *surface = (struct wl_surface *)
      wl_proxy_marshal_flags((struct wl_proxy *)compositor, 0,
                             &wl_surface_interface, 4, 0, NULL);
  if (!surface) return 1;
  struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm_base, surface);
  xdg_surface_add_listener(xs, &xdg_surface_listener, NULL);
  struct xdg_toplevel *toplevel = xdg_surface_get_toplevel(xs);
  xdg_toplevel_set_title(toplevel, "c-client2");
  while (!configured) {
    if (wl_display_dispatch(display) < 0) return 1;
  }

  /* 任意サイズ pool（事前登録バッファ無し、arena から割当） */
  const int width = 300, height = 200, stride = width * 4;
  void *pixels = NULL;
  struct wl_shm_pool *pool =
      avfs_shm_create_pool(shm, stride * height, &pixels);
  if (!pool || !pixels) { printf("pool fail\\n"); return 1; }
  void *pixels2 = NULL;
  struct wl_shm_pool *pool2 = avfs_shm_create_pool(shm, 123 * 45 * 4,
                                                   &pixels2);
  if (!pool2 || !pixels2) { printf("pool2 fail\\n"); return 1; }
  uint32_t *px = pixels;
  for (int i = 0; i < width * height; i++) px[i] = 0xff0000ffu; /* 青 */
  struct wl_buffer *buffer = wl_shm_pool_create_buffer(
      pool, 0, width, height, stride, WL_SHM_FORMAT_ARGB8888);
  wl_surface_attach(surface, buffer, 0, 0);
  wl_surface_damage(surface, 0, 0, width, height);
  struct wl_callback *frame = wl_surface_frame(surface);
  wl_callback_add_listener(frame, &frame_listener, NULL);
  wl_surface_commit(surface);
  while (!frame_done) {
    if (wl_display_dispatch(display) < 0) return 1;
  }
  printf("drawn\\n");
  fflush(stdout);

  /* prepare_read + poll + read_events パターン */
  while (!got_button) {
    if (wl_display_dispatch_pending(display) < 0) return 1;
    if (got_button) break;
    if (wl_display_prepare_read(display) != 0) continue;
    int r = avfs_display_poll(5000);
    if (r == 0) { wl_display_cancel_read(display); continue; }
    if (r < 0) { printf("poll fail\\n"); return 1; }
    if (wl_display_read_events(display) < 0) return 1;
  }
  printf("done button %d\\n", got_button);
  wl_shm_pool_destroy(pool2);
  wl_event_queue_destroy(queue);
  wl_display_disconnect(display);
  return 0;
}
`

test('C/WASI: wl_proxy汎用API・event_queue・動的pool・prepare_read',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const wasmBytes = compileC(C_SOURCE2)
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    // 事前登録バッファは渡さず arena のみ
    const arena = createDisplayArena(4 * 1024 * 1024)
    const channel = createSabChannel({ arena })
    attachSabChannel(compositor, channel)

    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi',
      cwd: '/home/user',
      argv: ['main2'],
      wasmBytes,
      display: { channel, buffers: [] },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    try {
      for (let i = 0; i < 300 && !out.includes('drawn'); i++) await sleep(100)
      assert.ok(out.includes('fd -1'), out)
      assert.ok(out.includes('userdata 42'), out)
      assert.ok(out.includes('iface wl_registry'), out)
      assert.ok(out.includes('after roundtrip globals 0'), out)
      assert.ok(out.includes('bogus 0 errno'), out)
      assert.ok(out.includes('bad opcode 0 errno'), out)
      assert.ok(out.includes('drawn'), out)

      const surface = compositor.surfaces[0]
      assert.equal(surface.title, 'c-client2')
      const image = compositor.ctx.images.at(-1).image
      assert.equal(image.width, 300)
      assert.equal(image.height, 200)
      assert.deepEqual([...image.data.subarray(0, 4)], [0, 0, 255, 255])

      compositor.pointerMotion(surface.x + 10, surface.y + 5)
      compositor.pointerButton(0x110, true)
      compositor.pointerButton(0x110, false)

      const result = await Promise.race([
        proc.exit,
        sleep(10000).then(() => { throw new Error(`timeout: ${out}`) })
      ])
      assert.equal(result.code, 0, out)
      assert.ok(out.includes('done button 1'), out)
    } finally {
      proc.kill()
    }
  })

const COMMON_BIND = `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wayland-client.h"
static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct xdg_wm_base *wm_base;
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
}
static const struct wl_registry_listener registry_listener = {
  .global = registry_global
};
static int configured;
static void xdg_configure(void *data, struct xdg_surface *xs,
                          uint32_t serial) {
  (void)data;
  xdg_surface_ack_configure(xs, serial);
  configured = 1;
}
static const struct xdg_surface_listener xdg_surface_listener = {
  .configure = xdg_configure
};
static struct wl_display *display;
static struct wl_surface *surface;
static int setup(const char *title) {
  display = wl_display_connect(NULL);
  if (!display) { printf("no display\\n"); return 2; }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  if (wl_display_roundtrip(display) < 0) return 1;
  if (!compositor || !shm || !wm_base) {
    printf("missing globals\\n"); return 1;
  }
  surface = wl_compositor_create_surface(compositor);
  struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm_base, surface);
  xdg_surface_add_listener(xs, &xdg_surface_listener, NULL);
  struct xdg_toplevel *top = xdg_surface_get_toplevel(xs);
  xdg_toplevel_set_title(top, title);
  wl_surface_commit(surface);
  for (int i = 0; i < 100 && !configured; i++)
    if (wl_display_dispatch(display) < 0) return 1;
  return configured ? 0 : 1;
}
`

const EGL_SOURCE = COMMON_BIND + `
#include "egl.h"
#include "gl.h"
#include "wayland-egl.h"
int main(void) {
  int r = setup("egl-client");
  if (r) return r;
  EGLDisplay dpy = eglGetDisplay((EGLNativeDisplayType)display);
  EGLint major, minor;
  if (!eglInitialize(dpy, &major, &minor)) {
    printf("eglInitialize fail %x\\n", eglGetError()); return 1;
  }
  printf("egl %d.%d %s\\n", major, minor,
         eglQueryString(dpy, EGL_VERSION));
  eglBindAPI(EGL_OPENGL_ES_API);
  const EGLint attribs[] = {
    EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
    EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
    EGL_RED_SIZE, 8, EGL_NONE
  };
  EGLConfig config;
  EGLint num = 0;
  if (!eglChooseConfig(dpy, attribs, &config, 1, &num) || num != 1) {
    printf("chooseConfig fail\\n"); return 1;
  }
  struct wl_egl_window *win = wl_egl_window_create(surface, 64, 48);
  EGLSurface egl_surface = eglCreateWindowSurface(
      dpy, config, (EGLNativeWindowType)win, NULL);
  if (!egl_surface) {
    printf("createWindowSurface fail %x\\n", eglGetError()); return 1;
  }
  const EGLint ctx_attribs[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
  EGLContext ctx = eglCreateContext(dpy, config, EGL_NO_CONTEXT,
                                    ctx_attribs);
  if (!ctx || !eglMakeCurrent(dpy, egl_surface, egl_surface, ctx)) {
    printf("makeCurrent fail\\n"); return 1;
  }
  glViewport(0, 0, 64, 48);
  glClearColor(1.0f, 0.0f, 0.0f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  unsigned char px[4] = {0};
  glReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, px);
  printf("readpixels %d %d %d %d\\n", px[0], px[1], px[2], px[3]);
  if (!eglSwapBuffers(dpy, egl_surface)) {
    printf("swap fail\\n"); return 1;
  }
  printf("egl-drawn\\n");
  fflush(stdout);
  /* 2フレーム目: 緑 */
  glClearColor(0.0f, 1.0f, 0.0f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  if (!eglSwapBuffers(dpy, egl_surface)) return 1;
  printf("egl-drawn2\\n");
  fflush(stdout);
  /* リサイズ追従 */
  wl_egl_window_resize(win, 32, 24, 0, 0);
  /* リサイズ後の最初の swap でバッファが作り直されるため再描画する */
  if (!eglSwapBuffers(dpy, egl_surface)) return 1;
  glClearColor(0.0f, 0.0f, 1.0f, 1.0f);
  glClear(GL_COLOR_BUFFER_BIT);
  if (!eglSwapBuffers(dpy, egl_surface)) return 1;
  printf("egl-drawn3\\n");
  fflush(stdout);
  eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  eglDestroySurface(dpy, egl_surface);
  eglDestroyContext(dpy, ctx);
  wl_egl_window_destroy(win);
  eglTerminate(dpy);
  wl_display_disconnect(display);
  printf("egl done\\n");
  return 0;
}
`

test('C/WASI: EGL/wl_egl_window + glClear → SwapBuffers commit',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const wasmBytes = compileC(EGL_SOURCE, { extraSources: ['egl.c'] })
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const arena = createDisplayArena(4 * 1024 * 1024)
    const channel = createSabChannel({ arena })
    attachSabChannel(compositor, channel)
    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi', cwd: '/home/user', argv: ['egl'], wasmBytes,
      display: { channel, buffers: [] },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    try {
      const result = await Promise.race([
        proc.exit,
        sleep(30000).then(() => { throw new Error(`timeout: ${out}`) })
      ])
      assert.equal(result.code, 0, out)
      assert.ok(out.includes('egl 1.5'), out)
      assert.ok(out.includes('readpixels 255 0 0 255'), out)
      assert.ok(out.includes('egl done'), out)
      const images = compositor.ctx.images
      const red = images.find((i) => i.image.width === 64 &&
        i.image.data[0] === 255 && i.image.data[1] === 0)
      assert.ok(red, 'red frame: ' + images.map((i) => `${i.image.width}x${i.image.height}@${i.x},${i.y}=[${[...i.image.data.subarray(0,4)]}]`).join(' '))
      const green = images.find((i) => i.image.width === 64 &&
        i.image.data[0] === 0 && i.image.data[1] === 255)
      assert.ok(green, 'green frame')
      const blue = images.find((i) => i.image.width === 32 &&
        i.image.height === 24 && i.image.data[2] === 255)
      assert.ok(blue, 'blue resized frame: ' + images.map((i) => `${i.image.width}x${i.image.height}@${i.x},${i.y}=[${[...i.image.data.subarray(0,4)]}]`).join(' '))
    } finally {
      proc.kill()
    }
  })

const POOL_SOURCE = COMMON_BIND + `
int main(void) {
  int r = setup("pool-client");
  if (r) return r;
  int w = 512, h = 512;
  void *data = NULL;
  struct wl_shm_pool *pool = avfs_shm_create_pool(shm, w * h * 4, &data);
  if (!pool) { printf("pool fail\\n"); return 1; }
  printf("zero-copy %d\\n", avfs_shm_pool_is_zero_copy(pool));
  uint32_t *px = data;
  for (int i = 0; i < w * h; i++) px[i] = 0xff00ff00u; /* 緑 */
  struct wl_buffer *buffer = wl_shm_pool_create_buffer(
      pool, 0, w, h, w * 4, WL_SHM_FORMAT_ARGB8888);
  wl_surface_attach(surface, buffer, 0, 0);
  wl_surface_damage(surface, 0, 0, w, h);
  wl_surface_commit(surface);
  uint32_t stats[4] = {0};
  avfs_display_shm_stats(stats);
  printf("stats copies=%u bytes=%u skips=%u zerocopy=%u\\n",
         stats[0], stats[1], stats[2], stats[3]);
  printf("pool-drawn\\n");
  fflush(stdout);
  wl_display_disconnect(display);
  return 0;
}
`

test('C/WASI: arena 拡張（複数 arena で大 pool 確保）',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const wasmBytes = compileC(POOL_SOURCE)
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    // 1MiB pool は最初の 256KiB arena に入らず、2つ目へ入る
    const arenas = createDisplayArenaSet(
      [256 * 1024, 2 * 1024 * 1024])
    const channel = createSabChannel({ arenas })
    attachSabChannel(compositor, channel)
    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi', cwd: '/home/user', argv: ['pool'], wasmBytes,
      display: { channel, buffers: [] },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    try {
      const result = await Promise.race([
        proc.exit,
        sleep(30000).then(() => { throw new Error(`timeout: ${out}`) })
      ])
      assert.equal(result.code, 0, out)
      assert.ok(out.includes('zero-copy 0'), out)
      assert.ok(out.includes('pool-drawn'), out)
      const image = compositor.ctx.images.at(-1).image
      assert.equal(image.width, 512)
      assert.deepEqual([...image.data.subarray(0, 4)], [0, 255, 0, 255])
    } finally {
      proc.kill()
    }
  })

test('C/WASI: shared imported memory でゼロコピー pool',
  { skip: !existsSync(sysroot) && 'sysroot が無い' }, async () => {
    const memoryOffset = 8 * 1024 * 1024
    const arenaBytes = 4 * 1024 * 1024
    const wasmBytes = compileC(POOL_SOURCE, {
      extraFlags: [
        '-matomics', '-mbulk-memory',
        '-Wl,--import-memory', '-Wl,--shared-memory',
        `-Wl,--initial-memory=${memoryOffset + arenaBytes}`,
        `-Wl,--max-memory=${memoryOffset + arenaBytes}`,
        '-Wl,--no-check-features'
      ]
    })
    const compositor = new Compositor({ width: 800, height: 600 })
    compositor.ctx = stubCtx()
    const pages = (memoryOffset + arenaBytes) / 65536
    const memory = new WebAssembly.Memory(
      { initial: pages, maximum: pages, shared: true })
    const arena = {
      sab: memory.buffer, memory, memoryOffset,
      baseHandle: 0x10000, slotSize: 64 * 1024,
      slots: arenaBytes / (64 * 1024)
    }
    const channel = createSabChannel({ arena })
    attachSabChannel(compositor, channel)
    const manager = await makeManager()
    let out = ''
    const proc = await manager.spawn({
      runtime: 'wasi', cwd: '/home/user', argv: ['pool-zc'], wasmBytes,
      display: { channel, buffers: [] },
      onStdout: (d) => { out += d },
      onStderr: (d) => { out += `[stderr]${d}` }
    })
    try {
      const result = await Promise.race([
        proc.exit,
        sleep(30000).then(() => { throw new Error(`timeout: ${out}`) })
      ])
      assert.equal(result.code, 0, out)
      assert.ok(out.includes('zero-copy 1'), out)
      // commit 時コピー無し（setup の空 commit 含め copies=0）
      assert.ok(/stats copies=0 bytes=0 skips=[1-9]\d* zerocopy=1/.test(out),
        out)
      const image = compositor.ctx.images.at(-1).image
      assert.equal(image.width, 512)
      assert.deepEqual([...image.data.subarray(0, 4)], [0, 255, 0, 255])
    } finally {
      proc.kill()
    }
  })
