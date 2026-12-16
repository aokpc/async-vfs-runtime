/* libX11無しでX11ワイヤを手書きする最小ELFクライアント。
 * DISPLAY=:0 相当の /tmp/.X11-unix/X0 へ接続し、青いwindowを
 * XWaylandシム経由で表示する。motion/button/keyを受けて終了。 */
#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int sock;
static void die(const char *what) {
  printf("FAIL %s errno=%d %s\n", what, errno, strerror(errno));
  fflush(stdout); exit(1);
}
static void write_all(const void *buf, size_t len) {
  const uint8_t *p = buf;
  while (len) {
    ssize_t n = write(sock, p, len);
    if (n <= 0) die("write");
    p += n; len -= n;
  }
}
static void read_all(void *buf, size_t len) {
  uint8_t *p = buf;
  while (len) {
    ssize_t n = read(sock, p, len);
    if (n <= 0) die("read");
    p += n; len -= n;
  }
}
static void req(uint8_t opcode, uint8_t data, uint16_t words,
                const uint32_t *args, int nargs) {
  uint8_t buf[64] = {0};
  buf[0] = opcode; buf[1] = data;
  memcpy(buf + 2, &words, 2);
  for (int i = 0; i < nargs; i++) memcpy(buf + 4 + i * 4, &args[i], 4);
  write_all(buf, words * 4);
}

int main(void) {
  const char *display = getenv("DISPLAY");
  if (!display) display = ":0";
  sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) die("socket");
  struct sockaddr_un addr = {0};
  addr.sun_family = AF_UNIX;
  strcpy(addr.sun_path, "/tmp/.X11-unix/X0");
  socklen_t len = offsetof(struct sockaddr_un, sun_path) +
                  strlen(addr.sun_path) + 1;
  if (connect(sock, (struct sockaddr *)&addr, len) != 0) die("connect");
  printf("connected DISPLAY=%s /tmp/.X11-unix/X0\n", display);
  fflush(stdout);

  uint8_t setup[12] = {0};
  setup[0] = 'l';
  uint16_t major = 11;
  memcpy(setup + 2, &major, 2);
  write_all(setup, sizeof(setup));
  uint8_t head[8];
  read_all(head, sizeof(head));
  if (head[0] != 1) { printf("FAIL X11 setup status=%u\n", head[0]); return 1; }
  uint16_t extra_words;
  memcpy(&extra_words, head + 6, 2);
  uint8_t *reply = malloc(extra_words * 4);
  read_all(reply, extra_words * 4);
  free(reply);
  printf("x11 setup done\n");

  const uint32_t win = 0x400001, gc = 0x400002, root = 0x20;
  /* CreateWindow: depth24, parent root, 160x100, visual 0x21 */
  uint8_t create[32] = {0};
  create[0] = 1; create[1] = 24;
  uint16_t words = 8; memcpy(create + 2, &words, 2);
  uint32_t vals[] = {win, root, 0, 0};
  memcpy(create + 4, vals, sizeof(vals));
  uint16_t dims[] = {160, 100, 0, 1}; /* w,h,border,class InputOutput */
  memcpy(create + 16, dims, sizeof(dims));
  uint32_t visual = 0x21; memcpy(create + 24, &visual, 4);
  write_all(create, sizeof(create));

  /* ChangeWindowAttributes: CWEventMask */
  uint32_t event_mask = (1u << 2) | (1u << 6) | (1u << 15); /* ButtonPress, PointerMotion, Exposure */
  event_mask |= 1u << 0; /* KeyPress */
  uint32_t change[] = {win, 0x800, event_mask};
  req(2, 0, 4, change, 3);

  /* ChangeProperty WM_NAME="elf-x11" (atom 39, STRING 31, format8) */
  uint8_t prop[32] = {0};
  prop[0] = 18; prop[1] = 0; /* Replace */
  words = 8; memcpy(prop + 2, &words, 2);
  uint32_t pargs[] = {win, 39, 31};
  memcpy(prop + 4, pargs, sizeof(pargs));
  prop[16] = 8;
  uint32_t n = 7; memcpy(prop + 20, &n, 4);
  memcpy(prop + 24, "elf-x11", 7);
  write_all(prop, sizeof(prop));

  req(8, 0, 2, &win, 1); /* MapWindow */
  /* CreateGC: foreground blue, background white */
  uint32_t gcargs[] = {gc, win, (1u << 2) | (1u << 3), 0x2040c0, 0xffffff};
  req(55, 0, 6, gcargs, 5);
  /* PolyFillRectangle 全面 */
  uint8_t fill[20] = {0};
  fill[0] = 70; words = 5; memcpy(fill + 2, &words, 2);
  memcpy(fill + 4, &win, 4); memcpy(fill + 8, &gc, 4);
  int16_t xy[] = {0, 0}; uint16_t wh[] = {160, 100};
  memcpy(fill + 12, xy, 4); memcpy(fill + 16, wh, 4);
  write_all(fill, sizeof(fill));
  printf("x11 window mapped\nwaiting input\n");
  fflush(stdout);

  int got_motion = 0, got_button = 0, got_key = 0;
  while (!(got_motion && got_button && got_key)) {
    uint8_t ev[32];
    read_all(ev, sizeof(ev));
    uint8_t type = ev[0] & 0x7f;
    printf("x11 event type=%u detail=%u\n", type, ev[1]);
    fflush(stdout);
    if (type == 6) got_motion = 1;
    else if (type == 4) got_button = 1;
    else if (type == 2) got_key = 1;
    else if (type == 0) { printf("FAIL x11 error code=%u\n", ev[1]); return 1; }
  }
  printf("input done motion=%d button=%d key=%d\nx11 done\n",
         got_motion, got_button, got_key);
  return 0;
}
