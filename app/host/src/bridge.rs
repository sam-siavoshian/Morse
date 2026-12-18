//! The page side of the bridge: one command, `morse_ipc`. The window a
//! message came from is the web view that called (its label), never anything
//! the page says. The channel lists are checked again here, whatever
//! inject.js checked.
//!
//! What the shell sends a page goes back on a Tauri channel the page gives
//! with its `bridge:ready` (`events`). A channel answers only the web view that
//! made it, so no page can hear another's messages (Tauri's own events, sent
//! to one window, reach any page listening for every window).
//!
//! A page has at most MAX_INFLIGHT invokes waiting on the shell at once.

use crate::host::{lock, Host, Reply};
use crate::protocol::Params;
use crate::{allow, wins};
use serde_json::{json, Map, Value};
use std::time::Duration;
use tauri::ipc::JavaScriptChannelId;
use tauri::WebviewWindow;

/// A page's message, serialized (inject.js and the shell refuse bigger ones too).
pub const MAX_PAYLOAD: usize = 1 << 20;
const INVOKE_TIMEOUT: Duration = Duration::from_secs(30);
/// Invokes a window may have waiting at once; more are refused.
pub const MAX_INFLIGHT: usize = 64;

/// One of a window's invokes, counted while it waits.
struct Inflight {
    h: &'static Host,
    label: String,
}

impl Inflight {
    fn take(h: &'static Host, label: &str) -> Result<Inflight, String> {
        let mut wins = lock(&h.wins);
        let w = wins.get_mut(label).ok_or("blocked")?;
        if !take_slot(&mut w.invokes) {
            return Err("Morse is busy. Try again.".into());
        }
        Ok(Inflight { h, label: label.to_string() })
    }
}

impl Drop for Inflight {
    fn drop(&mut self) {
        if let Some(w) = lock(&self.h.wins).get_mut(&self.label) {
            w.invokes = w.invokes.saturating_sub(1);
        }
    }
}

/// One more invoke for a window with `n` waiting, if it has room.
fn take_slot(n: &mut usize) -> bool {
    if *n >= MAX_INFLIGHT {
        return false;
    }
    *n += 1;
    true
}

/// What a page may send on `channel`, checked before anything is forwarded.
pub fn check(channel: &str, payload: &Option<Value>, invoke: bool) -> Result<(), String> {
    if !allow::to_main(channel, invoke) {
        return Err("blocked".into());
    }
    if let Some(p) = payload {
        let n = serde_json::to_string(p).map(|s| s.len()).unwrap_or(usize::MAX);
        if n > MAX_PAYLOAD {
            return Err("too large".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn morse_ipc(window: WebviewWindow, channel: String, payload: Option<Value>, invoke: Option<bool>, events: Option<JavaScriptChannelId>) -> Result<Value, String> {
    let h = crate::host::get().ok_or("not ready")?;
    let invoke = invoke.unwrap_or(false);
    let label = window.label().to_string();
    let id = match lock(&h.wins).get(&label) {
        Some(w) if w.bridge => w.id,
        _ => return Err("blocked".into()),
    };
    if channel == "bridge:ready" && !invoke {
        let events = events.ok_or("blocked")?.channel_on(window.as_ref().clone());
        wins::bridge_ready(h, &label, events);
        return Ok(Value::Null);
    }
    check(&channel, &payload, invoke)?;
    let mut ev = json!({ "win": id, "channel": channel });
    if let Some(p) = payload {
        ev["payload"] = p;
    }
    if !invoke {
        h.emit_page("ipc", ev);
        return Ok(Value::Null);
    }
    let _slot = Inflight::take(h, &label)?;
    let req = h.next_req();
    let (tx, rx) = tokio::sync::oneshot::channel();
    lock(&h.invokes).insert(req, tx);
    ev["reqId"] = json!(req);
    h.emit_page("ipc", ev);
    match tokio::time::timeout(INVOKE_TIMEOUT, rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("Morse restarted. Try again.".into()),
        Err(_) => {
            lock(&h.invokes).remove(&req);
            Err("timed out".into())
        }
    }
}

/// The shell's answer to an invoke.
pub fn reply(h: &Host, p: &Map<String, Value>) -> Reply {
    let req = p.get("reqId").and_then(Value::as_u64).ok_or("`reqId` must be a number")?;
    let Some(tx) = lock(&h.invokes).remove(&req) else { return Ok(Value::Null) }; // timed out already
    let r = if p.bool_or("ok", false) {
        Ok(p.get("value").cloned().unwrap_or(Value::Null))
    } else {
        Err(p.opt_str("error").unwrap_or("failed").chars().take(1000).collect())
    };
    let _ = tx.send(r);
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_channels_and_size() {
        assert_eq!(check("morse:submit", &Some(json!({"text": "hi"})), false), Ok(()));
        assert_eq!(check("settings:set", &Some(json!({})), true), Ok(()));
        assert_eq!(check("morse:submit", &None, true), Err("blocked".into()), "a send channel isn't an invoke");
        assert_eq!(check("bridge:ready", &None, true), Err("blocked".into()));
        assert_eq!(check("shell:exec", &None, false), Err("blocked".into()));
        assert_eq!(check("morse:open", &None, false), Err("blocked".into()), "from-main only");
        let big = "x".repeat(MAX_PAYLOAD);
        assert_eq!(check("morse:submit", &Some(json!(big)), false), Err("too large".into()));
        let fits = "x".repeat(MAX_PAYLOAD - 2);
        assert_eq!(check("morse:submit", &Some(json!(fits)), false), Ok(()));
    }

    #[test]
    fn at_most_64_invokes_wait_at_once() {
        let mut n = 0;
        for _ in 0..MAX_INFLIGHT {
            assert!(take_slot(&mut n));
        }
        assert_eq!(n, 64);
        assert!(!take_slot(&mut n), "the 65th is refused");
        assert_eq!(n, 64);
        n -= 1;
        assert!(take_slot(&mut n), "room again once one is answered");
    }
}
