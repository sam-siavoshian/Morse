//! Click-through that still sees the pointer (Electron's
//! setIgnoreMouseEvents(true, { forward: true })): while a window lets clicks
//! through with `forward`, every 16 ms the host reads the pointer and, while
//! it's over the window, dispatches mousemove into the page
//! at that spot, with mouseover/mouseout as the element under it changes and
//! a mouseout with no relatedTarget as it leaves. The poll runs only while a
//! visible window asks for it. A window that stops letting clicks through gets
//! no mouseout: the pointer is still over it, and real events take over (as in
//! Electron; a mouseout there would tell the overlay to let clicks through
//! again, and the two would flip every tick).

use crate::host::{lock, Host};
use crate::platform;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

const TICK: Duration = Duration::from_millis(16);

#[derive(Default)]
pub struct Poller {
    running: AtomicBool,
    pending: AtomicBool,
    /// Windows the pointer is over now.
    inside: Mutex<HashMap<String, bool>>,
}

impl Poller {
    pub fn forget(&self, label: &str) {
        lock(&self.inside).remove(label);
    }
    pub fn clear(&self) {
        lock(&self.inside).clear();
    }
}

fn targets(h: &Host) -> Vec<String> {
    lock(&h.wins).values().filter(|w| w.ignore && w.forward).map(|w| w.label.clone()).collect()
}

/// Start the poll if a window wants it (it stops by itself when none does).
pub fn update(h: &'static Host) {
    if targets(h).is_empty() || h.forward.running.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::Builder::new()
        .name("pointer".into())
        .spawn(move || loop {
            std::thread::sleep(TICK);
            let labels = targets(h);
            if labels.is_empty() {
                h.forward.running.store(false, Ordering::SeqCst);
                // A window asked again between the check and the store.
                if targets(h).is_empty() || h.forward.running.swap(true, Ordering::SeqCst) {
                    return;
                }
                continue;
            }
            // One tick at a time: a busy main thread isn't handed a queue of them.
            if h.forward.pending.swap(true, Ordering::SeqCst) {
                continue;
            }
            let ok = h.app.run_on_main_thread(move || {
                tick(h, &labels);
                h.forward.pending.store(false, Ordering::SeqCst);
            });
            if ok.is_err() {
                h.forward.pending.store(false, Ordering::SeqCst);
            }
        })
        .map(|_| ())
        .unwrap_or_else(|_| h.forward.running.store(false, Ordering::SeqCst));
}

#[cfg(target_os = "macos")]
fn cursor_now(_h: &Host) -> Option<(f64, f64)> {
    objc2::MainThreadMarker::new().map(platform::cursor_main)
}

#[cfg(not(target_os = "macos"))]
fn cursor_now(h: &Host) -> Option<(f64, f64)> {
    Some(platform::cursor(&h.app))
}

/// On the main thread.
fn tick(h: &Host, labels: &[String]) {
    let Some((cx, cy)) = cursor_now(h) else { return };
    for l in labels {
        let Some(w) = h.app.get_webview_window(l) else { continue };
        let was = lock(&h.forward.inside).get(l).copied().unwrap_or(false);
        let visible = w.is_visible().unwrap_or(false);
        let at = if visible { platform::win_bounds(&w) } else { None };
        let local = at.map(|b| (cx - b.x, cy - b.y, b.width, b.height));
        match local {
            Some((x, y, bw, bh)) if x >= 0.0 && y >= 0.0 && x < bw && y < bh => {
                let _ = w.eval(move_js(x, y, cx, cy));
                lock(&h.forward.inside).insert(l.clone(), true);
            }
            _ if was => {
                let _ = w.eval(leave_js());
                lock(&h.forward.inside).insert(l.clone(), false);
            }
            _ => {}
        }
    }
}

fn num(v: f64) -> String {
    if v.is_finite() {
        format!("{v:.2}")
    } else {
        "0".into()
    }
}

/// The pointer at (x, y) in the page (CSS px), (sx, sy) on the screen. Mouse
/// events only, as Electron forwards them. Only numbers are written into the
/// script.
pub fn move_js(x: f64, y: f64, sx: f64, sy: f64) -> String {
    format!(
        "(()=>{{const w=window,d=document,s=w.__morsePointer||(w.__morsePointer={{el:null}});\
const x={x},y={y};const el=d.elementFromPoint(x,y)||d.documentElement;\
const o={{clientX:x,clientY:y,screenX:{sx},screenY:{sy},bubbles:true,cancelable:true,composed:true,view:w}};\
if(s.el!==el){{if(s.el&&s.el.isConnected)s.el.dispatchEvent(new MouseEvent('mouseout',Object.assign({{relatedTarget:el}},o)));\
el.dispatchEvent(new MouseEvent('mouseover',Object.assign({{relatedTarget:s.el}},o)));s.el=el;}}\
el.dispatchEvent(new MouseEvent('mousemove',o));}})()",
        x = num(x),
        y = num(y),
        sx = num(sx),
        sy = num(sy)
    )
}

/// The pointer left the window: mouseout with no relatedTarget, as a real one.
pub fn leave_js() -> &'static str {
    "(()=>{const w=window,d=document,s=w.__morsePointer;if(!s||!s.el)return;const el=s.el.isConnected?s.el:d.documentElement;s.el=null;\
el.dispatchEvent(new MouseEvent('mouseout',{bubbles:true,cancelable:true,composed:true,view:w,relatedTarget:null}));})()"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_numbers_go_into_the_script() {
        let s = move_js(10.0, 20.5, f64::NAN, f64::INFINITY);
        assert!(s.contains("const x=10.00,y=20.50"));
        assert!(s.contains("screenX:0,screenY:0"));
        assert!(!s.contains("NaN") && !s.contains("inf"));
        assert!(s.contains("'mousemove'") && !s.contains("PointerEvent"));
        assert!(leave_js().contains("relatedTarget:null"));
    }
}
