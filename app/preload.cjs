// The narrow bridge between the overlay/tray pages and the shell. Context
// isolation is on and the sandbox is on; the page gets exactly these channels
// and nothing else — no Node, no arbitrary IPC.
const { contextBridge, ipcRenderer } = require("electron");

const FROM_MAIN = new Set([
  "morse:open", "session.event", "morse:mods", "morse:show-mods", "morse:hide",
  "morse:render", "morse:state", "tray:state", "settings:state",
]);
const TO_MAIN = new Set([
  "morse:submit", "morse:cancel", "morse:answer", "morse:keep", "morse:undo",
  "morse:close", "morse:settings", "morse:interactive", "morse:mod", "morse:ready",
  "tray:action", "settings:set", "settings:ready",
]);

contextBridge.exposeInMainWorld("morse", {
  platform: process.platform,
  on(channel, fn) {
    if (!FROM_MAIN.has(channel)) return () => {};
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
  send(channel, payload) { if (TO_MAIN.has(channel)) ipcRenderer.send(channel, payload); },
  invoke(channel, payload) { return TO_MAIN.has(channel) ? ipcRenderer.invoke(channel, payload) : Promise.reject(new Error("blocked")); },
});
