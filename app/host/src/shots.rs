//! The screenshot harness's methods (app/shots.js): win.eval, win.capture,
//! win.input. Built only with the `shots` feature (never in a release) and
//! answered only with MORSE_SHOTS=1 (host.rs checks).

use crate::host::{lock, Host, Reply};
use crate::protocol::Params;
use serde_json::{Map, Value};
use std::time::Duration;
use tauri::{Manager, WebviewWindow};

fn window(h: &Host, p: &Map<String, Value>) -> Result<WebviewWindow, String> {
    let id = p.get("id").and_then(Value::as_u64).ok_or("`id` must be a window number")?;
    let label = crate::wins::label_of(id);
    if !lock(&h.wins).contains_key(&label) {
        return Err(format!("no window {id}"));
    }
    h.app.get_webview_window(&label).ok_or_else(|| format!("no window {id}"))
}

pub fn handle(h: &'static Host, m: &str, p: &Map<String, Value>, answer: impl FnOnce(Reply) + Send + 'static) {
    let w = match window(h, p) {
        Ok(w) => w,
        Err(e) => return answer(Err(e)),
    };
    match m {
        "win.eval" => {
            let js = match p.str_of("js") {
                Ok(j) => j.to_string(),
                Err(e) => return answer(Err(e)),
            };
            eval(w, js, answer)
        }
        "win.input" => {
            let key = p.opt_str("key").unwrap_or("").to_string();
            if p.opt_str("type") != Some("key") || key.is_empty() || key.len() > 32 {
                return answer(Err("only { type: \"key\", key } is supported".into()));
            }
            let k = serde_json::to_string(&key).unwrap_or_default();
            let js = format!(
                "(()=>{{const t=document.activeElement||document.body;for(const type of ['keydown','keyup'])t.dispatchEvent(new KeyboardEvent(type,{{key:{k},bubbles:true,cancelable:true,composed:true}}));return null}})()"
            );
            eval(w, js, |r| answer(r.map(|_| Value::Null)))
        }
        "win.capture" => capture(h, w, answer),
        _ => answer(Err("unknown method".into())),
    }
}

/// Run `js` in the page and answer with its result (JSON).
fn eval(w: WebviewWindow, js: String, answer: impl FnOnce(Reply) + Send + 'static) {
    let (tx, rx) = std::sync::mpsc::sync_channel::<String>(1);
    if let Err(e) = w.eval_with_callback(js, move |r| {
        let _ = tx.try_send(r);
    }) {
        return answer(Err(e.to_string()));
    }
    std::thread::spawn(move || {
        let r = match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(s) => Ok(serde_json::from_str(&s).unwrap_or(Value::String(s))),
            Err(_) => Err("the page didn't answer".into()),
        };
        answer(r);
    });
}

#[cfg(target_os = "macos")]
fn capture(_h: &Host, w: WebviewWindow, answer: impl FnOnce(Reply) + Send + 'static) {
    use base64::Engine;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSError;
    use objc2_web_kit::WKWebView;
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(1);
    let scale = w.scale_factor().unwrap_or(2.0);
    let ok = w.with_webview(move |wv| {
        let view = wv.inner() as *const WKWebView;
        if view.is_null() {
            let _ = tx.try_send(Err("no web view".into()));
            return;
        }
        // SAFETY: the window's own WKWebView, on the main thread (with_webview).
        let view = unsafe { &*view };
        let tx2 = tx.clone();
        let done = block2::RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
            let r = match crate::platform::image_from_ptr(img) {
                Some(img) if err.is_null() => {
                    let size = img.size();
                    let (pw, ph) = ((size.width * scale).round() as usize, (size.height * scale).round() as usize);
                    crate::platform::png_of(&img, pw, ph).ok_or_else(|| "couldn't make a PNG".to_string())
                }
                _ => Err("the snapshot failed".into()),
            };
            let _ = tx2.try_send(r);
        });
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &done) };
    });
    if let Err(e) = ok {
        return answer(Err(e.to_string()));
    }
    std::thread::spawn(move || {
        let r = match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(Ok(png)) => Ok(Value::String(base64::engine::general_purpose::STANDARD.encode(png))),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("the snapshot timed out".into()),
        };
        answer(r);
    });
}

#[cfg(not(target_os = "macos"))]
fn capture(_h: &Host, _w: WebviewWindow, answer: impl FnOnce(Reply) + Send + 'static) {
    answer(Err("win.capture is macOS only for now".into()));
}
