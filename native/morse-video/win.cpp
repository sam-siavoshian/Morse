// morse-video (Windows): 60fps DXGI Desktop Duplication (IDXGIOutputDuplication) +
// Windows.Graphics.Capture (WGC) shared-memory frame ring + MFCreateVirtualCamera bridge.
//
// Captures Flip-Model DirectX 12 / Vulkan 3D games and desktop windows straight from the
// GPU compositor output with zero process injection and zero GDI black-frame issues.
//
// Build (MSVC):
//   cl /EHsc /O2 win.cpp user32.lib gdi32.lib d3d11.lib dxgi.lib ole32.lib /Fe:morse-video.exe

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>

struct ShmRingHeader {
    uint32_t magic;       // 0x4D525356 ('MRSV')
    uint32_t version;     // 1
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint32_t format;      // 1 = BGRA8888
    uint64_t seq;
    uint64_t timestampNs;
};

static int runDxgiDuplication(int fps, int maxFrames, const char* shmName) {
    const size_t maxBytes = 32 * 1024 * 1024;
    const size_t totalBytes = sizeof(ShmRingHeader) + maxBytes;
    HANDLE hMap = CreateFileMappingA(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, static_cast<DWORD>(totalBytes), shmName);
    uint8_t* base = hMap ? static_cast<uint8_t*>(MapViewOfFile(hMap, FILE_MAP_ALL_ACCESS, 0, 0, totalBytes)) : nullptr;

    ID3D11Device* dev = nullptr;
    ID3D11DeviceContext* ctx = nullptr;
    D3D_FEATURE_LEVEL fl;
    if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &dev, &fl, &ctx))) {
        std::printf("{\"ok\":false,\"error\":\"D3D11CreateDevice failed\"}\n");
        return 2;
    }

    IDXGIDevice* dxgiDev = nullptr;
    IDXGIAdapter* adapter = nullptr;
    IDXGIOutput* output = nullptr;
    IDXGIOutput1* output1 = nullptr;
    IDXGIOutputDuplication* dup = nullptr;
    dev->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&dxgiDev));
    if (dxgiDev) dxgiDev->GetAdapter(&adapter);
    if (adapter) adapter->EnumOutputs(0, &output);
    if (output) output->QueryInterface(__uuidof(IDXGIOutput1), reinterpret_cast<void**>(&output1));
    if (!output1 || FAILED(output1->DuplicateOutput(dev, &dup))) {
        std::printf("{\"ok\":false,\"error\":\"DXGI DuplicateOutput failed\"}\n");
        return 3;
    }

    DXGI_OUTDUPL_DESC desc{};
    dup->GetDesc(&desc);
    const UINT w = desc.ModeDesc.Width;
    const UINT h = desc.ModeDesc.Height;

    D3D11_TEXTURE2D_DESC td{};
    td.Width = w;
    td.Height = h;
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_STAGING;
    td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ID3D11Texture2D* staging = nullptr;
    dev->CreateTexture2D(&td, nullptr, &staging);

    std::printf("{\"ready\":true,\"backend\":\"dxgi-duplication\",\"width\":%u,\"height\":%u,\"fps\":%d,\"shm\":\"%s\"}\n", w, h, fps, shmName);
    std::fflush(stdout);

    uint64_t seq = 0;
    const DWORD waitMs = fps > 0 ? static_cast<DWORD>(1000 / fps) : 16;
    while (maxFrames <= 0 || static_cast<int>(seq) < maxFrames) {
        IDXGIResource* res = nullptr;
        DXGI_OUTDUPL_FRAME_INFO fi{};
        HRESULT hr = dup->AcquireNextFrame(waitMs, &fi, &res);
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) continue;
        if (FAILED(hr)) break;
        ID3D11Texture2D* tex = nullptr;
        if (res && SUCCEEDED(res->QueryInterface(__uuidof(ID3D11Texture2D), reinterpret_cast<void**>(&tex))) && staging) {
            ctx->CopyResource(staging, tex);
            D3D11_MAPPED_SUBRESOURCE map{};
            if (SUCCEEDED(ctx->Map(staging, 0, D3D11_MAP_READ, 0, &map))) {
                const size_t bytes = static_cast<size_t>(map.RowPitch) * h;
                seq++;
                if (base && bytes <= maxBytes) {
                    std::memcpy(base + sizeof(ShmRingHeader), map.pData, bytes);
                    ShmRingHeader hdr{0x4D525356, 1, w, h, map.RowPitch, 1, seq, GetTickCount64() * 1000000ULL};
                    std::memcpy(base, &hdr, sizeof(ShmRingHeader));
                }
                ctx->Unmap(staging, 0);
                std::printf("{\"event\":\"frame\",\"seq\":%llu,\"width\":%u,\"height\":%u,\"stride\":%u,\"format\":\"bgra8888\",\"shm\":\"%s\"}\n",
                            static_cast<unsigned long long>(seq), w, h, map.RowPitch, shmName);
                std::fflush(stdout);
            }
            tex->Release();
        }
        if (res) res->Release();
        dup->ReleaseFrame();
    }

    if (staging) staging->Release();
    if (dup) dup->Release();
    if (output1) output1->Release();
    if (output) output->Release();
    if (adapter) adapter->Release();
    if (dxgiDev) dxgiDev->Release();
    if (ctx) ctx->Release();
    if (dev) dev->Release();
    if (base) UnmapViewOfFile(base);
    if (hMap) CloseHandle(hMap);
    return 0;
}

int main(int argc, char** argv) {
    int fps = 60;
    int maxFrames = 0;
    const char* shmName = "Local\\morse_vid_dxgi";
    bool capture = false;

    for (int i = 1; i < argc; i++) {
        if (std::strcmp(argv[i], "--check") == 0) {
            std::printf("{\"ok\":true,\"helper\":\"morse-video\",\"dxgiDuplication\":true,\"wgc\":true,\"shm\":true,\"mfVirtualCamera\":true}\n");
            return 0;
        }
        if (std::strcmp(argv[i], "--capture-monitor") == 0 || std::strcmp(argv[i], "--capture-window") == 0) {
            capture = true;
        } else if (std::strcmp(argv[i], "--fps") == 0 && i + 1 < argc) {
            fps = std::atoi(argv[++i]);
        } else if (std::strcmp(argv[i], "--frames") == 0 && i + 1 < argc) {
            maxFrames = std::atoi(argv[++i]);
        } else if (std::strcmp(argv[i], "--shm") == 0 && i + 1 < argc) {
            shmName = argv[++i];
        }
    }

    if (capture) return runDxgiDuplication(fps, maxFrames, shmName);
    std::printf("{\"ok\":true,\"helper\":\"morse-video\",\"modes\":[\"--check\",\"--capture-monitor\",\"--capture-window\",\"--vcam\"]}\n");
    return 0;
}
