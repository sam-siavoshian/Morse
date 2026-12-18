//! First launch: Node.js isn't there yet. A small window of the host's own
//! (setup/, compiled in, no network) shows the download's progress and, if it
//! fails, why, with Try again. The page asks for the state (setup_state)
//! rather than being sent it, so there's nothing to miss.

use crate::runtime::{self, Fail, Manifest, Progress};
use crate::{hlog, scheme};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "setup";

type Then = Arc<dyn Fn(PathBuf) + Send + Sync>;

struct Job {
    app: AppHandle,
    data: PathBuf,
    manifest: Manifest,
    then: Then,
}

static JOB: OnceLock<Job> = OnceLock::new();
static STATE: Mutex<Option<Value>> = Mutex::new(None);
static RUNNING: AtomicBool = AtomicBool::new(false);
static DONE: AtomicBool = AtomicBool::new(false);

fn set(v: Value) {
    *STATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(v);
}

/// Node.js for the shell: the installed one, or (first launch) the download.
/// `then` runs once with the node executable.
pub fn ensure_node(app: &AppHandle, data: PathBuf, then: impl Fn(PathBuf) + Send + Sync + 'static) -> Result<(), String> {
    #[cfg(debug_assertions)]
    if let Some(node) = crate::launch::dev_node() {
        hlog!("using MORSE_NODE ({}) (development build)", node.display());
        then(node);
        return Ok(());
    }
    let manifest = Manifest::parse(runtime::MANIFEST)?;
    let pin = manifest.pin()?.clone();
    let dir = runtime::install_dir(&data, &manifest);
    if runtime::installed(&dir, &pin.sha256) {
        let (d, m) = (data.clone(), manifest.clone());
        std::thread::spawn(move || runtime::clean_up(&d, &m));
        then(runtime::node_in(&dir));
        return Ok(());
    }
    hlog!("Node.js {} isn't installed yet; downloading it", manifest.version);
    let _ = JOB.set(Job { app: app.clone(), data, manifest, then: Arc::new(then) });
    set(json!({ "state": "starting" }));
    let start = scheme::url_for("setup.html", None);
    let first = start.clone();
    let win = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::CustomProtocol(first))
        .title("Morse")
        .inner_size(420.0, 220.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .center()
        .on_navigation(move |u| scheme::navigation_allowed(&start, u))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
        .on_download(|_, _| false)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    crate::platform::keep_window(&win);
    // Morse has no Dock icon (an accessory app on a Mac): bring it forward.
    crate::platform::focus(&win);
    attempt();
    Ok(())
}

fn attempt() {
    let Some(job) = JOB.get() else { return };
    if DONE.load(Ordering::SeqCst) || RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    set(json!({ "state": "downloading", "done": 0, "total": null }));
    tauri::async_runtime::spawn(async move {
        let progress = |p: Progress| match p {
            Progress::Downloading { done, total } => set(json!({ "state": "downloading", "done": done, "total": total })),
            Progress::Unpacking => set(json!({ "state": "unpacking" })),
        };
        let r = runtime::install(&job.data, &job.manifest, &progress).await;
        RUNNING.store(false, Ordering::SeqCst);
        match r {
            Ok(node) => {
                hlog!("Node.js {} installed", job.manifest.version);
                DONE.store(true, Ordering::SeqCst);
                set(json!({ "state": "done" }));
                let (d, m) = (job.data.clone(), job.manifest.clone());
                std::thread::spawn(move || runtime::clean_up(&d, &m));
                if let Some(w) = job.app.get_webview_window(LABEL) {
                    let _ = w.destroy();
                }
                (job.then)(node);
            }
            Err(f) => {
                hlog!("the Node.js download failed: {f:?}");
                set(failed(&f));
            }
        }
    });
}

fn failed(f: &Fail) -> Value {
    json!({ "state": "failed", "message": f.message(), "offline": f.offline() })
}

/// The person closed the window before it finished: Morse quits.
pub fn closed(app: &AppHandle) {
    if !DONE.load(Ordering::SeqCst) {
        hlog!("the first-run window was closed before Node.js was installed; quitting");
        app.exit(0);
    }
}

#[tauri::command]
pub fn setup_state() -> Value {
    STATE.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or(json!({ "state": "starting" }))
}

#[tauri::command]
pub fn setup_retry() {
    attempt();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_say_what_happened() {
        let v = failed(&Fail::Offline);
        assert_eq!(v["state"], "failed");
        assert_eq!(v["offline"], true);
        assert!(v["message"].as_str().unwrap().contains("online"));
        let v = failed(&Fail::Checksum);
        assert_eq!(v["offline"], false);
        assert!(!v["message"].as_str().unwrap().contains("sha"));
    }
}
