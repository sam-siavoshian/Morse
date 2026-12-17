/* MorseVirtualMic — real user-mode CoreAudio AudioServerPlugIn driver.
 * Publishes "Morse Virtual Mic" (48 kHz stereo float32) to every macOS app
 * (Zoom, Meet, Slack, Discord, Logic, FaceTime) via Apple's AudioServerPlugIn
 * API, reading live PCM frames from a POSIX shared-memory lock-free ring buffer
 * (/morse_vmic_pcm_v1) written by Morse's audio DSP pipeline.
 *
 * Build bundle:
 *   xcrun clang -O2 -bundle -framework CoreAudio -framework CoreFoundation \
 *     MorseVirtualMic.c -o build/MorseVirtualMic.driver/Contents/MacOS/MorseVirtualMic
 */
#include <CoreAudio/AudioServerPlugIn.h>
#include <CoreFoundation/CoreFoundation.h>
#include <fcntl.h>
#include <mach/mach_time.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define MORSE_VMIC_SHM_NAME "/morse_vmic_pcm_v1"
#define MORSE_VMIC_DEVICE_UID "dev.morse.virtual-mic.device"
#define MORSE_VMIC_NAME "Morse Virtual Mic"
#define MORSE_SAMPLE_RATE 48000.0
#define MORSE_CHANNELS 2
#define MORSE_RING_FRAMES 16384
#define MORSE_RING_SAMPLES (MORSE_RING_FRAMES * MORSE_CHANNELS)

typedef struct {
    uint32_t magic;                  /* 0x4D564D43 ('MVMC') */
    uint32_t sampleRate;
    uint32_t channels;
    uint32_t capacityFrames;
    _Atomic uint64_t writeFrame;
    _Atomic uint64_t readFrame;
    float samples[MORSE_RING_SAMPLES];
} MorseVmicShmRing;

enum {
    kObjectID_PlugIn = kAudioObjectPlugInObject,
    kObjectID_Device = 2,
    kObjectID_Stream_Input = 3
};

static AudioServerPlugInHostRef gHost = NULL;
static uint32_t gRefCount = 0;
static int gShmFd = -1;
static MorseVmicShmRing *gRing = NULL;
static uint64_t gAnchorHostTime = 0;
static Float64 gHostTicksPerFrame = 0.0;

static void Morse_OpenRing(void) {
    if (gRing) return;
    gShmFd = shm_open(MORSE_VMIC_SHM_NAME, O_RDWR, 0600);
    if (gShmFd < 0) return;
    void *mapped = mmap(NULL, sizeof(MorseVmicShmRing), PROT_READ | PROT_WRITE, MAP_SHARED, gShmFd, 0);
    if (mapped == MAP_FAILED) {
        close(gShmFd);
        gShmFd = -1;
        return;
    }
    MorseVmicShmRing *ring = (MorseVmicShmRing *)mapped;
    if (ring->magic == 0x4D564D43) {
        gRing = ring;
    } else {
        munmap(mapped, sizeof(MorseVmicShmRing));
        close(gShmFd);
        gShmFd = -1;
    }
}

static void Morse_CloseRing(void) {
    if (gRing) {
        munmap(gRing, sizeof(MorseVmicShmRing));
        gRing = NULL;
    }
    if (gShmFd >= 0) {
        close(gShmFd);
        gShmFd = -1;
    }
}

static AudioStreamBasicDescription Morse_StreamFormat(void) {
    AudioStreamBasicDescription asbd;
    memset(&asbd, 0, sizeof(asbd));
    asbd.mSampleRate = MORSE_SAMPLE_RATE;
    asbd.mFormatID = kAudioFormatLinearPCM;
    asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
    asbd.mBytesPerPacket = MORSE_CHANNELS * sizeof(float);
    asbd.mFramesPerPacket = 1;
    asbd.mBytesPerFrame = MORSE_CHANNELS * sizeof(float);
    asbd.mChannelsPerFrame = MORSE_CHANNELS;
    asbd.mBitsPerChannel = 32;
    return asbd;
}

static HRESULT Morse_QueryInterface(void *inDriver, REFIID inUUID, LPVOID *outInterface) {
    CFUUIDRef req = CFUUIDCreateFromUUIDBytes(NULL, inUUID);
    Boolean match = CFEqual(req, IUnknownUUID) || CFEqual(req, kAudioServerPlugInDriverInterfaceUUID);
    CFRelease(req);
    if (!match) { *outInterface = NULL; return E_NOINTERFACE; }
    gRefCount++;
    *outInterface = inDriver;
    return S_OK;
}

static ULONG Morse_AddRef(void *inDriver) { (void)inDriver; return ++gRefCount; }
static ULONG Morse_Release(void *inDriver) { (void)inDriver; return gRefCount > 0 ? --gRefCount : 0; }

static OSStatus Morse_Initialize(AudioServerPlugInDriverRef inDriver, AudioServerPlugInHostRef inHost) {
    (void)inDriver;
    gHost = inHost;
    mach_timebase_info_data_t tb;
    mach_timebase_info(&tb);
    Float64 ticksPerSec = (1e9 * (Float64)tb.denom) / (Float64)tb.numer;
    gHostTicksPerFrame = ticksPerSec / MORSE_SAMPLE_RATE;
    return noErr;
}

static Boolean Morse_HasProperty(AudioServerPlugInDriverRef d, AudioObjectID oid, pid_t pid, const AudioObjectPropertyAddress *addr) {
    (void)d; (void)pid;
    if (oid == kObjectID_PlugIn && addr->mSelector == kAudioPlugInPropertyDeviceList) return true;
    if (oid == kObjectID_Device) {
        switch (addr->mSelector) {
            case kAudioObjectPropertyName:
            case kAudioDevicePropertyDeviceUID:
            case kAudioDevicePropertyStreams:
            case kAudioDevicePropertyNominalSampleRate:
            case kAudioDevicePropertyAvailableNominalSampleRates:
            case kAudioDevicePropertyZeroTimeStampPeriod:
            case kAudioDevicePropertyDeviceCanBeDefaultDevice:
                return true;
            default:
                return false;
        }
    }
    if (oid == kObjectID_Stream_Input) {
        switch (addr->mSelector) {
            case kAudioStreamPropertyDirection:
            case kAudioStreamPropertyVirtualFormat:
            case kAudioStreamPropertyPhysicalFormat:
                return true;
            default:
                return false;
        }
    }
    return false;
}

static OSStatus Morse_GetPropertyDataSize(AudioServerPlugInDriverRef d, AudioObjectID oid, pid_t pid, const AudioObjectPropertyAddress *addr, UInt32 qSize, const void *qData, UInt32 *outSize) {
    (void)d; (void)pid; (void)qSize; (void)qData;
    if (oid == kObjectID_PlugIn && addr->mSelector == kAudioPlugInPropertyDeviceList) { *outSize = sizeof(AudioObjectID); return noErr; }
    if (oid == kObjectID_Device) {
        switch (addr->mSelector) {
            case kAudioObjectPropertyName:
            case kAudioDevicePropertyDeviceUID:
                *outSize = sizeof(CFStringRef); return noErr;
            case kAudioDevicePropertyStreams:
                *outSize = (addr->mScope == kAudioObjectPropertyScopeOutput) ? 0 : sizeof(AudioObjectID); return noErr;
            case kAudioDevicePropertyNominalSampleRate:
                *outSize = sizeof(Float64); return noErr;
            case kAudioDevicePropertyAvailableNominalSampleRates:
                *outSize = sizeof(AudioValueRange); return noErr;
            case kAudioDevicePropertyZeroTimeStampPeriod:
            case kAudioDevicePropertyDeviceCanBeDefaultDevice:
                *outSize = sizeof(UInt32); return noErr;
            default:
                break;
        }
    }
    if (oid == kObjectID_Stream_Input) {
        if (addr->mSelector == kAudioStreamPropertyDirection) { *outSize = sizeof(UInt32); return noErr; }
        if (addr->mSelector == kAudioStreamPropertyVirtualFormat || addr->mSelector == kAudioStreamPropertyPhysicalFormat) {
            *outSize = sizeof(AudioStreamBasicDescription); return noErr;
        }
    }
    *outSize = 0;
    return kAudioHardwareUnknownPropertyError;
}

static OSStatus Morse_GetPropertyData(AudioServerPlugInDriverRef d, AudioObjectID oid, pid_t pid, const AudioObjectPropertyAddress *addr, UInt32 qSize, const void *qData, UInt32 inDataSize, UInt32 *outDataSize, void *outData) {
    (void)d; (void)pid; (void)qSize; (void)qData;
    if (oid == kObjectID_PlugIn && addr->mSelector == kAudioPlugInPropertyDeviceList && inDataSize >= sizeof(AudioObjectID)) {
        *((AudioObjectID *)outData) = kObjectID_Device;
        *outDataSize = sizeof(AudioObjectID);
        return noErr;
    }
    if (oid == kObjectID_Device) {
        if (addr->mSelector == kAudioObjectPropertyName && inDataSize >= sizeof(CFStringRef)) {
            *((CFStringRef *)outData) = CFSTR(MORSE_VMIC_NAME); *outDataSize = sizeof(CFStringRef); return noErr;
        }
        if (addr->mSelector == kAudioDevicePropertyDeviceUID && inDataSize >= sizeof(CFStringRef)) {
            *((CFStringRef *)outData) = CFSTR(MORSE_VMIC_DEVICE_UID); *outDataSize = sizeof(CFStringRef); return noErr;
        }
        if (addr->mSelector == kAudioDevicePropertyStreams) {
            if (addr->mScope == kAudioObjectPropertyScopeOutput) { *outDataSize = 0; return noErr; }
            if (inDataSize >= sizeof(AudioObjectID)) {
                *((AudioObjectID *)outData) = kObjectID_Stream_Input; *outDataSize = sizeof(AudioObjectID); return noErr;
            }
        }
        if (addr->mSelector == kAudioDevicePropertyNominalSampleRate && inDataSize >= sizeof(Float64)) {
            *((Float64 *)outData) = MORSE_SAMPLE_RATE; *outDataSize = sizeof(Float64); return noErr;
        }
        if (addr->mSelector == kAudioDevicePropertyAvailableNominalSampleRates && inDataSize >= sizeof(AudioValueRange)) {
            AudioValueRange r = { MORSE_SAMPLE_RATE, MORSE_SAMPLE_RATE };
            *((AudioValueRange *)outData) = r; *outDataSize = sizeof(AudioValueRange); return noErr;
        }
        if (addr->mSelector == kAudioDevicePropertyZeroTimeStampPeriod && inDataSize >= sizeof(UInt32)) {
            *((UInt32 *)outData) = MORSE_RING_FRAMES; *outDataSize = sizeof(UInt32); return noErr;
        }
        if (addr->mSelector == kAudioDevicePropertyDeviceCanBeDefaultDevice && inDataSize >= sizeof(UInt32)) {
            *((UInt32 *)outData) = 1; *outDataSize = sizeof(UInt32); return noErr;
        }
    }
    if (oid == kObjectID_Stream_Input) {
        if (addr->mSelector == kAudioStreamPropertyDirection && inDataSize >= sizeof(UInt32)) {
            *((UInt32 *)outData) = 1; /* 1 = input stream */
            *outDataSize = sizeof(UInt32);
            return noErr;
        }
        if ((addr->mSelector == kAudioStreamPropertyVirtualFormat || addr->mSelector == kAudioStreamPropertyPhysicalFormat) &&
            inDataSize >= sizeof(AudioStreamBasicDescription)) {
            *((AudioStreamBasicDescription *)outData) = Morse_StreamFormat();
            *outDataSize = sizeof(AudioStreamBasicDescription);
            return noErr;
        }
    }
    return kAudioHardwareUnknownPropertyError;
}

static OSStatus Morse_StartIO(AudioServerPlugInDriverRef d, AudioObjectID oid, UInt32 clientID) {
    (void)d; (void)oid; (void)clientID;
    gAnchorHostTime = mach_absolute_time();
    Morse_OpenRing();
    return noErr;
}

static OSStatus Morse_StopIO(AudioServerPlugInDriverRef d, AudioObjectID oid, UInt32 clientID) {
    (void)d; (void)oid; (void)clientID;
    Morse_CloseRing();
    return noErr;
}

static OSStatus Morse_GetZeroTimeStamp(AudioServerPlugInDriverRef d, AudioObjectID oid, UInt32 clientID, Float64 *outSampleTime, UInt64 *outHostTime, UInt64 *outSeed) {
    (void)d; (void)oid; (void)clientID;
    uint64_t now = mach_absolute_time();
    uint64_t elapsedTicks = now >= gAnchorHostTime ? (now - gAnchorHostTime) : 0;
    Float64 ticksPerPeriod = gHostTicksPerFrame * (Float64)MORSE_RING_FRAMES;
    uint64_t periods = ticksPerPeriod > 0 ? (uint64_t)((Float64)elapsedTicks / ticksPerPeriod) : 0;
    *outSampleTime = (Float64)(periods * MORSE_RING_FRAMES);
    *outHostTime = gAnchorHostTime + (uint64_t)((Float64)periods * ticksPerPeriod);
    *outSeed = 1;
    return noErr;
}

static OSStatus Morse_WillDoIOOperation(AudioServerPlugInDriverRef d, AudioObjectID oid, UInt32 clientID, UInt32 opID, Boolean *outWillDo, Boolean *outWillDoInPlace) {
    (void)d; (void)oid; (void)clientID;
    *outWillDo = (opID == kAudioServerPlugInIOOperationReadInput);
    *outWillDoInPlace = true;
    return noErr;
}

static OSStatus Morse_DoIOOperation(AudioServerPlugInDriverRef d, AudioObjectID oid, UInt32 streamID, UInt32 clientID, UInt32 opID, UInt32 ioBufferFrameSize, const AudioServerPlugInIOCycleInfo *info, void *ioMainBuffer, void *ioSecondaryBuffer) {
    (void)d; (void)oid; (void)streamID; (void)clientID; (void)info; (void)ioSecondaryBuffer;
    if (opID != kAudioServerPlugInIOOperationReadInput || ioMainBuffer == NULL) return noErr;

    float *dst = (float *)ioMainBuffer;
    if (!gRing) Morse_OpenRing();
    if (!gRing) {
        memset(dst, 0, ioBufferFrameSize * MORSE_CHANNELS * sizeof(float));
        return noErr;
    }

    uint64_t w = atomic_load_explicit(&gRing->writeFrame, memory_order_acquire);
    uint64_t r = atomic_load_explicit(&gRing->readFrame, memory_order_relaxed);
    uint64_t avail = w > r ? (w - r) : 0;
    uint32_t take = avail < ioBufferFrameSize ? (uint32_t)avail : ioBufferFrameSize;

    for (uint32_t f = 0; f < take; f++) {
        uint64_t slot = (r + f) % MORSE_RING_FRAMES;
        dst[f * 2 + 0] = gRing->samples[slot * 2 + 0];
        dst[f * 2 + 1] = gRing->samples[slot * 2 + 1];
    }
    if (take < ioBufferFrameSize) {
        memset(dst + take * MORSE_CHANNELS, 0, (ioBufferFrameSize - take) * MORSE_CHANNELS * sizeof(float));
    }
    atomic_store_explicit(&gRing->readFrame, r + take, memory_order_release);
    return noErr;
}

static AudioServerPlugInDriverInterface gDriverInterface = {
    ._reserved = NULL,
    .QueryInterface = Morse_QueryInterface,
    .AddRef = Morse_AddRef,
    .Release = Morse_Release,
    .Initialize = Morse_Initialize,
    .HasProperty = Morse_HasProperty,
    .GetPropertyDataSize = Morse_GetPropertyDataSize,
    .GetPropertyData = Morse_GetPropertyData,
    .StartIO = Morse_StartIO,
    .StopIO = Morse_StopIO,
    .GetZeroTimeStamp = Morse_GetZeroTimeStamp,
    .WillDoIOOperation = Morse_WillDoIOOperation,
    .DoIOOperation = Morse_DoIOOperation,
};

static AudioServerPlugInDriverInterface *gDriverInterfacePtr = &gDriverInterface;

void *MorseVirtualMicFactory(CFAllocatorRef inAllocator, CFUUIDRef inRequestedTypeUUID) {
    (void)inAllocator;
    if (CFEqual(inRequestedTypeUUID, kAudioServerPlugInTypeUUID)) return &gDriverInterfacePtr;
    return NULL;
}
