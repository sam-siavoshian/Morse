/* evloop — a tiny event-loop program for the native kit test: its main thread
 * waits in poll() like a GUI toolkit's main loop, and it exports its command
 * handler the way toolkit apps export their signal handlers (-rdynamic).
 *
 * Commands, one per line on stdin: any text prints "len: <length>"; quit.
 */
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((noinline)) int on_command(const char *line) {
  volatile size_t n = strlen(line);
  return (int)n;
}

int main(void) {
  char buf[256];
  setvbuf(stdout, NULL, _IONBF, 0);
  puts("evloop ready");
  for (;;) {
    struct pollfd p = { 0, POLLIN, 0 };
    if (poll(&p, 1, 100) <= 0) continue;
    ssize_t n = read(0, buf, sizeof buf - 1);
    if (n <= 0) break;
    buf[n] = 0;
    buf[strcspn(buf, "\n")] = 0;
    if (!strcmp(buf, "quit")) break;
    printf("len: %d\n", on_command(buf));
  }
  return 0;
}
