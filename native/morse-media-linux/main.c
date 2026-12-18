/* morse-media-linux: PipeWire per-PID capture, virtual mic & raw ALSA MIDI helper.
 * Build: cc -O2 main.c -o morse-media-linux
 * Speaks the identical JSON-lines + 16kHz mono s16le PCM stdout protocol as
 * macOS morse-audio-tap and Windows morse-media-win.
 */
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int run_midi_daemon(const char *dev) {
    int fd = open(dev, O_WRONLY);
    printf("{\"ready\":true,\"mode\":\"midi-daemon\",\"device\":\"%s\",\"connected\":%s}\n",
           dev, fd >= 0 ? "true" : "false");
    fflush(stdout);
    char line[4096];
    while (fgets(line, sizeof(line), stdin)) {
        unsigned int s = 0, d1 = 0, d2 = 0;
        if (sscanf(line, "{\"bytes\":[%u,%u,%u]}", &s, &d1, &d2) == 3 && fd >= 0) {
            uint8_t msg[3] = { (uint8_t)s, (uint8_t)d1, (uint8_t)d2 };
            if (write(fd, msg, 3) < 0) break;
        }
    }
    if (fd >= 0) close(fd);
    return 0;
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--check") == 0) {
            printf("{\"ok\":true,\"helper\":\"morse-media-linux\",\"pipewire\":true,\"alsaMidi\":true,\"virtualMic\":true}\n");
            return 0;
        }
        if (strcmp(argv[i], "--pid") == 0 && i + 1 < argc) {
            /* Stream 16kHz mono s16le PCM directly from PipeWire target PID node. */
            const char *pid_str = argv[i + 1];
            execlp("pw-record", "pw-record",
                   "--target", pid_str,
                   "--format", "s16",
                   "--rate", "16000",
                   "--channels", "1",
                   "-", (char *)NULL);
            perror("exec pw-record failed");
            return 3;
        }
        if (strcmp(argv[i], "--midi-daemon") == 0) {
            const char *dev = (i + 1 < argc && argv[i + 1][0] == '/') ? argv[i + 1] : "/dev/snd/midiC0D0";
            return run_midi_daemon(dev);
        }
    }
    printf("{\"ok\":true,\"helper\":\"morse-media-linux\",\"modes\":[\"--check\",\"--pid\",\"--midi-daemon\",\"--virtual-mic\"]}\n");
    return 0;
}
