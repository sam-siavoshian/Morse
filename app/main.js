// Morse Desktop: the shell. Morse runs in the background from login; the
// shortcut opens the overlay over whatever app is in front, wherever it is.
// The shell is a thin client of the service. It owns the menu bar icon (the
// tray), the global shortcut, the overlay window and the Morse (settings)
// window; everything else is a service call. A click on the menu bar icon does
// what the shortcut does; its menu (a right-click; any click on Linux) only has
// Settings and Quit. Everything else is in the Morse window.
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
// service sends the rest. Recordings of the bar and the Morse window, words
// hidden, go out through src/telemetry/replay.js. All of it follows the "Share
// usage and crash reports" setting.

import { app, BrowserWindow, Tray, Menu, Notification, nativeImage, globalShortcut, ipcMain, clipboard, screen, shell, autoUpdater, systemPreferences } from "./host/electron.js";
import os from "node:os";
import path from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { createBarAside } from "./aside.js";
import { createOverlayWindow, overlayBoundsFor, draggedBounds, miniBounds, shortcutAction, acceleratorFor, setClickThrough, OVERLAY_SIZE, SETTINGS_URL, PARTS_URL, spawnDaemon, openSession, coalesce, boundsAboveBar, overlaps, savedWindowBounds, MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, quietLaunch, restartNote, readRestartNote } from "./shell.js";
import { createPartsLayer } from "./parts.js";
import { createAppIcon } from "./app-icon.js";
import { appOf, createFeatureIcons } from "./feature-apps.js";
import { createAccessibility } from "./accessibility.js";
import { createClient, ping } from "../src/service/client.js";
import { createSettings } from "../src/service/settings.js";
import { createTelemetry, noopTelemetry, telemetryConfig } from "../src/telemetry/index.js";
import { createReplay, NOTICE_MS, recordingStart } from "../src/telemetry/replay.js";
import { VERSION } from "../src/service/version.js";
import { ensureService, stopService } from "./daemon.js";
import { createUpdater } from "./updater.js";

// Written just before "Restart to update", read (and removed) at the next start: see quietLaunch.
const restartMark = () => path.join(app.getPath("userData"), "restart-quiet");
// Also written then: where Morse was and is going, and whether its window was open (shell.js restartNote).
const restartNoteFile = () => path.join(app.getPath("userData"), "update-restart.json");
const MAC = process.platform === "darwin";
const NO_SESSION = -32001; // RPC.noSession (src/service/errors.js)
// stdout is the host protocol: the log goes to stderr, which the host keeps.
const log = (...a) => { if (process.env.MORSE_DEBUG || !app.isPackaged) console.error("[morse]", ...a); };

if (process.env.MORSE_HOME) app.setPath("userData", path.join(process.env.MORSE_HOME, "desktop-profile"));

let overlay = null, tray = null, settingsWin = null, client = null, ownService = null, parts = null, updater = null;
let current = null;          // { sessionId, target } of the session the overlay shows; null while it's put away
let mini = null;             // minimized: { full }, the bounds the overlay goes back to
let earlyFront = null;       // { name, path, first, given } of the app in front while the bar's session opens: its first ideas
const IDEAS_WAIT_MS = 8;     // how long the bar may wait for its first ideas (they're at hand, or it goes without)
// What the overlay is given of an ideas answer: up to 20 short strings, and where they came from.
const ideasReply = (got) => ({
  ideas: (Array.isArray(got?.ideas) ? got.ideas : []).filter((i) => str(i, 200)).slice(0, 20),
  source: got?.source === "model" ? "model" : "list",
});
const known = new Map();     // sessionId -> { name } of the overlay's sessions, for notifications (the service says when one closes)
let lastCredits = null;      // the last credits balance the service gave, shown at once when the overlay opens
let hotkey = "", hotkeyOk = true, quitting = false, quitStarted = false, quitDone = false;
let started = false;         // startup is done: from here, opening Morse again shows the overlay
let telemetry = noopTelemetry();
let replay = null;           // recordings of Morse's own windows (src/telemetry/replay.js)
let recordings = null;       // from when, and whether the person still has to be told (recordingStart)
// What the person's changes to Morse itself add (the service's self.state;
// src/adapters/self): CSS for each page, pages of their own in the Morse
// window, buttons in the bar, items in the Morse window (the self part's
// "tray" surface: they were in the menu bar menu once), and whether they are on.
const NO_SELF = Object.freeze({ on: true, styles: { overlay: "", window: "" }, panels: [], commands: [], items: [] });
let selfView = NO_SELF;
let settingsPending = null;  // a page to show once the Morse window is ready (an item's panel)

let axAsk = null;            // { sessionId, id }: the overlay's Accessibility card that is waiting

// macOS's Accessibility permission (./accessibility.js): the Morse window's
// row and the overlay's card both show where it is.
const accessibility = createAccessibility({
  check: (ask) => systemPreferences.isTrustedAccessibilityClient(ask),
  onChange: () => sendAccessibility(),
});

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

// Opening Morse again (the Dock, Applications, the Start menu, the AppImage)
// while it runs: the Morse window comes forward, like any app's.
// The host keeps one Morse running and tells this one.
app.on("second-instance", () => showMorse().catch((e) => log("open", e?.message || e)));
app.on("activate", () => showMorse().catch((e) => log("open", e?.message || e))); // macOS: the Dock icon, or opening Morse.app again: the overlay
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
  // showsNotes: this app shows what features send with ctx.notify (the service
  // shows them itself only when no Morse app is open).
  await client.call("subscribe", { showsNotes: true });
  if (replay?.session) quiet("telemetry.session", { id: replay.session });
  quiet("account.status").then(tellPlan);
  client.on(onNotification);
  client.onClose = () => { if (!quitting) reconnect(); };
  // Sessions opened before this shell started (it restarted): still Morse's to tell about.
  for (const x of (await quiet("session.list")) || []) if (x.reusable) known.set(x.id, { name: x.target?.name || "" });
  // The overlay parts already on screen (a mod applied before the shell started).
  parts?.reset(await quiet("ui.overlays") || []);
  // And what the changes to Morse itself add, already on.
  applySelf(await quiet("self.state"));
  // The open apps, read now, so the first dropdown of apps opens with them.
  readAppsAhead();
}

// The daemon went away (it crashed, or was restarted): start it again and pick
// up where we were. An open overlay session is gone with it.
let reconnecting = false;
async function reconnect() {
  if (reconnecting) return; reconnecting = true;
  log("service connection lost; reconnecting");
  known.clear(); // the service's sessions went with it
  barAside.reset();
  if (current) { overlay?.webContents.send("session.event", { event: { type: "error", message: "Morse restarted, so this request stopped.", hint: "Press the shortcut again." } }); current = null; }
  for (let delay = 200; !quitting; delay = Math.min(delay * 2, 5000)) {
    try { await connectService(); hotkey = ""; await syncHotkey(); sendFeatures(); break; }
    catch (e) { log("reconnect", e?.message || e); await new Promise((r) => setTimeout(r, delay)); }
  }
  reconnecting = false;
}

function onNotification(method, params) {
  if (method === "feature.notify") return showFeatureNote(params);
  if (method === "bar.aside") return stepAside(params).catch((e) => log("aside", e?.message || e)); // unanswered, nothing is typed
  if (method === "session.event" && params.event?.type === "locate") {
    // "Show me" for parts Morse draws over the app: they pulse (app/parts.js). Not a step of the run.
    parts?.pulse(params.event.overlayIds);
  } else if (method === "session.event") {
    if (params.event?.type === "permission" && params.event.permission?.kind === "accessibility") return askAccessibility(params.sessionId, params.event);
    const shown = !!current && params.sessionId === current.sessionId;
    if (shown) {
      overlay?.webContents.send("session.event", { event: params.event });
      if (params.event?.type === "kept") sendFeatures();
    }
    if (!shown || mini) tellAbout(params.sessionId, params.event);
  } else if (method === "session.closed") {
    known.delete(params?.sessionId);
    // Ended while on screen, not by the person here (it sat idle, or the
    // command line closed it): a fresh session over the same app.
    if (current && params?.sessionId === current.sessionId) {
      const pid = current.target?.pid;
      current = null;
      stopAsking();
      openOverlay({ pid: Number.isInteger(pid) ? pid : null });
    }
  } else if (method === "target.changed") {
    // The app was reopened (a relaunch Morse did, or the person did): the session follows it.
    if (current && params?.sessionId === current.sessionId && params.target) current.target = { ...params.target, icon: current.target?.icon };
  } else if (method === "mods.changed") {
    sendFeatures();
    if (current) sendMods();
  } else if (method === "settings.changed") {
    telemetry.setEnabled(params?.telemetry !== false);
    if (params?.telemetry === false) replay?.stop();
    recordWindows();
    syncHotkey(); applyLoginItem(params); refreshSettings(params);
  } else if (method === "account.changed") {
    tellPlan(params);
    sendAccount(params);
    sendOverlayCredits();
  } else if (method === "keys.changed") {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("keys:changed");
  } else if (method === "self.state") {
    applySelf(params);
  } else if (method === "ui.overlay") {
    // An overlay part the ui adapter wants drawn over an app, moved, or removed:
    // the parts layer draws it in a window of its own over that app (parts.js).
    parts?.update(params);
  }
}

// ---- changes to Morse itself ---------------------------------------------------
// The service says what they add; the shell hands each page its share (the bar
// its CSS and buttons, the Morse window its CSS, pages and items). Shapes are
// checked here: a page gets strings and lists.
const selfText = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const selfList = (v, n) => (Array.isArray(v) ? v.slice(0, n).filter((x) => x && typeof x === "object" && typeof x.id === "string") : []);
function applySelf(st) {
  if (!st || typeof st !== "object") return;
  selfView = {
    on: st.on !== false,
    styles: { overlay: selfText(st.styles?.overlay, 1 << 19), window: selfText(st.styles?.window, 1 << 19) },
    panels: selfList(st.panels, 24).map((p) => ({ id: selfText(p.id, 200), title: selfText(p.title, 60), html: selfText(p.html, 128 * 1024), css: selfText(p.css, 64 * 1024), js: selfText(p.js, 256 * 1024) })),
    commands: selfList(st.commands, 8).map((c) => ({ id: selfText(c.id, 200), label: selfText(c.label, 40), request: selfText(c.request, 2000) })).filter((c) => c.label && c.request),
    items: selfList(st.tray, 12).map((t) => ({ id: selfText(t.id, 200), label: selfText(t.label, 40), ...(typeof t.request === "string" ? { request: selfText(t.request, 2000) } : { panel: selfText(t.panel, 200) }) })).filter((t) => t.label),
  };
  // One message carries every page: past ~768 KB, the later pages wait (their
  // row says so) rather than the whole message being refused on its way.
  let budget = 768 * 1024;
  selfView.panels = selfView.panels.map((p) => {
    const size = p.html.length + p.css.length + p.js.length;
    if (size <= budget) { budget -= size; return p; }
    return { id: p.id, title: p.title, html: "", css: "", js: "", tooBig: true };
  });
  sendSelf();
}
function sendSelf() {
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send("morse:self", { on: selfView.on, css: selfView.styles.overlay, commands: selfView.commands });
  // The items go without their request: the window names one by its id, and the shell runs it.
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("morse:self", { on: selfView.on, css: selfView.styles.window, panels: selfView.panels, items: selfView.items.map(({ id, label, panel }) => ({ id, label, ...(panel ? { panel } : {}) })) });
}
// An item a change to Morse added, from the Morse window: open its page there,
// or open the bar over the app behind the window and ask for its request there.
async function runSelfItem(item) {
  if (item.panel) return openSettings("panel", { id: item.panel });
  if (!item.request) return;
  // macOS: over the app the person was in before the window (showMorse finds
  // it). Elsewhere: over the app in front, the Morse window itself.
  if (MAC) await showMorse(); else await openOverlay();
  if (current?.sessionId && overlay && !overlay.isDestroyed()) overlay.webContents.send("morse:run", { text: item.request });
}
// Is the Morse window the window in front? Then the shortcut opens Morse on Morse itself.
const morseWindowInFront = () => !!(settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible() && settingsWin.isFocused());

// The service needs macOS's Accessibility permission to use the app's buttons
// and menus. Already on (allowed earlier, or in the Morse window): it carries
// on, no card. Otherwise the overlay's card: Open Settings asks macOS (Morse
// shows up in the list, and the list opens), and once the person turns it on
// the request carries on by itself (morse:accessibility). A session out of
// sight says so in a notification, and asks when it is opened again.
async function askAccessibility(sessionId, event) {
  if ((await accessibility.refresh()) === "on") return quiet("session.answer", { sessionId, id: event.id, grant: true });
  const shown = current?.sessionId === sessionId;
  if (shown) {
    axAsk = { sessionId, id: event.id };
    overlay?.webContents.send("session.event", { event });
    sendAccessibility();
  }
  if (!shown || mini) tellAbout(sessionId, event);
}
// The overlay moved off the session whose card waits for the switch: stop waiting.
function stopAsking() {
  if (axAsk) { axAsk = null; accessibility.stop(); }
}

// One call on a connection of its own (the shell's may be closing, or not open yet).
async function requestOnce(method, params) {
  const c = createClient();
  try { return await c.call(method, params); } finally { c.close(); }
}

const call = (m, p) => client.call(m, p).catch((e) => { log(m, e?.message || e); throw e; });
const quiet = (m, p) => call(m, p).catch(() => undefined);

// ---- recordings ---------------------------------------------------------------
// The account's plan, for this shell's own events.
function tellPlan(status) {
  if (status && typeof status === "object" && !status.offline) telemetry.setPlan(status.signedIn ? status.plan || "free" : "signed_out");
}
// A page records only while its window is up and recordings are allowed.
function recordPage(win, on, extra = {}) {
  if (win && !win.isDestroyed()) win.webContents.send("morse:replay", { on: on && !!replay?.allowed, ...extra });
}
function recordWindows() {
  if (overlay && !overlay.isDestroyed()) recordPage(overlay, overlay.isVisible());
  recordPage(settingsWin, true);
}
function startReplay() {
  recordings = recordingStart();
  const sheets = new Map();
  const css = (page) => {
    if (!sheets.has(page)) sheets.set(page, readFileSync(new URL(`./ui/${page}.css`, import.meta.url), "utf8"));
    return sheets.get(page);
  };
  replay = createReplay({ telemetry, config: telemetryConfig(), css, from: () => recordings.from, log,
    onSession: (id) => { telemetry.setSession(id); if (client) quiet("telemetry.session", { id }); } });
}
// Someone who had Morse before recordings existed is told in the Morse window,
// and the 30 days start once they have seen it there (recordings:seen). The
// notification only points to it, once: it may be turned off, or missed.
const tellOfRecordings = () => !!recordings?.tell && telemetry.active && telemetry.enabled;
function pointToRecordings() {
  if (!tellOfRecordings() || !recordings.notify || !Notification.isSupported()) return;
  const n = new Notification({ title: "Morse will record its own windows", body: "In 30 days at the earliest, with the words hidden. Open Morse to read more or turn it off.", silent: true });
  n.on("click", () => openSettings("settings"));
  n.show();
  recordings.notified();
}

// ---- overlay ---------------------------------------------------------------
// Out of the way of what Morse types and clicks in the app under the bar.
const barAside = createBarAside({ bar: () => overlay, frontmost: () => app.frontmost(), setClickThrough, log });
async function stepAside({ id, on, what }) {
  if (!on) return barAside.end(id);
  await barAside.start(id, what);
  await quiet("bar.ready", { id });
}

function ensureOverlay() {
  barAside.release();
  if (overlay && !overlay.isDestroyed()) return overlay;
  overlay = createOverlayWindow({ BrowserWindow });
  overlay.on("blur", () => { /* stays until Esc / the shortcut / Keep: the person may be clicking in the app */ });
  return overlay;
}

async function toggleOverlay() {
  if (overlay && !overlay.isDestroyed()) await overlay.syncState().catch((e) => log("overlay", e?.message || e));
  const visible = !!(current && overlay && !overlay.isDestroyed() && overlay.isVisible());
  const had = barAside.release(); // it had stepped aside: still the bar the person is in
  const focused = visible && (had || overlay.isFocused());
  // Only when it matters: which app the person is in now (the host knows at
  // once; on Linux the service finds it).
  const frontPid = visible && !focused ? ((await app.frontmost())?.pid ?? (await quiet("targets.frontmost"))?.pid) : undefined;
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

// Morse itself was opened (the Dock, Applications, the Start menu; not the
// shortcut over an app). On macOS, the overlay over the app the person was in
// (the host names it, and makes it the active app again: the Dock click made
// Morse the active one), or the list of apps to pick from when there was none.
// Elsewhere, and until the Morse window's welcome is done, the Morse window.
async function showMorse() {
  // Before startup is done, the start itself decides (quietLaunch); macOS sends
  // "activate" on a first launch too, a login one included.
  if (quitting || !started) return;
  if (!MAC || !(await quiet("settings.get"))?.loginSet) return openSettings();
  const behind = await app.frontmost({ besideMorse: true, activate: true });
  if (!behind || (await ownPids()).has(behind.pid)) return openPicker();
  // Once macOS has made it the active app (a moment), so the overlay takes the
  // keys after it, not before.
  for (let i = 0; i < 20 && (await app.frontmost())?.pid !== behind.pid; i++) await sleep(15);
  return openOverlay({ front: behind });
}

async function openPicker() {
  log("overlay", "choose an app");
  readAppsAhead(); // the dropdown opens at once: the list it asks for is on its way
  opening++; // an open still waiting on its session gives it back
  const win = ensureOverlay();
  current = null; mini = null; stopAsking(); // the session shown goes on, out of sight
  await screen.update().catch((e) => log("screen", e?.message || e));
  win.setBounds(overlayBoundsFor({ screen }, null).bounds);
  barAside.interactive(false);
  if (!win.isVisible()) win.showInactive();
  win.focus();
  const settings = (await quiet("settings.get")) || {};
  win.webContents.send("morse:open", { target: {}, capabilities: {}, settings: { ...settings, ...(lastCredits ? { credits: lastCredits } : {}) }, sessionId: null, pick: true });
}

// Morse's own processes (the shell, the host, its pages): never an app of their
// own. Morse itself is one, listed as Morse (the service's self target).
const ownPids = async () => new Set(await app.pids());

// Each open of the overlay, counted: an open that finishes after the overlay
// was closed, or opened again, gives its session back instead of drawing it.
let opening = 0;
// The settings the bar was last drawn with, so the next one can be drawn
// before the service answers. Each app's name and icon as the service last
// named them, by the program the host reports, so the early bar shows the
// same ones (at most 64 apps).
let lastSettings = null;
const seenApps = new Map();
const remember = (path, target) => {
  if (!path || !target?.name) return;
  seenApps.delete(path);
  seenApps.set(path, { name: target.name, ...(target.icon ? { icon: target.icon } : {}) });
  if (seenApps.size > 64) seenApps.delete(seenApps.keys().next().value);
};

// sessionId: show that session (picked from the list of sessions, or a
// notification); else the one on `pid`, or on the app in front (`front`: the
// one the host named already), picked up if it is open already.
async function openOverlay({ pid = null, sessionId = null, front: given = null } = {}) {
  const t0 = performance.now();
  const seq = ++opening;
  const win = ensureOverlay();
  current = null; mini = null; stopAsking(); // the session shown goes on, out of sight
  earlyFront = null;
  // The app in front, from the host, read before the overlay shows (so it's
  // the person's app, not Morse). With it the bar is drawn at once, and the
  // session opens behind it while the person types: the service's own
  // lookup (osascript, PowerShell) took from a quarter of a second to
  // seconds. Linux has no such answer: there the service finds the app, and
  // the bar waits for it, as before.
  // Read before the overlay shows and takes the focus: the Morse window in
  // front means the person wants to change Morse itself.
  const morseInFront = !pid && !sessionId && !given && morseWindowInFront();
  const front = given || (pid || sessionId ? null : await app.frontmost());
  if (seq !== opening) return;
  // The shortcut pressed over Morse: with the Morse window in front, change
  // Morse itself (the service opens Morse's own target for its pid). With none
  // of its windows in front (it was just opened, or the bar was closed a
  // moment ago), there is nothing in front to change, so pick an app; Morse is
  // first on that list.
  if (front && (await ownPids()).has(front.pid) && !morseInFront) return openPicker();
  const seen = (front?.path && seenApps.get(front.path)) || null; // this app, as its last session named it
  // The bar's first ideas, for this app, from what the service has at hand
  // (ideas.peek: a few ms, never the network), asked while the screen is read
  // so they come with the bar and its first frame already types one.
  if (front) {
    earlyFront = { name: seen?.name || front.name || "", path: front.path || "", first: quiet("ideas.peek", { name: seen?.name || front.name || "", path: front.path || "" }), given: false };
  }
  await screen.update().catch((e) => log("screen", e?.message || e));
  if (seq !== opening) return;
  win.setBounds(overlayBoundsFor({ screen }, null).bounds);
  barAside.interactive(false);
  if (!win.isVisible()) win.showInactive();
  const early = !!front;
  if (early) {
    // Not there within a few ms: the bar goes without them, and morse:ideas hands these over.
    const first = earlyFront && ideasReply(await Promise.race([earlyFront.first, new Promise((r) => setTimeout(r, IDEAS_WAIT_MS))]));
    if (seq !== opening) return;
    if (first?.ideas.length) earlyFront.given = true;
    win.focus(); // so the person can type straight away
    win.webContents.send("morse:open", {
      target: { name: seen?.name || front.name || "", ...(seen?.icon ? { icon: seen.icon } : {}) },
      capabilities: {},
      settings: { ...(lastSettings || {}), ...(lastCredits ? { credits: lastCredits } : {}) },
      sessionId: null,
      pending: true,
      ...(first?.ideas.length ? { ideas: first } : {}),
    });
  }
  const tShown = performance.now();
  recordPage(win, true);
  let settings = {};
  try {
    // The settings, the model menu and the session, together; the credits
    // balance follows on its own (morse:credits) so the network never holds
    // up the bar.
    let opened = null;
    const got = await openSession({
      call, quiet, lastCredits, pid: pid ?? front?.pid ?? null, sessionId,
      onCredits: (credits) => {
        lastCredits = credits;
        if (opened && current?.sessionId === opened) win.webContents.send("morse:credits", { credits });
      },
    });
    settings = got.settings;
    const open = got.open;
    // Closed (Esc, the shortcut again) or opened again while the session came:
    // a new one is given back; one that was open already goes on.
    const giveBack = () => { if (!open.resumed) quiet("session.close", { sessionId: open.sessionId }); };
    if (seq !== opening) return giveBack();
    lastSettings = { ...settings };
    delete lastSettings.credits;
    // Over Morse (no answer from the host about the app in front: Linux): the
    // Morse window in front changes Morse itself; otherwise pick an app.
    const overMorse = open.target?.kind === "morse" || (await ownPids()).has(open.target?.pid);
    if (!pid && !sessionId && overMorse && !(open.target?.kind === "morse" && morseInFront)) {
      giveBack();
      return openPicker();
    }
    open.target = { ...open.target, icon: await appIcon(open.target) };
    if (seq !== opening) return giveBack();
    remember(front?.path, open.target);
    current = { sessionId: open.sessionId, target: open.target };
    known.set(open.sessionId, { name: open.target.name || "" });
    win.setBounds(overlayBoundsFor({ screen }, open.target.window?.bounds ? open.target.window : null).bounds);
    const payload = { target: open.target, capabilities: open.capabilities, settings: { ...settings, ...(lastCredits ? { credits: lastCredits } : {}) }, sessionId: open.sessionId, view: open.view || null };
    if (early) win.webContents.send("morse:session", payload);
    else {
      win.focus(); // so the person can type straight away
      win.webContents.send("morse:open", payload);
    }
    opened = open.sessionId;
    win.webContents.send("morse:mods", { mods: open.mods || [] });
    // Drawn again with the Accessibility question still waiting: ask, as the live one did.
    const ax = (open.view?.events || []).findLast((x) => x?.type === "permission" && x.permission?.kind === "accessibility");
    if (ax) askAccessibility(open.sessionId, ax);
    log("shortcut→overlay", `${(tShown - t0).toFixed(1)}ms`, early ? "(bar drawn)" : "", "· session open", `${(performance.now() - t0).toFixed(1)}ms`);
    readAppsAhead(); // the dropdown of apps opens with them
  } catch (e) {
    if (seq !== opening) return;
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

// ---- the app list -------------------------------------------------------------
// The open apps the overlay can switch to (each with a window on screen), with
// their icons; Morse itself first (the service lists it so); its processes
// aren't apps of their own. Reading them takes a fifth of a second or more
// (every process, the windows, each app's bundle, and a new app's icon), so the
// last list is kept (appsReady) and read again ahead of time: as the service
// connects and after each overlay opens. The dropdown shows the kept one at
// once, then the new one. One reading at a time; a second ask joins it.
let appsReady = null; // { apps, at }
let appsReading = null;
const iconOf = (t) => Promise.resolve().then(() => appIcon(t)).catch(() => undefined);
function listApps() {
  appsReading ??= (async () => {
    const own = await ownPids();
    const listed = await quiet("targets.windowed");
    const apps = await Promise.all((listed || [])
      .filter((a) => a.kind === "morse" || !(a.pids?.length ? a.pids : [a.pid]).some((p) => own.has(p)))
      .slice(0, 60)
      .map(async (a) => ({
        pid: a.pid,
        name: String(a.name || "").slice(0, 120),
        ...(a.kind === "morse" && { self: true }),
        icon: await iconOf(a),
      })));
    // The service didn't answer: the last list stays, rather than none.
    if (listed || !appsReady) appsReady = { apps, at: Date.now() };
    return appsReady.apps;
  })().finally(() => { appsReading = null; });
  return appsReading;
}
// Read the list ahead of time, out of the way of what's being done now.
const readAppsAhead = () => { listApps().catch((e) => log("apps", e?.message || e)); };

// End a session: its run stops and a change not kept is taken back (the service).
async function endSession(sessionId) {
  known.delete(sessionId);
  if (axAsk?.sessionId === sessionId) stopAsking();
  await quiet("session.close", { sessionId });
}

// Put the overlay away. The session it showed goes on (see the top of this file).
function hideOverlay() {
  opening++; // an open still waiting on its session gives it back
  current = null; mini = null; stopAsking();
  if (!overlay || overlay.isDestroyed()) return;
  overlay.webContents.send("morse:hide");
  recordPage(overlay, false, { keep: true });
  barAside.release();
  barAside.interactive(false);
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
  barAside.release();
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
    done: event.mod && event.unseen ? [`Added to ${app}`, event.unseen === "closed" ? `${app} is closed. Open Morse to keep it or undo it.` : `Bring ${app}’s window up to try it.`]
      : event.mod ? [`Ready to try in ${app}`, oneLine(event.mod.title) || "Try it, then keep it or undo it."] : [`Morse is done in ${app}`, oneLine(event.summary) || "Nothing to keep."],
    error: [`That didn’t work in ${app}`, oneLine(event.message) || "Open Morse to see why."],
  }[event.type];
  if (!words) return;
  const n = new Notification({ title: words[0], body: words[1], silent: true });
  n.on("click", () => openOverlay({ sessionId }));
  n.show();
}
// A feature's own notification (ctx.notify): its words, named after the
// feature when the title doesn't say. A click opens the Morse window's
// Features page, where the feature is.
function showFeatureNote(note) {
  if (!note || !Notification.isSupported()) return;
  const title = oneLine(note.title, 80);
  if (!title) return;
  const name = oneLine(note.featureName, 60);
  const n = new Notification({ title, body: oneLine([note.body, name && name !== title ? `From ${name}` : ""].filter(Boolean).join(" · "), 300), silent: false });
  n.on("click", () => openSettings("backend"));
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

  // The open apps the overlay can switch to, and the overlay's sessions (see
  // appList). { cached: true }: the last list at once, if there is one (the
  // dropdown shows it as it opens, then asks again). fresh: this list was just read.
  onOverlayHandle("morse:apps", async ({ cached } = {}) => {
    const ready = cached === true ? appsReady : null;
    const [apps, open] = await Promise.all([ready ? ready.apps : listApps(), quiet("session.list")]);
    const sessions = (open || []).filter((x) => x.reusable).slice(0, 20);
    for (const x of sessions) known.set(x.id, { name: x.target?.name || "" });
    return {
      apps,
      sessions: await Promise.all(sessions.map(async (x) => ({
        id: x.id, pid: x.target?.pid, name: String(x.target?.name || "").slice(0, 120), icon: await iconOf(x.target || {}),
        state: x.state, request: String(x.request || "").slice(0, 120), current: x.id === current?.sessionId,
      }))),
      fresh: !ready,
    };
  });
  // Ideas for the empty box: always for the session the bar is showing, never an app the page names.
  // Before the session is open, for the app read in front at the shortcut, from what the service
  // has at hand (ideas.peek), so the first idea types as the bar appears.
  onOverlayHandle("morse:ideas", async () => {
    const id = sid();
    if (id) return ideasReply(await quiet("ideas.get", { sessionId: id }));
    if (!earlyFront) return ideasReply(null);
    // The ones asked for with the bar, if they came too late to go with it; then the next.
    if (!earlyFront.given) { earlyFront.given = true; return ideasReply(await earlyFront.first); }
    return ideasReply(await quiet("ideas.peek", { name: earlyFront.name, path: earlyFront.path }));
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
    // Not now on the Accessibility card: stop waiting for the switch.
    if (axAsk && id === axAsk.id) { axAsk = null; accessibility.stop(); }
    // A feature's secrets, typed in its permission prompt: names and values, bounded. They go to the service only.
    const typed = secrets && typeof secrets === "object" && !Array.isArray(secrets)
      ? Object.fromEntries(Object.entries(secrets).slice(0, 32).filter(([k, v]) => str(k, 128) && str(v, 8192)))
      : null;
    quiet("session.answer", { sessionId: sid(), ...(str(id, 200) && { id }), ...(typeof grant === "boolean" && { grant }), ...(answer != null && { answer: String(answer).slice(0, 2000) }), ...(typed && grant === true && { secrets: typed }) });
  });
  // Open Settings on the Accessibility card: once it's on, the request carries on.
  onOverlay("morse:accessibility", async () => {
    const ask = axAsk;
    if (!ask || ask.sessionId !== sid()) return;
    const first = accessibility.state !== "waiting"; // Open Settings again joins the same wait
    const on = await accessibility.allow();
    if (first) telemetry.capture("accessibility_asked", { from: "overlay", ok: on });
    if (!on || axAsk !== ask || current?.sessionId !== ask.sessionId) return;
    axAsk = null;
    quiet("session.answer", { sessionId: ask.sessionId, id: ask.id, grant: true });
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
    sendFeatures();
  });
  onOverlay("morse:undo", () => { if (sid()) quiet("session.undo", { sessionId: sid() }); });
  // "Show me": take the person to the change (the preview, or a kept one by
  // id). The overlay goes small into the corner, out of the way; the app comes
  // to the front (macOS); the service finds the change (another tab, the page
  // and menu it is in: src/service/find.js) and rings it. Nothing found on
  // screen: the overlay comes back and says where it is, in words.
  onOverlay("morse:show", async (p) => {
    const shown = current;
    if (!shown) return;
    const modId = typeof p?.modId === "string" && p.modId.length <= 64 ? p.modId : null;
    minimize();
    if (Number.isInteger(shown.target?.pid) && !(await ownPids()).has(shown.target.pid)) await app.activateApp(shown.target.pid);
    const r = await quiet("session.show", { sessionId: shown.sessionId, ...(modId && { modId }) });
    log("show", r?.shown || "nothing on screen", r?.error || "");
    if (current !== shown || !overlay || overlay.isDestroyed()) return; // the overlay moved on meanwhile
    if (!r?.shown) await expand();
    overlay.webContents.send("morse:shown", { found: !!r?.shown, modId, say: typeof r?.say === "string" ? r.say : null });
  });
  onOverlay("morse:close", () => hideOverlay());
  onOverlay("morse:settings", ({ page }) => openSettings(page === "account" ? "account" : "settings"));
  onOverlay("morse:interactive", ({ on }) => barAside.interactive(on));
  onOverlay("morse:ready", () => sendSelf());
  // What happened on the bar or the Morse window, for a recording. True back: it needs a full picture first.
  onUi("morse:replay", (e, { events } = {}) => {
    const win = fromOverlay(e) ? overlay : settingsWin;
    if (replay?.push(win === overlay ? "overlay" : "settings", events)) recordPage(win, win !== overlay || overlay.isVisible(), { full: true });
  });
  onSettings("recordings:seen", () => {
    if (!tellOfRecordings() || !settingsWin.isVisible()) return;
    log("recordings", "told: from", new Date(recordings.told()).toISOString());
  });
  onSettings("morse:page", (_e, { page }) => { if (str(page, 20)) telemetry.capture("window_opened", { page }); });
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
    sendFeatures();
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
  onSettings("settings:ready", (e) => {
    recordPage(settingsWin, true);
    refreshSettings(); sendAccount(); sendUpdate(); sendSelf(); accessibility.refresh().then(sendAccessibility);
    if (settingsPending) { e.sender.send("settings:page", settingsPending); settingsPending = null; }
  });
  // A page a change to Morse added to the Morse window calls its own change's
  // Backend features (the service checks which; src/adapters/self callPanel).
  onSettingsHandle("self:bridge", (_e, p = {}) => {
    const panel = str(p?.panel, 200);
    if (!panel) throw new Error("Which page?");
    const req = p?.req && typeof p.req === "object" && !Array.isArray(p.req) ? p.req : {};
    return call("self.bridge", { panel, req });
  });
  // The Morse window's "Let Morse use your apps": Allow.
  onSettings("perms:allow", async () => {
    const first = accessibility.state !== "waiting";
    const on = await accessibility.allow();
    if (first) telemetry.capture("accessibility_asked", { from: "window", ok: on });
  });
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
  // The Morse window's Features page: the server, your features in each app
  // (on, off, removed), what changes to Morse added, and server features no
  // feature in an app uses any more.
  const FEATURE_ACTIONS = new Set(["status", "backend.start", "backend.stop", "feature.remove", "mod.toggle", "mod.remove", "self.run"]);
  onSettings("features:action", async (e, { action, id } = {}) => {
    if (!FEATURE_ACTIONS.has(action)) log("features:action", "unsupported", typeof action === "string" ? action.slice(0, 40) : typeof action);
    try {
      if (action === "backend.start") {
        // Start means run it: a server turned off in settings.json (backendMode: off) goes back to automatic.
        if ((await quiet("settings.get"))?.backendMode === "off") await call("settings.set", { backendMode: "auto" });
        await call("backend.start");
      }
      else if (action === "backend.stop") await call("backend.stop");
      else if (action === "feature.remove" && str(id, 200)) await call("backend.removeFeature", { id });
      else if (action === "mod.toggle" && str(id, 200)) {
        const m = (await quiet("mods.list") || []).find((x) => x.id === id);
        if (m) await call("mods.toggle", { id, active: m.active === false });
      }
      else if (action === "mod.remove" && str(id, 200)) await call("mods.remove", { id });
      else if (action === "self.run" && str(id, 200)) {
        const item = selfView.items.find((t) => t.id === id);
        if (item) runSelfItem(item).catch((err) => log("item", err?.message || err));
      }
    } catch (err) { log("features:action", action, err?.message || err); }
    e.sender.send("morse:state", await backendView());
    if (current) sendMods();
  });
}

async function backendView() {
  const [status, list] = await Promise.all([quiet("backend.status"), quiet("mods.list")]);
  const running = !!status?.running;
  const features = running ? (await quiet("backend.features") || []) : [];
  // Each feature with the app it is in (feature-apps.js), and the icons found
  // so far; the rest are looked for after, and the page is sent again with them.
  const mods = (Array.isArray(list) ? list : []).map((m) => { const a = appOf(m); return { ...m, appKey: a.key, appName: a.name }; });
  const apps = groupApps(mods.map(appOf));
  featureIcons.resolve(apps).then((found) => { if (found) sendFeatures(); }, (e) => log("icons", e?.message || e));
  return { backend: { running, mode: status?.mode || undefined }, features, mods, icons: featureIcons.known(apps) };
}
// One app per group, the one that says the most about where its icon is (a bundle id first).
function groupApps(apps) {
  const best = new Map();
  for (const a of apps) { const had = best.get(a.key); if (!had || (!had.bundleId && a.bundleId)) best.set(a.key, a); }
  return [...best.values()];
}
const featureIcons = createFeatureIcons({ appIcon: (t) => appIcon(t) });
// The Features page again, when it is open: a feature was kept, turned on or
// off, or removed. One at a time; changes meanwhile send it once more.
const sendFeatures = coalesce(async () => {
  if (!settingsWin || settingsWin.isDestroyed() || !client?.connected()) return;
  const view = await backendView();
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("morse:state", view);
});

// ---- shortcut and login item -------------------------------------------------
async function syncHotkey() {
  try {
    const next = (await call("settings.get")).effectiveHotkey;
    if (next === hotkey) return;
    if (hotkey) globalShortcut.unregister(acceleratorFor(hotkey, process.platform));
    hotkey = next;
    hotkeyOk = await globalShortcut.register(acceleratorFor(hotkey, process.platform), () => toggleOverlay());
    log("shortcut", hotkey, hotkeyOk ? "registered" : "taken by another app");
    refreshSettings();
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

// The menu bar icon's menu: a right-click on macOS and Windows, any click on
// Linux (AppIndicator reports no clicks, so there it also opens Morse).
// Settings… opens the Settings page, which changes to Morse never restyle, so
// their switch is always reachable from here.
function trayMenu() {
  return Menu.buildFromTemplate([
    ...(process.platform === "linux" ? [{ label: "Open Morse", click: () => openFromMenuBar().catch((e) => log("open", e?.message || e)) }, { type: "separator" }] : []),
    { label: "Settings…", click: () => openSettings("settings") },
    { label: "Quit Morse", accelerator: MAC ? "Cmd+Q" : undefined, click: quit },
  ]);
}
// A click on the menu bar icon: what the shortcut does, over the app in front
// (a click there doesn't make Morse the active app). Until the welcome is done,
// and while the service isn't there yet, the Morse window.
async function openFromMenuBar() {
  if (quitting) return;
  if (!started || !client?.connected() || !(await quiet("settings.get"))?.loginSet) return openSettings();
  return toggleOverlay();
}

// ---- the Morse window --------------------------------------------------------
// page: "settings", "account", or "panel" with { id } (a page a change to Morse added).
// focus false: shown behind the app in front (put back after an update).
// The Morse window is an ordinary window: it opens at this size, the person
// can make it bigger or (down to the minimum) smaller and move it, and it opens
// where they left it next time (morse-window.json beside the shell's other files).
const SETTINGS_SIZE = { width: 960, height: 700 };
const settingsBoundsFile = () => path.join(app.getPath("userData"), "morse-window.json");
function savedSettingsBounds() {
  try { return savedWindowBounds(readFileSync(settingsBoundsFile(), "utf8"), screen.getAllDisplays()); } catch { return null; }
}
function saveSettingsBounds(win) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  if (![b.x, b.y, b.width, b.height].every(Number.isFinite)) return;
  try {
    mkdirSync(path.dirname(settingsBoundsFile()), { recursive: true, mode: 0o700 });
    writeFileSync(settingsBoundsFile(), JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height }), { mode: 0o600 });
  } catch (e) { log("window", e?.message || e); }
}
// While the bar is on screen, where the Morse window goes so the bar doesn't
// cover it (shell.js boundsAboveBar); null when the bar is away.
const barUp = () => !!(overlay && !overlay.isDestroyed() && overlay.isVisible());
function settingsBoundsBesideBar(current) {
  if (!barUp()) return null;
  const bar = overlay.getBounds();
  // current: where the window is (or will be). Already clear of the bar: leave it where the person put it.
  const placed = current && Number.isFinite(current.x) && Number.isFinite(current.y);
  if (placed && !overlaps(current, bar)) return null;
  const size = current && Number.isFinite(current.width) && Number.isFinite(current.height) ? { width: current.width, height: current.height } : SETTINGS_SIZE;
  return boundsAboveBar(size, bar, screen.getDisplayNearestPoint({ x: bar.x + bar.width / 2, y: bar.y })?.workArea);
}
function openSettings(page, extra = {}, { focus = true } = {}) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (page) settingsWin.webContents.send("settings:page", { page, ...extra });
    const win = settingsWin;
    const show = () => {
      if (win.isDestroyed()) return;
      if (!focus) { if (!win.isVisible()) win.showInactive(); return; }
      win.show(); win.focus();
    };
    if (!barUp()) return show();
    // Where it is now (the person may have moved it), from the host; then out from behind the bar.
    return win.getBoundsFresh().catch(() => win.getBounds()).then((now) => {
      const place = settingsBoundsBesideBar(now);
      if (place && !win.isDestroyed()) win.setBounds(place);
      show();
    });
  }
  settingsPending = page === "panel" ? { page, ...extra } : null;
  // Where the person left it, else the default size (centred by the host); out from behind the bar when it's up.
  const saved = savedSettingsBounds();
  const place = settingsBoundsBesideBar(saved);
  settingsWin = new BrowserWindow({ ...SETTINGS_SIZE, ...saved, ...place, minWidth: MIN_WINDOW_WIDTH, minHeight: MIN_WINDOW_HEIGHT, reportBounds: true, title: "Morse", show: false, backgroundColor: "#0b0b0c" });
  const made = settingsWin;
  made.on("moved", () => saveSettingsBounds(made));
  settingsWin.loadURL(page === "settings" || page === "account" ? `${SETTINGS_URL}?page=${page}` : SETTINGS_URL);
  settingsWin.once("ready-to-show", () => { if (focus) settingsWin.show(); else settingsWin.showInactive(); });
  settingsWin.on("focus", () => { sendAccount(); accessibility.refresh().then(sendAccessibility); }); // back from paying in the browser, or from System Settings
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
// Where the Accessibility permission is: the Morse window's row (macOS only;
// null hides it) and the overlay's card.
function sendAccessibility() {
  const state = accessibility.state;
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send("perms:state", { accessibility: MAC ? state : null });
  if (axAsk && overlay && !overlay.isDestroyed()) overlay.webContents.send("morse:accessibility", { state });
}
// Stripe's pages open in the person's browser, and only https ones.
function openHttps(url) {
  try { if (new URL(url).protocol === "https:") { shell.openExternal(url).catch((e) => log("open", e?.message || e)); return true; } } catch {}
  return false;
}
async function refreshSettings(next) {
  if (!settingsWin || settingsWin.isDestroyed()) return;
  // hotkeyTaken: another app holds the shortcut (the Settings page says so).
  settingsWin.webContents.send("settings:state", { ...(next || await quiet("settings.get") || {}), hotkeyTaken: !hotkeyOk, ...(tellOfRecordings() && { recordingsFrom: new Date(Date.now() + NOTICE_MS).toISOString() }) });
}

// ---- updates -----------------------------------------------------------------
// The host's updater (docs/dev/native-host.md, Updates) against the feed this
// package was built with: Morse's GitHub releases. MORSE_UPDATE_URL at run
// time points it somewhere else, for trying a feed (the host still checks the
// signature). Only a development build of the host passes it to the shell
// (app/host/src/shell.rs shell_env) or uses it (updates.rs). Off in
// development and in a Linux package other than the AppImage.
async function startUpdater({ failedVersion = null } = {}) {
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
    // Once downloaded, Morse restarts into the update by itself when it's free,
    // unless restarting into that version already failed (the host then started this shell again).
    autoRestart: true,
    autoSkip: (v) => v === failedVersion,
    ...(Number(process.env.MORSE_UPDATE_FIRST_CHECK_MS) > 0 && { firstCheckMs: Number(process.env.MORSE_UPDATE_FIRST_CHECK_MS) }),
    // Working: the overlay is open, or a session (shown or put away) is running, waiting on a
    // question or permission, or has a change to keep (the service's status.working). An idle
    // put-away session has nothing to lose, so it doesn't hold an update back. The Morse window
    // doesn't hold it back either: it comes back in front on the new version (inFront).
    isBusy: async () => !!current || ((await quiet("status"))?.working || 0) > 0,
    inFront: morseWindowInFront,
    prepareInstall,
    abortInstall: () => { quitting = false; quitStarted = false; quitDone = false; try { rmSync(restartNoteFile(), { force: true }); } catch {} reconnect(); },
    onChange: () => sendUpdate(),
    onReady: ({ next }) => {
      if (!Notification.isSupported()) return;
      // Shown when Morse can't restart into it by itself: a click restarts now.
      const n = new Notification({ title: `Morse ${next} is ready`, body: "Click to restart into it now. Otherwise it installs when you quit Morse.", silent: true });
      n.on("click", () => { updater?.restart().catch?.((e) => log("update", e?.message || e)); });
      n.show();
    },
  });
  updater.start();
}

// Before an update installs: stop the service (it refuses while a request is
// running), and for a restart, close the shell's own pieces first.
async function prepareInstall({ restart, auto = false }) {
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
    // And puts the Morse window back if it was open, and says it updated.
    const open = settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible();
    const reopen = open ? (settingsWin.isFocused() ? "front" : "behind") : null;
    try { writeFileSync(restartNoteFile(), restartNote({ from: app.getVersion(), to: updater?.view().next || "", reopen })); } catch {}
    log("update", auto ? "restarting by itself" : "restarting", reopen ? `(the Morse window comes back ${reopen === "front" ? "in front" : "behind"})` : "");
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

// ---- lifecycle -------------------------------------------------------------
// A step of quitting that waits on the service gets a deadline: a service
// that went away (or stopped answering) mustn't keep Morse from quitting.
// The deadline is cleared once the step is done, so it doesn't hold the
// process open after it (the in-process shell in tests/app/main.test.js).
const bounded = (p, ms) => {
  let timer;
  const deadline = new Promise((r) => { timer = setTimeout(r, ms); });
  return Promise.race([Promise.resolve(p).catch(() => {}), deadline]).finally(() => clearTimeout(timer));
};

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
  stopAsking();
  await bounded(endAll(), 3000);
  updater?.stop();
  // An update that is ready installs as Morse quits, if the service can stop.
  try { await updater?.beforeQuit(); } catch (e) { log("update", e?.message || e); }
  parts?.destroy();
  try { if (ownService) await bounded(ownService.stop(), 5000); } catch {}
  client?.close();
  await bounded(replay?.flush(), 2000);
  await telemetry.shutdown(2000).catch(() => {});
  quitDone = true;
  app.quit();
}

app.whenReady().then(async () => {
  // The switch is read from the settings file, so a report never goes out
  // before Morse knows whether the person shares them.
  const prefs = await createSettings().load().catch(() => ({}));
  telemetry = createTelemetry({ source: "shell", enabled: prefs.telemetry !== false, log });
  // Before the first report makes Morse's folder: is this a new install?
  startReplay();
  telemetry.capture("app_opened", { at_login: app.argv?.includes?.("--login") === true || (MAC && app.getLoginItemSettings().wasOpenedAtLogin === true) });
  wireIpc();
  parts = createPartsLayer({ BrowserWindow, screen, url: PARTS_URL, log, cursor: () => screen.cursor(),
    onClick: ({ id, key }) => client.call("ui.click", { id, key }),
    onAdjust: (change) => client.call("ui.adjust", change),
    onBridge: ({ id, req }) => client.call("ui.bridge", { id, req }) });
  ensureOverlay(); // pre-created hidden, so the overlay paints fast on the shortcut
  tray = new Tray(markImage(MAC ? 16 : 22));
  tray.setToolTip("Morse");
  tray.setContextMenu(trayMenu());
  tray.on("click", () => openFromMenuBar().catch((e) => log("open", e?.message || e)));
  try { await connectService(); } catch (e) { log("service", e?.message || e); reconnect(); }
  await syncHotkey();
  // Back from restarting into an update (or from one that failed to install)?
  let note = null;
  try { note = readRestartNote(readFileSync(restartNoteFile(), "utf8"), { version: app.getVersion() }); rmSync(restartNoteFile(), { force: true }); } catch {}
  if (note) log("update", note.updated ? `updated to ${app.getVersion()}` : `restarting into ${note.failedVersion} failed`);
  await startUpdater({ failedVersion: note?.failedVersion });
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
  if (!stayHidden) await showMorse().catch((e) => log("open", e?.message || e));
  else if (note?.reopen) openSettings(undefined, {}, { focus: note.reopen === "front" });
  if (note?.updated) telemetry.capture("app_updated");
  pointToRecordings();
  if (note?.updated && Notification.isSupported()) {
    const n = new Notification({ title: `Morse updated to ${app.getVersion()}`, body: "Morse restarted to finish the update.", silent: true });
    n.on("click", () => openSettings("settings"));
    n.show();
  }
});

// Every way out (the tray's Quit, the OS logging out) goes through quit(), so
// an update installs the same way whichever it is.
app.on("before-quit", (e) => {
  if (quitDone) return;
  e.preventDefault();
  quit();
});
