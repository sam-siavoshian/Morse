//! The host's state and the protocol's methods (docs/dev/native-host.md, "The
//! host protocol"). Requests are handled in the order they come, on the
//! shell's reader thread; the ones that take a while (updates, a file's icon)
//! run on their own and answer when done.

use crate::protocol::{self, Params, Request};
use crate::{bridge, forward, hlog, platform, shell, tray, updates, wins};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

pub struct Info {
    pub resources: PathBuf,
    /// The script the shell runs (app/main.js; MORSE_SHELL in a dev build).
    pub script: PathBuf,
    pub data: PathBuf,
    pub user_data: PathBuf,
    pub argv: Vec<String>,
    pub opened_at_login: bool,
    pub restart_mark: Option<u64>,
    pub packaged: bool,
}

pub struct Host {
    pub app: AppHandle,
    pub info: Info,
    pub shell: shell::Shell,
    pub wins: Mutex<HashMap<String, wins::Win>>,
    pub invokes: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, String>>>>,
    pub next_req: AtomicU64,
    /// Shortcut id -> the accelerator the shell registered it as.
    pub shortcuts: Mutex<HashMap<u32, String>>,
    pub tray: Mutex<Option<tauri::tray::TrayIcon>>,
    pub updates: updates::State,
    pub forward: forward::Poller,
}

static HOST: OnceLock<Host> = OnceLock::new();

pub fn init(app: &AppHandle, info: Info) {
    let _ = HOST.set(Host {
        app: app.clone(),
        info,
        shell: shell::Shell::default(),
        wins: Mutex::new(HashMap::new()),
        invokes: Mutex::new(HashMap::new()),
        next_req: AtomicU64::new(1),
        shortcuts: Mutex::new(HashMap::new()),
        tray: Mutex::new(None),
        updates: updates::State::default(),
        forward: forward::Poller::default(),
    });
}

/// The host, once setup ran (None before: callbacks that fire that early do nothing).
pub fn get() -> Option<&'static Host> {
    HOST.get()
}

/// A lock that a panic elsewhere can't poison for good.
pub fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Host {
    /// An event to the shell (dropped while no shell runs).
    pub fn emit(&self, ev: &str, p: Value) {
        self.shell.send(protocol::event(ev, p));
    }

    /// A page's message to the shell: dropped while the shell is far behind.
    pub fn emit_page(&self, ev: &str, p: Value) {
        self.shell.send_page(protocol::event(ev, p));
    }

    pub fn next_req(&self) -> u64 {
        self.next_req.fetch_add(1, Ordering::Relaxed)
    }

    /// Everything the shell made goes with it: its windows, tray, shortcuts and
    /// update, and the pages' invokes waiting on it. A new shell starts clean.
    pub fn reset_shell_state(&self) {
        for (_, tx) in lock(&self.invokes).drain() {
            let _ = tx.send(Err("Morse restarted. Try again.".into()));
        }
        let labels: Vec<String> = lock(&self.wins).values().map(|w| w.label.clone()).collect();
        lock(&self.wins).clear();
        self.forward.clear();
        for l in labels {
            if let Some(w) = self.app.get_webview_window(&l) {
                platform::before_destroy(&w);
                let _ = w.destroy();
            }
        }
        if let Some(t) = lock(&self.tray).take() {
            let _ = t.set_visible(false);
            let _ = self.app.remove_tray_by_id(t.id());
        }
        let _ = self.app.global_shortcut().unregister_all();
        lock(&self.shortcuts).clear();
        self.updates.reset();
    }
}

pub type Reply = Result<Value, String>;

/// One request from the shell. `gen` is the shell it came from: an answer
/// goes only to that shell, never to one started after it.
pub fn dispatch(h: &'static Host, gen: u64, req: Request) {
    let id = req.id.clone();
    let answer = move |r: Reply| {
        let line = match r {
            Ok(v) => protocol::reply_ok(&id, v),
            Err(e) => protocol::reply_err(&id, &e),
        };
        h.shell.send_to(gen, line);
    };
    let p = &req.p;
    let r: Reply = match req.m.as_str() {
        "host.hello" => Ok(hello(h)),
        "win.create" => wins::create(h, p),
        "win.setBounds" => wins::set_bounds(h, p),
        "win.getBounds" => wins::get_bounds(h, p),
        "win.show" | "win.showInactive" | "win.hide" | "win.focus" | "win.blur" | "win.destroy" => wins::act(h, &req.m, p),
        "win.state" => wins::state(h, p),
        "win.setIgnoreMouseEvents" => wins::set_ignore_mouse(h, p),
        "win.setFocusable" => wins::set_focusable(h, p),
        "win.setShape" => wins::set_shape(h, p),
        "win.send" => wins::send(h, p),
        "win.eval" | "win.capture" | "win.input" => return shots(h, &req.m, p, answer),
        "ipc.reply" => bridge::reply(h, p),
        "screen.cursor" => Ok(point(platform::cursor(&h.app))),
        "screen.displays" => Ok(platform::displays(&h.app)),
        "tray.create" => tray::create(h, p),
        "tray.setMenu" => tray::set_menu(h, p),
        "tray.popUp" => tray::pop_up(h),
        "shortcut.register" => Ok(Value::Bool(shortcut_register(h, p))),
        "shortcut.unregister" => shortcut_unregister(h, p),
        "shortcut.unregisterAll" => {
            let _ = h.app.global_shortcut().unregister_all();
            lock(&h.shortcuts).clear();
            Ok(Value::Null)
        }
        "clipboard.writeText" => p.str_of("text").and_then(|t| if t.len() > 8 * 1024 * 1024 { Err("too long".into()) } else { platform::clipboard_write(&h.app, t) }).map(|_| Value::Null),
        "notify.show" => notify(h, p),
        "app.fileIcon" => p.str_of("path").map(|path| {
            let size = p.opt_f64("size").unwrap_or(32.0).clamp(16.0, 256.0) as u32;
            platform::file_icon(&h.app, path, size).map(Value::String).unwrap_or(Value::Null)
        }),
        "app.setLoginItem" => login_set(h, p),
        "app.getLoginItem" => {
            let (open, _) = platform::login_get(&h.app);
            Ok(json!({ "openAtLogin": open, "wasOpenedAtLogin": h.info.opened_at_login }))
        }
        "app.openExternal" => p.str_of("url").and_then(https_url).and_then(|u| platform::open_url(&h.app, &u)).map(|_| Value::Null),
        "app.pids" => Ok(json!(platform::pids(h))),
        // { ask? } -> { trusted }: may Morse use other apps' controls (macOS's
        // Accessibility). With ask, when not: Morse is added to that list in
        // System Settings and the list opens; the person turns it on there.
        "perm.accessibility" => Ok(json!({ "trusted": platform::accessibility(&h.app, p.bool_or("ask", false)) })),
        // { besideMorse?, activate? }: with besideMorse, when Morse itself is in
        // front (a click on its Dock icon made it so), the app the person was
        // in instead (macOS), made active again with activate.
        "app.frontmost" => {
            let front = platform::frontmost(&h.app);
            let mine = front.as_ref().is_some_and(|f| f.pid == std::process::id());
            let front = if mine && p.bool_or("besideMorse", false) { platform::app_behind(&h.app, p.bool_or("activate", false)) } else { front };
            Ok(front.map(|f| f.json()).unwrap_or(Value::Null))
        }
        // { pid } -> { activated }: that app made the active one, its windows in
        // front (macOS; false elsewhere). Never Morse's own pid.
        "app.activate" => match p.get("pid").and_then(Value::as_u64) {
            Some(pid) if pid > 0 && pid <= u32::MAX as u64 && pid as u32 != std::process::id() => {
                Ok(json!({ "activated": platform::activate_app(&h.app, pid as u32) }))
            }
            _ => Err("pid must be a process id".into()),
        },
        "app.quit" => {
            answer(Ok(Value::Null));
            shell::quit_requested(h);
            return;
        }
        "update.check" | "update.download" | "update.install" => return updates::handle(h, gen, &req.m, p, answer),
        m => Err(format!("unknown method `{m}`")),
    };
    answer(r);
}

fn hello(h: &Host) -> Value {
    let mut v = json!({
        "version": h.app.package_info().version.to_string(),
        "platform": if cfg!(target_os = "macos") { "darwin" } else if cfg!(windows) { "win32" } else { "linux" },
        "arch": if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" },
        "isPackaged": h.info.packaged,
        "resourcesPath": h.info.resources.to_string_lossy(),
        "userData": h.info.user_data.to_string_lossy(),
        "pid": std::process::id(),
        "argv": h.info.argv,
        "openedAtLogin": h.info.opened_at_login,
    });
    if let Some(m) = h.info.restart_mark {
        v["restartMark"] = json!(m);
    }
    v
}

pub fn point(p: (f64, f64)) -> Value {
    json!({ "x": p.0, "y": p.1 })
}

pub fn rect(r: crate::dip::Rect) -> Value {
    json!({ "x": r.x, "y": r.y, "width": r.width, "height": r.height })
}

const COORD: f64 = 1_000_000.0;

pub fn rect_of(p: &Map<String, Value>) -> Result<crate::dip::Rect, String> {
    let (x, y, w, hgt) = (p.f64_of("x")?, p.f64_of("y")?, p.f64_of("width")?, p.f64_of("height")?);
    if [x, y].iter().any(|v| v.abs() > COORD) || !(0.0..=COORD).contains(&w) || !(0.0..=COORD).contains(&hgt) {
        return Err("a rectangle out of range".into());
    }
    Ok(crate::dip::Rect::new(x, y, w, hgt))
}

/// An https URL, re-serialized; anything else is refused (checked again here,
/// whatever the shell checked).
pub fn https_url(s: &str) -> Result<String, String> {
    if s.len() > 8192 {
        return Err("the link is too long".into());
    }
    let u = url::Url::parse(s).map_err(|_| "not a link".to_string())?;
    if u.scheme() != "https" || u.host_str().is_none_or(str::is_empty) || !u.username().is_empty() || u.password().is_some() {
        return Err("only https links open".into());
    }
    Ok(u.to_string())
}

fn shortcut_register(h: &Host, p: &Map<String, Value>) -> bool {
    let Ok(accel) = p.str_of("accelerator") else { return false };
    let sc = match crate::accel::parse(accel) {
        Ok(s) => s,
        Err(e) => {
            hlog!("shortcut {accel}: {e}");
            return false;
        }
    };
    let gs = h.app.global_shortcut();
    if gs.is_registered(sc) {
        // Electron: false when it's already registered (by Morse or another app).
        return false;
    }
    match gs.register(sc) {
        Ok(()) => {
            lock(&h.shortcuts).insert(sc.id(), accel.to_string());
            true
        }
        Err(e) => {
            hlog!("shortcut {accel}: {e}");
            false
        }
    }
}

fn shortcut_unregister(h: &Host, p: &Map<String, Value>) -> Reply {
    let accel = p.str_of("accelerator")?;
    if let Ok(sc) = crate::accel::parse(accel) {
        if lock(&h.shortcuts).remove(&sc.id()).is_some() {
            let _ = h.app.global_shortcut().unregister(sc);
        }
    }
    Ok(Value::Null)
}

/// The plugin's handler: a press of a shortcut the shell registered.
pub fn on_shortcut(sc: &tauri_plugin_global_shortcut::Shortcut, state: tauri_plugin_global_shortcut::ShortcutState) {
    let Some(h) = get() else { return };
    if state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
        return;
    }
    let accel = lock(&h.shortcuts).get(&sc.id()).cloned();
    if let Some(accelerator) = accel {
        h.emit("shortcut", json!({ "accelerator": accelerator }));
    }
}

fn notify(h: &'static Host, p: &Map<String, Value>) -> Reply {
    let id = p.str_of("id")?;
    if id.is_empty() || id.len() > 64 {
        return Err("a bad id".into());
    }
    let cut = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let title = cut(p.opt_str("title").unwrap_or(""), 256);
    let body = cut(p.opt_str("body").unwrap_or(""), 2048);
    platform::notify(&h.app, id.to_string(), title, body, p.bool_or("silent", false));
    Ok(Value::Null)
}

fn login_set(h: &Host, p: &Map<String, Value>) -> Reply {
    let open = p.get("openAtLogin").and_then(Value::as_bool).ok_or("`openAtLogin` must be true or false")?;
    let args: Vec<String> = match p.get("args") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(a)) => a.iter().take(8).filter_map(Value::as_str).filter(|s| s.len() <= 64 && s.starts_with("--") && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).map(String::from).collect(),
        _ => return Err("`args` must be a list".into()),
    };
    platform::login_set(&h.app, open, &args).map(|_| Value::Null)
}

/// win.eval / win.capture / win.input: the screenshot harness only. Compiled
/// out of release builds (the `shots` feature) and refused without MORSE_SHOTS=1.
#[cfg(feature = "shots")]
fn shots(h: &'static Host, m: &str, p: &Map<String, Value>, answer: impl FnOnce(Reply) + Send + 'static) {
    if std::env::var("MORSE_SHOTS").as_deref() != Ok("1") {
        return answer(Err("the screenshot harness only (MORSE_SHOTS=1)".into()));
    }
    crate::shots::handle(h, m, p, answer)
}

#[cfg(not(feature = "shots"))]
fn shots(_h: &'static Host, _m: &str, _p: &Map<String, Value>, answer: impl FnOnce(Reply) + Send + 'static) {
    answer(Err("not in this build".into()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_links_open() {
        assert_eq!(https_url("https://checkout.stripe.com/c/pay?x=1").unwrap(), "https://checkout.stripe.com/c/pay?x=1");
        for bad in ["http://example.com", "file:///etc/passwd", "javascript:alert(1)", "https://", "https://user:pw@example.com/", "mailto:a@b.c", "", "notaurl", "HTTPS://", "smb://x/y"] {
            assert!(https_url(bad).is_err(), "{bad}");
        }
        assert!(https_url(&format!("https://x.com/{}", "a".repeat(9000))).is_err());
        // Re-serialized, so spaces and quotes reach the OS encoded.
        assert_eq!(https_url("https://example.com/a b\"c").unwrap(), "https://example.com/a%20b%22c");
    }

    #[test]
    fn rectangles_are_bounded() {
        let m = |v: Value| v.as_object().unwrap().clone();
        assert!(rect_of(&m(json!({"x":1,"y":2,"width":3,"height":4}))).is_ok());
        assert!(rect_of(&m(json!({"x":1,"y":2,"width":-3,"height":4}))).is_err());
        assert!(rect_of(&m(json!({"x":1e9,"y":2,"width":3,"height":4}))).is_err());
        assert!(rect_of(&m(json!({"x":"1","y":2,"width":3,"height":4}))).is_err());
        assert!(rect_of(&m(json!({"x":1,"y":2,"width":3}))).is_err());
    }
}
