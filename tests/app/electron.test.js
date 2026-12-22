// app/host/electron.js: the part of Electron's API the shell uses, over the
// native host's protocol (docs/dev/native-host.md). The connection on its own
// (ids, replies, events, the write queue, the host going away), then the API
// the shell sees, against the in-process fake host (app/host/dev/fake-host.js).
// main.js on top of it, end to end: tests/app/main.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createConnection, streamTransport, useTransport, pageFor, IPC_MAX, QUEUE_MAX, HELD_MAX, app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, globalShortcut, clipboard, shell, Notification, screen, autoUpdater, nativeTheme, systemPreferences } from "../../app/host/electron.js";
import { createFakeHost } from "../../app/host/dev/fake-host.js";
import { createPartsLayer } from "../../app/parts.js";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (f) => readFileSync(path.join(APP, f), "utf8");
const tick = () => new Promise((r) => setImmediate(r));
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); } };

// A transport the test plays the host on by hand.
function manualTransport() {
  const t = { written: [], full: false, drains: [], exited: null };
  t.start = (onLine, onClose) => { t.line = onLine; t.close = onClose; };
  t.write = (line) => { t.written.push(JSON.parse(line)); return !t.full; };
  t.onDrain = (fn) => t.drains.push(fn);
  t.exit = (code) => { t.exited = code; };
  t.reply = (msg) => t.line(JSON.stringify(msg));
  return t;
}

// ---- the connection -----------------------------------------------------------

test("requests and replies are matched by id, in any order; an error reply rejects with its message", async () => {
  const t = manualTransport();
  const c = createConnection(t);
  const a = c.request("win.getBounds", { id: 1 }), b = c.request("screen.cursor"), e = c.request("win.focus", { id: 9 });
  assert.deepEqual(t.written.map((w) => [w.id, w.m]), [[1, "win.getBounds"], [2, "screen.cursor"], [3, "win.focus"]]);
  assert.deepEqual(t.written[0].p, { id: 1 });
  t.reply({ id: 2, r: { x: 5, y: 6 } });
  t.reply({ id: 3, e: "no window 9" });
  t.reply({ id: 1, r: { x: 0, y: 0, width: 10, height: 10 } });
  t.reply({ id: 77, r: "nobody asked" });            // ignored
  t.line("not json {");                              // ignored
  t.line("[1,2]");                                   // ignored
  assert.deepEqual(await b, { x: 5, y: 6 });
  assert.deepEqual(await a, { x: 0, y: 0, width: 10, height: 10 });
  await assert.rejects(e, /no window 9/);
  t.reply({ id: 4, r: null });
  assert.equal(c.pending, 0);
});

test("events are passed on with their payload; a reply without a result is null", async () => {
  const t = manualTransport();
  const c = createConnection(t);
  const seen = [];
  c.on("event", (ev, p) => seen.push([ev, p]));
  t.reply({ ev: "shortcut", p: { accelerator: "Control+Space" } });
  t.reply({ ev: "tray.click" });
  assert.deepEqual(seen, [["shortcut", { accelerator: "Control+Space" }], ["tray.click", {}]]);
  const r = c.request("win.show", { id: 1 });
  t.reply({ id: 1 });
  assert.equal(await r, null);
});

test("a request the host never answers fails after the timeout, and nothing is left waiting", async () => {
  const t = manualTransport();
  const c = createConnection(t, { timeoutMs: 20 });
  await assert.rejects(c.request("win.state", { id: 1 }), /the host didn't answer/);
  assert.equal(c.pending, 0);
  // A download takes as long as it takes.
  const slow = c.request("update.download");
  await new Promise((r) => setTimeout(r, 40));
  t.reply({ id: 2, r: null });
  assert.equal(await slow, null);
});

test("writes wait while the host drains, in order; past the cap a request fails instead of the queue growing", async () => {
  const t = manualTransport();
  const c = createConnection(t);
  t.full = true;
  const first = c.request("win.show", { id: 1 });  // written; the host's buffer is now full
  const queued = [c.request("win.hide", { id: 1 }), c.request("win.focus", { id: 1 })];
  assert.equal(t.written.length, 1);
  await assert.rejects(c.request("win.send", { id: 1, channel: "morse:open", payload: "x".repeat(QUEUE_MAX) }), /the host isn't reading/);
  t.full = false;
  t.drains.shift()();
  assert.deepEqual(t.written.map((w) => w.m), ["win.show", "win.hide", "win.focus"]);
  for (const w of t.written) t.reply({ id: w.id, r: null });
  await Promise.all([first, ...queued]);
});

test("the host going away fails every request waiting, and every new one at once", async () => {
  const t = manualTransport();
  const c = createConnection(t);
  let closed = 0;
  c.on("close", () => closed++);
  const waiting = c.request("win.state", { id: 1 });
  t.close();
  await assert.rejects(waiting, /the host went away/);
  await assert.rejects(c.request("win.show", { id: 1 }), /the host went away/);
  assert.equal(c.open, false);
  t.close();
  assert.equal(closed, 1);
});

test("lines from stdin: split across reads, several in one, a too-long one dropped without losing the next", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const lines = [];
  let closed = 0;
  const tr = streamTransport({ input, output, exit: () => {}, maxLine: 64 });
  tr.start((l) => lines.push(l), () => closed++);
  input.write('{"ev":"a"');
  input.write(',"p":{}}\n{"ev":"b"}\n\n{"ev"');
  input.write(':"c"}\n');
  input.write(`{"ev":"${"x".repeat(100)}`);           // too long, and no end yet
  input.write(`${"x".repeat(100)}"}\n{"ev":"d"}\n`);
  input.write(`{"ev":"${"y".repeat(100)}"}\n{"ev":"e"}\n`); // too long, whole in one read
  await tick();
  assert.deepEqual(lines, ['{"ev":"a","p":{}}', '{"ev":"b"}', '{"ev":"c"}', '{"ev":"d"}', '{"ev":"e"}']);
  assert.equal(tr.write("hello\n"), true);
  assert.equal(output.read().toString(), "hello\n");
  input.end();
  await tick();
  assert.equal(closed, 1);
});

// ---- the API the shell sees, against the fake host ----------------------------------
const host = createFakeHost({
  hello: { version: "2.1.0", isPackaged: true, userData: "/u/Morse", argv: ["/Applications/Morse.app/Contents/MacOS/Morse", "--login"], openedAtLogin: true, restartMark: 1234 },
  displays: [
    { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 760 }, scaleFactor: 2, primary: true, pixelBounds: { x: 0, y: 0, width: 2560, height: 1600 } },
    { id: 2, bounds: { x: 1280, y: 0, width: 1280, height: 720 }, workArea: { x: 1280, y: 0, width: 1280, height: 680 }, scaleFactor: 1.5, primary: false, pixelBounds: { x: 2560, y: 0, width: 1920, height: 1080 } },
  ],
  cursor: { x: 1500, y: 100 },
});
useTransport(host.transport);

test("app: ready after host.hello; version, packaged, argv, login and update marks, userData come from it", async () => {
  assert.throws(() => app.getPath("userData"), /before app.whenReady/);
  await app.whenReady();
  assert.equal(host.calls[0].m, "host.hello");
  assert.equal(app.getVersion(), "2.1.0");
  assert.equal(app.isPackaged, true);
  assert.deepEqual(app.argv, ["/Applications/Morse.app/Contents/MacOS/Morse", "--login"]);
  assert.equal(app.getLoginItemSettings().wasOpenedAtLogin, true);
  assert.equal(app.restartMark, 1234);
  assert.equal(app.getPath("userData"), "/u/Morse");
  assert.throws(() => app.getPath("home"));
  // The displays and the pointer were read on the way.
  assert.equal(screen.getAllDisplays().length, 2);
  assert.deepEqual(screen.getCursorScreenPoint(), { x: 1500, y: 100 });
  assert.equal(screen.getPrimaryDisplay().id, 1);
  // MORSE_HOME keeps its own profile.
  app.setPath("userData", "/tmp/morse-home/desktop-profile");
  assert.equal(app.getPath("userData"), "/tmp/morse-home/desktop-profile");
  // The login item, and Morse's own processes.
  app.setLoginItemSettings({ openAtLogin: true, args: ["--login"] });
  host.answers["app.pids"] = [11, 12, "x", -1];
  assert.deepEqual(await app.pids(), [process.pid, 11, 12]);
  assert.deepEqual(host.callsOf("app.setLoginItem"), [{ openAtLogin: true, args: ["--login"] }]);
  // The app in front; besideMorse (and activate) only when asked, and only as true.
  host.answers["app.frontmost"] = { pid: 4242, name: "Notes", path: "/System/Applications/Notes.app" };
  assert.deepEqual(await app.frontmost(), { pid: 4242, name: "Notes", path: "/System/Applications/Notes.app" });
  assert.deepEqual(host.callsOf("app.frontmost").at(-1), {});
  await app.frontmost({ besideMorse: true, activate: true });
  assert.deepEqual(host.callsOf("app.frontmost").at(-1), { besideMorse: true, activate: true });
  await app.frontmost({ besideMorse: true });
  assert.deepEqual(host.callsOf("app.frontmost").at(-1), { besideMorse: true });
  await app.frontmost({ activate: true });
  assert.deepEqual(host.callsOf("app.frontmost").at(-1), {}, "activate only with besideMorse");
  await app.frontmost({ besideMorse: "yes", activate: 1 });
  assert.deepEqual(host.callsOf("app.frontmost").at(-1), {});
  host.answers["app.frontmost"] = { pid: -3, name: "x" };
  assert.equal(await app.frontmost({ besideMorse: true }), null, "no app the host could name");
  delete host.answers["app.frontmost"];
  // Show me brings the app with the change to the front: by pid, a real one only.
  assert.equal(await app.activateApp(4242), true);
  assert.deepEqual(host.callsOf("app.activate").at(-1), { pid: 4242 });
  const asks = host.callsOf("app.activate").length;
  for (const bad of [0, -1, 1.5, "4242", null]) assert.equal(await app.activateApp(bad), false);
  assert.equal(host.callsOf("app.activate").length, asks, "nothing asked for a pid that isn't one");
  host.answers["app.activate"] = () => { throw new Error("no such app"); };
  assert.equal(await app.activateApp(4243), false, "the host couldn't: false, not a throw");
  delete host.answers["app.activate"];
});

test("a window: made from its options and the setters before loadURL, on Morse's pages only", async () => {
  assert.throws(() => new BrowserWindow().loadURL("https://example.com/"), /not a Morse page/);
  assert.throws(() => new BrowserWindow().loadURL("file:///etc/passwd"), /not a Morse page/);
  assert.throws(() => new BrowserWindow().loadURL("morse-app://ui/../../secret.html"), /not a Morse page/);
  assert.throws(() => new BrowserWindow().loadURL("morse-app://ui/overlay.js"), /not a Morse page/);
  assert.throws(() => new BrowserWindow().loadURL("morse-app://evil/overlay.html"), /not a Morse page/);
  assert.equal(host.callsOf("win.create").length, 0, "nothing reached the host");
  assert.deepEqual(pageFor("morse-app://ui/settings.html?page=account"), { page: "settings", query: "page=account" });
  assert.equal(pageFor("https://excalidraw.com/"), null, "an https page only for the screenshot harness");

  const win = new BrowserWindow({ show: false, frame: false, transparent: true, backgroundColor: "#00000000", resizable: false, skipTaskbar: true, focusable: true, acceptFirstMouse: true });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  win.setBounds({ x: 10, y: 20, width: 760, height: 640 });
  nativeTheme.themeSource = "dark";
  const loaded = win.loadURL("morse-app://ui/overlay.html");
  nativeTheme.themeSource = "system";
  const [made] = host.callsOf("win.create");
  assert.deepEqual(made, { id: win.id, page: "overlay", width: 760, height: 640, x: 10, y: 20, show: false, frame: false, transparent: true, backgroundColor: "#00000000",
    resizable: false, focusable: true, skipTaskbar: true, alwaysOnTop: "screen-saver", allWorkspaces: true, acceptFirstMouse: true, theme: "dark" });
  assert.deepEqual(host.calls.at(-1), { m: "win.setIgnoreMouseEvents", p: { id: win.id, ignore: true, forward: true } }, "after the window is made");
  await loaded; // did-finish-load
  assert.throws(() => win.setAlwaysOnTop(true), /after loadURL/);
  assert.throws(() => win.loadURL("morse-app://ui/settings.html"), /one page, once/);
  win.destroy();
});

test("an ordinary window: its minimum size goes to the host, and a drag's many moves come back as one \"moved\", with where it is now", async () => {
  const { BOUNDS_SETTLE_MS } = await import("../../app/host/electron.js");
  const win = new BrowserWindow({ width: 960, height: 700, minWidth: 680, minHeight: 480, reportBounds: true, show: false });
  await win.loadURL("morse-app://ui/settings.html");
  const made = host.callsOf("win.create").find((p) => p.id === win.id);
  assert.deepEqual([made.minWidth, made.minHeight, made.reportBounds, made.resizable], [680, 480, true, true]);
  const plain = new BrowserWindow({ show: false });
  await plain.loadURL("morse-app://ui/settings.html");
  const madePlain = host.callsOf("win.create").find((p) => p.id === plain.id);
  assert.equal("minWidth" in madePlain || "reportBounds" in madePlain, false, "only when asked");
  let moved = 0;
  win.on("moved", () => moved++);
  host.windows.get(win.id).bounds = { x: 300, y: 120, width: 1100, height: 760 };
  const asks = host.callsOf("win.getBounds").length;
  for (let i = 0; i < 8; i++) host.emit("win.event", { win: win.id, type: "bounds" });
  await until(() => moved === 1);
  await new Promise((r) => setTimeout(r, BOUNDS_SETTLE_MS + 50));
  assert.equal(moved, 1, "once, after the drag stops");
  assert.equal(host.callsOf("win.getBounds").length - asks, 1);
  assert.deepEqual(win.getBounds(), { x: 300, y: 120, width: 1100, height: 760 });
  // Closed while a drag settles: nothing after.
  host.emit("win.event", { win: win.id, type: "bounds" });
  win.destroy();
  await new Promise((r) => setTimeout(r, BOUNDS_SETTLE_MS + 50));
  assert.equal(moved, 1);
  plain.destroy();
});

test("a window's state: kept here as the shell changes it and the host reports it, fresh from the host when asked", async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL("morse-app://ui/settings.html");
  assert.equal(win.isVisible(), false);
  win.showInactive();
  assert.equal(win.isVisible(), true, "at once, as Electron's");
  assert.equal(win.isFocused(), false);
  win.focus();
  await until(() => win.isFocused());
  win.setBounds({ x: 5, y: 6, width: 300, height: 200 });
  win.setBounds({ height: 250 });
  assert.deepEqual(win.getBounds(), { x: 5, y: 6, width: 300, height: 250 });
  await tick(); await tick();
  assert.deepEqual(host.windows.get(win.id).bounds, { x: 5, y: 6, width: 300, height: 250 });
  // The host's word wins when asked: another app took the focus and the OS hid it.
  host.windows.get(win.id).focused = false;
  host.windows.get(win.id).visible = false;
  assert.equal(win.isFocused(), true, "the copy, until asked");
  await win.syncState();
  assert.equal(win.isFocused(), false);
  assert.equal(win.isVisible(), false);
  // Blur and focus events from the host.
  host.emit("win.event", { win: win.id, type: "focus" });
  await until(() => win.isFocused());
  host.emit("win.event", { win: win.id, type: "blur" });
  await until(() => !win.isFocused());
  // The person closed it: destroyed, "closed" once, nothing more sent for it.
  let closed = 0;
  win.on("closed", () => closed++);
  host.emit("win.event", { win: win.id, type: "closed" });
  await until(() => win.isDestroyed());
  const before = host.calls.length;
  win.show(); win.setBounds({ x: 1, y: 1, width: 1, height: 1 }); win.webContents.send("settings:state", {}); win.destroy();
  await tick();
  assert.equal(host.calls.length, before);
  assert.equal(closed, 1);
  assert.equal(win.isVisible(), false);
});

test("a window placed by the host (no x, y): the copy learns where", async () => {
  const win = new BrowserWindow({ width: 720, height: 600, show: false });
  host.answers["win.getBounds"] = { x: 360, y: 150, width: 720, height: 600 };
  await win.loadURL("morse-app://ui/settings.html");
  await until(() => win.getBounds().x === 360);
  delete host.answers["win.getBounds"];
  win.destroy();
});

test("webContents.send goes to that window only; the page's messages come back with that window as sender", async () => {
  const a = new BrowserWindow({ show: false }), b = new BrowserWindow({ show: false });
  await Promise.all([a.loadURL("morse-app://ui/overlay.html"), b.loadURL("morse-app://ui/parts.html")]);
  a.webContents.send("morse:open", { target: { name: "Slack" } });
  b.webContents.send("keys:changed");
  await tick(); await tick();
  assert.deepEqual(host.windows.get(a.id).sent, [{ channel: "morse:open", payload: { target: { name: "Slack" } } }]);
  assert.deepEqual(host.windows.get(b.id).sent, [{ channel: "keys:changed", payload: undefined }]);

  const got = [];
  const fn = (e, p) => got.push([e.sender, p, e]);
  ipcMain.on("morse:submit", fn);
  host.ipc(a.id, "morse:submit", { text: "hi" });
  host.ipc(b.id, "morse:submit", { text: "from parts" });
  host.ipc(999, "morse:submit", { text: "no such window" });
  await until(() => got.length === 2);
  await tick();
  assert.equal(got.length, 2, "a window the shell didn't make reaches nothing");
  assert.equal(got[0][0], a.webContents);
  assert.notEqual(got[0][0], b.webContents);
  assert.equal(got[1][0], b.webContents);
  assert.deepEqual(got[0][1], { text: "hi" });
  // The event is frozen: a listener can't point it at another window for the next one.
  assert.ok(Object.isFrozen(got[0][2]));
  ipcMain.removeListener("morse:submit", fn);
  host.ipc(a.id, "morse:submit", { text: "after" });
  await tick(); await tick();
  assert.equal(got.length, 2);
  a.destroy(); b.destroy();
});

test("invoke: the handler's answer goes back; a throw, no handler, an unknown window or too much data is an error", async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL("morse-app://ui/settings.html");
  let sender = null;
  ipcMain.handle("keys:list", async (e, p) => { sender = e.sender; return { keys: [], asked: p }; });
  ipcMain.handle("keys:remove", () => { throw new Error("Which key?"); });
  assert.throws(() => ipcMain.handle("keys:list", () => {}), /second handler/);
  assert.deepEqual(await host.invoke(win.id, "keys:list", { a: 1 }), { reqId: 1, ok: true, value: { keys: [], asked: { a: 1 } } });
  assert.equal(sender, win.webContents);
  assert.deepEqual(await host.invoke(win.id, "keys:remove", {}), { reqId: 2, ok: false, error: "Which key?" });
  assert.deepEqual(await host.invoke(win.id, "account:action", {}), { reqId: 3, ok: false, error: "No handler registered for 'account:action'" });
  assert.deepEqual(await host.invoke(424242, "keys:list", {}), { reqId: 4, ok: false, error: "blocked" });
  assert.deepEqual(await host.invoke(win.id, "keys:list", { big: "x".repeat(IPC_MAX) }), { reqId: 5, ok: false, error: "too large" });
  // An answer that can't be sent is an error, not a page left waiting.
  ipcMain.handle("morse:apps", () => { const o = {}; o.self = o; return o; });
  assert.deepEqual(await host.invoke(win.id, "morse:apps"), { reqId: 6, ok: false, error: "the answer couldn't be sent" });
  // Odd channel names are just names.
  for (const c of ["__proto__", "error", "constructor", "newListener"]) host.ipc(win.id, c, {});
  assert.equal((await host.invoke(win.id, "__proto__")).ok, false);
  win.destroy();
});

test("what the shell sends before a page listens waits for it and arrives in order; nothing is lost", async () => {
  host.holdPages = true;
  try {
    const sent = (w) => host.windows.get(w.id).sent.map((m) => [m.channel, m.payload]);
    // Most windows: once the page has loaded.
    const plain = new BrowserWindow({ show: false });
    const loaded = plain.loadURL("morse-app://ui/settings.html");
    const p = { page: "account" };
    plain.webContents.send("settings:page", p);
    p.page = "changed since";
    plain.webContents.send("morse:hide");
    await tick();
    assert.deepEqual(sent(plain), []);
    assert.equal(host.callsOf("win.send").filter((c) => c.id === plain.id).length, 0, "not given to a host that would drop it");
    host.loadPage(plain.id);
    await loaded;
    plain.webContents.send("settings:page", { page: "keys" });
    await until(() => sent(plain).length >= 3);
    assert.deepEqual(sent(plain), [["settings:page", { page: "account" }], ["morse:hide", undefined], ["settings:page", { page: "keys" }]]);
    // The overlay's: once its page says it listens, which is after it has loaded.
    const bar = new BrowserWindow({ show: false, listensOn: "morse:ready" });
    const barLoaded = bar.loadURL("morse-app://ui/overlay.html");
    bar.webContents.send("morse:open", { pending: true });
    await tick(); // the host makes the window
    host.loadPage(bar.id, { ready: false });
    await barLoaded;
    bar.webContents.send("morse:session", { sessionId: "s1" });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent(bar), []);
    host.pageReady(bar.id);
    await until(() => sent(bar).length >= 2);
    assert.deepEqual(sent(bar), [["morse:open", { pending: true }], ["morse:session", { sessionId: "s1" }]]);
    host.pageReady(bar.id);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent(bar).length, 2, "given once");
    // A page that never starts doesn't fill the memory.
    const dead = new BrowserWindow({ show: false });
    dead.loadURL("morse-app://ui/settings.html").catch(() => {});
    for (let i = 0; i < HELD_MAX + 50; i++) dead.webContents.send("morse:hide");
    await tick();
    host.loadPage(dead.id);
    await until(() => sent(dead).length >= HELD_MAX);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent(dead).length, HELD_MAX);
    for (const w of [plain, bar, dead]) w.destroy();
  } finally { host.holdPages = false; }
});

test("a part shown over an app is drawn the first time, though its page listens only after it has loaded", async () => {
  host.holdPages = true;
  const layer = createPartsLayer({ BrowserWindow, screen, url: "morse-app://ui/parts.html", onClick: async () => ({ ok: true }) });
  try {
    const overlay = { anchor: "top-right", elements: [{ type: "button", key: "e0", label: "Go" }] };
    // Linux gives these in the screen's own pixels (the fake display is 2x), a Mac in points.
    const px = (r) => (process.platform === "linux" ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v * 2])) : r);
    layer.update({ id: "p1", targetId: "com.example", pid: 7, visible: true, overlay, bounds: px({ x: 0, y: 33, width: 756, height: 861 }), region: px({ x: 384, y: 45, width: 360, height: 48 }) });
    const [win] = layer.windows();
    await until(() => host.windows.has(win.id));
    host.loadPage(win.id, { ready: false });
    await new Promise((r) => setTimeout(r, 20));
    host.pageReady(win.id);
    await until(() => host.windows.get(win.id).sent.length);
    assert.deepEqual(host.windows.get(win.id).sent, [{ channel: "morse:parts", payload: { parts: [{ id: "p1", overlay, rect: { x: 12, y: 12, width: 360, height: 48 } }] } }]);
  } finally { host.holdPages = false; layer.destroy(); }
});

test("a listener that throws: the shell carries on, the error is reported, the other listeners still run", async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL("morse-app://ui/overlay.html");
  const errors = [], ran = [];
  const onError = (e) => errors.push(e.message);
  app.on("handler-error", onError);
  ipcMain.on("morse:close", () => { throw new Error("boom"); });
  ipcMain.on("morse:close", () => ran.push(1));
  host.ipc(win.id, "morse:close");
  await until(() => ran.length === 1);
  assert.deepEqual(errors, ["boom"]);
  app.removeListener("handler-error", onError);
  win.destroy();
});

test("the tray: icon, template and tooltip in one call; its menu's clicks come back to the item clicked", async () => {
  const buf = Buffer.alloc(16 * 16 * 4, 7);
  const img = nativeImage.createFromBitmap(buf, { width: 16, height: 16 });
  img.setTemplateImage(true);
  assert.throws(() => nativeImage.createFromBitmap(Buffer.alloc(3), { width: 16, height: 16 }));
  const tray = new Tray(img);
  tray.setToolTip("Morse");
  await tick();
  const [made] = host.callsOf("tray.create");
  assert.deepEqual(made, { rgba: buf.toString("base64"), width: 16, height: 16, template: true, tooltip: "Morse" });
  assert.throws(() => tray.setToolTip("later"), /right after new Tray/);
  let clicks = 0;
  tray.on("click", () => clicks++);
  host.emit("tray.click");
  await until(() => clicks === 1);

  const picked = [];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Press Ctrl+Space", enabled: false, click: () => picked.push("disabled") },
    { label: "Open Morse here", click: () => picked.push("open") },
    { type: "separator" },
    { label: "Your mods", submenu: [{ label: "Dark", type: "checkbox", checked: true, click: (item) => picked.push(`dark:${item.checked}`) }] },
    { label: "Quit Morse", accelerator: "Cmd+Q", click: () => picked.push("quit") },
  ]));
  const { items } = host.callsOf("tray.setMenu").at(-1);
  assert.deepEqual(items.map((i) => i.label), ["Press Ctrl+Space", "Open Morse here", "", "Your mods", "Quit Morse"]);
  assert.equal(items[2].type, "separator");
  assert.deepEqual(items[3].submenu[0], { label: "Dark", enabled: true, type: "checkbox", checked: true, id: items[3].submenu[0].id });
  assert.equal(items[4].accelerator, "Cmd+Q");
  for (const i of [items[0], items[1], items[3].submenu[0], items[4]]) host.emit("tray.item", { id: i.id });
  await until(() => picked.length === 3);
  assert.deepEqual(picked, ["open", "dark:false", "quit"], "a disabled item does nothing; a checkbox click sees its new state");
  // A newer menu: the old one's ids mean nothing.
  const oldId = items[1].id;
  tray.setContextMenu(Menu.buildFromTemplate([{ label: "Settings…", click: () => picked.push("settings") }]));
  host.emit("tray.item", { id: oldId });
  host.emit("tray.item", { id: host.callsOf("tray.setMenu").at(-1).items[0].id });
  await until(() => picked.length === 4);
  assert.equal(picked.at(-1), "settings");
  tray.popUpContextMenu();
  await tick();
  assert.equal(host.calls.at(-1).m, "tray.popUp");
});

test("the global shortcut: registered when the host says so; its press calls back; one another app holds is not", async () => {
  let pressed = 0;
  assert.equal(await globalShortcut.register("Control+Shift+Space", () => pressed++), true);
  host.emit("shortcut", { accelerator: "Control+Shift+Space" });
  await until(() => pressed === 1);
  host.answers["shortcut.register"] = false;
  assert.equal(await globalShortcut.register("Alt+Space", () => pressed++), false);
  assert.equal(globalShortcut.isRegistered("Alt+Space"), false);
  host.emit("shortcut", { accelerator: "Alt+Space" });
  delete host.answers["shortcut.register"];
  globalShortcut.unregister("Control+Shift+Space");
  host.emit("shortcut", { accelerator: "Control+Shift+Space" });
  await tick(); await tick();
  assert.equal(pressed, 1);
  // Unregistered while the host was still answering: it stays unregistered.
  const late = globalShortcut.register("Alt+M", () => pressed++);
  globalShortcut.unregisterAll();
  assert.equal(await late, true);
  host.emit("shortcut", { accelerator: "Alt+M" });
  await tick(); await tick();
  assert.equal(pressed, 1);
  assert.deepEqual(host.callsOf("shortcut.unregister"), [{ accelerator: "Control+Shift+Space" }]);
});

test("systemPreferences: the Accessibility permission, from the host; asking is only on request", async () => {
  assert.equal(await systemPreferences.isTrustedAccessibilityClient(), true);
  assert.deepEqual(host.callsOf("perm.accessibility").at(-1), { ask: false });
  host.answers["perm.accessibility"] = () => ({ trusted: false });
  assert.equal(await systemPreferences.isTrustedAccessibilityClient(true), false);
  assert.deepEqual(host.callsOf("perm.accessibility").at(-1), { ask: true });
  assert.equal(await systemPreferences.isTrustedAccessibilityClient("yes"), false);
  assert.deepEqual(host.callsOf("perm.accessibility").at(-1), { ask: false }, "only a real true asks");
  host.answers["perm.accessibility"] = () => ({ trusted: "true" });
  assert.equal(await systemPreferences.isTrustedAccessibilityClient(), false, "only a real true is trusted");
  host.answers["perm.accessibility"] = () => { throw new Error("no"); };
  await assert.rejects(systemPreferences.isTrustedAccessibilityClient(), /no/);
  delete host.answers["perm.accessibility"];
});

test("clipboard, links (https only) and notifications", async () => {
  await clipboard.writeText("{\"id\":1}");
  assert.deepEqual(host.callsOf("clipboard.writeText"), [{ text: "{\"id\":1}" }]);
  await shell.openExternal("https://checkout.stripe.com/x");
  await assert.rejects(shell.openExternal("file:///etc/passwd"), /only https/);
  await assert.rejects(shell.openExternal("javascript:alert(1)"), /only https/);
  await assert.rejects(shell.openExternal("not a url"), /only https/);
  assert.deepEqual(host.callsOf("app.openExternal"), [{ url: "https://checkout.stripe.com/x" }]);
  host.answers["clipboard.writeText"] = () => { throw new Error("no clipboard"); };
  await assert.rejects(clipboard.writeText("x"), /no clipboard/);
  delete host.answers["clipboard.writeText"];

  assert.equal(Notification.isSupported(), true);
  const n = new Notification({ title: "Morse 2.1.1 is ready", body: "It installs when you quit Morse.", silent: true });
  let clicked = 0;
  n.on("click", () => clicked++);
  n.show();
  await tick();
  assert.deepEqual(host.callsOf("notify.show").at(-1), { id: n.id, title: "Morse 2.1.1 is ready", body: "It installs when you quit Morse.", silent: true });
  host.emit("notify.click", { id: n.id });
  host.emit("notify.click", { id: "someone-else" });
  await until(() => clicked === 1);
});

test("the app's icon: the host's PNG, or an empty image", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 32, 0, 0, 0, 32]), Buffer.alloc(16)]);
  host.answers["app.fileIcon"] = (p) => (p.path === "/Applications/Slack.app" && p.size === 32 ? `data:image/png;base64,${png.toString("base64")}` : null);
  const icon = await app.getFileIcon("/Applications/Slack.app", { size: "normal" });
  assert.equal(icon.isEmpty(), false);
  assert.equal(icon.toDataURL(), `data:image/png;base64,${png.toString("base64")}`);
  assert.deepEqual(icon.getSize(), { width: 32, height: 32 });
  assert.equal((await app.getFileIcon("/nope")).isEmpty(), true);
  host.answers["app.fileIcon"] = "data:text/html;base64,PHNjcmlwdD4=";
  assert.equal((await app.getFileIcon("/Applications/Slack.app")).isEmpty(), true, "only a PNG is an icon");
  delete host.answers["app.fileIcon"];
});

test("screen: the pointer and displays as last read; Windows pixels to DIPs and back by the display they're on", async () => {
  host.cursor = { x: 2000, y: 300 };
  assert.deepEqual(await screen.cursor(), { x: 2000, y: 300 });
  assert.deepEqual(screen.getCursorScreenPoint(), { x: 2000, y: 300 });
  assert.equal(screen.getDisplayNearestPoint({ x: 2000, y: 300 }).id, 2);
  assert.equal(screen.getDisplayNearestPoint({ x: 9000, y: 300 }).id, 2, "off every display: the nearest");
  assert.equal(screen.getDisplayMatching({ x: 1200, y: 10, width: 400, height: 100 }).id, 2, "most of it is on the second");
  assert.equal(screen.getDisplayMatching({ x: -900, y: -900, width: 10, height: 10 }).id, 1);
  // A window at physical (2560+300, 150) on the 1.5x display.
  assert.deepEqual(screen.screenToDipRect(null, { x: 2860, y: 150, width: 900, height: 600 }), { x: 1480, y: 100, width: 600, height: 400 });
  assert.deepEqual(screen.screenToDipRect(null, { x: 200, y: 100, width: 400, height: 200 }), { x: 100, y: 50, width: 200, height: 100 });
  assert.deepEqual(screen.dipToScreenPoint({ x: 1480, y: 100 }), { x: 2860, y: 150 });
  assert.deepEqual(screen.dipToScreenPoint({ x: 100, y: 50 }), { x: 200, y: 100 });
  // A display list that changed: read again on update().
  host.displays = [{ id: 3, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1, primary: true }];
  await screen.update();
  assert.deepEqual(screen.getAllDisplays().map((d) => d.id), [3]);
  assert.deepEqual(screen.screenToDipRect(null, { x: 10, y: 10, width: 5, height: 5 }), { x: 10, y: 10, width: 5, height: 5 }, "no pixel bounds: as is");
  // Junk from the host is ignored, never the whole list.
  host.displays = [{ id: 4 }, null];
  await screen.update();
  assert.deepEqual(screen.getAllDisplays().map((d) => d.id), [3]);
});

test("updates: electron-updater's events and methods over update.*", async () => {
  const seen = [];
  for (const ev of ["checking-for-update", "update-available", "update-not-available", "download-progress", "update-downloaded", "error"]) {
    autoUpdater.on(ev, (p) => seen.push([ev, ev === "error" ? p.message : p]));
  }
  // Nothing new.
  await autoUpdater.checkForUpdates();
  assert.deepEqual(seen.splice(0), [["checking-for-update", undefined], ["update-not-available", { version: "2.1.0" }]]);
  // Offline: an error event, and the promise rejects (as electron-updater's).
  host.answers["update.check"] = () => { throw new Error("offline"); };
  await assert.rejects(autoUpdater.checkForUpdates(), /offline/);
  assert.deepEqual(seen.splice(0), [["checking-for-update", undefined], ["error", "offline"]]);
  // Found: it downloads by itself, with progress, then it's ready.
  let finish;
  host.answers["update.check"] = { available: true, version: "2.1.1" };
  host.answers["update.download"] = () => new Promise((r) => { finish = r; });
  autoUpdater.setFeedURL({ provider: "generic", url: "https://feed.example/morse" });
  const r = await autoUpdater.checkForUpdates();
  assert.equal(r.updateInfo.version, "2.1.1");
  assert.deepEqual(host.callsOf("update.check").at(-1), { url: "https://feed.example/morse" });
  host.emit("update.progress", { percent: 42.5 });
  await until(() => seen.length === 3 && typeof finish === "function");
  finish(null);
  await r.downloadPromise;
  assert.deepEqual(seen.splice(0), [["checking-for-update", undefined], ["update-available", { version: "2.1.1" }], ["download-progress", { percent: 42.5 }], ["update-downloaded", { version: "2.1.1" }]]);
  // The host's own error event.
  host.emit("update.error", { message: "signature didn't match" });
  await until(() => seen.length === 1);
  assert.deepEqual(seen.splice(0), [["error", "signature didn't match"]]);
  // Restart to update: the host says no, then yes.
  host.answers["update.install"] = () => { throw new Error("can't write /Applications"); };
  await assert.rejects(autoUpdater.quitAndInstall(true, true), /can't write/);
  delete host.answers["update.install"];
  await autoUpdater.quitAndInstall(true, true);
  assert.deepEqual(host.callsOf("update.install").at(-1), { restart: true });
  // Morse restarting by itself: the new Morse opens behind the app in front.
  await autoUpdater.quitAndInstall(true, true, { background: true });
  assert.deepEqual(host.callsOf("update.install").at(-1), { restart: true, background: true });
  // background means nothing without a restart, and only true counts.
  await autoUpdater.quitAndInstall(true, false, { background: true });
  assert.deepEqual(host.callsOf("update.install").at(-1), { restart: false });
  await autoUpdater.quitAndInstall(true, true, { background: "yes" });
  assert.deepEqual(host.callsOf("update.install").at(-1), { restart: true });
  delete host.answers["update.check"]; delete host.answers["update.download"];
});

test("quitting: before-quit first (main.js may run its own quit there); then the host quits and so does this", async () => {
  // The OS quits Morse; main.js takes it to finish its own steps first.
  let asked = 0, done = false;
  const onQuit = (e) => { asked++; if (!done) e.preventDefault(); };
  app.on("before-quit", onQuit);
  host.emit("app.before-quit");
  await until(() => asked === 1);
  await tick();
  assert.equal(host.callsOf("app.quit").length, 0);
  assert.equal(host.exited, null);
  // main.js's quit() done: it calls app.quit(). The update downloaded above was
  // handed over by quitAndInstall, so it isn't installed a second time.
  done = true;
  app.quit();
  await until(() => host.exited === 0);
  assert.equal(asked, 2);
  assert.equal(host.callsOf("app.quit").length, 1);
  assert.equal(host.callsOf("update.install").length, 5, "only the five quitAndInstall calls");
});

// ---- what the shell's code relies on ---------------------------------------------------

test("the shell waits for the clipboard, whose writeText returns a promise", () => {
  const main = read("main.js");
  const calls = [...main.matchAll(/(await\s+)?clipboard\.(\w+)\(/g)];
  assert.ok(calls.length >= 1, "main.js copies a shared feature to the clipboard");
  for (const [all, awaited, method] of calls) {
    assert.ok(method === "writeText", `clipboard.${method} isn't in app/host/electron.js`);
    assert.ok(awaited, `${all.trim()} is awaited, so a failed copy is caught rather than an unhandled rejection`);
  }
});

test("quitting never waits on the service for ever: each step that asks it has a deadline", () => {
  const main = read("main.js");
  const quit = main.slice(main.indexOf("async function quit()"), main.indexOf("app.whenReady()"));
  assert.match(quit, /await bounded\(endAll\(\), \d+\)/, "a service that stopped answering mustn't keep Morse open");
  assert.match(quit, /bounded\(ownService\.stop\(\), \d+\)/);
  assert.doesNotMatch(quit, /await endAll\(\);/);
  // The step's own error is swallowed, the deadline wins after ms, and its timer is cleared once either is done.
  assert.match(main, /const bounded = \(p, ms\) => \{[\s\S]{0,200}?setTimeout\(r, ms\)[\s\S]{0,120}?Promise\.race\(\[Promise\.resolve\(p\)\.catch\(\(\) => \{\}\), deadline\]\)\.finally\(\(\) => clearTimeout\(timer\)\)/);
});

test("the shell's files take Electron's API from the host shim, never from electron", () => {
  for (const f of ["main.js", "shell.js", "parts.js", "app-icon.js", "updater.js", "shots.js", "daemon.js"]) {
    assert.doesNotMatch(read(f), /from "electron"|require\("electron"\)|electron-updater"|ELECTRON_RUN_AS_NODE/, f);
  }
  assert.match(read("main.js"), /from "\.\/host\/electron\.js"/);
  assert.match(read("shots.js"), /from "\.\/host\/electron\.js"/);
});
