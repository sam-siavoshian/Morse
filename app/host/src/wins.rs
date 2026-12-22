//! Morse's windows: made from a page name, never a URL (docs/dev/native-host.md,
//! "Pages and the window.morse bridge"). The shell numbers them; the host
//! labels each `m-<id>`, and a page's messages carry the id of the window
//! they came from, never one the page names.

use crate::dip::Rect;
use crate::host::{lock, rect, rect_of, Host, Reply};
use crate::platform::{self, Top};
use crate::protocol::Params;
use crate::{allow, forward, hlog, scheme};
use serde_json::{json, Map, Value};
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// The page bridge, with the platform written in (inject.js's token).
const INJECT: &str = include_str!("../inject.js");
const PLATFORM_TOKEN: &str = "\"__MORSE_PLATFORM__\"";

pub fn inject_script() -> String {
    let p = if cfg!(target_os = "macos") {
        "\"darwin\""
    } else if cfg!(windows) {
        "\"win32\""
    } else {
        "\"linux\""
    };
    INJECT.replacen(PLATFORM_TOKEN, p, 1)
}

pub struct Win {
    pub id: u64,
    pub label: String,
    /// A Morse page (it has the bridge); false for the harness's https pages.
    pub bridge: bool,
    pub focusable: bool,
    pub loaded: bool,
    pub bridge_ready: bool,
    pub announced: bool,
    pub ignore: bool,
    pub forward: bool,
    /// Shown by the shell (win.create with show, win.show, win.showInactive,
    /// win.focus) and not hidden since: the pointer is forwarded only to a
    /// window on screen (forward.rs).
    pub shown: bool,
    /// The shell asked to hear when the person moves or resizes it (win.create
    /// reportBounds): a `bounds` win.event, so it can keep where they put it.
    pub report_bounds: bool,
    /// Where win.send goes: the channel the page gave with bridge:ready (bridge.rs).
    pub events: Option<tauri::ipc::Channel<Value>>,
    /// Its invokes waiting on the shell.
    pub invokes: usize,
}

pub fn label_of(id: u64) -> String {
    format!("m-{id}")
}

fn id_of(p: &Map<String, Value>) -> Result<u64, String> {
    p.get("id").and_then(Value::as_u64).filter(|n| (1..=1_000_000_000).contains(n)).ok_or_else(|| "`id` must be a window number".into())
}

/// The window the shell named, if it's one of Morse's and still there.
fn window(h: &Host, p: &Map<String, Value>) -> Result<(u64, WebviewWindow), String> {
    let id = id_of(p)?;
    let label = label_of(id);
    if !lock(&h.wins).contains_key(&label) {
        return Err(format!("no window {id}"));
    }
    h.app.get_webview_window(&label).map(|w| (id, w)).ok_or_else(|| format!("no window {id}"))
}

/// Electron's colour strings: #RGB, #RRGGBB, #AARRGGBB.
pub fn parse_color(s: &str) -> Option<tauri::window::Color> {
    let hex = s.strip_prefix('#')?;
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    match hex.len() {
        3 => {
            let d = |i: usize| u8::from_str_radix(&hex[i..i + 1], 16).ok().map(|v| v * 17);
            Some(tauri::window::Color(d(0)?, d(1)?, d(2)?, 255))
        }
        6 => Some(tauri::window::Color(byte(0)?, byte(2)?, byte(4)?, 255)),
        8 => Some(tauri::window::Color(byte(2)?, byte(4)?, byte(6)?, byte(0)?)),
        _ => None,
    }
}

fn top_of(p: &Map<String, Value>) -> Top {
    match p.get("alwaysOnTop") {
        Some(Value::String(s)) if s == "screen-saver" => Top::ScreenSaver,
        Some(Value::String(s)) if s == "floating" => Top::Floating,
        Some(Value::Bool(true)) => Top::Floating,
        _ => Top::No,
    }
}

fn dim(p: &Map<String, Value>, k: &str, d: f64) -> f64 {
    p.opt_f64(k).filter(|v| v.is_finite()).unwrap_or(d).clamp(1.0, 16384.0)
}

/// The harness's https page (no bridge): only in a dev build with MORSE_SHOTS=1.
#[cfg(feature = "shots")]
fn shots_url(u: &str) -> Result<url::Url, String> {
    if std::env::var("MORSE_SHOTS").as_deref() != Ok("1") {
        return Err("`url` is for the screenshot harness only".into());
    }
    crate::host::https_url(u)?.parse().map_err(|_| "not a link".to_string())
}

#[cfg(not(feature = "shots"))]
fn shots_url(_u: &str) -> Result<url::Url, String> {
    Err("`url` is for the screenshot harness only".into())
}

pub fn create(h: &'static Host, p: &Map<String, Value>) -> Reply {
    let id = id_of(p)?;
    let label = label_of(id);
    if lock(&h.wins).contains_key(&label) || h.app.get_webview_window(&label).is_some() {
        return Err(format!("window {id} already exists"));
    }
    let (url, bridge) = match (p.opt_str("page"), p.opt_str("url")) {
        (Some(page), _) => {
            let file = scheme::page_file(page).ok_or_else(|| format!("not a Morse page: {page}"))?;
            let q = p.opt_str("query").map(scheme::clean_query).filter(|q| !q.is_empty());
            (scheme::url_for(file, q.as_deref()), true)
        }
        (None, Some(u)) => (shots_url(u)?, false),
        _ => return Err("`page` is missing".into()),
    };
    let (width, height) = (dim(p, "width", 800.0), dim(p, "height", 600.0));
    let at = match (p.opt_f64("x"), p.opt_f64("y")) {
        (Some(x), Some(y)) if x.abs() < 1e6 && y.abs() < 1e6 => Some((x, y)),
        _ => None,
    };
    let (frame, transparent) = (p.bool_or("frame", true), p.bool_or("transparent", false));
    let focusable = p.bool_or("focusable", true);
    let top = top_of(p);
    let all_workspaces = p.bool_or("allWorkspaces", false);
    let show = p.bool_or("show", true);
    let title: String = p.opt_str("title").unwrap_or("Morse").chars().take(200).collect();
    let theme = match p.opt_str("theme") {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    };

    let report_bounds = p.bool_or("reportBounds", false);
    let min = match (p.opt_f64("minWidth"), p.opt_f64("minHeight")) {
        (Some(w), Some(h)) if w.is_finite() && h.is_finite() => Some((w.clamp(1.0, width), h.clamp(1.0, height))),
        _ => None,
    };
    lock(&h.wins).insert(label.clone(), Win { id, label: label.clone(), bridge, focusable, loaded: false, bridge_ready: false, announced: false, ignore: false, forward: false, shown: false, report_bounds, events: None, invokes: 0 });

    let start = url.clone();
    let mut b = WebviewWindowBuilder::new(&h.app, &label, if bridge { WebviewUrl::CustomProtocol(url) } else { WebviewUrl::External(url) })
        .title(&title)
        .inner_size(width, height)
        .visible(false)
        .focused(false)
        .decorations(frame)
        .transparent(transparent)
        .shadow(frame)
        .resizable(p.bool_or("resizable", true))
        .focusable(focusable)
        .skip_taskbar(p.bool_or("skipTaskbar", false))
        .always_on_top(top != Top::No)
        .visible_on_all_workspaces(all_workspaces)
        .accept_first_mouse(p.bool_or("acceptFirstMouse", false))
        .theme(theme)
        .disable_drag_drop_handler()
        // The page it was made with, and nothing else (iframes: srcdoc, blank, and frame.html in the Morse window and the parts page).
        .on_navigation(move |to| {
            let ok = scheme::navigation_allowed(&start, to);
            if !ok {
                hlog!("refused a navigation to {}", to.scheme());
            }
            ok
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_download(|_, _| false)
        .on_page_load(|w, payload| page_load(w.label(), payload.event()));
    if let Some((mw, mh)) = min {
        b = b.min_inner_size(mw, mh);
    }
    if let Some(c) = p.opt_str("backgroundColor").and_then(parse_color) {
        b = b.background_color(c);
    }
    if bridge {
        b = b.initialization_script(inject_script());
    }
    if at.is_none() {
        b = b.center();
    }
    platform::next_window_is_panel(all_workspaces);
    let built = b.build();
    platform::next_window_is_panel(false);
    let w = match built {
        Ok(w) => w,
        Err(e) => {
            lock(&h.wins).remove(&label);
            return Err(format!("couldn't make the window: {e}"));
        }
    };
    // Before anything can close it (the shell's requests are handled in order).
    platform::keep_window(&w);
    if let Some((x, y)) = at {
        platform::set_win_bounds(&w, Rect::new(x, y, width, height));
    }
    platform::style(&w, top, all_workspaces, focusable);
    if show {
        show_window(&w, focusable);
        set_shown(h, &label, true);
    }
    Ok(Value::Null)
}

fn set_shown(h: &Host, label: &str, shown: bool) {
    if let Some(x) = lock(&h.wins).get_mut(label) {
        x.shown = shown;
    }
}

/// Electron's show(): in front and focused (on macOS it also makes Morse the
/// active app).
fn show_window(w: &WebviewWindow, focusable: bool) {
    if focusable {
        if cfg!(target_os = "macos") {
            platform::focus(w);
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    } else {
        platform::show_inactive(w);
    }
}

/// The page started or finished loading.
fn page_load(label: &str, ev: PageLoadEvent) {
    let Some(h) = crate::host::get() else { return };
    {
        let mut wins = lock(&h.wins);
        let Some(w) = wins.get_mut(label) else { return };
        match ev {
            PageLoadEvent::Started => {
                w.loaded = false;
                w.bridge_ready = false;
                w.announced = false;
                // The page going away took its channel with it.
                w.events = None;
                return;
            }
            PageLoadEvent::Finished => w.loaded = true,
        }
    }
    announce(h, label);
    // A page whose bridge never says ready (it failed to start) still loads:
    // the shell isn't left waiting.
    let label = label.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        let late = lock(&h.wins).get(&label).is_some_and(|w| w.loaded && !w.announced);
        if late {
            hlog!("{label}: its page bridge didn't say ready; telling the shell it loaded anyway");
            if let Some(w) = lock(&h.wins).get_mut(&label) {
                w.bridge_ready = true;
            }
            announce(h, &label);
        }
    });
}

/// The page's bridge listens now, on `events` (inject.js's bridge:ready).
pub fn bridge_ready(h: &Host, label: &str, events: tauri::ipc::Channel<Value>) {
    if let Some(w) = lock(&h.wins).get_mut(label) {
        w.bridge_ready = true;
        w.events = Some(events);
    }
    announce(h, label);
}

/// did-finish-load and ready-to-show, once the page has loaded and (for a
/// Morse page) its bridge is ready, so nothing the shell sends on load is lost.
fn announce(h: &Host, label: &str) {
    let id = {
        let mut wins = lock(&h.wins);
        let Some(w) = wins.get_mut(label) else { return };
        if w.announced || !w.loaded || (w.bridge && !w.bridge_ready) {
            return;
        }
        w.announced = true;
        w.id
    };
    h.emit("win.event", json!({ "win": id, "type": "did-finish-load" }));
    h.emit("win.event", json!({ "win": id, "type": "ready-to-show" }));
}

/// From the window's own events (Builder::on_window_event).
pub fn on_window_event(label: &str, ev: &tauri::WindowEvent) {
    let Some(h) = crate::host::get() else { return };
    let (id, report_bounds) = match lock(&h.wins).get(label) {
        Some(w) => (w.id, w.report_bounds),
        None => return,
    };
    match ev {
        // Many of these while a drag goes on: the shell waits for them to stop.
        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) if report_bounds => h.emit("win.event", json!({ "win": id, "type": "bounds" })),
        tauri::WindowEvent::Focused(true) => h.emit("win.event", json!({ "win": id, "type": "focus" })),
        tauri::WindowEvent::Focused(false) => h.emit("win.event", json!({ "win": id, "type": "blur" })),
        tauri::WindowEvent::Destroyed => {
            lock(&h.wins).remove(label);
            h.forward.forget(label);
            h.emit("win.event", json!({ "win": id, "type": "closed" }));
        }
        _ => {}
    }
}

pub fn set_bounds(h: &Host, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    let r = rect_of(p)?;
    platform::set_win_bounds(&w, Rect::new(r.x, r.y, r.width.max(1.0), r.height.max(1.0)));
    Ok(Value::Null)
}

pub fn get_bounds(h: &Host, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    platform::win_bounds(&w).map(|r| rect(r.round())).ok_or_else(|| "the window has no bounds".into())
}

pub fn act(h: &'static Host, m: &str, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    match m {
        "win.show" => {
            let focusable = lock(&h.wins).get(w.label()).is_none_or(|x| x.focusable);
            show_window(&w, focusable)
        }
        "win.showInactive" => platform::show_inactive(&w),
        "win.hide" => {
            let _ = w.hide();
        }
        "win.focus" => {
            if cfg!(target_os = "macos") {
                platform::focus(&w);
            } else {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
        "win.blur" => platform::blur(&w),
        "win.destroy" => {
            platform::before_destroy(&w);
            let _ = w.destroy();
        }
        _ => {}
    }
    match m {
        "win.show" | "win.showInactive" | "win.focus" => set_shown(h, w.label(), true),
        "win.hide" => set_shown(h, w.label(), false),
        _ => {}
    }
    forward::update(h);
    Ok(Value::Null)
}

pub fn state(h: &Host, p: &Map<String, Value>) -> Reply {
    let id = id_of(p)?;
    let label = label_of(id);
    let w = lock(&h.wins).contains_key(&label).then(|| h.app.get_webview_window(&label)).flatten();
    Ok(match w {
        Some(w) => json!({ "visible": w.is_visible().unwrap_or(false), "focused": w.is_focused().unwrap_or(false), "destroyed": false }),
        None => json!({ "visible": false, "focused": false, "destroyed": true }),
    })
}

pub fn set_ignore_mouse(h: &'static Host, p: &Map<String, Value>) -> Reply {
    let (id, w) = window(h, p)?;
    let ignore = p.bool_or("ignore", false);
    let fwd = ignore && p.bool_or("forward", false);
    w.set_ignore_cursor_events(ignore).map_err(|e| e.to_string())?;
    let label = label_of(id);
    if let Some(win) = lock(&h.wins).get_mut(&label) {
        win.ignore = ignore;
        win.forward = fwd;
    }
    if !fwd {
        h.forward.forget(&label);
    }
    forward::update(h);
    Ok(Value::Null)
}

pub fn set_focusable(h: &Host, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    let focusable = p.bool_or("focusable", true);
    w.set_focusable(focusable).map_err(|e| e.to_string())?;
    platform::panel_focusable(&w, focusable);
    if let Some(x) = lock(&h.wins).get_mut(w.label()) {
        x.focusable = focusable;
    }
    Ok(Value::Null)
}

pub fn set_shape(h: &Host, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    let rects = match p.get("rects") {
        Some(Value::Array(a)) if a.len() <= 512 => a
            .iter()
            .map(|v| v.as_object().ok_or_else(|| "a rect isn't an object".to_string()).and_then(rect_of))
            .collect::<Result<Vec<_>, _>>()?,
        Some(Value::Array(_)) => return Err("too many rects".into()),
        _ => return Err("`rects` must be a list".into()),
    };
    platform::set_shape(&w, &rects);
    Ok(Value::Null)
}

/// To that one window's page, on the channel it gave (no other page can hear
/// it). Dropped while the page has no bridge yet: the host tells the shell a
/// page loaded only once its bridge is ready.
pub fn send(h: &Host, p: &Map<String, Value>) -> Reply {
    let (_, w) = window(h, p)?;
    let channel = p.str_of("channel")?;
    if !allow::from_main(channel) {
        return Err(format!("`{channel}` isn't a channel pages receive"));
    }
    let msg = match p.get("payload") {
        Some(v) => json!({ "channel": channel, "payload": v }),
        None => json!({ "channel": channel }),
    };
    let events = lock(&h.wins).get(w.label()).and_then(|x| x.events.clone());
    if let Some(ch) = events {
        ch.send(msg).map_err(|e| e.to_string())?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn electron_colours() {
        let c = |s| parse_color(s).map(|c| (c.0, c.1, c.2, c.3));
        assert_eq!(c("#000000"), Some((0, 0, 0, 255)));
        assert_eq!(c("#00000000"), Some((0, 0, 0, 0)));
        assert_eq!(c("#80ff0000"), Some((255, 0, 0, 128)));
        assert_eq!(c("#fff"), Some((255, 255, 255, 255)));
        assert_eq!(c("fff"), None);
        assert_eq!(c("#ggg"), None);
        assert_eq!(c("#12345"), None);
        assert_eq!(c("#ééé"), None);
    }

    #[test]
    fn the_platform_is_written_into_the_bridge() {
        let s = inject_script();
        assert!(INJECT.contains(PLATFORM_TOKEN), "inject.js has the token");
        assert!(!s.contains(PLATFORM_TOKEN));
        let want = if cfg!(target_os = "macos") { "\"darwin\"" } else if cfg!(windows) { "\"win32\"" } else { "\"linux\"" };
        assert!(s.contains(&format!("HOST_PLATFORM = {want}")));
    }

    #[test]
    fn window_ids_are_bounded_numbers() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(id_of(&m(json!({"id": 3}))), Ok(3));
        for bad in [json!({"id": 0}), json!({"id": -1}), json!({"id": "3"}), json!({"id": 1.5}), json!({}), json!({"id": 5_000_000_000u64})] {
            assert!(id_of(&m(bad)).is_err());
        }
        assert_eq!(label_of(7), "m-7");
    }

    #[test]
    fn on_top_levels() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(top_of(&m(json!({"alwaysOnTop": "screen-saver"}))), Top::ScreenSaver);
        assert_eq!(top_of(&m(json!({"alwaysOnTop": "floating"}))), Top::Floating);
        assert_eq!(top_of(&m(json!({"alwaysOnTop": true}))), Top::Floating);
        assert_eq!(top_of(&m(json!({"alwaysOnTop": false}))), Top::No);
        assert_eq!(top_of(&m(json!({}))), Top::No);
    }
}
