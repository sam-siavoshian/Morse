// The desktop shell's main-process side: where the overlay goes, the shortcut,
// and the bridge between Morse's pages and the shell.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { overlayBoundsFor, acceleratorFor, draggedBounds, miniBounds, MINI_SIZE, shortcutAction, openSession, coalesce, quietLaunch, RESTART_MARK_MS, JUST_BOOTED_S, restartNote, readRestartNote, RESTART_NOTE_MS, boundsAboveBar, overlaps, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, savedWindowBounds } from "../../app/shell.js";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");

const display = (id, x, scaleFactor = 1) => ({ id, scaleFactor, bounds: { x, y: 0, width: 1920, height: 1080 }, workArea: { x, y: 25, width: 1920, height: 1055 } });
function fakeScreen({ displays = [display(1, 0)], cursor = { x: 10, y: 10 } } = {}) {
  return {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getCursorScreenPoint: () => cursor,
    getDisplayNearestPoint: (p) => displays.find((d) => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width) || displays[0],
    getDisplayMatching: (r) => displays.find((d) => r.x >= d.bounds.x && r.x < d.bounds.x + d.bounds.width) || displays[0],
    screenToDipRect: (_w, r) => ({ x: r.x / 2, y: r.y / 2, width: r.width / 2, height: r.height / 2 }),
  };
}

test("the overlay sits at the bottom centre of the target app's window, no bigger than it needs", () => {
  const b = { x: 100, y: 80, width: 1200, height: 800 };
  const r = overlayBoundsFor({ screen: fakeScreen() }, { bounds: b }, { platform: "darwin" });
  assert.deepEqual(r.anchor, b);
  assert.deepEqual(r.bounds, { x: 320, y: 216, width: 760, height: 640 });
  // A small window: the box shrinks to fit inside it.
  const small = overlayBoundsFor({ screen: fakeScreen() }, { bounds: { x: 0, y: 30, width: 500, height: 400 } }, { platform: "darwin" });
  assert.deepEqual(small.bounds, { x: 24, y: 86, width: 452, height: 320 });
  // A window hanging off the screen: the box stays on the work area.
  const off = overlayBoundsFor({ screen: fakeScreen() }, { bounds: { x: 1700, y: 600, width: 900, height: 900 } }, { platform: "darwin" });
  assert.ok(off.bounds.x + off.bounds.width <= 1920 && off.bounds.y + off.bounds.height <= 1080, JSON.stringify(off.bounds));
});

test("without bounds, the overlay goes on the display the pointer is on, not the primary", () => {
  const screen = fakeScreen({ displays: [display(1, 0), display(2, 1920)], cursor: { x: 2500, y: 300 } });
  const r = overlayBoundsFor({ screen }, null);
  assert.equal(r.display.id, 2);
  assert.deepEqual(r.anchor, { x: 1920, y: 25, width: 1920, height: 1055 });
  assert.equal(r.bounds.x, 1920 + (1920 - 760) / 2);
});

test("physical-pixel window bounds become DIPs: X11 by the display's scale, Windows by screenToDipRect", () => {
  const screen = fakeScreen({ displays: [display(1, 0, 2)] });
  const px = { x: 200, y: 100, width: 2400, height: 1600 };
  assert.deepEqual(overlayBoundsFor({ screen }, { bounds: px }, { platform: "linux" }).anchor, { x: 100, y: 50, width: 1200, height: 800 });
  assert.deepEqual(overlayBoundsFor({ screen }, { bounds: px }, { platform: "win32" }).anchor, { x: 100, y: 50, width: 1200, height: 800 });
});

test("settings hotkeys become Electron accelerators", () => {
  assert.equal(acceleratorFor("Ctrl+Shift+Space", "linux"), "Control+Shift+Space");
  assert.equal(acceleratorFor("Alt+Space", "darwin"), "Alt+Space");
  assert.equal(acceleratorFor("Meta+KeyK", "darwin"), "Command+K");
  assert.equal(acceleratorFor("Meta+Digit5", "win32"), "Super+5");
});

// The page bridge's three lists (app/host/inject.js; what it exposes is tested in inject.test.js).
async function bridgeLists() {
  const src = await fs.readFile(path.join(APP, "host", "inject.js"), "utf8");
  return Object.fromEntries([...src.matchAll(/const (FROM_MAIN|TO_MAIN|INVOKE) = new Set\(\[([\s\S]*?)\]\)/g)].map(([, k, v]) => [k, new Set([...v.matchAll(/"([^"]+)"/g)].map((m) => m[1]))]));
}

test("main.js only listens on channels the bridge lets pages send, and only sends ones pages may receive", async () => {
  const sets = await bridgeLists();
  const main = await fs.readFile(path.join(APP, "main.js"), "utf8");
  const parts = await fs.readFile(path.join(APP, "parts.js"), "utf8");
  const listened = [...main.matchAll(/(?:onOverlay|onOverlayHandle|onSettings|onSettingsHandle|onUi|onUiHandle|ipcMain\.on|ipcMain\.handle)\("([^"]+)"/g)].map((m) => m[1]);
  const sentOut = [...(main + parts).matchAll(/(?:webContents|sender)\.send\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(sentOut.includes("morse:parts") && sentOut.includes("parts:result"), "the parts windows get their parts and click results");
  assert.ok(listened.length >= 10 && sentOut.length >= 5);
  for (const c of listened) assert.ok(sets.TO_MAIN.has(c), `main listens on ${c}, which no page can send`);
  for (const c of sentOut) assert.ok(sets.FROM_MAIN.has(c), `main sends ${c}, which no page can receive`);
  // Every channel a page may send has a listener; every invoke channel a handler.
  for (const c of sets.TO_MAIN) assert.ok(listened.includes(c), `nothing in main handles ${c}`);
  const handled = [...main.matchAll(/(?:onOverlayHandle|onSettingsHandle|onUiHandle|ipcMain\.handle)\("([^"]+)"/g)].map((m) => m[1]);
  for (const c of sets.INVOKE) assert.ok(handled.includes(c), `nothing in main answers ${c}`);
});

test("windows Morse opens load only Morse's own pages, with nothing of Electron's left to turn Node on", async () => {
  const shell = await fs.readFile(path.join(APP, "shell.js"), "utf8");
  const main = await fs.readFile(path.join(APP, "main.js"), "utf8");
  const parts = await fs.readFile(path.join(APP, "parts.js"), "utf8");
  for (const src of [shell, main, parts]) {
    assert.doesNotMatch(src, /webPreferences|nodeIntegration|preload/);
    // Every page loaded is one of shell.js's names (host/electron.js refuses anything else).
    for (const m of src.matchAll(/\.loadURL\(([^)]*)\)/g)) assert.match(m[1], /^(OVERLAY_URL|url|page === .*SETTINGS_URL)/, m[0]);
  }
});

test("every IPC listener in main.js checks which of Morse's windows sent it", async () => {
  const main = await fs.readFile(path.join(APP, "main.js"), "utf8");
  // Raw ipcMain listeners are allowed only for the parts windows, each checking its sender.
  for (const m of main.matchAll(/ipcMain\.(?:on|handle)\("([^"]+)",\s*([^\n]*)/g)) {
    if (/=> \{ if \((fromOverlay|fromSettings)\(e\)/.test(m[2]) || /if \(!fromSettings\(e\)(?: && !fromOverlay\(e\))?\)/.test(m[2])) continue; // the helpers themselves
    assert.match(m[1], /^parts:/, `${m[1]} is wired straight to ipcMain; use onOverlay or onSettings so other windows can't send it`);
    if (m[1] !== "parts:ready") assert.match(m[2], /isPartsWindow\(e\.sender\)/, m[1]);
  }
  assert.match(main, /const fromSettings = \(e\) => settingsWin && !settingsWin\.isDestroyed\(\) && e\.sender === settingsWin\.webContents/);
  for (const c of ["settings:set", "settings:ready", "features:action"]) assert.match(main, new RegExp(`onSettings(Handle)?\\("${c}"`), c);
  assert.match(main, /onUi\("settings:set"/, "the overlay's model menu may set settings; the parts windows may not");
  assert.match(main, /const onUi = \(channel, fn\) => ipcMain\.on\(channel, \(e, p\) => \{ if \(fromSettings\(e\) \|\| fromOverlay\(e\)\)/);
});

test("the Morse window beside the bar: above it, centred on it, on the work area; shorter when there isn't room, never behind it", () => {
  const work = { x: 0, y: 25, width: 1512, height: 957 };
  const size = { width: 720, height: 600 };
  // The bar at the bottom of the screen: the window just above it, 12 points clear.
  const bar = { x: 376, y: 700, width: 760, height: 260 };
  const w = boundsAboveBar(size, bar, work);
  assert.deepEqual(w, { x: 396, y: 88, width: 720, height: 600 });
  assert.equal(overlaps(w, bar), false);
  assert.equal(w.y + w.height, bar.y - 12);
  // A taller bar: the window gets shorter to stay clear of it.
  const tall = { ...bar, y: 540, height: 420 };
  const short = boundsAboveBar(size, tall, work);
  assert.equal(short.y, 25);
  assert.equal(short.height, 540 - 12 - 25);
  assert.equal(overlaps(short, tall), false);
  // No room even for MIN_WINDOW_HEIGHT: at the top, at that height (the bar wins; nothing better).
  const high = boundsAboveBar(size, { ...bar, y: 200, height: 760 }, work);
  assert.deepEqual([high.y, high.height], [25, MIN_WINDOW_HEIGHT]);
  // The bar near an edge: the window stays on the work area.
  assert.equal(boundsAboveBar(size, { ...bar, x: 0, width: 300 }, work).x, 0);
  assert.equal(boundsAboveBar(size, { ...bar, x: 1400, width: 112 }, work).x, 1512 - 720);
  // A second display to the left (negative x) works the same.
  assert.equal(boundsAboveBar(size, { x: -1200, y: 700, width: 760, height: 200 }, { x: -1440, y: 0, width: 1440, height: 900 }).x, -1180);
  // Bad input: nothing to place.
  for (const bad of [[null, bar, work], [size, null, work], [size, bar, null], [{ width: NaN, height: 1 }, bar, work], [size, { ...bar, y: "9" }, work]]) assert.equal(boundsAboveBar(...bad), null);
  assert.equal(overlaps({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 5, height: 5 }), false, "touching edges don't overlap");
  assert.equal(overlaps(null, bar), false);
});

test("the Morse window opens where the person left it: only a sane size, with its title bar on a display now", () => {
  const displays = [{ workArea: { x: 0, y: 25, width: 1512, height: 957 } }, { workArea: { x: 1512, y: 0, width: 2560, height: 1415 } }];
  const at = (b) => savedWindowBounds(JSON.stringify(b), displays);
  assert.deepEqual(at({ x: 100, y: 60, width: 1100, height: 800 }), { x: 100, y: 60, width: 1100, height: 800 });
  assert.deepEqual(at({ x: 2000.4, y: 200.6, width: 960, height: 700 }), { x: 2000, y: 201, width: 960, height: 700 }, "on the second display, whole points");
  assert.equal(at({ x: 5000, y: 60, width: 960, height: 700 }), null, "on a display that was unplugged");
  assert.equal(at({ x: 100, y: -500, width: 960, height: 700 }), null, "title bar above the screen");
  assert.notEqual(at({ x: -800, y: 60, width: 960, height: 700 }), null, "mostly off the left edge, but its title bar still shows");
  assert.equal(at({ x: 100, y: 60, width: MIN_WINDOW_WIDTH - 1, height: 700 }), null, "smaller than the window can be");
  assert.equal(at({ x: 100, y: 60, width: 960, height: MIN_WINDOW_HEIGHT - 1 }), null);
  assert.equal(at({ x: 100, y: 60, width: 99999, height: 700 }), null);
  for (const bad of ["", "nope", "null", "[]", '{"x":"1","y":2,"width":960,"height":700}', '{"x":1,"y":2,"width":960}']) assert.equal(savedWindowBounds(bad, displays), null, bad);
  assert.equal(savedWindowBounds(JSON.stringify({ x: 100, y: 60, width: 960, height: 700 }), null), null, "no displays known");
});

test("dragging the overlay by its header: it follows the pointer and stays on the screen", () => {
  const start = { x: 400, y: 600, width: 760, height: 300 };
  const work = { x: 0, y: 25, width: 1512, height: 957 };
  assert.deepEqual(draggedBounds(start, { x: 500, y: 620 }, { x: 560, y: 520 }, work), { x: 460, y: 500, width: 760, height: 300 });
  assert.deepEqual(draggedBounds(start, { x: 500, y: 620 }, { x: -900, y: -900 }, work), { x: 0, y: 25, width: 760, height: 300 }, "never off the top left");
  assert.deepEqual(draggedBounds(start, { x: 500, y: 620 }, { x: 5000, y: 5000 }, work), { x: 752, y: 682, width: 760, height: 300 }, "never off the bottom right");
  assert.deepEqual(draggedBounds(start, { x: 0, y: 0 }, { x: 10.6, y: 0.4 }, null), { x: 411, y: 600, width: 760, height: 300 }, "whole points; no work area, no clamp");
  for (const bad of [[null, { x: 0, y: 0 }, { x: 1, y: 1 }], [start, { x: NaN, y: 0 }, { x: 1, y: 1 }], [start, { x: 0, y: 0 }, { x: "9", y: 1 }]]) assert.equal(draggedBounds(...bad, work), null);
});

test("the overlay's drag channel: the page says only start, move and end; the shell reads the cursor", async () => {
  const main = await fs.readFile(new URL("../../app/main.js", import.meta.url), "utf8");
  const handler = main.slice(main.indexOf('onOverlay("morse:drag"'), main.indexOf('onOverlay("morse:mod"'));
  assert.match(handler, /from: await screen\.cursor\(\)/, "the press: where the OS pointer is");
  assert.match(handler, /const to = await screen\.cursor\(\)/, "each move: where the OS pointer is now");
  assert.doesNotMatch(handler, /\b(x|y|dx|dy)\b\s*}\s*=/, "no position taken from the page");
  assert.match(handler, /draggedBounds\(/);
  assert.ok((await bridgeLists()).TO_MAIN.has("morse:drag"));
});

test("the shortcut works over every app: open, close, bring back, or open over the app now in front", () => {
  const ghostty = { pid: 100 };
  assert.equal(shortcutAction({ visible: false, focused: false, session: null }), "open", "closed: open over the app in front");
  assert.equal(shortcutAction({ visible: true, focused: false, session: null }), "open");
  assert.equal(shortcutAction({ visible: true, focused: true, session: ghostty }), "hide", "in the overlay: close it");
  assert.equal(shortcutAction({ visible: true, focused: false, session: ghostty, frontPid: 100 }), "focus", "back in the same app: the overlay comes back as it was");
  // Seen for real: open over Ghostty, click into Brave, press the shortcut: it used to only close the overlay.
  assert.equal(shortcutAction({ visible: true, focused: false, session: ghostty, frontPid: 200 }), "open", "another app: a fresh overlay over it");
  // Switching apps never throws work away now: the session shown goes on out of sight, so the shortcut follows the person.
  assert.equal(shortcutAction({ visible: true, focused: false, session: { pid: 100 }, frontPid: 200 }), "open", "building over Ghostty, the shortcut in Brave: Brave's own");
  assert.equal(shortcutAction({ visible: true, focused: false, session: ghostty, frontPid: undefined }), "open", "front app unknown: open, as before");
});

// The shortcut's open used to wait for the credits balance, which comes from
// the account server over the network, before it even asked for the session:
// every press was as slow as the network (~180 ms with 150 ms of latency).

test("openSession: the bar doesn't wait for the credits balance; it shows the last one, then the fresh one", async () => {
  const later = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
  const asked = [];
  const call = async (m) => { asked.push(m); return m === "settings.get" ? later(20, { hotkey: "x" }) : later(30, { sessionId: "s1", target: { name: "App" } }); };
  let fresh = null;
  const quiet = (m) => { asked.push(m); return m === "credits.get" ? later(400, { balance: 7 }) : m === "models.list" ? later(10, [{ id: "m" }]) : Promise.resolve(null); };
  const t = Date.now();
  const got = await openSession({ call, quiet, lastCredits: { balance: 9 }, onCredits: (c) => { fresh = c; } });
  assert.ok(Date.now() - t < 200, `opened in ${Date.now() - t} ms, not after the 400 ms credits call`);
  assert.deepEqual(got.settings, { hotkey: "x", catalog: [{ id: "m" }], credits: { balance: 9 } }, "the last balance known, at once");
  assert.equal(got.open.sessionId, "s1");
  assert.deepEqual(asked.slice().sort(), ["credits.get", "models.list", "session.open", "settings.get"], "asked together");
  assert.equal(fresh, null);
  await later(450);
  assert.deepEqual(fresh, { balance: 7 }, "then the fresh balance");

  // No balance known yet: none shown until it arrives.
  assert.equal((await openSession({ call, quiet })).settings.credits, undefined);
});

test("openSession: a failure says why, keeps the settings, and closes a session that opened anyway", async () => {
  const closed = [];
  const quiet = async (m, p) => { if (m === "session.close") closed.push(p.sessionId); return null; };
  const noApp = Object.assign(new Error("Morse couldn't tell which app is in front."), { data: { hint: "Click it" } });
  await assert.rejects(openSession({ call: async (m) => { if (m === "session.open") throw noApp; return { hotkey: "x" }; }, quiet }),
    (e) => e === noApp && e.settings.hotkey === "x");
  await assert.rejects(openSession({ call: async (m) => { if (m === "settings.get") throw new Error("service down"); return { sessionId: "s9" }; }, quiet }), /service down/);
  assert.deepEqual(closed, ["s9"], "the session that opened without its settings is closed again");
});

test("openSession: a picked app is opened by its pid; anything else opens the app in front", async () => {
  const opened = [];
  const call = async (m, p) => { if (m === "session.open") opened.push(p); return m === "settings.get" ? {} : { sessionId: "s1" }; };
  const quiet = async () => null;
  await openSession({ call, quiet, pid: 4242 });
  await openSession({ call, quiet });
  for (const pid of [0, -3, 1.5, "4242", NaN, null, { pid: 1 }]) await openSession({ call, quiet, pid });
  assert.deepEqual(opened, [{ pid: 4242, reuse: true }, ...Array(8).fill({ reuse: true })]);
});

test("minimized: a small bar in the bottom right-hand corner of the work area it was on, inside it on a narrow one", () => {
  assert.deepEqual(MINI_SIZE, { width: 360, height: 72 });
  assert.deepEqual(miniBounds({ x: 0, y: 25, width: 1920, height: 1055 }), { x: 1536, y: 984, width: 360, height: 72 });
  assert.deepEqual(miniBounds({ x: 1920, y: 0, width: 2560, height: 1400 }), { x: 4096, y: 1304, width: 360, height: 72 }, "a second display, to the right");
  assert.deepEqual(miniBounds({ x: -1280, y: 0, width: 1280, height: 800 }), { x: -384, y: 704, width: 360, height: 72 }, "one to the left");
  const narrow = miniBounds({ x: 0, y: 0, width: 300, height: 600 });
  assert.equal(narrow.width, 252, "never wider than the screen, less the margins");
  assert.ok(narrow.x >= 0 && narrow.x + narrow.width <= 300);
});

test("openSession: the overlay's open picks up the session already open on the app; one picked from the list is resumed by id", async () => {
  const asked = [];
  const call = async (m, p) => { asked.push([m, p]); return m === "settings.get" ? {} : { sessionId: "s1", resumed: m === "session.resume" }; };
  const quiet = async () => null;
  await openSession({ call, quiet });
  await openSession({ call, quiet, pid: 4242 });
  await openSession({ call, quiet, sessionId: "s7" });
  await openSession({ call, quiet, sessionId: "", pid: 4242 });
  assert.deepEqual(asked.filter(([m]) => m !== "settings.get"), [
    ["session.open", { reuse: true }], ["session.open", { pid: 4242, reuse: true }], ["session.resume", { sessionId: "s7" }], ["session.open", { pid: 4242, reuse: true }],
  ]);
  // A failure never ends a session that was open already: only one it opened just now.
  const closed = [];
  const quietClose = async (m, p) => { if (m === "session.close") closed.push(p.sessionId); return null; };
  const down = async (m) => { if (m === "settings.get") throw new Error("down"); return { sessionId: "old", resumed: true }; };
  await assert.rejects(openSession({ call: down, quiet: quietClose }), /down/);
  await assert.rejects(openSession({ call: down, quiet: quietClose, sessionId: "old" }), /down/);
  assert.deepEqual(closed, []);
});

test("quietLaunch: Morse opened by the person shows the overlay; at login or back from an update it stays out of sight", () => {
  const now = 1_000_000_000;
  assert.equal(quietLaunch({ argv: ["/Applications/Morse.app/Contents/MacOS/Morse"], now }), false, "opened from the dock, Start or the install script");
  assert.equal(quietLaunch({ argv: ["Morse.exe", "--login"], now }), true, "Windows login item");
  assert.equal(quietLaunch({ argv: [], openedAtLogin: true, now }), true, "macOS login item");
  assert.equal(quietLaunch({ restartMarkAt: now - 3_000, now }), true, "Restart to update, a moment ago");
  assert.equal(quietLaunch({ restartMarkAt: now - RESTART_MARK_MS, now }), false, "a stale mark (the update failed, opened by hand later)");
  assert.equal(quietLaunch({ restartMarkAt: now + 60_000, now }), false, "a mark from the future (clock moved) doesn't count");
  assert.equal(quietLaunch({ restartMarkAt: NaN, now }), false, "an unreadable mark");
  assert.equal(quietLaunch({ uptimeS: 40, now }), true, "just after the computer started: a login entry from an older Morse");
  assert.equal(quietLaunch({ uptimeS: JUST_BOOTED_S + 1, now }), false);
  assert.equal(quietLaunch(), false);
});

test("the restart note: back from an update it says so and puts the window back; the same version means the install failed", () => {
  const now = 1_000_000_000;
  const note = (o) => restartNote({ from: "2.1.2", to: "2.1.3", now: now - 5_000, ...o });
  assert.deepEqual(readRestartNote(note({ reopen: "behind" }), { version: "2.1.3", now }), { updated: true, failedVersion: null, reopen: "behind" });
  assert.deepEqual(readRestartNote(note({ reopen: "front" }), { version: "2.1.3", now }), { updated: true, failedVersion: null, reopen: "front" });
  assert.deepEqual(readRestartNote(note(), { version: "2.1.3", now }), { updated: true, failedVersion: null, reopen: null }, "the window wasn't open");
  // The host started the shell again after the install failed: still 2.1.2.
  assert.deepEqual(readRestartNote(note({ reopen: "behind" }), { version: "2.1.2", now }), { updated: false, failedVersion: "2.1.3", reopen: "behind" });
  // Anything else written there is ignored.
  assert.equal(JSON.parse(note({ reopen: "<script>" })).reopen, null);
  assert.equal(readRestartNote(JSON.stringify({ from: "2.1.2", to: "2.1.3", reopen: "sideways", at: now }), { version: "2.1.3", now }).reopen, null);
  assert.equal(readRestartNote(note({ now: now - RESTART_NOTE_MS }), { version: "2.1.3", now }), null, "stale: opened by hand much later");
  assert.equal(readRestartNote(note({ now: now + 60_000 }), { version: "2.1.3", now }), null, "from the future (clock moved)");
  for (const bad of ["", "not json", "null", "[]", "42", JSON.stringify({ from: "2.1.2", at: now }), JSON.stringify({ from: "../../x", to: "2.1.3", at: now }),
    JSON.stringify({ from: "2.1.2", to: "x".repeat(41), at: now }), JSON.stringify({ from: 2, to: "2.1.3", at: now }), JSON.stringify({ from: "2.1.2", to: "2.1.3", at: "soon" })]) {
    assert.equal(readRestartNote(bad, { version: "2.1.3", now }), null, bad);
  }
});

test("coalesce: one run at a time; calls meanwhile make one more run, not one each", async () => {
  let runs = 0, inFlight = 0, most = 0;
  const run = coalesce(async () => { runs++; inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight--; });
  await Promise.all(Array.from({ length: 10 }, () => run()));
  assert.equal(most, 1);
  assert.equal(runs, 2, "the first run, then one more for the nine that came in while it ran");
  await run();
  assert.equal(runs, 3);
});

// Morse's pages come from its own scheme, which the host serves: exactly these
// files, with this CSP (docs/dev/native-host.md, "Pages").
test("the pages: only the UI's own files and tokens.css, under a CSP that allows no network and no inline script", async () => {
  const { fileFor, CSP } = await import("../../app/shell.js");
  for (const page of ["overlay", "settings", "parts"]) for (const ext of ["html", "css", "js"]) assert.ok(fileFor(`/${page}.${ext}`), `${page}.${ext}`);
  assert.match(fileFor("/tokens.css")[0], /design[\\/]tokens\.css$/);
  for (const bad of ["/../main.js", "/main.js", "/preload.cjs", "/overlay.html/../../package.json", "/OVERLAY.HTML", "/ui/overlay.html", "/tokens.css.map", "/"]) assert.equal(fileFor(bad), null, bad);
  assert.equal(CSP, "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'");
  // The sandboxed frame added code runs in: its own CSP; only the Morse window and the parts page may frame it.
  const { cspFor, CSP_FRAMING, FRAME_CSP } = await import("../../app/shell.js");
  assert.ok(fileFor("/frame.html") && fileFor("/frame.js"));
  assert.equal(fileFor("/frame.css"), null);
  assert.equal(cspFor("/overlay.html"), CSP);
  assert.equal(cspFor("/settings.html"), CSP_FRAMING);
  assert.equal(cspFor("/parts.html"), CSP_FRAMING);
  assert.equal(CSP_FRAMING, `${CSP}; frame-src 'self'`);
  assert.equal(cspFor("/frame.html"), FRAME_CSP);
  for (const d of ["sandbox allow-scripts", "connect-src 'none'", "default-src 'none'"]) assert.ok(FRAME_CSP.includes(d), d);
  assert.doesNotMatch(FRAME_CSP, /allow-same-origin|unsafe-inline'[^;]*script|script-src[^;]*unsafe-inline/);
  // The same strings as the host's (app/host/src/scheme.rs).
  const rs = await fs.readFile(path.join(APP, "host", "src", "scheme.rs"), "utf8");
  assert.ok(rs.includes(`pub const FRAME_CSP: &str = "${FRAME_CSP}";`), "scheme.rs FRAME_CSP matches");
  assert.ok(rs.includes(`pub const CSP_FRAMING: &str = "${CSP_FRAMING}";`), "scheme.rs CSP_FRAMING matches");
});

// The host drops a message whose channel isn't on its own lists, without a
// word on screen: 2.1.19's "morse:shown" was on the page's list only. The
// host's cargo test compares them too, but `bun run test` doesn't run cargo.
test("the page bridge and the host allow the same channels", async () => {
  const js = await fs.readFile(path.join(APP, "host", "inject.js"), "utf8");
  const rs = await fs.readFile(path.join(APP, "host", "src", "allow.rs"), "utf8");
  const names = (src, start) => { const from = src.indexOf(start); assert.ok(from >= 0, start); return [...src.slice(from + start.length, src.indexOf("]", from + start.length)).matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(); };
  for (const list of ["FROM_MAIN", "TO_MAIN", "INVOKE"]) {
    const page = names(js, `const ${list} = new Set([`);
    assert.ok(page.length > 0, list);
    assert.deepEqual(names(rs, `pub const ${list}: &[&str] = &[`), page, list);
  }
});
