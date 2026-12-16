/* ELF 共有FSアクセス検証用。候補パスへ書き、候補パスから読んで報告する。 */
#include <stdio.h>
#include <string.h>

static void try_write(const char *path, const char *data) {
  FILE *f = fopen(path, "w");
  if (!f) { printf("write %s: FAIL\n", path); return; }
  fputs(data, f);
  fclose(f);
  printf("write %s: ok\n", path);
}

static void try_read(const char *path) {
  char buf[128] = {0};
  FILE *f = fopen(path, "r");
  if (!f) { printf("read %s: FAIL\n", path); return; }
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  printf("read %s: %zu bytes [%s]\n", path, n, buf);
}

int main(void) {
  printf("fs-test start\n");
  try_read("elf-in.txt");
  try_read("/project/elf-in.txt");
  try_read("/home/user/workspace/elf-in.txt");
  try_write("elf-out.txt", "from-elf-relative");
  try_write("/project/elf-out.txt", "from-elf-project");
  try_write("/home/user/workspace/elf-out.txt", "from-elf-abs");
  printf("fs-test done\n");
  return 0;
}
