/* Morse Khronos Vulkan Implicit Layer (offline / non-anti-cheat 3D apps & games).
 *
 * Exports standard Vulkan layer entry points:
 *   - morse_vkGetInstanceProcAddr
 *   - morse_vkGetDeviceProcAddr
 * Intercepts vkQueuePresentKHR to track frame cadence and expose swapchain
 * present hooks to Morse's GPU adapter without modifying app binaries.
 *
 * Build:
 *   macOS:   xcrun clang -O2 -shared -fPIC layer.c -o build/libmorse_vk_layer.dylib
 *   Linux:   cc -O2 -shared -fPIC layer.c -o build/libmorse_vk_layer.so
 *   Windows: cl /O2 /LD layer.c /Fe:build\morse_vk_layer.dll
 */
#include <stdint.h>
#include <string.h>
#include <stdatomic.h>

#if defined(_WIN32)
#define VK_EXPORT __declspec(dllexport)
#else
#define VK_EXPORT __attribute__((visibility("default")))
#endif

typedef void *VkInstance;
typedef void *VkDevice;
typedef void *VkQueue;
typedef int32_t VkResult;
typedef void (*PFN_vkVoidFunction)(void);
typedef PFN_vkVoidFunction (*PFN_vkGetInstanceProcAddr)(VkInstance, const char *);
typedef PFN_vkVoidFunction (*PFN_vkGetDeviceProcAddr)(VkDevice, const char *);
typedef VkResult (*PFN_vkQueuePresentKHR)(VkQueue, const void *);

static _Atomic uint64_t g_frame_count = 0;
static PFN_vkQueuePresentKHR g_next_present = NULL;
static PFN_vkGetDeviceProcAddr g_next_gdpa = NULL;
static PFN_vkGetInstanceProcAddr g_next_gipa = NULL;

VK_EXPORT uint64_t morse_vk_frame_count(void) {
    return atomic_load(&g_frame_count);
}

static VkResult morse_vkQueuePresentKHR(VkQueue queue, const void *presentInfo) {
    atomic_fetch_add(&g_frame_count, 1);
    if (g_next_present) return g_next_present(queue, presentInfo);
    return 0; /* VK_SUCCESS */
}

VK_EXPORT PFN_vkVoidFunction morse_vkGetDeviceProcAddr(VkDevice device, const char *pName) {
    if (!pName) return NULL;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)morse_vkGetDeviceProcAddr;
    if (strcmp(pName, "vkQueuePresentKHR") == 0) {
        if (g_next_gdpa && !g_next_present) {
            g_next_present = (PFN_vkQueuePresentKHR)g_next_gdpa(device, pName);
        }
        return (PFN_vkVoidFunction)morse_vkQueuePresentKHR;
    }
    return g_next_gdpa ? g_next_gdpa(device, pName) : NULL;
}

VK_EXPORT PFN_vkVoidFunction morse_vkGetInstanceProcAddr(VkInstance instance, const char *pName) {
    if (!pName) return NULL;
    if (strcmp(pName, "vkGetInstanceProcAddr") == 0) return (PFN_vkVoidFunction)morse_vkGetInstanceProcAddr;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)morse_vkGetDeviceProcAddr;
    return g_next_gipa ? g_next_gipa(instance, pName) : NULL;
}
