// The desktop shell's main-process side: where the overlay goes, the shortcut,
// and the bridge between Morse's pages and the shell.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { overlayBoundsFor, acceleratorFor, draggedBounds, shortcutAction, openSession, coalesce, quietLaunch, RESTART_MARK_MS, JUST_BOOTED_S } from "../../app/shell.js";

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

// Run preload.cjs against a stand-in electron and read what it exposes.
async function loadPreload() {
  const src = await fs.readFile(path.join(APP, "preload.cjs"), "utf8");
  let exposed = null;
  const sent = [], invoked = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, api }; } },
    ipcRenderer: { on() {}, removeListener() {}, send: (c, p) => sent.push([c, p]), invoke: async (c, p) => { invoked.push([c, p]); return "ok"; } },
  };
  vm.runInNewContext(src, { require: (m) => { assert.equal(m, "electron"); return electron; }, process: { platform: "linux" } });
  const sets = Object.fromEntries([...src.matchAll(/const (FROM_MAIN|TO_MAIN|INVOKE) = new Set\(\[([\s\S]*?)\]\)/g)].map(([, k, v]) => [k, new Set([...v.matchAll(/"([^"]+)"/g)].map((m) => m[1]))]));
  return { exposed, sent, invoked, sets, src };
}

test("the preload bridge exposes three functions and the platform, and blocks every other channel", async () => {
  const { exposed, sent, invoked } = await loadPreload();
  assert.equal(exposed.name, "morse");
  assert.deepEqual(Object.keys(exposed.api).sort(), ["invoke", "on", "platform", "send"]);
  exposed.api.send("morse:submit", { text: "x" });
  exposed.api.send("anything:else", {});
  assert.deepEqual(sent, [["morse:submit", { text: "x" }]]);
  assert.equal(typeof exposed.api.on("not-a-channel", () => {}), "function");
  await assert.rejects(exposed.api.invoke("morse:submit"), /blocked/);
  assert.equal(await exposed.api.invoke("settings:set", { model: "auto" }), "ok");
  assert.deepEqual(invoked, [["settings:set", { model: "auto" }]]);
});

test("main.js only listens on channels the preload lets pages send, and only sends ones pages may receive", async () => {
  const { sets } = await loadPreload();
  const main = await fs.readFile(path.join(APP, "main.js"), "utf8");
  const parts = await fs.readFile(path.join(APP, "parts.js"), "utf8");
  const listened = [...main.matchAll(/(?:onOverlay|onOverlayHandle|onSettings|onSettingsHandle|onUi|onUiHandle|ipcMain\.on|ipcMain\.handle)\("([^"]+)"/g)].map((m) => m[1]);
  const sentOut = [...(main + parts).matchAll(/(?:webContents|sender)\.send\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(sentOut.includes("morse:parts") && sentOut.includes("parts:result"), "the parts windows get their parts and click results");
  assert.ok(listened.length >= 10 && sentOut.length >= 5);
  for (const c of listened) assert.ok(sets.TO_MAIN.has(c), `main listens on ${c}, which no page can send`);
  for (const c of sentOut) assert.ok(sets.FROM_MAIN.has(c), `main sends ${c}, which no page can receive`);
  // Every channel a page may send has a listener.
  for (const c of sets.TO_MAIN) assert.ok(listened.includes(c), `nothing in main handles ${c}`);
});

test("windows Morse opens keep Node out of its pages", async () => {
  const shell = await fs.readFile(path.join(APP, "shell.js"), "utf8");
  const main = await fs.readFile(path.join(APP, "main.js"), "utf8");
  const parts = await fs.readFile(path.join(APP, "parts.js"), "utf8");
  assert.match(parts, /webPreferences:/);
  for (const src of [shell, main, parts]) {
    for (const m of src.matchAll(/webPreferences:\s*\{([^}]*)\}/g)) {
      assert.match(m[1], /contextIsolation:\s*true/);
      assert.match(m[1], /sandbox:\s*true/);
      assert.doesNotMatch(m[1], /nodeIntegration:\s*true/);
    }
  }
  assert.match(main, /setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
  assert.match(main, /will-navigate/);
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
  for (const c of ["settings:set", "settings:ready", "tray:action"]) assert.match(main, new RegExp(`onSettings(Handle)?\\("${c}"`), c);
  assert.match(main, /onUi\("settings:set"/, "the overlay's model menu may set settings; the parts windows may not");
  assert.match(main, /const onUi = \(channel, fn\) => ipcMain\.on\(channel, \(e, p\) => \{ if \(fromSettings\(e\) \|\| fromOverlay\(e\)\)/);
  assert.match(main, /will-attach-webview/);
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
  assert.match(handler, /screen\.getCursorScreenPoint\(\)/);
  assert.doesNotMatch(handler, /\b(x|y|dx|dy)\b\s*}\s*=/, "no position taken from the page");
  assert.match(handler, /draggedBounds\(/);
  const preload = await fs.readFile(new URL("../../app/preload.cjs", import.meta.url), "utf8");
  assert.match(preload, /"morse:drag"/);
});

test("the shortcut works over every app: open, close, bring back, or open over the app now in front", () => {
  const ghostty = { pid: 100, busy: false };
  assert.equal(shortcutAction({ visible: false, focused: false, session: null }), "open", "closed: open over the app in front");
  assert.equal(shortcutAction({ visible: true, focused: false, session: null }), "open");
  assert.equal(shortcutAction({ visible: true, focused: true, session: ghostty }), "hide", "in the overlay: close it");
  assert.equal(shortcutAction({ visible: true, focused: false, session: ghostty, frontPid: 100 }), "focus", "back in the same app: the overlay comes back as it was");
  // Seen for real: open over Ghostty, click into Brave, press the shortcut: it used to only close the overlay.
  assert.equal(shortcutAction({ visible: true, focused: false, session: ghostty, frontPid: 200 }), "open", "another app: a fresh overlay over it");
  assert.equal(shortcutAction({ visible: true, focused: false, session: { pid: 100, busy: true }, frontPid: 200 }), "focus", "building, or a change to keep: switching apps doesn't throw it away");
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
  assert.deepEqual(opened, [{ pid: 4242 }, {}, {}, {}, {}, {}, {}, {}, {}]);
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

test("coalesce: one run at a time; calls meanwhile make one more run, not one each", async () => {
  let runs = 0, inFlight = 0, most = 0;
  const run = coalesce(async () => { runs++; inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight--; });
  await Promise.all(Array.from({ length: 10 }, () => run()));
  assert.equal(most, 1);
  assert.equal(runs, 2, "the first run, then one more for the nine that came in while it ran");
  await run();
  assert.equal(runs, 3);
});

// Morse's pages come from its own scheme. Without codeCache Chromium compiled
// their JavaScript from scratch every load; with it the overlay loads in ~58 ms
// instead of ~76, and the Morse window (a new window each time it opens) in
// ~97 instead of ~127. Electron allows it only on a standard scheme.
test("registerScheme: Morse's pages keep their compiled code between loads", async () => {
  const { registerScheme } = await import("../../app/shell.js");
  let got;
  registerScheme({ protocol: { registerSchemesAsPrivileged: (s) => { got = s; } } });
  assert.equal(got[0].scheme, "morse-app");
  assert.equal(got[0].privileges.codeCache, true);
  assert.equal(got[0].privileges.standard, true, "codeCache needs a standard scheme");
});
