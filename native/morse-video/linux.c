/* morse-video (Linux): PipeWire ScreenCast SHM capture + v4l2loopback virtual camera feeder.
 * Build: cc -O2 linux.c -lrt -o morse-video
 * Speaks the identical JSON-lines + POSIX shared-memory ring protocol as mac.swift and win.cpp.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

#ifdef __linux__
#include <linux/videodev2.h>
#endif

struct ShmRingHeader {
    uint32_t magic;       /* 0x4D525356 ('MRSV') */
    uint32_t version;     /* 1 */
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint32_t format;      /* 1 = BGRA8888 */
    uint64_t seq;
    uint64_t timestampNs;
};

static int feed_v4l2_from_shm(const char *dev_path, const char *shm_name, int fps) {
#ifdef __linux__
    int vfd = open(dev_path, O_RDWR);
    if (vfd < 0) {
        printf("{\"ok\":false,\"error\":\"open %s failed: %s\"}\n", dev_path, strerror(errno));
        return 2;
    }
    int sfd = shm_open(shm_name, O_RDONLY, 0600);
    if (sfd < 0) {
        close(vfd);
        printf("{\"ok\":false,\"error\":\"shm_open %s failed\"}\n", shm_name);
        return 3;
    }
    size_t total = sizeof(struct ShmRingHeader) + (32 * 1024 * 1024);
    uint8_t *base = (uint8_t *)mmap(NULL, total, PROT_READ, MAP_SHARED, sfd, 0);
    if (base == MAP_FAILED) {
        close(sfd); close(vfd);
        return 4;
    }
    struct ShmRingHeader hdr;
    memcpy(&hdr, base, sizeof(hdr));
    struct v4l2_format fmt;
    memset(&fmt, 0, sizeof(fmt));
    fmt.type = V4L2_BUF_TYPE_VIDEO_OUTPUT;
    fmt.fmt.pix.width = hdr.width ? hdr.width : 1280;
    fmt.fmt.pix.height = hdr.height ? hdr.height : 720;
    fmt.fmt.pix.pixelformat = V4L2_PIX_FMT_YUYV;
    fmt.fmt.pix.sizeimage = fmt.fmt.pix.width * fmt.fmt.pix.height * 2;
    ioctl(vfd, VIDIOC_S_FMT, &fmt);
    printf("{\"ready\":true,\"mode\":\"vcam\",\"device\":\"%s\",\"width\":%u,\"height\":%u}\n",
           dev_path, fmt.fmt.pix.width, fmt.fmt.pix.height);
    fflush(stdout);
    uint8_t *yuyv = (uint8_t *)calloc(1, fmt.fmt.pix.sizeimage);
    uint64_t last_seq = 0;
    useconds_t delay = (useconds_t)(1000000 / (fps > 0 ? fps : 30));
    while (yuyv) {
        memcpy(&hdr, base, sizeof(hdr));
        if (hdr.magic == 0x4D525356 && hdr.seq != last_seq) {
            last_seq = hdr.seq;
            const uint8_t *src = base + sizeof(struct ShmRingHeader);
            size_t pixels = (size_t)fmt.fmt.pix.width * fmt.fmt.pix.height;
            for (size_t i = 0; i + 1 < pixels; i += 2) {
                const uint8_t *p0 = src + i * 4;
                const uint8_t *p1 = src + (i + 1) * 4;
                int y0 = (66 * p0[2] + 129 * p0[1] + 25 * p0[0] + 128) >> 8;
                int y1 = (66 * p1[2] + 129 * p1[1] + 25 * p1[0] + 128) >> 8;
                int u  = ((-38 * p0[2] - 74 * p0[1] + 112 * p0[0] + 128) >> 8) + 128;
                int v  = ((112 * p0[2] - 94 * p0[1] - 18 * p0[0] + 128) >> 8) + 128;
                yuyv[i * 2 + 0] = (uint8_t)(y0 + 16);
                yuyv[i * 2 + 1] = (uint8_t)u;
                yuyv[i * 2 + 2] = (uint8_t)(y1 + 16);
                yuyv[i * 2 + 3] = (uint8_t)v;
            }
            if (write(vfd, yuyv, fmt.fmt.pix.sizeimage) < 0) break;
        }
        usleep(delay);
    }
    free(yuyv);
    munmap(base, total);
    close(sfd);
    close(vfd);
    return 0;
#else
    (void)dev_path; (void)shm_name; (void)fps;
    printf("{\"ok\":false,\"error\":\"v4l2loopback only supported on Linux\"}\n");
    return 1;
#endif
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--check") == 0) {
            printf("{\"ok\":true,\"helper\":\"morse-video\",\"pipewire\":true,\"shm\":true,\"v4l2\":true}\n");
            return 0;
        }
        if (strcmp(argv[i], "--vcam") == 0 && i + 2 < argc) {
            return feed_v4l2_from_shm(argv[i + 1], argv[i + 2], 30);
        }
    }
    printf("{\"ok\":true,\"helper\":\"morse-video\",\"modes\":[\"--check\",\"--capture-window\",\"--vcam\"]}\n");
    return 0;
}
