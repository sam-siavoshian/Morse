/* tally — a tiny command-driven program Morse's native tests treat as an
 * unknown binary. It is compiled and stripped at test time, so no symbol names
 * survive; tests find its functions only through what REA recovers (strings,
 * references, call graph, pseudocode) and then work on the running process.
 *
 * Commands, one per line on stdin:
 *   price <cents>   prints "price: <cents after the member discount>"
 *   words <text>    prints "words: <word count>"
 *   quit
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

__attribute__((noinline)) int member_discount(int cents, int percent) {
  volatile int c = cents, p = percent;
  return c - (c * p) / 100;
}

__attribute__((noinline)) static int count_words(const char *s) {
  int n = 0, in = 0;
  for (; *s; s++) {
    if (*s == ' ' || *s == '\t' || *s == '\n') in = 0;
    else if (!in) { in = 1; n++; }
  }
  return n;
}

__attribute__((noinline)) static void cmd_price(const char *arg) {
  printf("price: %d\n", member_discount(atoi(arg), 10));
}

__attribute__((noinline)) static void cmd_words(const char *arg) {
  printf("words: %d\n", count_words(arg));
}

struct command { const char *name; void (*run)(const char *); };
static const struct command COMMANDS[] = { { "price", cmd_price }, { "words", cmd_words } };

int main(void) {
  char line[512];
  setvbuf(stdout, NULL, _IONBF, 0);
  puts("tally ready");
  while (fgets(line, sizeof line, stdin)) {
    line[strcspn(line, "\n")] = 0;
    if (!strcmp(line, "quit")) break;
    char *sp = strchr(line, ' ');
    const char *arg = sp ? (*sp = 0, sp + 1) : "";
    int found = 0;
    for (size_t i = 0; i < sizeof COMMANDS / sizeof *COMMANDS; i++)
      if (!strcmp(line, COMMANDS[i].name)) { COMMANDS[i].run(arg); found = 1; }
    if (!found) printf("unknown command: %s\n", line);
  }
  return 0;
}
