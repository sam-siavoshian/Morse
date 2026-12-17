// The narrow bridge between Morse's own pages (the overlay, the Morse window)
// and the shell. Context isolation and the sandbox are on; a page gets exactly
// these channels and nothing else: no Node, no arbitrary IPC.
//
// From the shell (window.morse.on):
//   morse:open      { target, capabilities, settings, sessionId }  the overlay opened over an app
//                                    target.icon: the app's own icon (a data: URL) when the OS has one
//   session.event   { event }        one of: progress{line} tool{name,label} question{id,question,choices?}
//                                    permission{id,permission} preview{mod} done{summary,mod?}
//                                    error{message,hint?} cancelled reverted{warning?} kept{mod}
//   morse:mods      { mods }         this app's saved mods (on open and whenever they change)
//   morse:credits   { credits }      the fresh credits balance, just after morse:open (which
//                                    carries the last one known, so the network never holds it up)
//   morse:show-mods { mods }         show the mods list
//   morse:hide                       the overlay is going away
//   morse:parts     { parts: [{ id, overlay, rect }] }   the parts window: the overlay parts to draw, at
//                                    rects in this window (app/parts.js places them over the app)
//   parts:result    { id, key, ok, error? }   what a click on a part did
//   morse:render    { state, data }  screenshot harness only
//   morse:state     { backend: { running, mode }, features }      the Morse Backend (Morse window)
//   settings:state  settings         the current settings (Morse window)
//   settings:page   { page }         show this page of the Morse window ("account")
//   account:state   { account, offers }   the Morse account (account.status) and the plans and packs (billing.plans)
//   update:state    { version, state, next, percent, restartPending }   Morse's own updates (Morse window;
//                                    app/updater.js): state off|idle|checking|downloading|up-to-date|ready
//   tray:state      reserved
// To the shell (window.morse.send):
//   morse:submit { text } · morse:answer { id, answer } | { id, grant } · morse:keep { title? }
//   morse:undo · morse:cancel · morse:close · morse:settings { page? } · morse:interactive { on }
//   morse:mod { action: "toggle"|"remove"|"share", id } · morse:ready
//   morse:size { height }   the card's height in CSS px; the window shrinks to it
//   morse:drag { phase: "start"|"move"|"end" }   the person drags the overlay by its header (the shell reads the cursor)
//   tray:action { action: "backend.status"|"backend.start"|"backend.stop"|"feature.remove", id? }
//   settings:set { key: value } · settings:ready
//   update:restart   install the update that is ready (waits while Morse is working) · update:check
//   parts:click { id, key }  the person clicked element `key` of part `id` · parts:ready
//   parts:shape { rects }    where the parts window has something drawn (CSS px); it takes clicks only there
//   parts:drag { id, phase: "start"|"end" }   the person drags part `id` by its surface (the shell reads the cursor)
//   parts:set { id, key, seconds }   the person set countdown `key` of part `id` to `seconds`
// window.morse.invoke("settings:set", patch) resolves with the new settings.
// window.morse.invoke("account:action", { action: "sendCode", email } | { action: "verify", email, code }
//   | { action: "provider", provider: "google"|"github" } (waits for the browser) | { action: "providerCancel" }
//   | { action: "signOut" } | { action: "checkout", kind, key } | { action: "portal" } | { action: "status" })
//   resolves with { ok, ... } or { error }; checkout and portal open Stripe's page in the browser.
// window.morse.invoke("keys:list") → { protection, keys:[{ name, provider, label, hint, addedAt, updatedAt, usedBy }], providers }
// window.morse.invoke("keys:set", { name, value, provider? }) → { ok, name }   (a value goes in and never comes back)
// window.morse.invoke("keys:remove", { name }) → { ok, revoked:[feature title] }
// keys:changed (from the shell, no payload): the saved keys changed; list them again.
// window.morse.invoke("morse:apps") → { apps:[{ pid, name, icon }] }: the open apps the overlay can switch to.
// morse:switch { pid }: open the overlay on that app instead (between runs only).
const { contextBridge, ipcRenderer } = require("electron");

const FROM_MAIN = new Set([
  "morse:open", "session.event", "morse:mods", "morse:credits", "morse:show-mods", "morse:hide", "morse:parts",
  "morse:render", "morse:state", "tray:state", "settings:state", "parts:result", "settings:page", "account:state", "update:state", "keys:changed",
]);
const TO_MAIN = new Set([
  "morse:submit", "morse:cancel", "morse:answer", "morse:keep", "morse:undo",
  "morse:close", "morse:settings", "morse:interactive", "morse:mod", "morse:ready", "morse:size", "morse:drag",
  "tray:action", "settings:set", "settings:ready", "parts:click", "parts:ready", "parts:shape", "parts:drag", "parts:set", "parts:focus", "parts:bridge", "account:action",
  "update:restart", "update:check", "keys:list", "keys:set", "keys:remove", "morse:apps", "morse:switch",
]);
const INVOKE = new Set(["settings:set", "account:action", "keys:list", "keys:set", "keys:remove", "parts:bridge", "morse:apps"]);

contextBridge.exposeInMainWorld("morse", {
  platform: process.platform,
  on(channel, fn) {
    if (!FROM_MAIN.has(channel) || typeof fn !== "function") return () => {};
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
  send(channel, payload) { if (TO_MAIN.has(channel)) ipcRenderer.send(channel, payload); },
  invoke(channel, payload) { return INVOKE.has(channel) ? ipcRenderer.invoke(channel, payload) : Promise.reject(new Error("blocked")); },
});
