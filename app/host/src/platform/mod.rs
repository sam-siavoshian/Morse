//! What differs by OS. Each OS has its own file; this one holds what they
//! share and picks the right one.

use crate::dip::Rect;
use std::sync::{Mutex, OnceLock};
use std::thread::ThreadId;
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
pub use windows::*;

static MAIN: OnceLock<ThreadId> = OnceLock::new();

/// Called first thing in main().
pub fn mark_main_thread() {
    let _ = MAIN.set(std::thread::current().id());
}

pub fn is_main_thread() -> bool {
    MAIN.get() == Some(&std::thread::current().id())
}

/// Run `f` on the main thread and wait for its result (run directly when
/// already there). None if the main thread didn't get to it in time.
/// The app in front (app.frontmost), for the shell to open the overlay on at once.
#[derive(Debug, Clone, PartialEq)]
pub struct Front {
    pub pid: u32,
    /// Its name as the OS shows it (macOS), or its program's (Windows).
    pub name: Option<String>,
    /// Its bundle (macOS) or program (Windows).
    pub path: Option<String>,
}

impl Front {
    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({ "pid": self.pid, "name": self.name, "path": self.path })
    }
}

pub fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if is_main_thread() {
        return Some(f());
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .ok()?;
    rx.recv_timeout(Duration::from_secs(5)).ok()
}

/// What each window keeps alive from when it's made until its Destroyed
/// event, by label (macOS: its NSWindow, see macos::keep_window).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct Keep<T>(Mutex<Vec<(String, T)>>);

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl<T> Keep<T> {
    pub const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }

    /// Keep `v` for `label`; hands back what it held for that label before.
    pub fn hold(&self, label: &str, v: T) -> Option<T> {
        let mut l = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let old = l.iter().position(|(k, _)| k == label).map(|i| l.swap_remove(i).1);
        l.push((label.to_string(), v));
        old
    }

    /// What `label` kept, now let go of.
    pub fn take(&self, label: &str) -> Option<T> {
        let mut l = self.0.lock().unwrap_or_else(|e| e.into_inner());
        l.iter().position(|(k, _)| k == label).map(|i| l.swap_remove(i).1)
    }
}

/// Elsewhere a window's events aren't found by a native address that a new
/// window can be given (Windows: the HWND, not reused while the window is
/// being destroyed; Linux: a counter), so nothing is kept.
#[cfg(not(target_os = "macos"))]
pub fn keep_window(_w: &WebviewWindow) {}

#[cfg(not(target_os = "macos"))]
pub fn window_gone(_label: &str) {}

/// The Accessibility permission is macOS's: elsewhere nothing stands between
/// Morse and other apps' controls, so the answer is yes (macos::accessibility).
#[cfg(not(target_os = "macos"))]
pub fn accessibility(_app: &AppHandle, _ask: bool) -> bool {
    true
}

/// "screen-saver", "floating" or not on top.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Top {
    No,
    Floating,
    ScreenSaver,
}

/// Displays as Electron's screen.getAllDisplays() gave them (DIPs).
pub fn display_json(d: &crate::dip::Display, pixel_bounds: bool) -> serde_json::Value {
    let mut v = serde_json::json!({
        "id": d.id,
        "bounds": crate::host::rect(d.bounds),
        "workArea": crate::host::rect(d.work),
        "scaleFactor": d.scale,
        "primary": d.primary,
    });
    if pixel_bounds {
        v["pixelBounds"] = crate::host::rect(d.pixel);
    }
    v
}

/// The monitors as Tauri sees them (physical pixels), for the DIP layout on
/// Windows and Linux.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn monitors(app: &AppHandle) -> Vec<crate::dip::Monitor> {
    let primary = app.primary_monitor().ok().flatten().map(|m| (m.position().x, m.position().y));
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let (p, s, wa) = (m.position(), m.size(), m.work_area());
            crate::dip::Monitor {
                id: i as u32 + 1,
                pixel: Rect::new(p.x as f64, p.y as f64, s.width as f64, s.height as f64),
                pixel_work: Rect::new(wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64),
                scale: m.scale_factor(),
                primary: primary == Some((p.x, p.y)),
            }
        })
        .collect()
}

/// A window's frame in DIPs: its outer position and inner size (the same
/// pair win.setBounds sets, so getBounds after setBounds gives it back).
#[cfg(not(windows))]
pub fn win_bounds(w: &WebviewWindow) -> Option<Rect> {
    let s = w.scale_factor().ok()?;
    let p = w.outer_position().ok()?.to_logical::<f64>(s);
    let z = w.inner_size().ok()?.to_logical::<f64>(s);
    Some(Rect::new(p.x, p.y, z.width, z.height))
}

#[cfg(target_os = "linux")]
pub fn set_win_bounds(w: &WebviewWindow, r: Rect) {
    let _ = w.set_position(tauri::LogicalPosition::new(r.x, r.y));
    let _ = w.set_size(tauri::LogicalSize::new(r.width.max(1.0), r.height.max(1.0)));
}

#[cfg(windows)]
pub fn win_bounds(w: &WebviewWindow) -> Option<Rect> {
    let p = w.outer_position().ok()?;
    let z = w.inner_size().ok()?;
    let ds = crate::dip::layout(&monitors(w.app_handle()));
    Some(crate::dip::to_dip_rect(&ds, Rect::new(p.x as f64, p.y as f64, z.width as f64, z.height as f64)))
}

#[cfg(windows)]
pub fn set_win_bounds(w: &WebviewWindow, r: Rect) {
    let ds = crate::dip::layout(&monitors(w.app_handle()));
    let px = crate::dip::to_physical_rect(&ds, r).round();
    let _ = w.set_position(tauri::PhysicalPosition::new(px.x as i32, px.y as i32));
    let _ = w.set_size(tauri::PhysicalSize::new(px.width.max(1.0) as u32, px.height.max(1.0) as u32));
}

#[cfg(windows)]
use tauri::Manager;

/// A path Windows' file-icon lookup may be given: on a local drive (`C:\\...`),
/// so never a network (`\\\\server`, `//server`), `\\\\?\\` or `\\\\.\\` device path
/// (SHGetFileInfo would reach out for them), with no other `:` (no alternate
/// data streams) and no DOS device name (CON, NUL, COM1...) as a part.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn local_disk_path(path: &str) -> bool {
    let b = path.as_bytes();
    if path.len() > 4096 || b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' || !(b[2] == b'\\' || b[2] == b'/') {
        return false;
    }
    if path.contains('\0') || path[2..].contains(':') {
        return false;
    }
    const DEVICES: [&str; 22] = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"];
    let device = |part: &str| {
        let stem = part.split('.').next().unwrap_or("").trim_end_matches([' ', '.']);
        DEVICES.iter().any(|d| d.eq_ignore_ascii_case(stem))
    };
    if path[3..].split(['\\', '/']).any(device) {
        return false;
    }
    // And as Windows itself reads it: a drive letter, nothing else.
    #[cfg(windows)]
    {
        use std::path::{Component, Path, Prefix};
        matches!(Path::new(path).components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    }
    #[cfg(not(windows))]
    true
}

#[cfg(test)]
mod tests {
    use super::{local_disk_path, Keep};

    #[test]
    fn a_window_keeps_its_own_until_it_is_gone() {
        let k: Keep<u32> = Keep::new();
        assert_eq!(k.hold("m-1", 1), None);
        assert_eq!(k.hold("m-2", 2), None);
        // m-1's Destroyed lets go of m-1's only.
        assert_eq!(k.take("m-1"), Some(1));
        assert_eq!(k.take("m-1"), None, "let go of once");
        assert_eq!(k.take("m-9"), None, "a window that kept nothing");
        // Held again under the same label: the old one comes back to be let go of.
        assert_eq!(k.hold("m-2", 3), Some(2));
        assert_eq!(k.take("m-2"), Some(3));
    }

    #[test]
    fn file_icons_only_for_local_drives() {
        for ok in ["C:\\Windows\\notepad.exe", "d:/Apps/x.exe", "C:\\Program Files\\App\\app.exe", "C:\\x\\console.exe", "C:\\x\\CONFIG.SYS"] {
            assert!(local_disk_path(ok), "{ok}");
        }
        for bad in [
            "\\\\server\\share\\x.exe",
            "//server/share/x.exe",
            "\\\\?\\UNC\\server\\share\\x.exe",
            "\\\\?\\C:\\x.exe",
            "\\\\.\\PhysicalDrive0",
            "\\\\.\\pipe\\x",
            "\\??\\C:\\x",
            "C:x.exe",
            "C:",
            "x.exe",
            "\\x.exe",
            "/etc/passwd",
            "C:\\x.exe:stream",
            "C:\\x\\CON",
            "C:\\x\\nul.txt",
            "C:\\x\\COM1\\y",
            "C:\\x\\lpt9 ",
            "C:\\x\0y",
            "1:\\x",
        ] {
            assert!(!local_disk_path(bad), "{bad}");
        }
        assert!(!local_disk_path(&format!("C:\\{}", "a".repeat(5000))));
    }
}
