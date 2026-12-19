// Morse Desktop: the shell. Morse runs in the background from login; the
// shortcut opens the overlay over whatever app is in front, wherever it is.
// The shell is a thin client of the service. It owns the tray, the global
// shortcut, the overlay window and the Morse (settings) window; everything else
// is a service call.
//
// Sessions outlive the overlay. The shortcut opens Morse over the app in
// front: the session already open there (the service picks it up, with what
// the overlay needs to draw it again), or a new one. Closing the overlay (Esc,
// Close, the shortcut again) only puts it away: Morse keeps working, and a
// change waiting to be kept stays on the app. Minimize shrinks it to a small
// bar in the corner. A session ends when its change is kept, when the person
// ends it from the list of sessions, when it sits idle (the service), or when
// Morse quits. A session out of sight that needs the person, or finishes,
// says so in a notification.
//
// The shell runs on Node under the native host (docs/dev/native-host.md), which
// owns the windows, the tray, the shortcut and updates; ./host/electron.js
// gives this file the part of Electron's API it used, over the host protocol.
//
// Usage and crash reports (src/telemetry): the shell sends app_opened, the
// model picked in the overlay's model menu, and its own crashes. The pages
// send nothing themselves: what they report comes here over IPC first. The
// service sends the rest. Both follow the "Share usage and crash reports" setting.

import { app, BrowserWindow, Tray, Menu, Notification, nativeImage, globalShortcut, ipcMain, clipboard, screen, shell, autoUpdater } from "./host/electron.js";
import os from "node:os";
import path from "node:path";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { createOverlayWindow, overlayBoundsFor, draggedBounds, miniBounds, shortcutAction, acceleratorFor, setClickThrough, OVERLAY_SIZE, SETTINGS_URL, PARTS_URL, spawnDaemon, openSession, coalesce, quietLaunch } from "./shell.js";
import { createPartsLayer } from "./parts.js";
import { createAppIcon } from "./app-icon.js";
import { createClient, ping } from "../src/service/client.js";
import { createSettings } from "../src/service/settings.js";
import { createTelemetry, noopTelemetry } from "../src/telemetry/index.js";
import { VERSION } from "../src/service/version.js";
import { ensureService, stopService } from "./daemon.js";
import { createUpdater } from "./updater.js";

// Written just before "Restart to update", read (and removed) at the next start: see quietLaunch.
const restartMark = () => path.join(app.getPath("userData"), "restart-quiet");
const MAC = process.platform === "darwin";
const NO_SESSION = -32001; // RPC.noSession (src/service/errors.js)
// stdout is the host protocol: the log goes to stderr, which the host keeps.
const log = (...a) => { if (process.env.MORSE_DEBUG || !app.isPackaged) console.error("[morse]", ...a); };

if (process.env.MORSE_HOME) app.setPath("userData", path.join(process.env.MORSE_HOME, "desktop-profile"));

let overlay = null, tray = null, settingsWin = null, client = null, ownService = null, parts = null, updater = null;
let current = null;          // { sessionId, target } of the session the overlay shows; null while it's put away
let mini = null;             // minimized: { full }, the bounds the overlay goes back to
const known = new Map();     // sessionId -> { name } of the overlay's sessions, for notifications (the service says when one closes)
let lastCredits = null;      // the last credits balance the service gave, shown at once when the overlay opens
let hotkey = "", hotkeyOk = true, quitting = false, quitStarted = false, quitDone = false;
let started = false;         // startup is done: from here, opening Morse again shows the overlay
let telemetry = noopTelemetry();

// Crash reports. The monitor sees an uncaught exception without changing what
// Node does with it (the shell ends; the host starts it again). An unhandled
// rejection is only warned about; it still is, after the report. A listener
// that threw (a page's message, a tray click) is reported and the shell goes on.
process.on("uncaughtExceptionMonitor", (e) => {
  telemetry.exception(e, { crash_kind: "uncaught_exception", process_type: "main", fatal: true });
  telemetry.flush();
});
process.on("unhandledRejection", (e) => {
  telemetry.exception(e, { crash_kind: "unhandled_rejection", process_type: "main" });
  process.emitWarning(e?.stack || String(e), "UnhandledPromiseRejectionWarning");
});
app.on("handler-error", (e) => telemetry.exception(e, { crash_kind: "uncaught_exception", process_type: "main" }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Opening Morse again (the Start menu, the dock, the AppImage) while it runs:
// the overlay comes up to pick an app, or comes forward if it's open.
// The host keeps one Morse running and tells this one.
app.on("second-instance", () => showMorse());
app.on("activate", () => showMorse()); // macOS: the dock icon, or opening Morse.app again
// Nothing but Morse's own pages, ever: a window loads only those (host/electron.js
// pageFor), and the host refuses navigation, new windows and permission prompts.

// ---- service connection ----------------------------------------------------
async function connectService() {
  if (process.env.MORSE_FAKE) {
    // Development only: an in-process service on the test composition (the
    // real agent and mods code, a scripted model, doubles for the app).
    const { createService } = await import("../src/service/service.js");
    const { fakeComposition } = await import("../tests/service/fakes.js");
    ownService = await createService({ composition: fakeComposition({}) });
    await ownService.start();
  } else {
    // The service that came with this app: one of another version (still
    // running from before an update, or started by another install) is
    // replaced once it finishes what it is working on (app/daemon.js).
    const { replaced } = await ensureService({ expected: VERSION, ping, request: requestOnce, kill: (pid, sig) => process.kill(pid, sig), spawn: spawnDaemon, sleep, log });
    if (replaced) log("service replaced with", VERSION);
  }
  client = createClient();
  await client.open();
  await client.call("subscribe");
  client.on(onNotification);
  client.onClose = () => { if (!quitting) reconnect(); };
  // Sessions opened before this shell started (it restarted): still Morse's to tell about.
  for (const x of (await quiet("session.list")) || []) if (x.reusable) known.set(x.id, { name: x.target?.name || "" });
  // The overlay parts already on screen (a mod applied before the shell started).
  parts?.reset(await quiet("ui.overlays") || []);
}

// The daemon went away (it crashed, or was restarted): start it again and pick
// up where we were. An open overlay session is gone with it.
let reconnecting = false;
async function reconnect() {
  if (reconnecting) return; reconnecting = true;
  log("service connection lost; reconnecting");
  known.clear(); // the service's sessions went with it
  if (current) { overlay?.webContents.send("session.event", { event: { type: "error", message: "Morse restarted, so this request stopped.", hint: "Press the shortcut again." } }); current = null; }
  for (let delay = 200; !quitting; delay = Math.min(delay * 2, 5000)) {
    try { await connectService(); hotkey = ""; await syncHotkey(); await refreshTray(); break; }
    catch (e) { log("reconnect", e?.message || e); await new Promise((r) => setTimeout(r, delay)); }
  }
  reconnecting = false;
}

function onNotification(method, params) {
  if (method === "session.event") {
    const shown = !!current && params.sessionId === current.sessionId;
    if (shown) {
      overlay?.webContents.send("session.event", { event: params.event });
      if (params.event?.type === "kept") refreshTray();
    }
    if (!shown || mini) tellAbout(params.sessionId, params.event);
  } else if (method === "session.closed") {
    known.delete(params?.sessionId);
    // Ended while on screen, not by the person here (it sat idle, or the
    // command line closed it): a fresh session over the same app.
    if (current && params?.sessionId === current.sessionId) {
      const pid = current.target?.pid;
      current = null;
      openOverlay({ pid: Number.isInteger(pid) ? pid : null });
    }
  } else if (method === "target.changed") {
    // The app was reopened (a relaunch Morse did, or the person did): the session follows it.
    if (current && params?.sessionId === current.sessionId && params.target) current.target = { ...params.target, icon: current.target?.icon };
  } else if (method === "mods.changed") {
    refreshTray();
    if (current) sendMods();
  } else if (method === "settings.changed") {
    telemetry.setEnabled(params?.telemetry !== false);
    syncHotkey(); applyLoginItem(params); refreshSettings(params);
  } else if (method === "account.changed") {
    sendAccount(params);
    sendOverlayCredits();
  } else if (method === "keys.changed") {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("keys:changed");
  } else if (method === "ui.overlay") {
    // An overlay part the ui adapter wants drawn over an app, moved, or removed:
    // the parts layer draws it in a window of its own over that app (parts.js).
    parts?.update(params);
  }
}

// One call on a connection of its own (the shell's may be closing, or not open yet).
async function requestOnce(method, params) {
  const c = createClient();
  try { return await c.call(method, params); } finally { c.close(); }
}

const call = (m, p) => client.call(m, p).catch((e) => { log(m, e?.message || e); throw e; });
const quiet = (m, p) => call(m, p).catch(() => undefined);

// ---- overlay ---------------------------------------------------------------
function ensureOverlay() {
  if (overlay && !overlay.isDestroyed()) return overlay;
  overlay = createOverlayWindow({ BrowserWindow });
  overlay.on("blur", () => { /* stays until Esc / the shortcut / Keep: the person may be clicking in the app */ });
  return overlay;
}

async function toggleOverlay() {
  if (overlay && !overlay.isDestroyed()) await overlay.syncState().catch((e) => log("overlay", e?.message || e));
  const visible = !!(current && overlay && !overlay.isDestroyed() && overlay.isVisible());
  const focused = visible && overlay.isFocused();
  // Only when it matters: which app the person is in now.
  const frontPid = visible && !focused ? (await quiet("targets.frontmost"))?.pid : undefined;
  const action = shortcutAction({ visible, focused, frontPid, session: current && { pid: current.target?.pid } });
  if (action === "hide") return hideOverlay();
  if (action === "focus") { if (mini) await expand(); overlay.showInactive(); overlay.focus(); return; }
  return openOverlay();
}


async function sendMods() {
  const open = current;
  if (!open) return;
  const all = await quiet("mods.list") || [];
  // The overlay may have closed, or opened over another app, while the list came.
  if (current !== open) return;
  const mine = all.filter((m) => (m.match?.id && m.match.id === open.target.id) || (!m.match?.id && m.match?.name === open.target.name));
  overlay?.webContents.send("morse:mods", { mods: mine });
}

// Morse itself was opened (not the shortcut over an app): there is no app in
// front to work on (Morse is, or the Finder, the Start menu or the desktop),
// so the overlay opens on the list of open apps. If it's open, it comes forward.
async function showMorse() {
  // Before startup is done, the start itself decides (quietLaunch); macOS sends
  // "activate" on a first launch too, a login one included.
  if (quitting || !started) return;
  if (overlay && !overlay.isDestroyed()) await overlay.syncState().catch((e) => log("overlay", e?.message || e));
  const visible = !!(overlay && !overlay.isDestroyed() && overlay.isVisible());
  if (visible) { if (mini) await expand(); overlay.showInactive(); overlay.focus(); return; }
  return openPicker();
}

async function openPicker() {
  log("overlay", "choose an app");
  const win = ensureOverlay();
  current = null; mini = null; // the session shown goes on, out of sight
  await screen.update().catch((e) => log("screen", e?.message || e));
  win.setBounds(overlayBoundsFor({ screen }, null).bounds);
  setClickThrough(win, true);
  if (!win.isVisible()) win.showInactive();
  win.focus();
  const settings = (await quiet("settings.get")) || {};
  win.webContents.send("morse:open", { target: {}, capabilities: {}, settings: { ...settings, ...(lastCredits ? { credits: lastCredits } : {}) }, sessionId: null, pick: true });
}

// Morse's own processes (the shell, the host, its pages): never an app to change.
const ownPids = async () => new Set(await app.pids());

// sessionId: show that session (picked from the list of sessions); else the
// one on `pid`, or on the app in front, picked up if it is open already.
async function openOverlay({ pid = null, sessionId = null } = {}) {
  const t0 = performance.now();
  const win = ensureOverlay();
  current = null; mini = null; // the session shown goes on, out of sight
  // Show at once on the display the person is working on; anchor to the app's
  // window as soon as the service says where it is. Shown inactive so the app
  // stays frontmost while the service reads which app that is.
  await screen.update().catch((e) => log("screen", e?.message || e));
  win.setBounds(overlayBoundsFor({ screen }, null).bounds);
  setClickThrough(win, true);
  if (!win.isVisible()) win.showInactive();
  const tShown = performance.now();
  let settings = {};
  try {
    // The settings, the model menu and the session, together; the credits
    // balance follows on its own (morse:credits) so the network never holds
    // up the bar.
    let opened = null;
    const got = await openSession({
      call, quiet, lastCredits, pid, sessionId,
      onCredits: (credits) => {
        lastCredits = credits;
        if (opened && current?.sessionId === opened) win.webContents.send("morse:credits", { credits });
      },
    });
    settings = got.settings;
    const open = got.open;
    // The shortcut pressed in Morse's own window: nothing to change there, so pick an app.
    if (!pid && !sessionId && (await ownPids()).has(open.target?.pid)) {
      if (!open.resumed) quiet("session.close", { sessionId: open.sessionId });
      return openPicker();
    }
    open.target = { ...open.target, icon: await appIcon(open.target) };
    current = { sessionId: open.sessionId, target: open.target };
    known.set(open.sessionId, { name: open.target.name || "" });
    win.setBounds(overlayBoundsFor({ screen }, open.target.window?.bounds ? open.target.window : null).bounds);
    win.focus(); // so the person can type straight away
    win.webContents.send("morse:open", { target: open.target, capabilities: open.capabilities, settings: { ...settings, ...(lastCredits ? { credits: lastCredits } : {}) }, sessionId: open.sessionId, view: open.view || null });
    opened = open.sessionId;
    win.webContents.send("morse:mods", { mods: open.mods || [] });
    log("shortcut→overlay", `${(tShown - t0).toFixed(1)}ms`, "· session open", `${(performance.now() - t0).toFixed(1)}ms`);
  } catch (e) {
    // A session picked from a notification or the list that ended meanwhile: choose again.
    if (sessionId && e?.code === NO_SESSION) return openPicker();
    // Say why, in the overlay, rather than showing a bar that can't do anything.
    if (e?.settings) settings = e.settings;
    current = null;
    win.focus();
    win.webContents.send("morse:open", { target: { name: "This app" }, capabilities: {}, settings, sessionId: null });
    win.webContents.send("session.event", { event: { type: "error", message: e?.message || "Morse couldn't tell which app is in front.", hint: e?.data?.hint || "Click the app you want to change, then press the shortcut again." } });
  }
}

// The app's own icon beside its name in the overlay (app-icon.js says how).
const appIcon = createAppIcon({ getFileIcon: (file) => app.getFileIcon(file, { size: "normal" }) });

// End a session: its run stops and a change not kept is taken back (the service).
async function endSession(sessionId) {
  known.delete(sessionId);
  await quiet("session.close", { sessionId });
}

// Put the overlay away. The session it showed goes on (see the top of this file).
function hideOverlay() {
  current = null; mini = null;
  if (!overlay || overlay.isDestroyed()) return;
  overlay.webContents.send("morse:hide");
  setClickThrough(overlay, true);
  overlay.hide();
}

// ---- minimized ---------------------------------------------------------------
// The overlay shrinks to a small bar in the corner of the screen it is on
// (miniBounds); the page draws the bar and reports its height (morse:size).
// Open puts it back where it was.
function minimize() {
  if (!current || mini || !overlay || overlay.isDestroyed()) return;
  const full = overlay.getBounds();
  mini = { full };
  overlay.webContents.send("morse:mini", { on: true });
  const work = screen.getDisplayMatching(full)?.workArea || screen.getPrimaryDisplay().workArea;
  overlay.setBounds(miniBounds(work));
}
async function expand() {
  if (!mini || !overlay || overlay.isDestroyed()) return;
  const { full } = mini;
  mini = null;
  overlay.webContents.send("morse:mini", { on: false });
  overlay.setBounds(full);
  overlay.focus();
}

// ---- notifications ------------------------------------------------------------
// A session out of sight (put away, minimized, or another app's shown) needs
// the person, or finished: a quiet notification says so, and a click opens it.
function tellAbout(sessionId, event) {
  const s = known.get(sessionId);
  if (!s || !event || !Notification.isSupported()) return;
  const app = s.name || "your app";
  const words = {
    question: [`Morse needs you in ${app}`, oneLine(event.question) || "It has a question."],
    permission: [`Morse needs you in ${app}`, "It’s asking for your OK."],
    done: event.mod ? [`Ready to try in ${app}`, oneLine(event.mod.title) || "Try it, then keep it or undo it."] : [`Morse is done in ${app}`, oneLine(event.summary) || "Nothing to keep."],
    error: [`That didn’t work in ${app}`, oneLine(event.message) || "Open Morse to see why."],
  }[event.type];
  if (!words) return;
  const n = new Notification({ title: words[0], body: words[1], silent: true });
  n.on("click", () => openOverlay({ sessionId }));
  n.show();
}
const oneLine = (v, max = 140) => {
  const t = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ---- IPC from the overlay and the Morse window ------------------------------
// The renderer is Morse's own page, but its input is still checked: strings
// are strings, ids are ids.
const str = (v, max = 4000) => (typeof v === "string" && v.length <= max ? v : null);
const fromOverlay = (e) => overlay && !overlay.isDestroyed() && e.sender === overlay.webContents;
// The Morse window's channels answer only the Morse window: a parts window
// draws mod content over other apps, and must not reach settings or the backend.
const fromSettings = (e) => settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;

function wireIpc() {
  const onOverlay = (channel, fn) => ipcMain.on(channel, (e, p) => { if (fromOverlay(e)) fn(p || {}); });
  const onSettings = (channel, fn) => ipcMain.on(channel, (e, p) => { if (fromSettings(e)) fn(e, p || {}); });
  // The overlay picks the model too (its model menu); the parts windows never set anything.
  const onUi = (channel, fn) => ipcMain.on(channel, (e, p) => { if (fromSettings(e) || fromOverlay(e)) fn(e, p || {}); });
  const onSettingsHandle = (channel, fn) => ipcMain.handle(channel, (e, p) => { if (!fromSettings(e)) throw new Error("blocked"); return fn(e, p); });
  const onUiHandle = (channel, fn) => ipcMain.handle(channel, (e, p) => { if (!fromSettings(e) && !fromOverlay(e)) throw new Error("blocked"); return fn(e, p); });
  const sid = () => current?.sessionId;
  const onOverlayHandle = (channel, fn) => ipcMain.handle(channel, (e, p) => { if (!fromOverlay(e)) throw new Error("blocked"); return fn(p || {}); });

  // The open apps the overlay can switch to (each with a window on screen), Morse itself left
  // out, and the overlay's sessions, newest first.
  onOverlayHandle("morse:apps", async () => {
    const own = await ownPids();
    const [listed, open] = await Promise.all([quiet("targets.windowed"), quiet("session.list")]);
    const apps = (listed || []).filter((a) => !(a.pids?.length ? a.pids : [a.pid]).some((p) => own.has(p))).slice(0, 60);
    const sessions = (open || []).filter((x) => x.reusable).slice(0, 20);
    for (const x of sessions) known.set(x.id, { name: x.target?.name || "" });
    const icon = (t) => Promise.resolve().then(() => appIcon(t)).catch(() => undefined);
    return {
      apps: await Promise.all(apps.map(async (a) => ({ pid: a.pid, name: String(a.name || "").slice(0, 120), icon: await icon(a) }))),
      sessions: await Promise.all(sessions.map(async (x) => ({
        id: x.id, pid: x.target?.pid, name: String(x.target?.name || "").slice(0, 120), icon: await icon(x.target || {}),
        state: x.state, request: String(x.request || "").slice(0, 120), current: x.id === current?.sessionId,
      }))),
    };
  });
  // Work on another app, or another session: the one shown goes on, out of sight.
  onOverlay("morse:switch", ({ pid, sessionId }) => {
    if (str(sessionId, 200)) return openOverlay({ sessionId });
    if (!Number.isInteger(pid) || pid <= 0) return;
    openOverlay({ pid });
  });
  onOverlay("morse:minimize", ({ on }) => (on === true ? minimize() : expand()));
  // End a session from the list. Ending the one shown starts a fresh one over the same app.
  onOverlayHandle("morse:end", async ({ sessionId }) => {
    const id = str(sessionId, 200);
    // Only the overlay's own sessions: never one the command line opened.
    if (!id || !((await quiet("session.list")) || []).some((x) => x.id === id && x.reusable)) return { ok: false };
    const wasShown = current?.sessionId === id;
    const pid = current?.target?.pid;
    if (wasShown) current = null;
    await endSession(id);
    if (wasShown) openOverlay({ pid: Number.isInteger(pid) ? pid : null });
    return { ok: true };
  });

  onOverlay("morse:submit", ({ text }) => { const t = str(text); if (t?.trim() && sid()) { quiet("session.request", { sessionId: sid(), text: t }); } });
  onOverlay("morse:cancel", () => { if (sid()) quiet("session.cancel", { sessionId: sid() }); });
  onOverlay("morse:answer", ({ id, answer, grant, secrets }) => {
    if (!sid()) return;
    // A feature's secrets, typed in its permission prompt: names and values, bounded. They go to the service only.
    const typed = secrets && typeof secrets === "object" && !Array.isArray(secrets)
      ? Object.fromEntries(Object.entries(secrets).slice(0, 32).filter(([k, v]) => str(k, 128) && str(v, 8192)))
      : null;
    quiet("session.answer", { sessionId: sid(), ...(str(id, 200) && { id }), ...(typeof grant === "boolean" && { grant }), ...(answer != null && { answer: String(answer).slice(0, 2000) }), ...(typed && grant === true && { secrets: typed }) });
  });
  // Keep ends the session: the change is saved, and Morse is done there. If
  // it couldn't be saved, nothing is lost: the change stays on the app and the
  // overlay is drawn again from the session (Keep and Undo still there).
  onOverlay("morse:keep", async ({ title }) => {
    const id = sid();
    if (!id) return;
    const saved = await quiet("session.keep", { sessionId: id, ...(str(title, 200) && { title }) });
    if (!saved) {
      log("keep", "not saved; the change stays on the app");
      if (current?.sessionId === id) openOverlay({ sessionId: id });
      return;
    }
    if (current?.sessionId === id) hideOverlay();
    endSession(id);
    refreshTray();
  });
  onOverlay("morse:undo", () => { if (sid()) quiet("session.undo", { sessionId: sid() }); });
  onOverlay("morse:close", () => hideOverlay());
  onOverlay("morse:settings", ({ page }) => openSettings(page === "account" ? "account" : undefined));
  onOverlay("morse:interactive", ({ on }) => setClickThrough(overlay, !on));
  onOverlay("morse:ready", () => {});
  // The parts windows: a click on a part goes to the service, which does what
  // the part says on the app; what happened goes back to the part.
  ipcMain.on("parts:click", (e, p) => { if (parts?.isPartsWindow(e.sender)) parts.click(e.sender, p || {}); });
  ipcMain.on("parts:shape", (e, p) => { if (parts?.isPartsWindow(e.sender)) parts.shape(e.sender, p || {}); });
  // Dragging a part, and a countdown's new length: checked against the parts that window draws.
  ipcMain.on("parts:drag", (e, p) => { if (parts?.isPartsWindow(e.sender)) parts.drag(e.sender, p || {}); });
  ipcMain.on("parts:set", (e, p) => { if (parts?.isPartsWindow(e.sender)) parts.set(e.sender, p || {}); });
  ipcMain.on("parts:focus", (e, p) => { if (parts?.isPartsWindow(e.sender)) parts.focus(e.sender, p || {}); });
  ipcMain.handle("parts:bridge", (e, p) => (parts?.isPartsWindow(e.sender) ? parts.bridge(e.sender, p || {}) : { ok: false, error: "blocked" }));
  ipcMain.on("parts:ready", () => {});
  // The renderer reports how tall its card is; the window follows, keeping its
  // bottom edge, so no empty transparent area sits over the app.
  onOverlay("morse:size", ({ height }) => {
    if (!Number.isFinite(height)) return;
    const b = overlay.getBounds();
    const h = Math.max(mini ? 40 : 120, Math.min(Math.round(height), OVERLAY_SIZE.height));
    if (h !== b.height) overlay.setBounds({ ...b, y: b.y + b.height - h, height: h });
  });
  // The person drags the overlay by its header. The page only says when the
  // press starts, moves and ends; where the window goes comes from the OS
  // cursor, so nothing the page sends can place the window.
  // The cursor comes from the host, so each step waits for it; the steps run
  // one at a time, in order, and a move while another waits adds nothing.
  let drag = null, dragSteps = Promise.resolve(), moveWaiting = false;
  onOverlay("morse:drag", ({ phase } = {}) => {
    if (phase === "move") { if (moveWaiting) return; moveWaiting = true; }
    dragSteps = dragSteps.then(async () => {
      if (phase === "move") moveWaiting = false;
      if (phase === "start") { drag = { from: await screen.cursor(), start: overlay.getBounds() }; return; }
      if (!drag || (phase !== "move" && phase !== "end")) return;
      const to = await screen.cursor();
      const next = draggedBounds(drag.start, drag.from, to, screen.getDisplayNearestPoint(to)?.workArea);
      if (next && drag && !overlay.isDestroyed()) overlay.setBounds(next);
      if (phase === "end") drag = null;
    }).catch((e) => log("drag", e?.message || e));
  });
  onOverlay("morse:mod", async ({ action, id }) => {
    if (!str(id, 200)) return;
    if (action === "toggle") {
      const m = (await quiet("mods.list") || []).find((x) => x.id === id);
      if (m) await quiet("mods.toggle", { id, active: m.active === false });
    } else if (action === "remove") await quiet("mods.remove", { id });
    else if (action === "share") {
      // clipboard.writeText returns a promise (the host answers it).
      const json = await quiet("mods.export", { id });
      if (typeof json === "string") await clipboard.writeText(json).catch((e) => log("share", e?.message || e));
    }
    await sendMods();
    refreshTray();
  });

  // The Morse window: settings, and the Morse Backend's page.
  onSettingsHandle("settings:set", async (_e, patch) => {
    const next = await client.call("settings.set", patch && typeof patch === "object" ? patch : {});
    return next;
  });
  onUi("settings:set", (e, patch) => {
    const p = patch && typeof patch === "object" ? patch : {};
    // The overlay's model menu: which model was picked.
    if (fromOverlay(e) && typeof p.model === "string") telemetry.capture("model_picked", { model: p.model });
    quiet("settings.set", p);
  });
  onSettings("settings:ready", () => { refreshSettings(); sendAccount(); sendUpdate(); });
  // Updates: the Morse window's row (Restart to update, Check now).
  onSettings("update:restart", () => { updater?.restart(); });
  onSettings("update:check", () => { updater?.check(); });
  // The Morse account, from the Morse window: each action is one service call;
  // a Stripe page it returns opens in the browser. The answer is { ok, ... } or { error }.
  // The Keys page. Only the Morse window reaches these; a value goes to the
  // service and is never sent back to any page.
  onSettingsHandle("keys:list", () => call("keys.list"));
  onSettingsHandle("keys:set", (_e, p = {}) => {
    const name = str(p?.name, 128), value = str(p?.value, 8192);
    if (!name || value == null) throw new Error("Give the key a name and paste the key.");
    const provider = p?.provider == null ? null : str(p.provider, 40);
    return client.call("keys.set", { name, value, provider }).then((r) => ({ ok: true, name: r.name }));
  });
  onSettingsHandle("keys:remove", (_e, p = {}) => {
    const name = str(p?.name, 128);
    if (!name) throw new Error("Which key?");
    return call("keys.remove", { name });
  });
  // The Morse window does everything here; the overlay only signs in (its
  // sign-in screen), never pays or signs out.
  const SIGN_IN = new Set(["sendCode", "verify", "status", "provider", "providerCancel"]);
  onUiHandle("account:action", async (e, p = {}) => {
    const { action } = p || {};
    if (!fromSettings(e) && !SIGN_IN.has(action)) return { error: "unsupported" };
    try {
      let r;
      if (action === "sendCode") r = await client.call("account.sendCode", { email: str(p.email, 320) || "" });
      else if (action === "verify") r = await client.call("account.verify", { email: str(p.email, 320) || "", code: str(p.code, 20) || "" });
      else if (action === "provider") {
        // Google or GitHub: their page opens in the browser, and this
        // waits (up to 5 minutes) for the person to finish there.
        const start = await client.call("account.providerStart", { provider: str(p.provider, 20) || "" });
        if (!openHttps(start?.url)) throw new Error("Morse couldn’t open your browser.");
        r = await client.call("account.providerWait", { id: start.id });
        if (fromSettings(e) && settingsWin && !settingsWin.isDestroyed()) settingsWin.focus(); // back from the browser
      }
      else if (action === "providerCancel") r = await client.call("account.providerCancel");
      else if (action === "signOut") r = await client.call("account.signOut");
      else if (action === "checkout") { r = await client.call("billing.checkout", { kind: str(p.kind, 10), key: str(p.key, 60) }); openHttps(r?.url); }
      else if (action === "portal") { r = await client.call("billing.portal"); openHttps(r?.url); }
      else if (action === "status") r = await client.call("account.status");
      else return { error: "unsupported" };
      sendAccount();
      return { ok: true, ...(r && typeof r === "object" ? r : {}) };
    } catch (err) { return { error: err?.message || String(err) }; }
  });
  onSettings("tray:action", async (e, { action, id } = {}) => {
    try {
      if (action === "backend.start") await call("backend.start");
      else if (action === "backend.stop") await call("backend.stop");
      else if (action === "feature.remove" && str(id, 200)) await call("backend.removeFeature", { id });
      else if (action !== "backend.status") log("tray:action", "unsupported", action);
    } catch {}
    e.sender.send("morse:state", await backendView());
    refreshTray();
  });
}

async function backendView() {
  const status = await quiet("backend.status") || { running: false };
  const features = status.running ? (await quiet("backend.features") || []) : [];
  return { backend: { running: !!status.running, mode: status.mode || undefined }, features };
}

// ---- shortcut and login item -------------------------------------------------
async function syncHotkey() {
  try {
    const next = (await call("settings.get")).effectiveHotkey;
    if (next === hotkey) return;
    if (hotkey) globalShortcut.unregister(acceleratorFor(hotkey, process.platform));
    hotkey = next;
    hotkeyOk = await globalShortcut.register(acceleratorFor(hotkey, process.platform), () => toggleOverlay());
    log("shortcut", hotkey, hotkeyOk ? "registered" : "taken by another app");
    refreshTray();
  } catch (e) { log("shortcut", e?.message || e); }
}

function applyLoginItem(settings) {
  // macOS and Windows; on Linux `morse install-login-item` writes the entry.
  if (settings && typeof settings.startAtLogin === "boolean" && (MAC || process.platform === "win32") && app.isPackaged) {
    // --login: started with the computer, so the overlay stays out of sight (Windows; macOS says so itself).
    app.setLoginItemSettings({ openAtLogin: settings.startAtLogin, args: ["--login"] });
  }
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
  const up = !!client?.connected();
  const mods = up ? (await quiet("mods.list") || []) : [];
  const backend = up ? (await quiet("backend.status") || { running: false }) : { running: false };
  const byApp = new Map();
  for (const m of mods) { const k = m.match?.name || "Other"; (byApp.get(k) || byApp.set(k, []).get(k)).push(m); }
  const modItems = byApp.size ? [...byApp.entries()].map(([appName, list]) => ({
    label: appName,
    submenu: list.map((m) => ({ label: m.title, type: "checkbox", checked: m.active !== false,
      click: () => quiet("mods.toggle", { id: m.id, active: m.active === false }).then(refreshTray) })),
  })) : [{ label: "No mods yet", enabled: false }];

  return Menu.buildFromTemplate([
    { label: !up ? "Morse is starting…" : hotkeyOk ? `Press ${hotkey} over any app` : `${hotkey} is taken by another app`, enabled: false },
    ...(up && !hotkeyOk ? [{ label: "Choose another shortcut…", click: () => openSettings("settings") }] : []),
    { label: "Open Morse here", enabled: up, click: () => openOverlay() },
    { type: "separator" },
    { label: "Your mods", submenu: modItems },
    { label: backend.running ? "Morse Backend: on" : "Morse Backend: off", enabled: up, click: () => quiet(backend.running ? "backend.stop" : "backend.start").then(refreshTray) },
    { type: "separator" },
    ...updateItems(),
    { label: "Settings…", click: () => openSettings() },
    { label: "Quit Morse", accelerator: MAC ? "Cmd+Q" : undefined, click: quit },
  ]);
}
// One rebuild at a time; changes that arrive meanwhile cause one more, not one each.
const refreshTray = coalesce(async () => { if (tray && !tray.isDestroyed()) tray.setContextMenu(await buildTrayMenu()); });

// ---- the Morse window --------------------------------------------------------
function openSettings(page) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (page) settingsWin.webContents.send("settings:page", { page });
    settingsWin.show(); settingsWin.focus(); return;
  }
  settingsWin = new BrowserWindow({ width: 720, height: 600, resizable: false, title: "Morse", show: false, backgroundColor: "#0b0b0c" });
  settingsWin.loadURL(page === "settings" || page === "account" ? `${SETTINGS_URL}?page=${page}` : SETTINGS_URL);
  settingsWin.once("ready-to-show", () => settingsWin.show());
  settingsWin.on("focus", () => sendAccount()); // back from paying in the browser: the new balance
  settingsWin.on("closed", () => (settingsWin = null));
}
// The account's state and what's for sale, for the Morse window's Account page.
// Signed in or out: the overlay's credits line follows (a balance, or the way to sign in).
async function sendOverlayCredits() {
  if (!overlay || overlay.isDestroyed() || !current) return;
  const credits = await quiet("credits.get");
  if (!credits || !overlay || overlay.isDestroyed()) return;
  lastCredits = credits;
  overlay.webContents.send("morse:credits", { credits });
}
async function sendAccount(status) {
  if (!settingsWin || settingsWin.isDestroyed()) return;
  const [account, offers] = await Promise.all([status ? status : quiet("account.status"), quiet("billing.plans")]);
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("account:state", { account: account || null, offers: offers || null });
}
// Stripe's pages open in the person's browser, and only https ones.
function openHttps(url) {
  try { if (new URL(url).protocol === "https:") { shell.openExternal(url).catch((e) => log("open", e?.message || e)); return true; } } catch {}
  return false;
}
async function refreshSettings(next) {
  if (!settingsWin || settingsWin.isDestroyed()) return;
  settingsWin.webContents.send("settings:state", next || await quiet("settings.get") || {});
}

// ---- updates -----------------------------------------------------------------
// The host's updater (docs/dev/native-host.md, Updates) against the feed this
// package was built with: Morse's GitHub releases. MORSE_UPDATE_URL at run
// time points it somewhere else, for trying a feed (the host still checks the
// signature). Only a development build of the host passes it to the shell
// (app/host/src/shell.rs shell_env) or uses it (updates.rs). Off in
// development and in a Linux package other than the AppImage.
async function startUpdater() {
  const feed = process.env.MORSE_UPDATE_URL || "";
  const canInstall = process.platform !== "linux" || !!process.env.APPIMAGE;
  let updates = null;
  if (!canInstall) log("update", "only the AppImage updates itself on Linux");
  else if ((app.isPackaged || feed) && !process.env.MORSE_FAKE) {
    updates = autoUpdater;
    if (feed) autoUpdater.setFeedURL({ url: feed });
  }
  updater = createUpdater({
    autoUpdater: updates, version: app.getVersion(), log,
    ...(Number(process.env.MORSE_UPDATE_FIRST_CHECK_MS) > 0 && { firstCheckMs: Number(process.env.MORSE_UPDATE_FIRST_CHECK_MS) }),
    // Working: the overlay is open, or the service is in the middle of a request.
    isBusy: async () => !!current || ((await quiet("status"))?.working || 0) > 0,
    prepareInstall,
    abortInstall: () => { quitting = false; quitStarted = false; quitDone = false; reconnect(); },
    onChange: () => { sendUpdate(); refreshTray(); },
    onReady: ({ next }) => {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: `Morse ${next} is ready`, body: "It installs when you quit Morse. To install it now, choose Restart to update in Settings.", silent: true });
      n.on("click", () => openSettings("settings"));
      n.show();
    },
  });
  updater.start();
}

// Before an update installs: stop the service (it refuses while a request is
// running), and for a restart, close the shell's own pieces first.
async function prepareInstall({ restart }) {
  const wasQuitting = quitting;
  quitting = true; // the service going away is not a crash: don't reconnect
  const { up, status } = await ping();
  if (up) {
    const r = await stopService({ status, request: requestOnce, ping, kill: (pid, sig) => process.kill(pid, sig), sleep, log, ifIdle: true, reason: "update" });
    if (r !== "stopped") { quitting = wasQuitting; return false; }
  }
  if (restart) {
    // Back from the update, Morse starts quietly (quietLaunch): the person didn't open it.
    try { writeFileSync(restartMark(), String(Date.now())); } catch {}
    quitStarted = quitDone = true;
    await telemetry.shutdown(2000).catch(() => {});
    try { globalShortcut.unregisterAll(); } catch {}
    parts?.destroy();
    client?.close();
  }
  return true;
}

function sendUpdate() {
  if (updater && settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("update:state", updater.view());
}

function updateItems() {
  const u = updater?.view();
  if (u?.state !== "ready") return [];
  return [u.restartPending
    ? { label: "Updates when Morse is done", enabled: false }
    : { label: `Restart to update to Morse ${u.next}`, click: () => updater.restart() }];
}

// ---- lifecycle -------------------------------------------------------------
// A step of quitting that waits on the service gets a deadline: a service
// that went away (or stopped answering) mustn't keep Morse from quitting.
const bounded = (p, ms) => Promise.race([Promise.resolve(p).catch(() => {}), sleep(ms)]);

async function endAll() {
  const open = (await quiet("session.list")) || [];
  await Promise.all(open.filter((x) => x.reusable).map((x) => endSession(x.id)));
}

async function quit() {
  if (quitStarted) return;
  quitStarted = quitting = true;
  try { globalShortcut.unregisterAll(); } catch {}
  // Quitting ends the overlay's sessions: nothing keeps working once Morse is gone.
  current = null;
  await bounded(endAll(), 3000);
  updater?.stop();
  // An update that is ready installs as Morse quits, if the service can stop.
  try { await updater?.beforeQuit(); } catch (e) { log("update", e?.message || e); }
  parts?.destroy();
  try { if (ownService) await bounded(ownService.stop(), 5000); } catch {}
  client?.close();
  await telemetry.shutdown(2000).catch(() => {});
  quitDone = true;
  app.quit();
}

app.whenReady().then(async () => {
  // The switch is read from the settings file, so a report never goes out
  // before Morse knows whether the person shares them.
  const prefs = await createSettings().load().catch(() => ({}));
  telemetry = createTelemetry({ source: "shell", enabled: prefs.telemetry !== false, log });
  telemetry.capture("app_opened");
  wireIpc();
  parts = createPartsLayer({ BrowserWindow, screen, url: PARTS_URL, log, cursor: () => screen.cursor(),
    onClick: ({ id, key }) => client.call("ui.click", { id, key }),
    onAdjust: (change) => client.call("ui.adjust", change),
    onBridge: ({ id, req }) => client.call("ui.bridge", { id, req }) });
  ensureOverlay(); // pre-created hidden, so the overlay paints fast on the shortcut
  tray = new Tray(markImage(MAC ? 16 : 22));
  tray.setToolTip("Morse");
  tray.on("click", () => tray.popUpContextMenu());
  try { await connectService(); } catch (e) { log("service", e?.message || e); reconnect(); }
  await refreshTray();
  await syncHotkey();
  await startUpdater();
  // Refresh the login entry Morse made, so one made by an older Morse gets --login too.
  if (prefs.startAtLogin === true) applyLoginItem(prefs);
  log("ready");
  // Opened by the person (not at login, not after an update): show the overlay to pick an app.
  let restartMarkAt = null;
  try { restartMarkAt = Number(readFileSync(restartMark(), "utf8")); rmSync(restartMark(), { force: true }); } catch {}
  restartMarkAt = app.restartMark ?? restartMarkAt; // the host started again after installing an update itself
  const openedAtLogin = MAC && app.getLoginItemSettings().wasOpenedAtLogin === true;
  started = true;
  const stayHidden = quietLaunch({ argv: app.argv, openedAtLogin, restartMarkAt, uptimeS: os.uptime() });
  log("start", stayHidden ? "quietly (login or update)" : "opened by the person");
  if (!stayHidden) showMorse();
});

// Every way out (the tray's Quit, the OS logging out) goes through quit(), so
// an update installs the same way whichever it is.
app.on("before-quit", (e) => {
  if (quitDone) return;
  e.preventDefault();
  quit();
});
