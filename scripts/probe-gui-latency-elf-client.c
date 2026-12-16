/* GUI 応答速度計測用 ELF Wayland クライアント（手書きワイヤ）。
 * forks/blink/verify/wayland-client.c を土台に、入力→再描画→
 * frame callback→再描画の往復を N 回繰り返す形へ変えたもの。
 * 使い方: probe-elf-client <width> <height> <iterations>
 * プロトコル: 初期描画+frame callback 後に "READY"、各往復の
 * 完了（2回目の frame callback 受信）ごとに "DONE <i>" を出す。
 * ホストは READY/DONE を見て pointer button 押下を注入する。 */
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

static size_t mark;
static void begin(uint32_t id, uint16_t opcode) {
  mark = outlen;
  put32(id);
  put32(opcode); /* size patched in end */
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
static int button_presses;

static uint32_t registry_id, compositor_id, shm_id, wm_base_id;
static uint32_t surface_id, xdg_surface_id, toplevel_id, pool_id;
static uint32_t buffer_id[2];
static uint32_t sync_callback_id;
static uint32_t seat_id, pointer_id, keyboard_id;

static uint32_t arg_at(uint8_t *args, size_t arglen, int index) {
  uint32_t v = 0;
  if (arglen >= (size_t)(index + 1) * 4) memcpy(&v, args + index * 4, 4);
  return v;
}

static void dispatch(uint32_t id, uint16_t opcode, uint8_t *args,
                     size_t arglen) {
  uint32_t a0 = arg_at(args, arglen, 0);
  if (id == 1 && opcode == 0) { /* wl_display.error */
    printf("FAIL wl_display.error object=%u code=%u\n", a0,
           arg_at(args, arglen, 1));
    fflush(stdout);
    exit(1);
  }
  if (id == registry_id && opcode == 0) { /* wl_registry.global */
    uint32_t slen = arg_at(args, arglen, 1);
    struct Global *g = &globals[nglobals++];
    g->name = a0;
    size_t n = slen - 1 < sizeof(g->iface) - 1 ? slen - 1
                                               : sizeof(g->iface) - 1;
    memcpy(g->iface, args + 8, n);
    g->iface[n] = 0;
    memcpy(&g->version, args + 8 + ((slen + 3) & ~3u), 4);
  } else if (id == sync_callback_id && opcode == 0) {
    sync_done = 1;
  } else if (id == frame_callback_id && opcode == 0) {
    frame_done = 1;
  } else if (id == xdg_surface_id && opcode == 0) {
    configure_serial = a0;
    got_configure = 1;
  } else if (id == pointer_id && opcode == 3) { /* button */
    if (arg_at(args, arglen, 3) == 1) button_presses++;
  } else if (id == wm_base_id && opcode == 0) { /* ping -> pong */
    begin(wm_base_id, 3);
    arg_u(a0);
    end();
    flush_out();
  }
  /* enter/motion/keymap/release 等は数えるだけ・無視 */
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
  fflush(stdout);
  exit(1);
}

static int width, height;
static uint32_t *pool_pixels;
static int current_buffer;

static void draw_and_commit(uint32_t color) {
  int i = current_buffer;
  current_buffer = 1 - i;
  uint32_t *px = pool_pixels + (size_t)i * width * height;
  for (int p = 0; p < width * height; p++) px[p] = color;
  begin(surface_id, 1); /* attach */
  arg_u(buffer_id[i]);
  arg_i(0);
  arg_i(0);
  end();
  begin(surface_id, 2); /* damage */
  arg_i(0); arg_i(0); arg_i(width); arg_i(height);
  end();
  frame_done = 0;
  frame_callback_id = next_id++;
  begin(surface_id, 3); /* frame */
  arg_u(frame_callback_id);
  end();
  begin(surface_id, 6); /* commit */
  end();
  flush_out();
}

int main(int argc, char **argv) {
  width = argc > 1 ? atoi(argv[1]) : 320;
  height = argc > 2 ? atoi(argv[2]) : 200;
  int iterations = argc > 3 ? atoi(argv[3]) : 50;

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
  arg_s("elf-latency");
  end();
  flush_out();
  pump_until(&got_configure);
  begin(xdg_surface_id, 4); /* ack_configure */
  arg_u(configure_serial);
  end();

  int memfd = memfd_create("wayland-pool", 0);
  if (memfd < 0) die("memfd_create");
  size_t pool_size = (size_t)width * height * 4 * 2;
  if (ftruncate(memfd, pool_size) != 0) die("ftruncate");
  pool_pixels = mmap(NULL, pool_size, PROT_READ | PROT_WRITE, MAP_SHARED,
                     memfd, 0);
  if (pool_pixels == MAP_FAILED) die("pool mmap");
  pool_id = next_id++;
  begin(shm_id, 0); /* wl_shm.create_pool: handle = memfd number */
  arg_u(pool_id);
  arg_u((uint32_t)memfd);
  arg_i((int32_t)pool_size);
  end();
  for (int i = 0; i < 2; i++) {
    buffer_id[i] = next_id++;
    begin(pool_id, 0); /* create_buffer */
    arg_u(buffer_id[i]);
    arg_i(i * width * height * 4);
    arg_i(width);
    arg_i(height);
    arg_i(width * 4);
    arg_u(0); /* ARGB8888 */
    end();
  }
  pending_memfd = memfd;
  draw_and_commit(0xff204060u);
  pump_until(&frame_done);
  printf("READY\n");
  fflush(stdout);

  for (int i = 0; i < iterations; i++) {
    int target = button_presses + 1;
    while (button_presses < target) pump_once();
    draw_and_commit(i % 2 ? 0xff00ff00u : 0xffff0000u);
    pump_until(&frame_done);
    draw_and_commit(i % 2 ? 0xffff0000u : 0xff00ff00u);
    pump_until(&frame_done);
    printf("DONE %d\n", i);
    fflush(stdout);
  }
  printf("ALLDONE\n");
  fflush(stdout);
  return 0;
}
