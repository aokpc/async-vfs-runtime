/* AF_INET localhost サンプル。同一プロセス内で TCP echo と
 * UDP 送受信を行い、結果を表示する。127.0.0.1 のみ。 */
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

static struct sockaddr_in addr127(int port) {
  struct sockaddr_in a;
  memset(&a, 0, sizeof(a));
  a.sin_family = AF_INET;
  a.sin_port = htons(port);
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return a;
}

static int sock_port(int fd) {
  struct sockaddr_in a;
  socklen_t len = sizeof(a);
  getsockname(fd, (struct sockaddr *)&a, &len);
  return ntohs(a.sin_port);
}

int main(void) {
  /* TCP: listen -> connect -> accept -> echo */
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in any = addr127(0);
  bind(srv, (struct sockaddr *)&any, sizeof(any));
  listen(srv, 4);
  int port = sock_port(srv);
  int cli = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in dest = addr127(port);
  connect(cli, (struct sockaddr *)&dest, sizeof(dest));
  int conn = accept(srv, NULL, NULL);
  const char *msg = "hello-tcp";
  send(cli, msg, strlen(msg), 0);
  char buf[128];
  ssize_t n = recv(conn, buf, sizeof(buf) - 1, 0);
  buf[n] = 0;
  send(conn, buf, n, 0);
  n = recv(cli, buf, sizeof(buf) - 1, 0);
  buf[n] = 0;
  printf("tcp echo: %s\n", buf);
  close(conn);
  close(cli);
  close(srv);

  /* UDP: bind -> sendto self -> recvfrom */
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  bind(udp, (struct sockaddr *)&any, sizeof(any));
  struct sockaddr_in self = addr127(sock_port(udp));
  const char *umsg = "hello-udp";
  sendto(udp, umsg, strlen(umsg), 0, (struct sockaddr *)&self, sizeof(self));
  n = recvfrom(udp, buf, sizeof(buf) - 1, 0, NULL, NULL);
  buf[n] = 0;
  printf("udp echo: %s\n", buf);
  close(udp);
  return 0;
}
