// The part of Electron's API the shell uses (app/main.js, shell.js, parts.js,
// app-icon.js, updater.js, shots.js), over the native host's protocol
// (docs/dev/native-host.md): one JSON object per line, requests and replies
// matched by id, events from the host. It is not a general Electron: only what
// those files call, with the same names, so their logic stays as it was.
//
// What changed for the callers:
// - Electron's sync getters come from a local copy kept fresh by replies and
//   events: a window's visible/focused/destroyed and bounds, the displays and
//   the pointer. Code that needs them fresh awaits win.syncState(),
//   screen.update() or screen.cursor() first.
// - app.frontmost() is the host's own: the app in front, in microseconds.
// - globalShortcut.register and app.pids() are async; clipboard and
//   shell.openExternal return promises, as in Electron.
// - Pages are named by their morse-app:// URL (app/shell.js); the host serves
//   them. A window can't load anything else (an https page only for the
//   screenshot harness, which the host allows only in a dev build).
// - The host going away (stdin closes) runs the same quit as the OS quitting,
//   then the process exits.
// - An exception thrown by a listener (a page's message, a tray click) is
//   logged and emitted as app "handler-error" instead of ending the shell.
//
// stdout belongs to the protocol: anything else written there (console.log)
// goes to stderr, which the host keeps in its log.
//
// Tests and the in-process fake host (app/host/dev/fake-host.js) call
// useTransport() before anything talks to the host.

import { EventEmitter } from "node:events";
import { SCHEME, fileFor } from "../shell.js";

export const IPC_MAX = 1 << 20;        // a page's message to the shell, serialized
export const LINE_MAX = 64 << 20;      // one line from the host (a window capture is the biggest)
export const QUEUE_MAX = 32 << 20;     // what may wait to be written while the host isn't reading
export const TIMEOUT_MS = 30_000;      // a request the host never answers
export const QUIT_GRACE_MS = 10_000;   // the host went away: the most quitting may take
// These may take as long as they take (a download, an install, a page's script).
const UNTIMED = new Set(["update.check", "update.download", "update.install", "win.capture", "win.eval"]);

let info = {};                          // host.hello's answer
const debug = () => process.env.MORSE_DEBUG || info.isPackaged !== true;
const log = (...a) => { if (debug()) process.stderr.write(`[host] ${a.map(String).join(" ")}\n`); };
const once = (fn) => { let done = false; return (...a) => { if (!done) { done = true; fn(...a); } }; };

// ---- transport ---------------------------------------------------------------
// A transport moves lines: start(onLine, onClose), write(line) -> false when the
// other side must drain first, onDrain(fn), exit(code).

export function streamTransport({ input, output, exit = (code) => process.exit(code), maxLine = LINE_MAX }) {
  let buf = "", skipping = false;
  let onLine = () => {}, onClose = () => {};
  return {
    start(lineFn, closeFn) {
      onLine = lineFn; onClose = once(closeFn);
      input.setEncoding?.("utf8");
      input.on("data", (chunk) => {
        let from = 0;
        for (let i = chunk.indexOf("\n"); i !== -1; i = chunk.indexOf("\n", from)) {
          const piece = chunk.slice(from, i);
          from = i + 1;
          if (skipping) { skipping = false; buf = ""; continue; }
          const line = buf + piece;
          buf = "";
          if (line.length > maxLine) log("a line from the host was too long; dropped");
          else if (line.trim()) onLine(line);
        }
        if (skipping) return;
        buf += chunk.slice(from);
        if (buf.length > maxLine) { log("a line from the host was too long; dropped"); buf = ""; skipping = true; }
      });
      for (const ev of ["end", "close", "error"]) input.on(ev, () => onClose());
      output.on?.("error", () => onClose()); // EPIPE: the host is gone
      input.resume?.();
    },
    write: (line) => output.write(line),
    onDrain: (fn) => output.once("drain", fn),
    exit,
  };
}

function stdioTransport() {
  const out = process.stdout;
  const write = out.write.bind(out);
  // Nothing but the protocol on stdout.
  out.write = process.stderr.write.bind(process.stderr);
  return streamTransport({ input: process.stdin, output: { write, once: out.once.bind(out), on: out.on.bind(out) } });
}

// ---- connection --------------------------------------------------------------
// Requests with ids, replies matched to them, events passed on; a write queue
// that waits for the host to drain; every request fails at once when the host
// is gone.
export function createConnection(transport, { timeoutMs = TIMEOUT_MS } = {}) {
  const events = new EventEmitter();
  const pending = new Map();
  let nextId = 1, open = true, blocked = false, queue = [], queued = 0;

  function write(line) {
    if (blocked) {
      if (queued + line.length > QUEUE_MAX) return false;
      queue.push(line); queued += line.length;
      return true;
    }
    try { if (transport.write(line) === false) { blocked = true; transport.onDrain(drain); } }
    catch (e) { log("write", e?.message || e); close(); return false; }
    return true;
  }
  function drain() {
    blocked = false;
    while (queue.length && !blocked && open) {
      const line = queue.shift();
      queued -= line.length;
      try { if (transport.write(line) === false) { blocked = true; transport.onDrain(drain); } }
      catch (e) { log("write", e?.message || e); close(); }
    }
  }
  function settle(id, err, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (err) p.reject(err); else p.resolve(value);
  }

  function request(m, p = {}) {
    if (!open) return Promise.reject(new Error("the host went away"));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = UNTIMED.has(m) ? null : setTimeout(() => settle(id, new Error(`${m}: the host didn't answer`)), timeoutMs);
      timer?.unref?.();
      pending.set(id, { resolve, reject, timer });
      let line;
      try { line = `${JSON.stringify({ id, m, p })}\n`; }
      catch (e) { return settle(id, e); }
      if (!write(line)) settle(id, new Error(open ? "the host isn't reading" : "the host went away"));
    });
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { log("a line from the host isn't JSON"); return; }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg.id != null && Object.hasOwn(msg, "e")) settle(msg.id, new Error(String(msg.e)));
    else if (msg.id != null) settle(msg.id, null, msg.r ?? null);
    else if (typeof msg.ev === "string") events.emit("event", msg.ev, msg.p && typeof msg.p === "object" ? msg.p : {}, line.length);
  }

  function close() {
    if (!open) return;
    open = false;
    queue = []; queued = 0;
    for (const id of [...pending.keys()]) settle(id, new Error("the host went away"));
    events.emit("close");
  }

  transport.start(onLine, close);
  return { request, on: (ev, fn) => events.on(ev, fn), get open() { return open; }, get pending() { return pending.size; } };
}

// ---- the one connection --------------------------------------------------------
let transport = null, conn = null, exited = false, grace = null;

// Before anything talks to the host: tests and the in-process fake host.
export function useTransport(t) {
  if (conn) throw new Error("the host is already connected");
  transport = t;
}

function host() {
  if (!conn) {
    transport ||= stdioTransport();
    conn = createConnection(transport);
    conn.on("event", (ev, p, size) => safely(() => onEvent(ev, p, size)));
    conn.on("close", hostGone);
  }
  return conn;
}
const request = (m, p) => host().request(m, p);
// A call whose answer nobody waits for: a failure is logged.
const fire = (m, p) => { request(m, p).catch((e) => log(m, e?.message || e)); };
const exit = (code) => { if (exited) return; exited = true; clearTimeout(grace); transport.exit(code); };

function safely(fn) {
  try { return fn(); } catch (e) {
    log("a handler threw:", e?.stack || e);
    try { app.emit("handler-error", e); } catch {}
  }
}

function onEvent(ev, p, size) {
  switch (ev) {
    case "ipc": return onIpc(p, size);
    case "win.event": return windows.get(p.win)?._event(p.type);
    case "tray.click": return tray?.emit("click");
    case "tray.item": return trayItem(p.id);
    case "shortcut": return shortcuts.get(p.accelerator)?.();
    case "notify.click": return notes.get(p.id)?.emit("click");
    case "app.second-instance": return app.emit("second-instance", newEvent(), Array.isArray(p.argv) ? p.argv.map(String) : [], "");
    case "app.activate": return app.emit("activate", newEvent(), false);
    case "app.before-quit": return app.quit();
    case "update.progress": return Number.isFinite(p.percent) ? autoUpdater.emit("download-progress", { percent: p.percent }) : undefined;
    case "update.error": return autoUpdater._fail(new Error(String(p.message || "the update failed")));
    default: log("unknown event from the host:", ev);
  }
}

function newEvent() {
  const e = { defaultPrevented: false, preventDefault() { e.defaultPrevented = true; } };
  return e;
}

function hostGone() {
  if (exited) return;
  log("the host went away; quitting");
  grace = setTimeout(() => exit(0), QUIT_GRACE_MS); // ref'd: the process ends by then whatever quit() is doing
  app.quit();
}

// ---- ipcMain ------------------------------------------------------------------
// A page's message arrives as `ipc` with the id of the window it came from, set
// by the host (never by the page). e.sender is that window's webContents, so
// `e.sender === overlay.webContents` checks which window sent it.
const listeners = new Map();   // channel -> Set<fn>
const handlers = new Map();    // channel -> fn

export const ipcMain = {
  on(channel, fn) { (listeners.get(channel) || listeners.set(channel, new Set()).get(channel)).add(fn); return ipcMain; },
  removeListener(channel, fn) { listeners.get(channel)?.delete(fn); return ipcMain; },
  handle(channel, fn) {
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
    handlers.set(channel, fn);
  },
  removeHandler(channel) { handlers.delete(channel); },
};

async function onIpc(p, size) {
  const invoke = p.reqId != null;
  const reply = (ok, v) => {
    if (ok) { try { JSON.stringify(v); } catch { ok = false; v = "the answer couldn't be sent"; } }
    fire("ipc.reply", ok ? { reqId: p.reqId, ok: true, value: v } : { reqId: p.reqId, ok: false, error: String(v) });
  };
  const w = windows.get(p.win);
  if (size > IPC_MAX) { if (invoke) reply(false, "too large"); return; }
  if (typeof p.channel !== "string" || !w || w.isDestroyed()) { if (invoke) reply(false, "blocked"); return; }
  const event = Object.freeze({ sender: w.webContents });
  if (!invoke) {
    if (p.channel === w._opts.listensOn) w.webContents._listens();
    for (const fn of [...(listeners.get(p.channel) || [])]) safely(() => fn(event, p.payload));
    return;
  }
  const fn = handlers.get(p.channel);
  if (!fn) return reply(false, `No handler registered for '${p.channel}'`);
  try { reply(true, await fn(event, p.payload)); }
  catch (e) { reply(false, e?.message || String(e)); }
}

// ---- windows ------------------------------------------------------------------
const windows = new Map();     // id -> BrowserWindow
let nextWin = 1;
export const nativeTheme = { themeSource: "system" };

// A morse-app:// page (an .html file app/shell.js serves) -> { page, query? };
// an https page only for the screenshot harness.
export function pageFor(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const page = /^\/([a-z]+)\.html$/.exec(u.pathname)?.[1];
  if (u.protocol === `${SCHEME}:` && u.host === "ui" && page && fileFor(u.pathname) && !u.hash && !u.username && !u.password) {
    return { page, ...(u.search.length > 1 && { query: u.search.slice(1) }) };
  }
  if (u.protocol === "https:" && process.env.MORSE_SHOTS === "1") return { url: u.href };
  return null;
}

const int = (v) => (Number.isFinite(v) ? Math.round(v) : undefined);
export const BOUNDS_SETTLE_MS = 300;

export class BrowserWindow extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.id = nextWin++;
    this._opts = opts;
    this._created = false; this._destroyed = false;
    this._visible = false; this._focused = false;
    this._bounds = { x: int(opts.x), y: int(opts.y), width: int(opts.width) ?? 800, height: int(opts.height) ?? 600 };
    this._top = opts.alwaysOnTop ? "floating" : false;
    this._allWorkspaces = false;
    this._mouse = null;
    this._loaded = null;
    this.webContents = new WebContents(this);
    windows.set(this.id, this);
  }

  // Before loadURL only: the host makes the window with these.
  setAlwaysOnTop(flag, level = "floating") { this._beforeCreate("setAlwaysOnTop"); this._top = flag ? (level === "screen-saver" ? "screen-saver" : "floating") : false; }
  setVisibleOnAllWorkspaces(flag) { this._beforeCreate("setVisibleOnAllWorkspaces"); this._allWorkspaces = !!flag; }
  _beforeCreate(what) { if (this._created) throw new Error(`${what} after loadURL: the host sets it when it makes the window`); }

  loadURL(url) {
    if (this._created || this._destroyed) throw new Error("a Morse window loads one page, once");
    const target = pageFor(url);
    if (!target) throw new Error(`not a Morse page: ${url}`);
    const o = this._opts, b = this._bounds;
    const theme = nativeTheme.themeSource === "light" || nativeTheme.themeSource === "dark" ? nativeTheme.themeSource : undefined;
    this._created = true;
    this._visible = o.show !== false;
    this._loaded = new Promise((resolve, reject) => {
      this.webContents.once("did-finish-load", resolve);
      this.once("closed", () => reject(new Error("the window closed before its page loaded")));
    });
    this._loaded.catch(() => {});
    this._call("win.create", {
      ...target, width: b.width, height: b.height, ...(b.x !== undefined && b.y !== undefined && { x: b.x, y: b.y }),
      show: o.show !== false, frame: o.frame !== false, transparent: !!o.transparent,
      ...(typeof o.backgroundColor === "string" && { backgroundColor: o.backgroundColor }),
      resizable: o.resizable !== false, focusable: o.focusable !== false, skipTaskbar: !!o.skipTaskbar,
      ...(Number.isFinite(o.minWidth) && Number.isFinite(o.minHeight) && { minWidth: Math.round(o.minWidth), minHeight: Math.round(o.minHeight) }),
      ...(o.reportBounds === true && { reportBounds: true }),
      alwaysOnTop: this._top, allWorkspaces: this._allWorkspaces, acceptFirstMouse: !!o.acceptFirstMouse,
      ...(typeof o.title === "string" && { title: o.title }), ...(theme && { theme }),
    });
    if (this._mouse) this._call("win.setIgnoreMouseEvents", this._mouse);
    // Placed by the host (no x, y given): learn where.
    if (b.x === undefined || b.y === undefined) this.getBoundsFresh().catch(() => {});
    return this._loaded;
  }

  _call(m, p = {}) {
    if (!this._created || this._destroyed) return;
    fire(m, { id: this.id, ...p });
  }

  setBounds(b = {}) {
    const next = { ...this._bounds };
    for (const k of ["x", "y", "width", "height"]) if (int(b[k]) !== undefined) next[k] = int(b[k]);
    this._bounds = next;
    if (next.x !== undefined && next.y !== undefined) this._call("win.setBounds", next);
  }
  getBounds() { return { ...this._bounds }; }
  async getBoundsFresh() {
    const r = await request("win.getBounds", { id: this.id });
    if (r && ["x", "y", "width", "height"].every((k) => Number.isFinite(r[k]))) this._bounds = { x: r.x, y: r.y, width: r.width, height: r.height };
    return this.getBounds();
  }
  setIgnoreMouseEvents(ignore, { forward = false } = {}) {
    this._mouse = { ignore: !!ignore, forward: !!forward };
    this._call("win.setIgnoreMouseEvents", this._mouse);
  }
  setFocusable(focusable) { this._call("win.setFocusable", { focusable: !!focusable }); }
  setShape(rects) { this._call("win.setShape", { rects: Array.isArray(rects) ? rects : [] }); }
  show() { if (!this._created) { this._opts = { ...this._opts, show: true }; return; } this._visible = true; this._call("win.show"); }
  showInactive() { if (!this._created) { this._opts = { ...this._opts, show: true }; return; } this._visible = true; this._call("win.showInactive"); }
  hide() { if (!this._created) { this._opts = { ...this._opts, show: false }; return; } this._visible = false; this._focused = false; this._call("win.hide"); }
  focus() { this._call("win.focus"); }
  blur() { this._call("win.blur"); }
  isVisible() { return !this._destroyed && this._visible; }
  isFocused() { return !this._destroyed && this._focused; }
  isDestroyed() { return this._destroyed; }
  // The host's own word on visible and focused, for code that must not act on a stale copy.
  async syncState() {
    if (!this._created || this._destroyed) return;
    const s = await request("win.state", { id: this.id });
    if (!s || typeof s !== "object") return;
    if (s.destroyed === true) return this._closed();
    if (typeof s.visible === "boolean") this._visible = s.visible;
    if (typeof s.focused === "boolean") this._focused = s.focused;
  }
  destroy() {
    if (this._destroyed) return;
    this._call("win.destroy");
    this._closed();
  }
  close() { this.destroy(); }

  _closed() {
    if (this._destroyed) return;
    this._destroyed = true; this._visible = false; this._focused = false;
    clearTimeout(this._settle);
    windows.delete(this.id);
    this.emit("closed");
  }
  _event(type) {
    if (this._destroyed) return;
    if (type === "did-finish-load") {
      if (!this._opts.listensOn) this.webContents._listens();
      this.webContents.emit("did-finish-load");
    }
    else if (type === "ready-to-show") this.emit("ready-to-show");
    else if (type === "focus") { this._focused = true; this.emit("focus"); }
    else if (type === "blur") { this._focused = false; this.emit("blur"); }
    else if (type === "closed") this._closed();
    // The person moved or resized it (only for a window made with reportBounds).
    // A drag sends many: once they stop for BOUNDS_SETTLE_MS, the host is asked
    // where it is now, and "moved" (as Electron says) goes out once.
    else if (type === "bounds") {
      clearTimeout(this._settle);
      this._settle = setTimeout(() => {
        this.getBoundsFresh().then(() => { if (!this._destroyed) this.emit("moved"); }, () => {});
      }, BOUNDS_SETTLE_MS);
      this._settle.unref?.();
    }
  }
}

// What waits for a page to listen, at most: only a page that never starts gets there.
export const HELD_MAX = 1024;

class WebContents extends EventEmitter {
  // Messages sent before the page listens are kept and go to it in order once
  // it does: the host has no page to give them to yet, and the page has no one
  // to hear them. Morse opened by the person draws the bar within a third of a
  // second, sooner than its page is there. The page listens once it has loaded,
  // or, for a window made with `listensOn`, once it sends that message.
  constructor(win) { super(); this._win = win; this._held = []; }
  _listens() {
    const held = this._held;
    this._held = null;
    for (const p of held || []) this._win._call("win.send", p);
  }
  get id() { return this._win.id; }
  isDestroyed() { return this._win._destroyed; }
  send(channel, payload) {
    if (typeof channel !== "string") throw new TypeError("channel must be a string");
    const msg = { channel, ...(payload !== undefined && { payload }) };
    if (!this._held) this._win._call("win.send", msg);
    else if (this._held.length < HELD_MAX) this._held.push(JSON.parse(JSON.stringify(msg))); // as it is now
    else log(`window ${this._win.id}: its page never listened; dropped ${channel}`);
  }
  // The screenshot harness only (the host refuses these outside it).
  executeJavaScript(js) { return request("win.eval", { id: this._win.id, js: String(js) }); }
  async capturePage() { return imageFromPng(Buffer.from(String(await request("win.capture", { id: this._win.id })), "base64")); }
  sendInputEvent({ type, keyCode } = {}) {
    // The host presses and lets go of the key in one step (keyDown, char, keyUp).
    if (type !== "keyDown") return Promise.resolve();
    return request("win.input", { id: this._win.id, type: "key", key: String(keyCode) });
  }
  insertText(text) { return this.executeJavaScript(`document.execCommand("insertText", false, ${JSON.stringify(String(text))})`); }
}

// ---- screen -------------------------------------------------------------------
// The displays and the pointer, as of the last screen.update() / screen.cursor().
const FALLBACK_DISPLAY = { id: 0, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, primary: true };
let displays = [FALLBACK_DISPLAY];
let pointer = { x: 0, y: 0 };
const isRect = (r) => r && ["x", "y", "width", "height"].every((k) => Number.isFinite(r[k]));

function setDisplays(list) {
  const ok = (Array.isArray(list) ? list : []).filter((d) => d && isRect(d.bounds) && isRect(d.workArea)).map((d) => ({
    id: d.id, bounds: { ...d.bounds }, workArea: { ...d.workArea },
    scaleFactor: Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1, primary: d.primary === true,
    ...(isRect(d.pixelBounds) && { pixelBounds: { ...d.pixelBounds } }),
  }));
  if (ok.length) displays = ok;
}
const distance = (p, r) => Math.hypot(Math.max(r.x - p.x, 0, p.x - (r.x + r.width)), Math.max(r.y - p.y, 0, p.y - (r.y + r.height)));
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const nearestTo = (p, key = "bounds") => displays.reduce((best, d) => (distance(p, d[key]) < distance(p, best[key]) ? d : best));
const pixelsOf = (d) => d.pixelBounds || d.bounds;

export const screen = {
  getCursorScreenPoint: () => ({ ...pointer }),
  getAllDisplays: () => displays.map((d) => ({ ...d })),
  getPrimaryDisplay: () => ({ ...(displays.find((d) => d.primary) || displays[0]) }),
  getDisplayNearestPoint: (p) => ({ ...nearestTo(p) }),
  getDisplayMatching(r) {
    const best = displays.reduce((a, d) => (overlap(r, d.bounds) > overlap(r, a.bounds) ? d : a));
    return { ...(overlap(r, best.bounds) > 0 ? best : nearestTo({ x: r.x + r.width / 2, y: r.y + r.height / 2 })) };
  },
  // Windows: physical pixels (window bounds from the OS) to DIPs and back, as
  // Electron's screen did: by the display the rectangle is on, from its pixel
  // and DIP origins and its scale.
  screenToDipRect(_win, r) {
    const d = displays.reduce((a, x) => (overlap(r, pixelsOf(x)) > overlap(r, pixelsOf(a)) ? x : a));
    const on = overlap(r, pixelsOf(d)) > 0 ? d : displays.reduce((a, x) => (distance(r, pixelsOf(x)) < distance(r, pixelsOf(a)) ? x : a));
    const px = pixelsOf(on), s = on.pixelBounds ? on.scaleFactor : 1;
    return { x: Math.round(on.bounds.x + (r.x - px.x) / s), y: Math.round(on.bounds.y + (r.y - px.y) / s), width: Math.round(r.width / s), height: Math.round(r.height / s) };
  },
  dipToScreenPoint(p) {
    const d = nearestTo(p);
    const px = pixelsOf(d), s = d.pixelBounds ? d.scaleFactor : 1;
    return { x: Math.round(px.x + (p.x - d.bounds.x) * s), y: Math.round(px.y + (p.y - d.bounds.y) * s) };
  },
  // The pointer now, from the host.
  async cursor() {
    const c = await request("screen.cursor", {});
    if (c && Number.isFinite(c.x) && Number.isFinite(c.y)) pointer = { x: c.x, y: c.y };
    return { ...pointer };
  },
  // The pointer and the displays now, from the host.
  async update() {
    const [, list] = await Promise.all([screen.cursor(), request("screen.displays", {})]);
    setDisplays(list);
  },
};

// ---- images -------------------------------------------------------------------
class NativeImage {
  constructor({ rgba = null, png = null, width = 0, height = 0 } = {}) { this._rgba = rgba; this._png = png; this._size = { width, height }; this._template = false; }
  setTemplateImage(on) { this._template = !!on; }
  isTemplateImage() { return this._template; }
  isEmpty() { return !(this._rgba?.length || this._png?.length); }
  getSize() { return { ...this._size }; }
  toPNG() { if (!this._png) throw new Error("only a PNG image can be read back"); return Buffer.from(this._png); }
  toDataURL() { return this._png ? `data:image/png;base64,${this._png.toString("base64")}` : ""; }
}
const PNG_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/;
function imageFromPng(buf) {
  // The size is in the PNG's IHDR chunk.
  const ok = buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47;
  return new NativeImage({ png: ok ? buf : null, width: ok ? buf.readUInt32BE(16) : 0, height: ok ? buf.readUInt32BE(20) : 0 });
}

export const nativeImage = {
  // Raw RGBA pixels, width × height × 4 bytes.
  createFromBitmap(buf, { width, height } = {}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || buf?.length !== width * height * 4) throw new Error("a bitmap is width × height × 4 bytes");
    return new NativeImage({ rgba: Buffer.from(buf), width, height });
  },
  createFromDataURL(url) {
    const m = PNG_URL.exec(typeof url === "string" ? url : "");
    return m ? imageFromPng(Buffer.from(m[1], "base64")) : new NativeImage();
  },
  createEmpty: () => new NativeImage(),
};

// ---- tray and menus -------------------------------------------------------------
let tray = null;
let menuItems = new Map();     // id -> template item with a click, for the menu last set
let menuGen = 0;

export const Menu = { buildFromTemplate: (template) => ({ items: Array.isArray(template) ? template : [] }) };

function menuFor(menu) {
  const gen = ++menuGen, clicks = new Map();
  let n = 0;
  const walk = (items) => items.filter(Boolean).map((it) => {
    if (it.type === "separator") return { label: "", type: "separator" };
    const out = { label: String(it.label ?? ""), enabled: it.enabled !== false, type: it.type === "checkbox" ? "checkbox" : "normal" };
    if (it.type === "checkbox") out.checked = !!it.checked;
    if (typeof it.accelerator === "string") out.accelerator = it.accelerator;
    const sub = Array.isArray(it.submenu) ? it.submenu : it.submenu?.items;
    if (sub) out.submenu = walk(sub);
    else {
      out.id = `${gen}.${n++}`;
      if (typeof it.click === "function") clicks.set(out.id, it);
    }
    return out;
  });
  return { items: walk(menu?.items || []), clicks };
}
function trayItem(id) {
  const it = menuItems.get(id);
  if (it && it.enabled !== false) it.click({ ...it, ...(it.type === "checkbox" && { checked: !it.checked }) });
}

export class Tray extends EventEmitter {
  constructor(image) {
    super();
    if (!(image instanceof NativeImage) || !image._rgba) throw new Error("the tray icon is a bitmap (nativeImage.createFromBitmap)");
    this._image = image; this._tooltip = ""; this._made = false;
    tray = this;
    // Made once this tick's setToolTip has run: the host takes both together.
    queueMicrotask(() => this._make());
  }
  _make() {
    if (this._made) return;
    this._made = true;
    const img = this._image;
    fire("tray.create", { rgba: img._rgba.toString("base64"), width: img._size.width, height: img._size.height, template: img._template, tooltip: this._tooltip });
  }
  setToolTip(text) {
    if (this._made) throw new Error("setToolTip right after new Tray: the host takes the tooltip with the icon");
    this._tooltip = String(text);
  }
  setContextMenu(menu) {
    this._make();
    const { items, clicks } = menuFor(menu);
    menuItems = clicks;
    fire("tray.setMenu", { items });
  }
  popUpContextMenu() { this._make(); fire("tray.popUp", {}); }
  isDestroyed() { return false; }
}

// ---- shortcuts, clipboard, notifications, links ----------------------------------
const shortcuts = new Map();   // accelerator -> fn
export const globalShortcut = {
  // true when the shortcut is Morse's now (another app may hold it).
  async register(accelerator, fn) {
    const key = String(accelerator);
    shortcuts.set(key, fn); // before the answer, so an unregister meanwhile wins
    const ok = await request("shortcut.register", { accelerator: key }).catch((e) => { log("shortcut", e?.message || e); return false; });
    if (ok !== true && shortcuts.get(key) === fn) shortcuts.delete(key);
    return ok === true;
  },
  unregister(accelerator) { shortcuts.delete(String(accelerator)); fire("shortcut.unregister", { accelerator: String(accelerator) }); },
  unregisterAll() { shortcuts.clear(); fire("shortcut.unregisterAll", {}); },
  isRegistered: (accelerator) => shortcuts.has(String(accelerator)),
};

export const clipboard = {
  writeText: (text) => request("clipboard.writeText", { text: String(text) }).then(() => {}),
};

const notes = new Map();       // id -> Notification, the last few shown
let nextNote = 1;
export class Notification extends EventEmitter {
  static isSupported() { return true; }
  constructor({ title = "", body = "", silent = false } = {}) {
    super();
    this.id = `n${nextNote++}`;
    this.title = String(title); this.body = String(body); this.silent = !!silent;
  }
  show() {
    notes.set(this.id, this);
    if (notes.size > 32) notes.delete(notes.keys().next().value);
    fire("notify.show", { id: this.id, title: this.title, body: this.body, silent: this.silent });
  }
}

export const shell = {
  // https only (the host checks again).
  openExternal(url) {
    let ok = false;
    try { ok = new URL(url).protocol === "https:"; } catch {}
    return ok ? request("app.openExternal", { url: String(url) }).then(() => {}) : Promise.reject(new Error("only https links open"));
  },
};

// Electron's, as far as the shell uses it; the host answers, so a promise.
export const systemPreferences = {
  // macOS: may Morse use other apps' buttons and menus (Accessibility)?
  // prompt, when not: Morse is added to that list in System Settings and the
  // list opens, for the person to turn it on. Other systems: always true.
  isTrustedAccessibilityClient: (prompt = false) => request("perm.accessibility", { ask: prompt === true }).then((r) => r?.trusted === true),
};

// ---- updates ----------------------------------------------------------------------
// electron-updater's autoUpdater, as far as app/updater.js uses it, over update.*.
class AutoUpdater extends EventEmitter {
  constructor() {
    super();
    this.autoDownload = true; this.autoInstallOnAppQuit = true;
    this.allowPrerelease = false; this.allowDowngrade = false;
    this.forceDevUpdateConfig = false; this.logger = null;
    this._url = undefined; this._found = null; this._downloaded = null; this._downloading = null; this._installing = false;
  }
  // Another feed (MORSE_UPDATE_URL): the host still checks the signature.
  setFeedURL(opts) { const url = typeof opts === "string" ? opts : opts?.url; this._url = url ? String(url) : undefined; }
  async checkForUpdates() {
    this.emit("checking-for-update");
    let r;
    try { r = await request("update.check", this._url ? { url: this._url } : {}); }
    catch (e) { this._fail(e); throw e; }
    if (!r?.available) {
      const info = { version: app.getVersion() };
      this.emit("update-not-available", info);
      return { isUpdateAvailable: false, updateInfo: info };
    }
    const found = { version: String(r.version || "") };
    this._found = found;
    this.emit("update-available", { ...found });
    const downloadPromise = this.autoDownload ? this.downloadUpdate().catch(() => {}) : null; // a failure is emitted as "error"
    return { isUpdateAvailable: true, updateInfo: { ...found }, downloadPromise };
  }
  downloadUpdate() {
    const found = this._found;
    if (!found) return Promise.reject(new Error("no update to download"));
    if (this._downloaded?.version === found.version) { this.emit("update-downloaded", { ...found }); return Promise.resolve(); }
    this._downloading ||= request("update.download", {}).then(
      () => { this._downloading = null; this._downloaded = found; this.emit("update-downloaded", { ...found }); },
      (e) => { this._downloading = null; this._fail(e); throw e; },
    );
    return this._downloading;
  }
  // Resolves once the host has the install in hand; it then quits (and, for a restart, starts the new Morse).
  // Morse's own third argument: { background: true } opens the new Morse without
  // bringing it to the front (macOS), for the restart Morse does by itself.
  async quitAndInstall(_isSilent, isForceRunAfter, { background = false } = {}) {
    if (!this._downloaded) throw new Error("no update has been downloaded");
    this._installing = true;
    const restart = !!isForceRunAfter;
    try { await request("update.install", { restart, ...(restart && background === true && { background: true }) }); }
    catch (e) { this._installing = false; throw e; }
  }
  _installsOnQuit() { return this.autoInstallOnAppQuit && !!this._downloaded && !this._installing; }
  _fail(e) {
    try { this.logger?.error?.(e); } catch {}
    if (this.listenerCount("error")) this.emit("error", e);
  }
}
export const autoUpdater = new AutoUpdater();

// ---- app ----------------------------------------------------------------------------
let ready = null, quitting = false, userData = null;

class App extends EventEmitter {
  // host.hello, then the displays and the pointer.
  whenReady() {
    return (ready ||= (async () => {
      const h = await request("host.hello", {});
      info = h && typeof h === "object" ? h : {};
      await screen.update().catch((e) => log("screen", e?.message || e));
    })());
  }
  get isPackaged() { return info.isPackaged === true; }
  get argv() { return Array.isArray(info.argv) ? info.argv.map(String) : []; }
  get resourcesPath() { return typeof info.resourcesPath === "string" ? info.resourcesPath : ""; }
  // ms since the epoch when the host started again after installing an update.
  get restartMark() { return Number.isFinite(info.restartMark) ? info.restartMark : null; }
  getName() { return "Morse"; }
  getVersion() { return typeof info.version === "string" ? info.version : "0.0.0"; }
  getPath(name) {
    if (name !== "userData") throw new Error(`app.getPath("${name}") isn't available in the shell`);
    if (userData) return userData;
    if (typeof info.userData !== "string" || !info.userData) throw new Error("app.getPath before app.whenReady");
    return info.userData;
  }
  setPath(name, p) {
    if (name !== "userData") throw new Error(`app.setPath("${name}") isn't available in the shell`);
    userData = String(p);
  }
  getLoginItemSettings() { return { wasOpenedAtLogin: info.openedAtLogin === true }; }
  setLoginItemSettings({ openAtLogin, args = [] } = {}) { fire("app.setLoginItem", { openAtLogin: !!openAtLogin, args: args.map(String) }); }
  // Morse's own processes: this shell, the host and the web views it can name.
  async pids() {
    const list = await request("app.pids", {}).catch((e) => { log("pids", e?.message || e); return []; });
    return [process.pid, ...(Array.isArray(list) ? list.filter((p) => Number.isInteger(p) && p > 0) : [])];
  }
  // The app in front, as the OS knows it at once: { pid, name, path } or null
  // (Linux, or the host couldn't tell). Not Electron's: the host has it in
  // microseconds, where the service's lookup runs a program each time.
  // besideMorse (macOS): when Morse itself is in front, the app the person was
  // in instead; activate makes that app the active one again.
  async frontmost({ besideMorse = false, activate = false } = {}) {
    const opts = besideMorse === true ? { besideMorse: true, ...(activate === true && { activate: true }) } : {};
    const f = await request("app.frontmost", opts).catch((e) => { log("frontmost", e?.message || e); return null; });
    if (!f || !Number.isInteger(f.pid) || f.pid <= 0) return null;
    const text = (v) => (typeof v === "string" && v ? v.slice(0, 4096) : null);
    return { pid: f.pid, name: text(f.name), path: text(f.path) };
  }
  // Make the app with this pid the active one, its windows in front (macOS;
  // false elsewhere, or when it couldn't).
  async activateApp(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const r = await request("app.activate", { pid }).catch((e) => { log("activate", e?.message || e); return null; });
    return r?.activated === true;
  }
  // The OS's icon for a file or app, at 32 px (Electron's "normal").
  async getFileIcon(file, { size = "normal" } = {}) {
    const px = { small: 16, normal: 32, large: 48 }[size] || 32;
    const url = await request("app.fileIcon", { path: String(file), size: px });
    return nativeImage.createFromDataURL(url);
  }
  // The host quits, and so does this process, with this exit code (the
  // screenshot harness; no "before-quit").
  exit(code = 0) {
    quitting = true;
    (async () => {
      if (conn?.open) await request("app.quit", {}).catch(() => {});
      exit(code);
    })();
  }
  // As Electron's: "before-quit" first (main.js runs its own quit there and
  // calls this again when done); then an update that is ready installs, the
  // host quits, and so does this process.
  quit() {
    if (quitting) return;
    const e = newEvent();
    safely(() => this.emit("before-quit", e));
    if (e.defaultPrevented) return;
    quitting = true;
    (async () => {
      if (conn?.open) {
        if (autoUpdater._installsOnQuit()) await request("update.install", { restart: false }).catch((err) => log("update", err?.message || err));
        await request("app.quit", {}).catch(() => {});
      }
      exit(0);
    })();
  }
}
export const app = new App();

// For tests: what the shim holds right now.
export const _state = { windows, get tray() { return tray; }, shortcuts, handlers, listeners };
