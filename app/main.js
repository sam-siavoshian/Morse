// Morse Desktop (v2): the shell. Morse runs in the background from login; the
// hotkey opens the overlay over the frontmost app, wherever it is. The shell is
// a thin client of the service — it owns only the tray, the global hotkey, and
// the overlay window. No app list, no "open with Morse".

import { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, session as electronSession, screen, protocol } from "electron";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { registerScheme, serveScheme, createOverlayWindow, overlayBoundsFor, SETTINGS_URL, spawnDaemon } from "./shell.js";
import { createClient, ping } from "../src/service/client.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD = path.join(HERE, "preload.cjs");
const MAC = process.platform === "darwin";
const log = (...a) => { if (process.env.MORSE_DEBUG || !app.isPackaged) console.log("[morse]", ...a); };

if (process.env.MORSE_HOME) app.setPath("userData", path.join(process.env.MORSE_HOME, "desktop-profile"));
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setName("Morse");
registerScheme({ protocol });

let overlay = null, tray = null, settingsWin = null, client = null, ownService = null;
let currentSession = null, quitting = false, hotkey = "";

app.on("second-instance", () => openOverlay());
app.on("window-all-closed", () => {}); // the tray keeps Morse running

// Nothing but Morse's own pages, ever.
app.on("web-contents-created", (_e, c) => {
  c.setWindowOpenHandler(() => ({ action: "deny" }));
  c.on("will-navigate", (e) => e.preventDefault());
});

// ---- service connection ----------------------------------------------------
async function connectService() {
  // Screenshots and dev run against an in-process fake-composed service.
  if (process.env.MORSE_FAKE) {
    const { createService } = await import("../src/service/service.js");
    const { fakeComposition } = await import("../tests/service/fakes.js");
    ownService = await createService({ composition: fakeComposition({ cachedDossier: true }) });
    await ownService.start();
  } else if (!(await ping()).up) {
    spawnDaemon();
    for (let i = 0; i < 50 && !(await ping({ timeout: 300 })).up; i++) await new Promise((r) => setTimeout(r, 100));
  }
  client = createClient();
  await client.open();
  await client.call("subscribe");
  client.on((method, params) => {
    if (method === "session.event" && params.sessionId === currentSession) overlay?.webContents.send("session.event", { event: params.event });
    if (method === "mods.changed") refreshTray();
  });
}

// ---- overlay ---------------------------------------------------------------
function ensureOverlay() {
  if (overlay && !overlay.isDestroyed()) return overlay;
  overlay = createOverlayWindow({ BrowserWindow }, { preload: PRELOAD });
  return overlay;
}

async function openOverlay() {
  const t0 = performance.now();
  ensureOverlay();
  // Show immediately on the primary display; refine to the target window next.
  const d = screen.getPrimaryDisplay();
  overlay.setBounds(d.workArea);
  if (!overlay.isVisible()) overlay.showInactive();
  const tShown = performance.now();

  try {
    const [front, settings] = await Promise.all([client.call("targets.frontmost"), client.call("settings.get")]);
    if (front?.window?.bounds) {
      const { bounds } = overlayBoundsFor({ screen }, front.window);
      overlay.setBounds(bounds);
    }
    const open = await client.call("session.open", {});
    currentSession = open.sessionId;
    overlay.webContents.send("morse:open", { target: open.target, capabilities: open.capabilities, settings, sessionId: open.sessionId });
    log("hotkey→bar", `${(tShown - t0).toFixed(1)}ms`, "· session open", `${(performance.now() - t0).toFixed(1)}ms`);
  } catch (e) {
    log("open failed", e?.message || e);
    overlay.webContents.send("morse:open", { target: { name: "This app" }, capabilities: {}, settings: {}, sessionId: null });
  }
}

function hideOverlay() {
  if (currentSession) client.call("session.cancel", { sessionId: currentSession }).catch(() => {});
  overlay?.webContents.send("morse:hide");
  overlay?.hide();
  currentSession = null;
}

// ---- IPC from the overlay --------------------------------------------------
function wireIpc() {
  const call = (m, p) => client.call(m, p).catch((e) => log(m, e?.message || e));
  ipcMain.on("morse:submit", (_e, { text }) => currentSession && call("session.request", { sessionId: currentSession, text }));
  ipcMain.on("morse:cancel", () => currentSession && call("session.cancel", { sessionId: currentSession }));
  ipcMain.on("morse:answer", (_e, v) => currentSession && call("session.answer", { sessionId: currentSession, ...v }));
  ipcMain.on("morse:keep", async () => { if (currentSession) await call("session.keep", { sessionId: currentSession }); hideOverlay(); refreshTray(); });
  ipcMain.on("morse:undo", () => currentSession && call("session.undo", { sessionId: currentSession }));
  ipcMain.on("morse:close", () => hideOverlay());
  ipcMain.on("morse:settings", () => openSettings());
  ipcMain.on("morse:interactive", (_e, { on }) => { if (overlay && !overlay.isDestroyed()) overlay.setIgnoreMouseEvents(!on, { forward: true }); });
  ipcMain.on("morse:mod", async (_e, { action, id }) => {
    if (action === "toggle") { const m = (await client.call("mods.list")).find((x) => x.id === id); await call("mods.toggle", { id, active: !(m?.active !== false) }); }
    else if (action === "remove") await call("mods.remove", { id });
    else if (action === "share") { const out = await client.call("mods.export", { id }); const { clipboard } = await import("electron"); clipboard.writeText(out.share || out.json || ""); }
    overlay?.webContents.send("morse:mods", { mods: await client.call("mods.list").catch(() => []) });
    refreshTray();
  });
  ipcMain.on("settings:set", (_e, patch) => call("settings.set", patch).then(() => { syncHotkey(); refreshSettings(); }));
  ipcMain.handle("settings:set", (_e, patch) => client.call("settings.set", patch));
}

// ---- hotkey ----------------------------------------------------------------
function acceleratorFor(combo) {
  const map = { Ctrl: "Control", Alt: "Alt", Shift: "Shift", Meta: MAC ? "Command" : "Super" };
  return String(combo || "").split("+").map((p) => map[p] || p.replace(/^Key/, "").replace(/^Digit/, "")).join("+");
}
async function syncHotkey() {
  try {
    const s = await client.call("settings.get");
    const next = s.effectiveHotkey;
    if (next === hotkey) return;
    if (hotkey) globalShortcut.unregister(acceleratorFor(hotkey));
    hotkey = next;
    const accel = acceleratorFor(hotkey);
    const ok = globalShortcut.register(accel, () => openOverlay());
    log("hotkey", accel, ok ? "registered" : "could not register (another app may own it)");
  } catch (e) { log("hotkey", e?.message || e); }
}

// ---- tray ------------------------------------------------------------------
function markImage(size, color = MAC ? [0, 0, 0] : [237, 237, 239]) {
  // The 4×4 radar as a tray icon, drawn into a raw bitmap.
  const px = size, buf = Buffer.alloc(px * px * 4, 0);
  const on = new Set([1, 2, 4, 6, 7, 8, 9, 11, 13, 14]);
  const cell = px / 4;
  for (let i = 0; i < 16; i++) {
    if (!on.has(i)) continue;
    const cx = (i % 4) * cell, cy = Math.floor(i / 4) * cell;
    for (let y = Math.floor(cy + cell * 0.12); y < cy + cell * 0.88; y++)
      for (let x = Math.floor(cx + cell * 0.12); x < cx + cell * 0.88; x++) {
        const o = (y * px + x) * 4; buf[o] = color[0]; buf[o + 1] = color[1]; buf[o + 2] = color[2]; buf[o + 3] = 230;
      }
  }
  const img = nativeImage.createFromBitmap(buf, { width: px, height: px });
  if (MAC) img.setTemplateImage(true);
  return img;
}

async function buildTrayMenu() {
  let status = { up: false }, mods = [], backend = { running: false };
  try { status = { up: true, ...(await client.call("status")) }; } catch {}
  try { mods = await client.call("mods.list"); } catch {}
  try { backend = await client.call("backend.status"); } catch {}
  const byApp = new Map();
  for (const m of mods) { const k = m.match?.name || "Other"; (byApp.get(k) || byApp.set(k, []).get(k)).push(m); }
  const modItems = byApp.size ? [...byApp.entries()].map(([appName, list]) => ({
    label: appName,
    submenu: list.map((m) => ({ label: `${m.active !== false ? "● " : "○ "}${m.title}`, type: "checkbox", checked: m.active !== false,
      click: () => client.call("mods.toggle", { id: m.id, active: !(m.active !== false) }).then(refreshTray) })),
  })) : [{ label: "No mods yet", enabled: false }];

  return Menu.buildFromTemplate([
    { label: status.up ? `Morse · ${status.hotkey || hotkey} over any app` : "Morse · starting…", enabled: false },
    { type: "separator" },
    { label: "Your mods", submenu: modItems },
    { label: `Morse Backend: ${backend.running ? "running" : "off"}`, click: () => client.call(backend.running ? "backend.stop" : "backend.start").then(refreshTray).catch(() => {}) },
    { type: "separator" },
    { label: "Settings…", click: openSettings },
    { label: "Quit Morse", accelerator: MAC ? "Cmd+Q" : undefined, click: quit },
  ]);
}
async function refreshTray() { if (tray && !tray.isDestroyed()) tray.setContextMenu(await buildTrayMenu()); }

// ---- settings window -------------------------------------------------------
function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 480, height: 560, resizable: false, title: "Morse Settings", show: false,
    backgroundColor: "#0b0b0c", autoHideMenuBar: true,
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true, devTools: false },
  });
  settingsWin.removeMenu?.();
  settingsWin.loadURL(SETTINGS_URL);
  settingsWin.once("ready-to-show", () => settingsWin.show());
  settingsWin.on("closed", () => (settingsWin = null));
}
async function refreshSettings() { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("settings:state", await client.call("settings.get").catch(() => ({}))); }

ipcMain.on("settings:ready", async () => refreshSettings());

// ---- lifecycle -------------------------------------------------------------
async function quit() { quitting = true; try { globalShortcut.unregisterAll(); } catch {} try { if (ownService) await ownService.stop(); } catch {} app.quit(); }

app.whenReady().then(async () => {
  serveScheme(electronSession.defaultSession);
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _p, done) => done(false));
  try { await connectService(); } catch (e) { log("service", e?.message || e); }
  wireIpc();
  ensureOverlay(); // pre-create so the bar paints fast
  tray = new Tray(markImage(MAC ? 16 : 22));
  tray.setToolTip("Morse");
  tray.on("click", () => tray.popUpContextMenu());
  await refreshTray();
  await syncHotkey();
  log("ready");
});

app.on("before-quit", () => { quitting = true; });

export { openOverlay, hideOverlay }; // for the screenshot harness
