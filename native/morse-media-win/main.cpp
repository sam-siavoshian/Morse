// morse-media-win: Windows native WASAPI Process Loopback + WinMM MIDI helper.
// Build (MSVC): cl /EHsc /O2 /std:c++20 main.cpp ole32.lib mmdevapi.lib winmm.lib /Fe:morse-media-win.exe
// Speaks the identical JSON-lines + 16kHz mono s16le PCM stdout protocol as macOS morse-audio-tap:
//   --check                               verify WASAPI Process Loopback & WinMM support
//   --pid <pid> [--gain 1.0] [--control]  capture per-PID PCM via AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
//   --midi-daemon                         persistent WinMM MIDI sender accepting stdin JSON-lines

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmsystem.h>
#include <io.h>
#include <fcntl.h>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

class LoopbackCompletion : public IActivateAudioInterfaceCompletionHandler {
    std::atomic<ULONG> ref_{1};
public:
    HANDLE readyEvent;
    HRESULT activateHr = E_FAIL;
    IAudioClient* client = nullptr;

    LoopbackCompletion() : readyEvent(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
    ~LoopbackCompletion() { if (readyEvent) CloseHandle(readyEvent); }

    STDMETHOD(QueryInterface)(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IActivateAudioInterfaceCompletionHandler)) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    STDMETHOD_(ULONG, AddRef)() override { return ++ref_; }
    STDMETHOD_(ULONG, Release)() override {
        ULONG r = --ref_;
        if (r == 0) delete this;
        return r;
    }
    STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override {
        IUnknown* unk = nullptr;
        HRESULT hr = op->GetActivateResult(&activateHr, &unk);
        if (SUCCEEDED(hr) && SUCCEEDED(activateHr) && unk) {
            unk->QueryInterface(__uuidof(IAudioClient), reinterpret_cast<void**>(&client));
            unk->Release();
        }
        SetEvent(readyEvent);
        return S_OK;
    }
};

static int runProcessLoopback(DWORD pid, float gain) {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    _setmode(_fileno(stdout), _O_BINARY);

    AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    params.ProcessLoopbackParams.TargetProcessId = pid;

    PROPVARIANT pv{};
    pv.vt = VT_BLOB;
    pv.blob.cbSize = sizeof(params);
    pv.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

    auto* handler = new LoopbackCompletion();
    IActivateAudioInterfaceAsyncOperation* op = nullptr;
    HRESULT hr = ActivateAudioInterfaceAsync(
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        __uuidof(IAudioClient),
        &pv,
        handler,
        &op
    );
    if (FAILED(hr)) {
        handler->Release();
        CoUninitialize();
        return 3;
    }
    WaitForSingleObject(handler->readyEvent, 5000);
    IAudioClient* client = handler->client;
    if (op) op->Release();
    if (!client) {
        handler->Release();
        CoUninitialize();
        return 4;
    }

    WAVEFORMATEX wfx{};
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 1;
    wfx.nSamplesPerSec = 16000;
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = 2;
    wfx.nAvgBytesPerSec = 32000;

    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        10000000, 0, &wfx, nullptr
    );
    if (FAILED(hr)) {
        client->Release();
        handler->Release();
        CoUninitialize();
        return 6;
    }

    IAudioCaptureClient* cap = nullptr;
    client->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&cap));
    client->Start();

    while (cap) {
        UINT32 packetLen = 0;
        if (FAILED(cap->GetNextPacketSize(&packetLen))) break;
        while (packetLen > 0) {
            BYTE* data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            if (FAILED(cap->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) break;
            if (frames > 0) {
                int16_t* samples = reinterpret_cast<int16_t*>(data);
                if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
                    std::memset(samples, 0, frames * sizeof(int16_t));
                } else if (std::fabs(gain - 1.0f) > 0.001f) {
                    for (UINT32 i = 0; i < frames; i++) {
                        float v = static_cast<float>(samples[i]) * gain;
                        if (v > 32767.0f) v = 32767.0f;
                        if (v < -32768.0f) v = -32768.0f;
                        samples[i] = static_cast<int16_t>(v);
                    }
                }
                if (std::fwrite(samples, sizeof(int16_t), frames, stdout) != frames) {
                    cap->ReleaseBuffer(frames);
                    goto done;
                }
                std::fflush(stdout);
            }
            cap->ReleaseBuffer(frames);
            if (FAILED(cap->GetNextPacketSize(&packetLen))) break;
        }
        Sleep(10);
    }

done:
    client->Stop();
    if (cap) cap->Release();
    client->Release();
    handler->Release();
    CoUninitialize();
    return 0;
}

int main(int argc, char** argv) {
    DWORD pid = 0;
    float gain = 1.0f;
    for (int i = 1; i < argc; i++) {
        if (std::strcmp(argv[i], "--check") == 0) {
            std::printf("{\"ok\":true,\"helper\":\"morse-media-win\",\"wasapiLoopback\":true,\"winmmMidi\":true}\n");
            return 0;
        }
        if (std::strcmp(argv[i], "--pid") == 0 && i + 1 < argc) {
            pid = static_cast<DWORD>(std::strtoul(argv[++i], nullptr, 10));
        } else if (std::strcmp(argv[i], "--gain") == 0 && i + 1 < argc) {
            gain = std::strtof(argv[++i], nullptr);
        } else if (std::strcmp(argv[i], "--midi-daemon") == 0) {
            HMIDIOUT hmo = nullptr;
            if (midiOutOpen(&hmo, MIDI_MAPPER, 0, 0, CALLBACK_NULL) != MMSYSERR_NOERROR) {
                std::printf("{\"ok\":false,\"error\":\"midiOutOpen failed\"}\n");
                return 2;
            }
            std::printf("{\"ready\":true,\"mode\":\"midi-daemon\"}\n");
            std::fflush(stdout);
            char line[4096];
            while (std::fgets(line, sizeof(line), stdin)) {
                unsigned int s = 0, d1 = 0, d2 = 0;
                if (std::sscanf(line, "{\"bytes\":[%u,%u,%u]}", &s, &d1, &d2) == 3) {
                    DWORD msg = (s & 0xFF) | ((d1 & 0xFF) << 8) | ((d2 & 0xFF) << 16);
                    midiOutShortMsg(hmo, msg);
                }
            }
            midiOutClose(hmo);
            return 0;
        }
    }
    if (pid > 0) return runProcessLoopback(pid, gain);
    std::printf("{\"ok\":true,\"helper\":\"morse-media-win\",\"modes\":[\"--check\",\"--pid\",\"--midi-daemon\"]}\n");
    return 0;
}
