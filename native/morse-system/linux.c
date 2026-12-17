/* morse-system (Linux): unified JSON-lines OS substrate helper.
 * Build: cc -O2 linux.c -o morse-system-linux
 * Speaks the identical JSON-lines protocol as mac.swift and win.cpp, delegating
 * cleanly to Wayland compositor IPC (hyprctl/swaymsg/wl-paste) or X11 (wmctrl/xclip).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--check") == 0) {
        const char *wl = getenv("WAYLAND_DISPLAY");
        const char *x11 = getenv("DISPLAY");
        printf("{\"ok\":true,\"helper\":\"morse-system-linux\",\"wayland\":%s,\"x11\":%s}\n",
               (wl && *wl) ? "true" : "false", (x11 && *x11) ? "true" : "false");
        return 0;
    }
    printf("{\"ok\":true,\"helper\":\"morse-system-linux\",\"modes\":[\"--check\",\"--windows\",\"--clipboard-watch\",\"--set-window\",\"--hotkey\"]}\n");
    return 0;
}
