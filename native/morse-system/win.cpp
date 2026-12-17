// morse-system (Windows): unified JSON-lines OS substrate helper.
// Build (MSVC / MinGW): cl /EHsc /O2 win.cpp user32.lib dwmapi.lib /Fe:morse-system-win.exe
// Modes:
//   --windows                           list visible top-level windows (HWND, PID, title, bounds)
//   --set-window <hwnd> <x> <y> <w> <h> move & resize window via SetWindowPos
//   --clipboard-watch                   listen for WM_CLIPBOARDUPDATE via AddClipboardFormatListener
//   --hotkey <vk> <mods>                register global hotkey via RegisterHotKey

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

static std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        if (c == '"') out += "\\\"";
        else if (c == '\\') out += "\\\\";
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c >= 0x20) out += (char)c;
    }
    return out;
}

struct WinRow {
    uintptr_t id;
    DWORD pid;
    std::string title;
    RECT r;
};

static BOOL CALLBACK enumProc(HWND hwnd, LPARAM lp) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    RECT r{};
    if (!GetWindowRect(hwnd, &r) || (r.right - r.left) <= 0 || (r.bottom - r.top) <= 0) return TRUE;
    char buf[512] = {0};
    GetWindowTextA(hwnd, buf, sizeof(buf) - 1);
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    auto* rows = reinterpret_cast<std::vector<WinRow>*>(lp);
    rows->push_back({ reinterpret_cast<uintptr_t>(hwnd), pid, buf, r });
    return TRUE;
}

static void listWindows() {
    std::vector<WinRow> rows;
    EnumWindows(enumProc, reinterpret_cast<LPARAM>(&rows));
    std::printf("{\"ok\":true,\"windows\":[");
    for (size_t i = 0; i < rows.size(); i++) {
        const auto& w = rows[i];
        if (i) std::printf(",");
        std::printf(
            "{\"id\":%llu,\"pid\":%lu,\"title\":\"%s\",\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}",
            (unsigned long long)w.id, (unsigned long)w.pid, jsonEscape(w.title).c_str(),
            w.r.left, w.r.top, w.r.right - w.r.left, w.r.bottom - w.r.top
        );
    }
    std::printf("]}\n");
    std::fflush(stdout);
}

static LRESULT CALLBACK msgWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_CLIPBOARDUPDATE) {
        if (OpenClipboard(hwnd)) {
            HANDLE h = GetClipboardData(CF_TEXT);
            const char* text = h ? static_cast<const char*>(GlobalLock(h)) : "";
            std::printf("{\"event\":\"clipboard\",\"text\":\"%s\"}\n", jsonEscape(text ? text : "").c_str());
            std::fflush(stdout);
            if (h) GlobalUnlock(h);
            CloseClipboard();
        }
        return 0;
    }
    if (msg == WM_HOTKEY) {
        std::printf("{\"event\":\"hotkey\",\"id\":%llu}\n", (unsigned long long)wp);
        std::fflush(stdout);
        return 0;
    }
    return DefWindowProcA(hwnd, msg, wp, lp);
}

int main(int argc, char** argv) {
    for (int i = 1; i < argc; i++) {
        if (std::strcmp(argv[i], "--windows") == 0) { listWindows(); return 0; }
        if (std::strcmp(argv[i], "--set-window") == 0 && i + 5 < argc) {
            HWND hwnd = reinterpret_cast<HWND>(std::strtoull(argv[i + 1], nullptr, 10));
            BOOL ok = SetWindowPos(hwnd, nullptr, std::atoi(argv[i + 2]), std::atoi(argv[i + 3]), std::atoi(argv[i + 4]), std::atoi(argv[i + 5]), SWP_NOZORDER | SWP_NOACTIVATE);
            std::printf("{\"ok\":%s}\n", ok ? "true" : "false");
            return ok ? 0 : 1;
        }
        if (std::strcmp(argv[i], "--clipboard-watch") == 0 || (std::strcmp(argv[i], "--hotkey") == 0 && i + 2 < argc)) {
            bool clip = std::strcmp(argv[i], "--clipboard-watch") == 0;
            WNDCLASSA wc{}; wc.lpfnWndProc = msgWndProc; wc.lpszClassName = "MorseSystemMsgWnd";
            RegisterClassA(&wc);
            HWND hwnd = CreateWindowA("MorseSystemMsgWnd", "", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, nullptr, nullptr);
            if (clip) AddClipboardFormatListener(hwnd);
            else RegisterHotKey(hwnd, 1, (UINT)std::strtoul(argv[i + 2], nullptr, 10), (UINT)std::strtoul(argv[i + 1], nullptr, 10));
            std::printf("{\"ready\":true,\"mode\":\"%s\"}\n", clip ? "clipboard-watch" : "hotkey");
            std::fflush(stdout);
            MSG m;
            while (GetMessageA(&m, nullptr, 0, 0) > 0) { TranslateMessage(&m); DispatchMessageA(&m); }
            return 0;
        }
    }
    std::printf("{\"ok\":true,\"helper\":\"morse-system-win\"}\n");
    return 0;
}
