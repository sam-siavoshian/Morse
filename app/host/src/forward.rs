//! Click-through that still sees the pointer (Electron's
//! setIgnoreMouseEvents(true, { forward: true })): while a window lets clicks
//! through with `forward`, every 16 ms the host reads the pointer and, while
//! it's over the window and has moved, dispatches mousemove into the page
//! at that spot, with mouseover/mouseout as the element under it changes and
//! a mouseout with no relatedTarget as it leaves. The poll runs only while a
//! window on screen asks for it (or one just hidden still owes its page that
//! mouseout). A pointer that stays still is told once: the page looks again
//! itself when what's under it changes (the overlay's useClickThrough), so a
//! resting pointer costs the page nothing. A window that stops letting clicks
//! through gets no mouseout: the pointer is still over it, and real events
//! take over (as in Electron; a mouseout there would tell the overlay to let
//! clicks through again, and the two would flip every tick).

use crate::host::{lock, Host};
use crate::platform;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

const TICK: Duration = Duration::from_millis(16);

/// Where the pointer was over a window, as last told to its page: in the page
/// and on the screen, in hundredths of a px (what move_js writes).
type At = (i64, i64, i64, i64);

/// What a window's page was last told.
#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub struct Seen {
    pub inside: bool,
    pub at: Option<At>,
}

/// What a tick tells a page.
#[derive(PartialEq, Debug)]
pub enum Tell {
    Move,
    Leave,
    Nothing,
}

/// The pointer now (`at`, None when it's outside the window or the window is
/// off screen) against what the page was told: a move only when it moved, a
/// leave once.
pub fn decide(seen: Seen, at: Option<At>) -> (Tell, Seen) {
    match at {
        Some(a) if seen.inside && seen.at == Some(a) => (Tell::Nothing, seen),
        Some(a) => (Tell::Move, Seen { inside: true, at: Some(a) }),
        None if seen.inside => (Tell::Leave, Seen::default()),
        None => (Tell::Nothing, Seen::default()),
    }
}

/// Whether the poll watches a window: it forwards the pointer, and it's on
/// screen, or the pointer was over it when it went (its page is owed a mouseout).
pub fn watched(ignore: bool, forward: bool, shown: bool, inside: bool) -> bool {
    ignore && forward && (shown || inside)
}

#[derive(Default)]
pub struct Poller {
    running: AtomicBool,
    pending: AtomicBool,
    /// What each window's page was last told.
    seen: Mutex<HashMap<String, Seen>>,
}

impl Poller {
    pub fn forget(&self, label: &str) {
        lock(&self.seen).remove(label);
    }
    pub fn clear(&self) {
        lock(&self.seen).clear();
    }
}

fn targets(h: &Host) -> Vec<String> {
    let wins: Vec<(String, bool, bool, bool)> = lock(&h.wins).values().map(|w| (w.label.clone(), w.ignore, w.forward, w.shown)).collect();
    let seen = lock(&h.forward.seen);
    wins.into_iter()
        .filter(|(label, ignore, forward, shown)| watched(*ignore, *forward, *shown, seen.get(label).is_some_and(|s| s.inside)))
        .map(|(label, ..)| label)
        .collect()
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

/// Hundredths of a px, as move_js writes the numbers.
fn hundredths(v: f64) -> i64 {
    if v.is_finite() {
        (v * 100.0).round() as i64
    } else {
        0
    }
}

/// On the main thread.
fn tick(h: &Host, labels: &[String]) {
    let Some((cx, cy)) = cursor_now(h) else { return };
    for l in labels {
        let Some(w) = h.app.get_webview_window(l) else { continue };
        let seen = lock(&h.forward.seen).get(l).copied().unwrap_or_default();
        let visible = w.is_visible().unwrap_or(false);
        let bounds = if visible { platform::win_bounds(&w) } else { None };
        let local = bounds.map(|b| (cx - b.x, cy - b.y, b.width, b.height));
        let at = match local {
            Some((x, y, bw, bh)) if x >= 0.0 && y >= 0.0 && x < bw && y < bh => Some((x, y)),
            _ => None,
        };
        let (tell, next) = decide(seen, at.map(|(x, y)| (hundredths(x), hundredths(y), hundredths(cx), hundredths(cy))));
        lock(&h.forward.seen).insert(l.clone(), next);
        match (tell, at) {
            (Tell::Move, Some((x, y))) => {
                let _ = w.eval(move_js(x, y, cx, cy));
            }
            (Tell::Leave, _) => {
                let _ = w.eval(leave_js());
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
    fn a_still_pointer_is_told_once() {
        let a = Some((100, 200, 1100, 1200));
        let (t, s) = decide(Seen::default(), a);
        assert_eq!(t, Tell::Move, "the first tick over the window");
        let (t, s) = decide(s, a);
        assert_eq!(t, Tell::Nothing, "the same spot again: nothing new for the page");
        let (t, s) = decide(s, a);
        assert_eq!(t, Tell::Nothing);
        let (t, s) = decide(s, Some((101, 200, 1101, 1200)));
        assert_eq!(t, Tell::Move, "it moved");
        // The window moved under a still pointer: the spot in the page changed.
        let (t, s) = decide(s, Some((90, 200, 1101, 1200)));
        assert_eq!(t, Tell::Move);
        let (t, s) = decide(s, None);
        assert_eq!(t, Tell::Leave, "it left (or the window was hidden)");
        let (t, s) = decide(s, None);
        assert_eq!(t, Tell::Nothing, "a leave is told once");
        assert_eq!(s, Seen::default());
        let (t, _) = decide(s, a);
        assert_eq!(t, Tell::Move, "back over it, even at the old spot");
    }

    #[test]
    fn only_a_window_on_screen_is_watched() {
        assert!(watched(true, true, true, false));
        assert!(!watched(true, true, false, false), "hidden: no poll at all (it ran 60 times a second while the overlay was away)");
        assert!(watched(true, true, false, true), "hidden with the pointer over it: once more, for the mouseout");
        assert!(!watched(true, false, true, true), "not forwarding");
        assert!(!watched(false, true, true, true), "taking the mouse itself: real events");
    }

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
