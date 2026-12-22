// The narrow bridge between Morse's own pages (the overlay, the Morse window,
// the parts windows) and the shell. The native host runs this in every Morse
// page's main frame before the page's own scripts (docs/dev/native-host.md);
// it replaced app/preload.cjs and keeps its API exactly. A page gets exactly
// these channels and nothing else: no Node, no arbitrary IPC. window.morse is
// frozen and holds no reference to Tauri's internals.
//
// Underneath: one Tauri command, morse_ipc { channel, payload, invoke }. What
// the shell sends this page ({ channel, payload }) comes back on a Tauri
// channel the page hands the host with its first message (bridge:ready): a
// channel answers only the web view that made it, so no page hears another
// window's messages, and a page needs no permission to listen for events.
// The host stamps each message with the window it came from; a page can't say
// it is another window. Messages a page sends reach the shell in the order it
// sent them.
//
//
// From the shell (window.morse.on):
//   morse:open      { target, capabilities, settings, sessionId, pending?, view?, mini? }  the overlay opened over an app
//                                    target.icon: the app's own icon (a data: URL) when the OS has one
//                                    pending: drawn at the shortcut, before the session; morse:session follows
//                                    view { request, startedAt, events }: a session already open there, to draw again
//   morse:session   { target, capabilities, settings, sessionId, view? }  the session for a pending morse:open
//                                    (sessionId null: it couldn't be opened)
//   morse:mini      { on }           the overlay shrank to its small bar (on) or came back to full size
//   session.event   { event }        one of: progress{line} tool{name,label} question{id,question,choices?}
//                                    permission{id,permission} preview{mod} done{summary,mod?}
//                                    error{message,hint?} cancelled reverted{warning?} kept{mod}
//   morse:mods      { mods }         this app's saved mods (on open and whenever they change)
//   morse:credits   { credits }      the fresh credits balance, just after morse:open (which
//                                    carries the last one known, so the network never holds it up)
//   morse:show-mods { mods }         show the mods list
//   morse:shown     { found, modId, say } what Show me did: found nothing, the overlay says where it is
//   morse:hide                       the overlay is going away
//   morse:parts     { parts: [{ id, overlay, rect }] }   the parts window: the overlay parts to draw, at
//                                    rects in this window (app/parts.js places them over the app)
//   parts:result    { id, key, ok, error? }   what a click on a part did
//   morse:render    { state, data }  screenshot harness only
//   morse:state     { backend: { running, mode }, features, mods }   the Morse Backend, its features, and yours in each app (Morse window)
//   settings:state  settings         the current settings, and hotkeyTaken (Morse window)
//   settings:page   { page }         show this page of the Morse window ("settings", "account")
//   account:state   { account, offers }   the Morse account (account.status) and the plans and packs (billing.plans)
//   update:state    { version, state, next, percent, restartPending }   Morse's own updates (Morse window;
//                                    app/updater.js): state off|idle|checking|downloading|up-to-date|ready
//   perms:state     { accessibility: "on"|"off"|"waiting"|null }   macOS's Accessibility permission
//                                    (Morse window; null: not this computer's to give)
//   morse:accessibility { state }    the same, for the overlay's Accessibility card while it waits
//   morse:self      what the person's changes to Morse itself add (src/adapters/self):
//                   to the bar { on, css, commands:[{ id, label, request }] },
//                   to the Morse window { on, css, panels:[{ id, title, html, css, js }], items:[{ id, label, panel? }] }
//   morse:run       { text }  the bar opened for a request from an item in the Morse window: send it as if typed
//   morse:replay    { on, full?, keep? }  hand what happens on this page to the shell, or stop (src/telemetry/replay.js);
//                                    full: a full picture again; keep: send what is held before stopping
// To the shell (window.morse.send):
//   morse:submit { text } · morse:answer { id, answer } | { id, grant } · morse:keep { title? }
//   morse:undo · morse:cancel · morse:close · morse:settings { page? } · morse:interactive { on }
//   morse:mod { action: "toggle"|"remove"|"share", id } · morse:ready
//   morse:size { height }   the card's height in CSS px; the window shrinks to it
//   morse:drag { phase: "start"|"move"|"end" }   the person drags the overlay by its header (the shell reads the cursor)
//   morse:accessibility   Open Settings on the overlay's Accessibility card: the request carries on once it's on
//   perms:allow           the Morse window's Allow for the Accessibility permission
//   features:action { action: "status"|"backend.start"|"backend.stop"|"feature.remove"|"mod.toggle"|"mod.remove"|"self.run", id? }
//   settings:set { key: value } · settings:ready
//   update:restart   install the update that is ready (waits while Morse is working) · update:check
//   parts:click { id, key }  the person clicked element `key` of part `id` · parts:ready
//   parts:shape { rects }    where the parts window has something drawn (CSS px); it takes clicks only there
//   parts:drag { id, phase: "start"|"end" }   the person drags part `id` by its surface (the shell reads the cursor)
//   parts:set { id, key, seconds }   the person set countdown `key` of part `id` to `seconds`
//   morse:replay { events }  what happened on this page (rrweb events); the shell masks them again
//   morse:page { page }      the Morse window's page that is open, for the usage counts
// window.morse.invoke("settings:set", patch) resolves with the new settings.
// window.morse.invoke("account:action", { action: "sendCode", email } | { action: "verify", email, code }
//   | { action: "provider", provider: "google"|"github" } (waits for the browser) | { action: "providerCancel" }
//   | { action: "signOut" } | { action: "checkout", kind, key } | { action: "portal" } | { action: "status" })
//   resolves with { ok, ... } or { error }; checkout and portal open Stripe's page in the browser.
// window.morse.invoke("keys:list") → { protection, keys:[{ name, provider, label, hint, addedAt, updatedAt, usedBy }], providers }
// window.morse.invoke("keys:set", { name, value, provider? }) → { ok, name }   (a value goes in and never comes back)
// window.morse.invoke("keys:remove", { name }) → { ok, revoked:[feature title] }
// keys:changed (from the shell, no payload): the saved keys changed; list them again.
// window.morse.invoke("morse:apps") → { apps:[{ pid, name, icon }], sessions:[{ id, pid, name, icon, state, request, current }] }:
//   the open apps the overlay can switch to, and the sessions Morse has open (most recent first).
// morse:switch { pid } | { sessionId }: show the overlay for that app, or that session, instead.
// morse:minimize { on }: shrink the overlay to its small bar, or bring it back (the shell answers morse:mini).
// window.morse.invoke("morse:end", { sessionId }) → { ok }: end that session (stops it, takes back a change not kept).
// window.morse.invoke("morse:ideas") → { ideas:[text], source:"model"|"list" }: ideas for the empty box, for the app
//   the bar is open over (Morse's server writes them; the list in src/shared/ideas.json when it can't).
// window.morse.invoke("self:bridge", { panel, req }) → what the Backend answered: a page added to
//   the Morse window calls its own change's Backend features (Morse window only).
// window.morse.platform: "darwin", "win32" or "linux".

(() => {
  "use strict";
  // Main frame only, once.
  if (window.top !== window || Object.prototype.hasOwnProperty.call(window, "morse")) return;
  const tauri = window.__TAURI_INTERNALS__;
  if (!tauri || typeof tauri.invoke !== "function" || typeof tauri.transformCallback !== "function") return;
  // Taken now, before any page script runs: nothing a page does later changes them.
  const rawInvoke = tauri.invoke, rawCallback = tauri.transformCallback, apply = Reflect.apply, stringify = JSON.stringify;
  const call = (cmd, args) => apply(rawInvoke, tauri, [cmd, args]);

  const FROM_MAIN = new Set([
    "morse:open", "morse:session", "session.event", "morse:mods", "morse:credits", "morse:show-mods", "morse:shown", "morse:hide", "morse:parts",
    "morse:render", "morse:state", "settings:state", "parts:result", "settings:page", "account:state", "update:state", "keys:changed",
    "morse:accessibility", "perms:state",
    "morse:self", "morse:run", "parts:pulse", "morse:mini", "morse:replay",
  ]);
  const TO_MAIN = new Set([
    "morse:submit", "morse:cancel", "morse:answer", "morse:keep", "morse:undo",
    "morse:close", "morse:settings", "morse:interactive", "morse:mod", "morse:ready", "morse:size", "morse:drag",
    "features:action", "settings:set", "settings:ready", "parts:click", "parts:ready", "parts:shape", "parts:drag", "parts:set", "parts:focus", "parts:bridge", "account:action",
    "update:restart", "update:check", "keys:list", "keys:set", "keys:remove", "morse:apps", "morse:switch",
    "morse:accessibility", "perms:allow", "morse:show", "self:bridge", "morse:minimize", "morse:end", "morse:ideas", "morse:replay", "morse:page", "recordings:seen",
  ]);
  const INVOKE = new Set(["settings:set", "account:action", "keys:list", "keys:set", "keys:remove", "parts:bridge", "morse:apps", "self:bridge", "morse:end", "morse:ideas"]);
  const MAX = 1 << 20; // a message, serialized (the host and the shell refuse bigger ones too)

  // The host writes the platform in place of this token; without it, the web view's user agent says.
  const HOST_PLATFORM = "__MORSE_PLATFORM__";
  const platform = ["darwin", "win32", "linux"].includes(HOST_PLATFORM) ? HOST_PLATFORM
    : /Windows/.test(navigator.userAgent) ? "win32" : /Macintosh|Mac OS X/.test(navigator.userAgent) ? "darwin" : "linux";

  // What the shell sends: to this page's listeners for that channel.
  const listeners = new Map(); // channel -> Set<fn>
  function deliver(msg) {
    if (!msg || typeof msg.channel !== "string" || !FROM_MAIN.has(msg.channel)) return;
    for (const fn of [...(listeners.get(msg.channel) || [])]) {
      try { fn(msg.payload); } catch (e) { setTimeout(() => { throw e; }); } // one listener's error doesn't stop the rest
    }
  }
  // The channel: Tauri numbers its messages, and a big one (fetched) can land
  // after a small one sent later, so they're handed on in their order.
  let next = 0;
  const early = new Map(); // index -> message
  function onChannel(m) {
    if (!m || typeof m !== "object" || m.end || !Number.isSafeInteger(m.index) || m.index < next || (early.size >= 1024 && m.index !== next)) return;
    early.set(m.index, m.message);
    while (early.has(next)) {
      const msg = early.get(next);
      early.delete(next);
      next += 1;
      deliver(msg);
    }
  }
  // The shell's messages can come once the host has the channel; the host
  // holds the page's did-finish-load until then (bridge:ready).
  let ready;
  try {
    const id = apply(rawCallback, tauri, [onChannel]);
    ready = Promise.resolve(call("morse_ipc", { channel: "bridge:ready", invoke: false, events: `__CHANNEL__:${id}` })).catch(() => {});
  } catch { ready = Promise.resolve(); }

  // One message at a time, in order: each goes once the host has the one before.
  let line = ready;
  const sized = (payload) => {
    if (payload === undefined) return true;
    try { return stringify(payload).length <= MAX; } catch { return false; }
  };

  function on(channel, fn) {
    if (!FROM_MAIN.has(channel) || typeof fn !== "function") return Object.freeze(() => {});
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    const h = (payload) => fn(payload);
    listeners.get(channel).add(h);
    return Object.freeze(() => { listeners.get(channel)?.delete(h); });
  }
  function send(channel, payload) {
    if (!TO_MAIN.has(channel) || !sized(payload)) return;
    line = line.then(() => call("morse_ipc", { channel, payload, invoke: false })).catch(() => {});
  }
  function invoke(channel, payload) {
    if (!INVOKE.has(channel)) return Promise.reject(new Error("blocked"));
    if (!sized(payload)) return Promise.reject(new Error("too large"));
    // After the messages sent before it; what is sent after it doesn't wait for its answer.
    return line.then(() => call("morse_ipc", { channel, payload, invoke: true }))
      .catch((e) => { throw new Error(typeof e === "string" ? e : (e && e.message) || "failed"); });
  }

  Object.defineProperty(window, "morse", {
    value: Object.freeze({ platform, on: Object.freeze(on), send: Object.freeze(send), invoke: Object.freeze(invoke) }),
    enumerable: true, configurable: false, writable: false,
  });
})();
