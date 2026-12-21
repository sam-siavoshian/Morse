//! Linux (X11, GTK): what Electron did there. Click-through isn't used on
//! Linux (as before); a window's shape is its GTK input shape.

use super::{monitors, on_main, Top};
use crate::dip::{self, Rect};
use crate::hlog;
use tauri::{AppHandle, Manager, WebviewWindow};

pub fn cursor(app: &AppHandle) -> (f64, f64) {
    let Ok(p) = app.cursor_position() else { return (0.0, 0.0) };
    dip::to_dip_point(&dip::layout(&monitors(app)), (p.x, p.y))
}

pub fn displays(app: &AppHandle) -> serde_json::Value {
    let ds = dip::layout(&monitors(app));
    serde_json::Value::Array(ds.iter().map(|d| super::display_json(d, false)).collect())
}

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
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        use gtk::prelude::*;
        if let Ok(g) = w.gtk_window() {
            g.set_focus_on_map(false);
            g.show();
            g.set_focus_on_map(true);
        }
    });
}

pub fn focus(w: &WebviewWindow) {
    let _ = w.show();
    let _ = w.set_focus();
}

pub fn blur(_w: &WebviewWindow) {}

/// Where the window takes the pointer; elsewhere clicks go to the window below.
/// An empty list takes it everywhere again.
pub fn set_shape(w: &WebviewWindow, rects: &[Rect]) {
    let w = w.clone();
    let rects = rects.to_vec();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        use gtk::prelude::*;
        let Ok(g) = w.gtk_window() else { return };
        if rects.is_empty() {
            g.input_shape_combine_region(None);
            return;
        }
        let region = gtk::cairo::Region::create();
        for r in rects.iter().filter(|r| r.width > 0.0 && r.height > 0.0) {
            let _ = region.union_rectangle(&gtk::cairo::RectangleInt::new(r.x.floor() as i32, r.y.floor() as i32, r.width.ceil() as i32, r.height.ceil() as i32));
        }
        g.input_shape_combine_region(Some(&region));
    });
}

pub fn clipboard_write(app: &AppHandle, text: &str) -> Result<(), String> {
    let text = text.to_string();
    on_main(app, move || {
        let c = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        c.set_text(&text);
        c.store();
    })
    .ok_or_else(|| "couldn't copy".into())
}

pub fn notify(_app: &AppHandle, id: String, title: String, body: String, silent: bool) {
    std::thread::spawn(move || {
        let mut n = notify_rust::Notification::new();
        n.appname("Morse").summary(&title).body(&body).action("default", "Open");
        if silent {
            n.hint(notify_rust::Hint::SuppressSound(true));
        }
        match n.show() {
            Ok(handle) => handle.wait_for_action(|action| {
                if action == "default" {
                    if let Some(h) = crate::host::get() {
                        h.emit("notify.click", serde_json::json!({ "id": id }));
                    }
                }
            }),
            Err(e) => hlog!("notification: {e}"),
        }
    });
}

/// Linux has no per-file icon the shell can use (as in Electron, for Morse).
pub fn file_icon(_app: &AppHandle, _path: &str, _size: u32) -> Option<String> {
    None
}

/// Not on Linux (as before).
pub fn login_set(_app: &AppHandle, _open: bool, _args: &[String]) -> Result<(), String> {
    Ok(())
}

pub fn login_get(_app: &AppHandle) -> (bool, ()) {
    (false, ())
}

pub fn open_url(_app: &AppHandle, url: &str) -> Result<(), String> {
    // One argument, no shell.
    std::process::Command::new("xdg-open")
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("couldn't open the link: {e}"))
}

/// The host and the shell (WebKitGTK's processes aren't named here).
/// Linux has no one way to ask (X11 or Wayland): the service finds the app in
/// front itself, as before.
pub fn frontmost(_app: &AppHandle) -> Option<super::Front> {
    None
}

pub fn pids(h: &crate::host::Host) -> Vec<u32> {
    let mut out = vec![std::process::id()];
    out.extend(h.shell.pid());
    out
}

pub fn fatal(app: &AppHandle, title: &str, msg: &str) {
    let (t, m) = (title.to_string(), msg.to_string());
    on_main(app, move || {
        use gtk::prelude::*;
        let d = gtk::MessageDialog::new(None::<&gtk::Window>, gtk::DialogFlags::MODAL, gtk::MessageType::Error, gtk::ButtonsType::Ok, &t);
        d.set_secondary_text(Some(&m));
        d.run();
        d.close();
    });
}

pub fn finish_quit(app: &AppHandle, code: i32) {
    app.exit(code);
}

pub fn init(_app: &AppHandle) {}
