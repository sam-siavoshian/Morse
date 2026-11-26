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
//   morse:show-mods { mods }         show the mods list
//   morse:hide                       the overlay is going away
//   morse:parts     { id, visible, overlay?, bounds?, region? }   a ui-adapter overlay part to draw / remove
//   morse:render    { state, data }  screenshot harness only
//   morse:state     { backend: { running, mode }, features }      the Morse Backend (Morse window)
//   settings:state  settings         the current settings (Morse window)
//   tray:state      reserved
// To the shell (window.morse.send):
//   morse:submit { text } · morse:answer { id, answer } | { id, grant } · morse:keep { title? }
//   morse:undo · morse:cancel · morse:close · morse:settings · morse:interactive { on }
//   morse:mod { action: "toggle"|"remove"|"share", id } · morse:ready
//   morse:size { height }   the card's height in CSS px; the window shrinks to it
//   tray:action { action: "backend.status"|"backend.start"|"backend.stop"|"feature.remove", id? }
//   settings:set { key: value } · settings:ready
// window.morse.invoke("settings:set", patch) resolves with the new settings.
const { contextBridge, ipcRenderer } = require("electron");

const FROM_MAIN = new Set([
  "morse:open", "session.event", "morse:mods", "morse:show-mods", "morse:hide", "morse:parts",
  "morse:render", "morse:state", "tray:state", "settings:state",
]);
const TO_MAIN = new Set([
  "morse:submit", "morse:cancel", "morse:answer", "morse:keep", "morse:undo",
  "morse:close", "morse:settings", "morse:interactive", "morse:mod", "morse:ready", "morse:size",
  "tray:action", "settings:set", "settings:ready",
]);
const INVOKE = new Set(["settings:set"]);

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
