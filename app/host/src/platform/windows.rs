//! Windows: Win32 through the windows crate. Coordinates are physical pixels
//! from the OS and DIPs in the protocol (dip.rs lays the displays out as
//! Electron did); the host is per-monitor DPI aware (tao sets it).

use super::{monitors, on_main, Top};
use crate::dip::{self, Rect};
use crate::hlog;
use base64::Engine;
use tauri::{AppHandle, Manager, WebviewWindow};
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateCompatibleDC, CreateRectRgn, DeleteDC, DeleteObject, GetDIBits, GetObjectW, SetWindowRgn, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, HGDIOBJ, RGN_OR,
};
use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Registry::{RegCloseKey, RegDeleteValueW, RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_SZ, RRF_RT_REG_SZ};
use windows::Win32::UI::Shell::{SHGetFileInfoW, ShellExecuteW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_SMALLICON};
use windows::Win32::UI::WindowsAndMessaging::{
    DestroyIcon, GetIconInfo, MessageBoxW, SetWindowPos, ShowWindow, HWND_BOTTOM, ICONINFO, MB_ICONERROR, MB_OK, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SW_SHOWNOACTIVATE, SW_SHOWNORMAL,
};

const AUMID: &str = "app.morse.desktop";
const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/// The Run value's name: Electron's for Morse (its AppUserModelId), so an
/// existing entry is the same one.
const RUN_VALUE: &str = "app.morse.desktop";

fn hwnd(w: &WebviewWindow) -> Option<HWND> {
    w.hwnd().ok()
}

pub fn cursor(app: &AppHandle) -> (f64, f64) {
    let Ok(p) = app.cursor_position() else { return (0.0, 0.0) };
    dip::to_dip_point(&dip::layout(&monitors(app)), (p.x, p.y))
}

/// With pixelBounds: the shell converts window bounds from them, as
/// Electron's screenToDipRect did.
pub fn displays(app: &AppHandle) -> serde_json::Value {
    let ds = dip::layout(&monitors(app));
    serde_json::Value::Array(ds.iter().map(|d| super::display_json(d, true)).collect())
}

/// Topmost is all Windows has (the builder set it); a window on every
/// desktop is the default.
pub fn style(_w: &WebviewWindow, _top: Top, _all_workspaces: bool, _focusable: bool) {}

/// Panels are macOS's (macos::window_init); nothing to do here.
pub fn next_window_is_panel(_on: bool) {}
pub fn panel_focusable(_w: &WebviewWindow, _focusable: bool) {}
pub fn before_destroy(_w: &WebviewWindow) {}

/// macOS only (macos::app_behind): Morse isn't made the active app by a click
/// here in a way that hides the app the person was in.
pub fn app_behind(_app: &AppHandle, _activate: bool) -> Option<super::Front> {
    None
}

/// macOS only (macos::activate_app): here the overlay is put away, and the app
/// it was over is the one in front.
pub fn activate_app(_app: &AppHandle, _pid: u32) -> bool {
    false
}

pub fn show_inactive(w: &WebviewWindow) {
    let Some(h) = hwnd(w) else { return };
    let app = w.app_handle().clone();
    let raw = h.0 as isize;
    on_main(&app, move || unsafe {
        let _ = ShowWindow(HWND(raw as *mut _), SW_SHOWNOACTIVATE);
    });
}

pub fn focus(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.set_focus();
}

/// Behind the other windows, without activating anything (a topmost window
/// stays topmost: Windows keeps the two bands apart).
pub fn blur(w: &WebviewWindow) {
    let Some(h) = hwnd(w) else { return };
    let raw = h.0 as isize;
    on_main(&w.app_handle().clone(), move || unsafe {
        let _ = SetWindowPos(HWND(raw as *mut _), Some(HWND_BOTTOM), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    });
}

/// Rectangles in DIPs within the window, to a window region in its pixels.
/// An empty list makes the window rectangular again (Electron's setShape([])).
pub fn region_rects(rects: &[Rect], scale: f64) -> Vec<(i32, i32, i32, i32)> {
    rects
        .iter()
        .filter(|r| r.width > 0.0 && r.height > 0.0)
        .map(|r| {
            let (x1, y1) = ((r.x * scale).floor() as i32, (r.y * scale).floor() as i32);
            let (x2, y2) = (((r.x + r.width) * scale).ceil() as i32, ((r.y + r.height) * scale).ceil() as i32);
            (x1, y1, x2, y2)
        })
        .collect()
}

pub fn set_shape(w: &WebviewWindow, rects: &[Rect]) {
    let Some(h) = hwnd(w) else { return };
    let scale = w.scale_factor().unwrap_or(1.0);
    let parts = region_rects(rects, scale);
    let raw = h.0 as isize;
    let empty = rects.is_empty();
    on_main(&w.app_handle().clone(), move || unsafe {
        let hwnd = HWND(raw as *mut _);
        if empty {
            SetWindowRgn(hwnd, None, true);
            return;
        }
        let rgn = CreateRectRgn(0, 0, 0, 0);
        for (x1, y1, x2, y2) in parts {
            let r = CreateRectRgn(x1, y1, x2, y2);
            CombineRgn(Some(rgn), Some(rgn), Some(r), RGN_OR);
            let _ = DeleteObject(HGDIOBJ(r.0));
        }
        // The window owns the region from here.
        SetWindowRgn(hwnd, Some(rgn), true);
    });
}

pub fn clipboard_write(app: &AppHandle, text: &str) -> Result<(), String> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    on_main(app, move || unsafe {
        OpenClipboard(None).map_err(|e| e.to_string())?;
        let r = (|| {
            EmptyClipboard().map_err(|e| e.to_string())?;
            let bytes = wide.len() * 2;
            let mem = GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|e| e.to_string())?;
            let p = GlobalLock(mem) as *mut u16;
            if p.is_null() {
                return Err("couldn't copy".to_string());
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), p, wide.len());
            let _ = GlobalUnlock(mem);
            const CF_UNICODETEXT: u32 = 13;
            // The clipboard owns the memory once this succeeds.
            SetClipboardData(CF_UNICODETEXT, Some(HANDLE(mem.0))).map(|_| ()).map_err(|e| e.to_string())
        })();
        let _ = CloseClipboard();
        r
    })
    .unwrap_or_else(|| Err("timed out".into()))
}

/// A toast; a click on it is notify.click. Windows shows toasts only for an
/// app with a Start menu shortcut carrying its AppUserModelID (the installer
/// makes it).
pub fn notify(_app: &AppHandle, id: String, title: String, body: String, silent: bool) {
    std::thread::spawn(move || {
        use tauri_winrt_notification::{Sound, Toast};
        let click_id = id.clone();
        let r = Toast::new(AUMID)
            .title(&title)
            .text1(&body)
            .sound(if silent { None } else { Some(Sound::Default) })
            .on_activated(move |_| {
                if let Some(h) = crate::host::get() {
                    h.emit("notify.click", serde_json::json!({ "id": click_id }));
                }
                Ok(())
            })
            .show();
        if let Err(e) = r {
            hlog!("notification: {e}");
        }
    });
}

/// The shell's icon for a file: 16 or 32 px (48 asks for 32; the page scales it).
pub fn file_icon(_app: &AppHandle, path: &str, size: u32) -> Option<String> {
    if !super::local_disk_path(path) {
        return None; // local drives only: SHGetFileInfo would reach out for a network or device path
    }
    unsafe {
        let mut info = SHFILEINFOW::default();
        let flags = SHGFI_ICON | if size <= 16 { SHGFI_SMALLICON } else { SHGFI_LARGEICON };
        let ok = SHGetFileInfoW(&HSTRING::from(path), FILE_FLAGS_AND_ATTRIBUTES(0), Some(&mut info), std::mem::size_of::<SHFILEINFOW>() as u32, flags);
        if ok == 0 || info.hIcon.is_invalid() {
            return None;
        }
        let png = icon_png(info.hIcon);
        let _ = DestroyIcon(info.hIcon);
        png.map(|b| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
    }
}

unsafe fn icon_png(icon: windows::Win32::UI::WindowsAndMessaging::HICON) -> Option<Vec<u8>> {
    let mut ii = ICONINFO::default();
    unsafe { GetIconInfo(icon, &mut ii) }.ok()?;
    let color = ii.hbmColor;
    let mask = ii.hbmMask;
    let out = (|| {
        let mut bm = BITMAP::default();
        if unsafe { GetObjectW(HGDIOBJ(color.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _)) } == 0 {
            return None;
        }
        let (w, h) = (bm.bmWidth, bm.bmHeight);
        if !(1..=256).contains(&w) || !(1..=256).contains(&h) {
            return None;
        }
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down
            biPlanes: 1,
            biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut px = vec![0u8; (w * h * 4) as usize];
        let dc = unsafe { CreateCompatibleDC(None) };
        let n = unsafe { GetDIBits(dc, color, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS) };
        unsafe {
            let _ = DeleteDC(dc);
        }
        if n == 0 {
            return None;
        }
        // BGRA to RGBA. Icons without alpha (all 0) are opaque.
        let any_alpha = px.as_chunks::<4>().0.iter().any(|c| c[3] != 0);
        for c in px.as_chunks_mut::<4>().0 {
            c.swap(0, 2);
            if !any_alpha {
                c[3] = 255;
            }
        }
        crate::png::encode_rgba(w as u32, h as u32, &px)
    })();
    unsafe {
        let _ = DeleteObject(HGDIOBJ(color.0));
        let _ = DeleteObject(HGDIOBJ(mask.0));
    }
    out
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The Run entry's command: the executable, quoted, then the arguments
/// (checked by host.rs: `--flag` words only).
pub fn run_command(exe: &str, args: &[String]) -> String {
    let mut s = format!("\"{}\"", exe.replace('"', ""));
    for a in args {
        s.push(' ');
        s.push_str(a);
    }
    s
}

pub fn login_set(_app: &AppHandle, open: bool, args: &[String]) -> Result<(), String> {
    unsafe {
        let mut key = HKEY::default();
        let e = RegOpenKeyExW(HKEY_CURRENT_USER, &HSTRING::from(RUN_KEY), None, KEY_SET_VALUE, &mut key);
        if e.is_err() {
            return Err(format!("couldn't open the login items ({})", e.0));
        }
        let r = if open {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let cmd = run_command(&exe.to_string_lossy(), args);
            let data: Vec<u8> = wide(&cmd).iter().flat_map(|c| c.to_le_bytes()).collect();
            RegSetValueExW(key, &HSTRING::from(RUN_VALUE), None, REG_SZ, Some(&data))
        } else {
            let e = RegDeleteValueW(key, &HSTRING::from(RUN_VALUE));
            if e.0 == 2 { windows::Win32::Foundation::ERROR_SUCCESS } else { e } // not there: fine
        };
        let _ = RegCloseKey(key);
        if r.is_err() {
            return Err(format!("couldn't change the login item ({})", r.0));
        }
    }
    Ok(())
}

pub fn login_get(_app: &AppHandle) -> (bool, ()) {
    let on = unsafe { RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(RUN_KEY), &HSTRING::from(RUN_VALUE), RRF_RT_REG_SZ, None, None, None) }.is_ok();
    (on, ())
}

pub fn open_url(_app: &AppHandle, url: &str) -> Result<(), String> {
    let r = unsafe { ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(url), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    if r.0 as isize > 32 {
        Ok(())
    } else {
        Err("couldn't open the link".into())
    }
}

/// The host, the shell and each window's WebView2 browser process.
/// The app in front: the process of the foreground window, its program and
/// the program's name. Microseconds, where the service's PowerShell (which
/// compiles a C# class on every start) took seconds on every press of the shortcut.
pub fn frontmost(_app: &AppHandle) -> Option<super::Front> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    // SAFETY: plain Win32 calls on values they return; the process handle is closed below.
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let mut path = None;
        if let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            let mut buf = vec![0u16; 32768];
            let mut len = buf.len() as u32;
            if QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok() {
                path = Some(String::from_utf16_lossy(&buf[..len as usize]));
            }
            let _ = CloseHandle(process);
        }
        let name = path.as_deref().and_then(|p| std::path::Path::new(p).file_stem()).map(|s| s.to_string_lossy().into_owned());
        Some(super::Front { pid, name, path })
    }
}

pub fn pids(h: &crate::host::Host) -> Vec<u32> {
    let mut out = vec![std::process::id()];
    out.extend(h.shell.pid());
    let labels: Vec<String> = crate::host::lock(&h.wins).values().map(|w| w.label.clone()).collect();
    for l in labels {
        let Some(w) = h.app.get_webview_window(&l) else { continue };
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let ok = w.with_webview(move |wv| {
            let pid = unsafe {
                let mut pid = 0u32;
                let core = wv.controller().CoreWebView2();
                if let Ok(core) = core {
                    let _ = core.BrowserProcessId(&mut pid);
                }
                pid
            };
            let _ = tx.send(pid);
        });
        if ok.is_ok() {
            if let Ok(pid) = rx.recv_timeout(std::time::Duration::from_secs(2)) {
                if pid > 0 && !out.contains(&pid) {
                    out.push(pid);
                }
            }
        }
    }
    out
}

pub fn fatal(_app: &AppHandle, title: &str, msg: &str) {
    unsafe {
        MessageBoxW(None, &HSTRING::from(msg), &HSTRING::from(title), MB_OK | MB_ICONERROR);
    }
}

pub fn finish_quit(app: &AppHandle, code: i32) {
    app.exit(code);
}

pub fn init(_app: &AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regions_scale_and_cover_every_pixel() {
        let r = region_rects(&[Rect::new(10.0, 10.0, 5.5, 5.0), Rect::new(0.0, 0.0, 0.0, 4.0)], 1.5);
        assert_eq!(r, vec![(15, 15, 24, 23)]);
    }

    #[test]
    fn the_run_entry_quotes_the_executable() {
        assert_eq!(run_command("C:\\Users\\a b\\Morse.exe", &["--login".into()]), "\"C:\\Users\\a b\\Morse.exe\" --login");
        assert_eq!(run_command("C:\\x\"y.exe", &[]), "\"C:\\xy.exe\"");
    }
}
