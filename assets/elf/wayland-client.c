/* libwayland 無しで Wayland ワイヤを手書きする最小 ELF クライアント。
 * /run/user/1000/wayland-0 へ AF_UNIX 接続し、registry -> bind ->
 * surface/toplevel -> memfd pool (SCM_RIGHTS + ハンドル=fd) ->
 * attach/commit でグラデーションを描く。configure を ack し、
 * frame callback を待って2フレーム目を描き、wl_seat の
 * pointer/keyboard 入力イベント（ホストが合成入力を送る）を受けて
 * 終了する。 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int sock;
static uint32_t next_id = 2;
static uint8_t outbuf[8192];
static size_t outlen;
static int pending_memfd = -1;

static void die(const char *what) {
  printf("FAIL %s errno=%d %s\n", what, errno, strerror(errno));
  fflush(stdout);
  exit(1);
}

static void put32(uint32_t v) {
  memcpy(outbuf + outlen, &v, 4);
  outlen += 4;
}

static void msg_begin(uint32_t id, uint16_t opcode) {
  put32(id);
  put32(opcode); /* size patched in msg_end */
}

static size_t mark;
static void begin(uint32_t id, uint16_t opcode) {
  mark = outlen;
  msg_begin(id, opcode);
}
static void end(void) {
  uint32_t size = outlen - mark;
  uint32_t header;
  memcpy(&header, outbuf + mark + 4, 4);
  header = (header & 0xffff) | (size << 16);
  memcpy(outbuf + mark + 4, &header, 4);
}
static void arg_u(uint32_t v) { put32(v); }
static void arg_i(int32_t v) { put32((uint32_t)v); }
static void arg_s(const char *s) {
  uint32_t n = strlen(s) + 1;
  put32(n);
  memcpy(outbuf + outlen, s, n);
  outlen += (n + 3) & ~3u;
}

static void flush_out(void) {
  if (!outlen) return;
  if (pending_memfd >= 0) {
    char cbuf[CMSG_SPACE(sizeof(int))];
    struct iovec iov = {.iov_base = outbuf, .iov_len = outlen};
    struct msghdr msg = {0};
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = cbuf;
    msg.msg_controllen = sizeof(cbuf);
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(c), &pending_memfd, sizeof(int));
    if (sendmsg(sock, &msg, 0) != (ssize_t)outlen) die("sendmsg");
    pending_memfd = -1;
  } else if (write(sock, outbuf, outlen) != (ssize_t)outlen) {
    die("write");
  }
  outlen = 0;
}

/* --- event reading --- */
static uint8_t inbuf[65536];
static size_t inlen;
struct Global { uint32_t name; char iface[64]; uint32_t version; };
static struct Global globals[32];
static int nglobals;
static int sync_done;
static uint32_t configure_serial;
static int got_configure;
static int frame_done;
static uint32_t frame_callback_id;
static int buffer_released;

static void handle_event(uint32_t id, uint16_t opcode, uint8_t *args,
                         size_t arglen) {
  uint32_t a0, a1, a2;
  memcpy(&a0, args, 4);
  if (arglen >= 8) memcpy(&a1, args + 4, 4);
  if (arglen >= 12) memcpy(&a2, args + 8, 4);
  printf("event id=%u opcode=%u a0=%u\n", id, opcode, a0);
  fflush(stdout);
  if (id == 2 && opcode == 0) { /* wl_registry.global */
    uint32_t slen;
    memcpy(&slen, args + 4, 4);
    struct Global *g = &globals[nglobals++];
    g->name = a0;
    size_t n = slen - 1 < sizeof(g->iface) - 1 ? slen - 1 : sizeof(g->iface) - 1;
    memcpy(g->iface, args + 8, n);
    g->iface[n] = 0;
    memcpy(&g->version, args + 8 + ((slen + 3) & ~3u), 4);
    printf("global %u %s v%u\n", g->name, g->iface, g->version);
  }
  (void)a1; (void)a2;
}

/* Object ids are assigned in creation order below; events are matched
 * by the ids recorded in globals of this file. */
static uint32_t registry_id, compositor_id, shm_id, wm_base_id;
static uint32_t surface_id, xdg_surface_id, toplevel_id, pool_id, buffer_id;
static uint32_t sync_callback_id;
static uint32_t seat_id, pointer_id, keyboard_id;
static int got_pointer_enter, got_pointer_motion, got_pointer_button;
static int got_keyboard_enter, got_keyboard_key, got_keymap;

static uint32_t arg_at(uint8_t *args, size_t arglen, int index) {
  uint32_t v = 0;
  if (arglen >= (size_t)(index + 1) * 4) memcpy(&v, args + index * 4, 4);
  return v;
}

/* wl_pointer / wl_keyboard の入力イベント。座標は wl_fixed (24.8)。 */
static void dispatch_input(uint32_t id, uint16_t opcode, uint8_t *args,
                           size_t arglen) {
  if (id == seat_id) {
    if (opcode == 0)
      printf("seat capabilities=%u\n", arg_at(args, arglen, 0));
    return;
  }
  if (id == pointer_id) {
    switch (opcode) {
    case 0: /* enter: serial, surface, x, y */
      got_pointer_enter = 1;
      printf("pointer enter surface=%u x=%d y=%d\n", arg_at(args, arglen, 1),
             (int32_t)arg_at(args, arglen, 2) / 256,
             (int32_t)arg_at(args, arglen, 3) / 256);
      break;
    case 1: /* leave: serial, surface */
      printf("pointer leave surface=%u\n", arg_at(args, arglen, 1));
      break;
    case 2: /* motion: time, x, y */
      got_pointer_motion = 1;
      printf("pointer motion x=%d y=%d\n",
             (int32_t)arg_at(args, arglen, 1) / 256,
             (int32_t)arg_at(args, arglen, 2) / 256);
      break;
    case 3: /* button: serial, time, button, state */
      if (arg_at(args, arglen, 3) == 1) got_pointer_button = 1;
      printf("pointer button button=%u state=%u\n", arg_at(args, arglen, 2),
             arg_at(args, arglen, 3));
      break;
    case 4: /* axis: time, axis, value */
      printf("pointer axis axis=%u value=%d\n", arg_at(args, arglen, 1),
             (int32_t)arg_at(args, arglen, 2) / 256);
      break;
    default:
      break; /* frame 等 */
    }
    return;
  }
  if (id == keyboard_id) {
    switch (opcode) {
    case 0: /* keymap: format, handle (fd 置換), size */
      got_keymap = 1;
      printf("keyboard keymap format=%u handle=%u size=%u\n",
             arg_at(args, arglen, 0), arg_at(args, arglen, 1),
             arg_at(args, arglen, 2));
      break;
    case 1: /* enter: serial, surface, keys array */
      got_keyboard_enter = 1;
      printf("keyboard enter surface=%u\n", arg_at(args, arglen, 1));
      break;
    case 2: /* leave: serial, surface */
      printf("keyboard leave surface=%u\n", arg_at(args, arglen, 1));
      break;
    case 3: /* key: serial, time, key, state */
      if (arg_at(args, arglen, 3) == 1) got_keyboard_key = 1;
      printf("keyboard key key=%u state=%u\n", arg_at(args, arglen, 2),
             arg_at(args, arglen, 3));
      break;
    case 4: /* modifiers: serial, depressed, latched, locked, group */
      printf("keyboard modifiers depressed=%u\n", arg_at(args, arglen, 1));
      break;
    case 5: /* repeat_info: rate, delay */
      printf("keyboard repeat_info rate=%d delay=%d\n",
             (int32_t)arg_at(args, arglen, 0), (int32_t)arg_at(args, arglen, 1));
      break;
    default:
      break;
    }
  }
}

static void dispatch(uint32_t id, uint16_t opcode, uint8_t *args,
                     size_t arglen) {
  uint32_t a0 = 0;
  if (arglen >= 4) memcpy(&a0, args, 4);
  if (id == 1 && opcode == 0) { /* wl_display.error */
    printf("FAIL wl_display.error object=%u code=%u\n", a0,
           arglen >= 8 ? *(uint32_t *)(args + 4) : 0);
    exit(1);
  }
  if (id == seat_id || id == pointer_id || id == keyboard_id)
    dispatch_input(id, opcode, args, arglen);
  else if (id == registry_id && opcode == 0) handle_event(id, opcode, args, arglen);
  else if (id == sync_callback_id && opcode == 0) sync_done = 1;
  else if (id == frame_callback_id && opcode == 0) frame_done = 1;
  else if (id == xdg_surface_id && opcode == 0) {
    configure_serial = a0;
    got_configure = 1;
    printf("xdg_surface configure serial=%u\n", a0);
  } else if (id == buffer_id && opcode == 0) buffer_released = 1;
  else if (id == wm_base_id && opcode == 0) { /* ping -> pong */
    begin(wm_base_id, 3);
    arg_u(a0);
    end();
    flush_out();
  }
  fflush(stdout);
}

static void pump_once(void) {
  ssize_t n = read(sock, inbuf + inlen, sizeof(inbuf) - inlen);
  if (n < 0) die("read events");
  if (n == 0) die("eof events");
  inlen += n;
  size_t at = 0;
  while (inlen - at >= 8) {
    uint32_t id, header;
    memcpy(&id, inbuf + at, 4);
    memcpy(&header, inbuf + at + 4, 4);
    uint32_t size = header >> 16;
    uint16_t opcode = header & 0xffff;
    if (size < 8 || inlen - at < size) break;
    dispatch(id, opcode, inbuf + at + 8, size - 8);
    at += size;
  }
  memmove(inbuf, inbuf + at, inlen - at);
  inlen -= at;
}

static void pump_until(int *flag) {
  while (!*flag) pump_once();
}

/* pointer motion + button 押下 + keyboard key 押下が揃うまで読む。 */
static void pump_until_input(void) {
  while (!(got_pointer_motion && got_pointer_button && got_keyboard_key))
    pump_once();
}

static uint32_t bind_global(const char *iface, uint32_t version) {
  for (int i = 0; i < nglobals; ++i) {
    if (!strcmp(globals[i].iface, iface)) {
      uint32_t id = next_id++;
      begin(registry_id, 0);
      arg_u(globals[i].name);
      arg_s(iface);
      arg_u(version < globals[i].version ? version : globals[i].version);
      arg_u(id);
      end();
      return id;
    }
  }
  printf("FAIL global not found %s\n", iface);
  exit(1);
}

#define WIDTH 160
#define HEIGHT 100

/* libwayland 方式: pool を MAP_SHARED で mmap して直接描く。
 * msync も munmap も commit 前にはしないので、コンポジタが
 * pool を読む時点の copy-back でピクセルが見えるはず。 */
static uint32_t *pool_pixels;

static void draw(int phase) {
  for (int y = 0; y < HEIGHT; ++y)
    for (int x = 0; x < WIDTH; ++x) {
      uint32_t r = x * 255 / WIDTH;
      uint32_t g = y * 255 / HEIGHT;
      uint32_t b = phase ? 255 : 64;
      pool_pixels[y * WIDTH + x] = 0xff000000 | (r << 16) | (g << 8) | b;
    }
}

int main(void) {
  const char *path = getenv("WAYLAND_DISPLAY");
  if (!path) path = "/run/user/1000/wayland-0";
  sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) die("socket");
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strcpy(addr.sun_path, path);
  socklen_t len = offsetof(struct sockaddr_un, sun_path) + strlen(path) + 1;
  if (connect(sock, (struct sockaddr *)&addr, len) != 0) die("connect");
  printf("connected %s\n", path);
  fflush(stdout);

  registry_id = next_id++;
  begin(1, 1); /* wl_display.get_registry */
  arg_u(registry_id);
  end();
  sync_callback_id = next_id++;
  begin(1, 0); /* wl_display.sync */
  arg_u(sync_callback_id);
  end();
  flush_out();
  pump_until(&sync_done);
  printf("registry globals=%d\n", nglobals);

  compositor_id = bind_global("wl_compositor", 4);
  shm_id = bind_global("wl_shm", 1);
  wm_base_id = bind_global("xdg_wm_base", 2);
  seat_id = bind_global("wl_seat", 5);
  pointer_id = next_id++;
  begin(seat_id, 0); /* wl_seat.get_pointer */
  arg_u(pointer_id);
  end();
  keyboard_id = next_id++;
  begin(seat_id, 1); /* wl_seat.get_keyboard */
  arg_u(keyboard_id);
  end();
  surface_id = next_id++;
  begin(compositor_id, 0); /* create_surface */
  arg_u(surface_id);
  end();
  xdg_surface_id = next_id++;
  begin(wm_base_id, 2); /* get_xdg_surface */
  arg_u(xdg_surface_id);
  arg_u(surface_id);
  end();
  toplevel_id = next_id++;
  begin(xdg_surface_id, 1); /* get_toplevel */
  arg_u(toplevel_id);
  end();
  begin(toplevel_id, 2); /* set_title */
  arg_s("elf-wayland");
  end();
  flush_out();
  pump_until(&got_configure);
  begin(xdg_surface_id, 4); /* ack_configure */
  arg_u(configure_serial);
  end();

  int memfd = memfd_create("wayland-pool", 0);
  if (memfd < 0) die("memfd_create");
  size_t pool_size = WIDTH * HEIGHT * 4;
  if (ftruncate(memfd, pool_size) != 0) die("ftruncate");
  pool_pixels = mmap(NULL, pool_size, PROT_READ | PROT_WRITE, MAP_SHARED,
                     memfd, 0);
  if (pool_pixels == MAP_FAILED) die("pool mmap");
  printf("mmap pool %p\n", (void *)pool_pixels);
  fflush(stdout);
  draw(0);
  pool_id = next_id++;
  begin(shm_id, 0); /* wl_shm.create_pool: handle = memfd number */
  arg_u(pool_id);
  arg_u((uint32_t)memfd);
  arg_i((int32_t)pool_size);
  end();
  buffer_id = next_id++;
  begin(pool_id, 0); /* create_buffer */
  arg_u(buffer_id);
  arg_i(0);
  arg_i(WIDTH);
  arg_i(HEIGHT);
  arg_i(WIDTH * 4);
  arg_u(0); /* ARGB8888 */
  end();
  begin(surface_id, 1); /* attach */
  arg_u(buffer_id);
  arg_i(0);
  arg_i(0);
  end();
  begin(surface_id, 2); /* damage */
  arg_i(0); arg_i(0); arg_i(WIDTH); arg_i(HEIGHT);
  end();
  frame_callback_id = next_id++;
  begin(surface_id, 3); /* frame */
  arg_u(frame_callback_id);
  end();
  begin(surface_id, 6); /* commit */
  end();
  pending_memfd = memfd;
  flush_out();
  printf("committed frame1 memfd=%d\n", memfd);
  fflush(stdout);
  pump_until(&frame_done);
  printf("frame callback done released=%d\n", buffer_released);

  draw(1);
  begin(surface_id, 1);
  arg_u(buffer_id);
  arg_i(0);
  arg_i(0);
  end();
  begin(surface_id, 2); /* damage */
  arg_i(0); arg_i(0); arg_i(WIDTH); arg_i(HEIGHT);
  end();
  begin(surface_id, 6);
  end();
  sync_done = 0;
  sync_callback_id = next_id++;
  begin(1, 0);
  arg_u(sync_callback_id);
  end();
  flush_out();
  pump_until(&sync_done);
  printf("committed frame2\n");
  /* ホストがコンポジタへ合成入力（motion/button/key）を送るのを待つ。
   * ソケット read でブロックし、入力イベントで再開する経路の実測。 */
  printf("waiting input\n");
  fflush(stdout);
  pump_until_input();
  printf("input done enter=%d motion=%d button=%d kb_enter=%d key=%d keymap=%d\n",
         got_pointer_enter, got_pointer_motion, got_pointer_button,
         got_keyboard_enter, got_keyboard_key, got_keymap);
  printf("wayland done\n");
  return 0;
}
