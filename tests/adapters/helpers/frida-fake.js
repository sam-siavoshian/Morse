// A small stand-in for Frida's script runtime, and for the two UI systems the
// in-window views build into where this Linux test machine has neither: the
// Objective-C runtime with AppKit (macOS) and user32/comctl32 (Windows). The
// view agent source (src/adapters/native/view.js) runs against it unchanged,
// in a vm context, so its placement, events, layout and clean-up are checked
// here; a run on a real Mac and a real Windows PC is still what proves the
// calls themselves.

import vm from "node:vm";
import { VIEW_AGENT_SOURCE } from "../../../src/adapters/native/view.js";

// ---- memory and pointers -------------------------------------------------------
export function makeRuntime({ platform, arch = "x64", pid = 4242 }) {
  const mem = new DataView(new ArrayBuffer(1 << 22));
  let brk = 0x1000;
  const exportsByName = new Map();   // name -> FP
  const impls = new Map();           // address -> fn
  let nextFake = 0x70000000;

  class FP {
    constructor(v) { this.v = Number(v); }
    isNull() { return this.v === 0; }
    toString() { return "0x" + this.v.toString(16); }
    equals(o) { return !!o && Number(o.v) === this.v; }
    add(n) { return new FP(this.v + Number(n)); }
    toInt32() { return this.v | 0; }
    toUInt32() { return this.v >>> 0; }
    readS32() { return mem.getInt32(this.v, true); }
    readU32() { return mem.getUint32(this.v, true); }
    writeS32(n) { mem.setInt32(this.v, n, true); return this; }
    writeU32(n) { mem.setUint32(this.v, n >>> 0, true); return this; }
    readUtf8String() {
      let s = [], i = this.v;
      while (mem.getUint8(i)) s.push(mem.getUint8(i++));
      return Buffer.from(s).toString("utf8");
    }
    readUtf16String(n = Infinity) {
      let s = "", i = this.v;
      for (let k = 0; k < n; k++) { const c = mem.getUint16(i, true); if (!c) break; s += String.fromCharCode(c); i += 2; }
      return s;
    }
  }
  const NULL = new FP(0);
  const alloc = (n) => { const p = new FP(brk); brk += Math.max(8, (n + 7) & ~7); if (brk >= mem.byteLength) throw new Error("fake memory full"); return p; };
  const Memory = {
    alloc,
    allocUtf8String(s) { const b = Buffer.from(String(s), "utf8"); const p = alloc(b.length + 1); b.forEach((x, i) => mem.setUint8(p.v + i, x)); mem.setUint8(p.v + b.length, 0); return p; },
    allocUtf16String(s) { s = String(s); const p = alloc((s.length + 1) * 2); for (let i = 0; i < s.length; i++) mem.setUint16(p.v + i * 2, s.charCodeAt(i), true); mem.setUint16(p.v + s.length * 2, 0, true); return p; },
  };
  const writeUtf16 = (p, s, max) => { const n = Math.min(s.length, max - 1); for (let i = 0; i < n; i++) mem.setUint16(p.v + i * 2, s.charCodeAt(i), true); mem.setUint16(p.v + n * 2, 0, true); return n; };
  const fake = () => new FP(nextFake += 0x10);
  const define = (name, fn) => { const p = fake(); impls.set(p.v, fn); exportsByName.set(name, p); return p; };

  function NativeFunction(p, ret, args) {
    const fn = impls.get(Number(p?.v));
    if (!fn) throw new Error("fake NativeFunction: nothing at " + p);
    // failOnce(what): makes the next call of that function, or of that ObjC method, throw.
    const name = [...exportsByName].find(([, x]) => x.v === p.v)?.[0];
    return (...a) => { if (rt.fails && rt.nameOf(name, a) === rt.fails) { rt.fails = null; throw new Error("on purpose: " + name); } return fn(...a); };
  }
  // The script's own functions. unload() is what Frida does when Morse dies: it says so to
  // whoever asked (Script.bindWeak), then frees them, and calling one is the app's crash.
  const ending = [];
  let freed = false;
  function NativeCallback(fn) { const p = fake(); p.__cb = (...a) => { if (freed) throw new Error("the app ran freed memory: it would have crashed"); return fn(...a); }; return p; }
  const unload = () => { for (const fn of ending.splice(0)) fn(); freed = true; hooks.length = 0; };
  const hooks = [];
  const Interceptor = { attach(p, h) { const rec = { p, h, detach() { const i = hooks.indexOf(rec); if (i >= 0) hooks.splice(i, 1); } }; hooks.push(rec); return rec; } };
  let currentTid = 1;
  const modules = new Map();
  const moduleOf = (name, names) => ({ name, findExportByName: (n) => (names.includes(n) ? exportsByName.get(n) || null : null) });
  const Process = {
    platform, arch, id: pid, pointerSize: 8,
    enumerateModules: () => [],
    findModuleByName: (n) => modules.get(n) || null,
    getModuleByName: (n) => { const m = modules.get(n); if (!m) throw new Error("no module " + n); return m; },
    getCurrentThreadId: () => currentTid,
  };
  const Module = { findGlobalExportByName: (n) => exportsByName.get(n) || null, load: (n) => Process.getModuleByName(n) };

  const sent = [], reports = [], installed = new Map();
  const context = vm.createContext({
    NativePointer: FP, NULL, ptr: (n) => new FP(n), Memory, NativeFunction, NativeCallback, Interceptor, Process, Module,
    Script: { bindWeak: (value, fn) => ending.push(fn) }, uint64: (n) => Number(n),
    Thread: { sleep: () => rt.meanwhile() },
    setTimeout, clearTimeout, Promise, JSON, Math, Map, Set, Array, Object, String, Number, Error, Function,
    send: (m) => sent.push(m),
    report: (level, id, text) => reports.push({ level, id, text }),
    installed,
    compile: (params, src) => Function(...params, src),
    kitFor: () => ({ kit: true }),
  });
  const rt = {
    fails: null, failOnce(what) { rt.fails = what; }, nameOf: (name) => name,
    meanwhile() {}, // what the app's main thread does while the script sleeps
    FP, NULL, Memory, mem, define, writeUtf16, fake, hooks, modules, moduleOf, sent, reports, installed, context,
    setThread(t) { currentTid = t; },
    unload,
    load() { vm.runInContext(VIEW_AGENT_SOURCE + "\n;globalThis.__view = { installView, __viewWidgets, __viewsSettled, __viewToolkit };", context); return context.__view; },
  };
  return rt;
}

export const tick = () => new Promise((r) => setImmediate(r));
export async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 5)); }
}

// ---- AppKit through the ObjC runtime ----------------------------------------------
export function fakeAppKit() {
  const rt = makeRuntime({ platform: "darwin" });
  const { FP, NULL, define } = rt;
  rt.modules.set("AppKit", rt.moduleOf("AppKit", []));
  const objs = new Map();    // address -> object
  const sels = new Map();    // name -> FP
  const selName = new Map(); // address -> name
  const classes = new Map(); // name -> class object
  const cstrCache = new Map();
  const cstr = (s) => cstrCache.get(s) || (cstrCache.set(s, rt.Memory.allocUtf8String(s)), cstrCache.get(s));
  const obj = (o) => (o && !o.isNull() ? objs.get(o.v) : null);
  const make = (cls, props = {}) => { const p = rt.fake(); const o = { p, cls, rc: 1, ...props }; objs.set(p.v, o); return o; };
  const isA = (o, name) => { for (let c = o.cls; c; c = c.superclass) if (c.name === name) return true; return false; };
  const ns = (s) => make(classes.get("NSString"), { value: String(s) }).p;
  const arr = (list) => make(classes.get("NSArray"), { items: list.map((x) => x.p) }).p;
  const world = { constraints: [], released: [], windows: [], app: null, accessories: [] };

  const M = {}; // class name -> { selector: fn(self, ...args) }, instance and class (prefix "+") methods
  const defClass = (name, sup, methods) => {
    const c = { name, superclass: sup ? classes.get(sup) : null, methods: methods || {}, isClass: true };
    const p = rt.fake(); c.p = p; objs.set(p.v, c); classes.set(name, c);
    return c;
  };
  const view = (cls, props = {}) => make(classes.get(cls), { subviews: [], superview: null, hidden: false, identifier: null, frame: [0, 0], ...props });
  const addSub = (parent, child) => { if (child.superview) removeSub(child); parent.subviews.push(child); child.superview = parent; };
  const removeSub = (child) => { const p = child.superview; if (p) { p.subviews = p.subviews.filter((x) => x !== child); if (p.arranged) p.arranged = p.arranged.filter((x) => x !== child); } child.superview = null; };
  const anchorOf = (v, attr) => make(classes.get("NSLayoutAnchor"), { view: v, attr }).p;

  defClass("NSObject", null, {
    "+alloc": (c) => make(c).p,
    init: (o) => o.p,
    retain: (o) => { o.rc++; return o.p; },
    release: (o) => { o.rc--; world.released.push(o); },
    self: (o) => o.p,
    "performSelectorOnMainThread:withObject:waitUntilDone:": (o, sel) => { onMain(() => findMethod(o, selName.get(sel.v))(o)); },
    "respondsToSelector:": (o, sel) => !!findMethod(o, selName.get(sel.v)),
    "isKindOfClass:": (o, c) => isA(o, obj(c).name) ? 1 : 0,
  });
  defClass("NSString", "NSObject", { "+stringWithUTF8String:": (c, p) => ns(p.readUtf8String()), UTF8String: (o) => rt.Memory.allocUtf8String(o.value) });
  defClass("NSArray", "NSObject", { count: (o) => o.items.length, "objectAtIndex:": (o, i) => o.items[Number(i)] });
  defClass("NSNotification", "NSObject", { object: (o) => o.object.p });
  defClass("NSApplication", "NSObject", {
    "+sharedApplication": () => world.app.p,
    keyWindow: () => world.key ? world.key.p : NULL,
    mainWindow: () => NULL,
    windows: () => arr(world.windows),
  });
  defClass("NSWindow", "NSObject", {
    contentView: (o) => o.content.p, title: (o) => ns(o.title), isVisible: () => 1,
    "addTitlebarAccessoryViewController:": (o, vc) => { const v = obj(vc); v.window = o; world.accessories.push(v); },
  });
  defClass("NSLayoutAnchor", "NSObject", {
    "constraintEqualToAnchor:constant:": (o, other, k) => make(classes.get("NSLayoutConstraint"), { a: o, b: obj(other), k }).p,
    "constraintEqualToAnchor:": (o, other) => make(classes.get("NSLayoutConstraint"), { a: o, b: obj(other), k: 0 }).p,
    "constraintGreaterThanOrEqualToConstant:": (o, k) => make(classes.get("NSLayoutConstraint"), { a: o, k, atLeast: true }).p,
  });
  defClass("NSLayoutConstraint", "NSObject", { "setActive:": (o, on) => { if (on) world.constraints.push(o); } });
  defClass("NSView", "NSObject", {
    "+alloc": (c) => view(c.name).p,
    subviews: (o) => arr(o.subviews), superview: (o) => (o.superview ? o.superview.p : NULL),
    "addSubview:": (o, v) => addSub(o, obj(v)), removeFromSuperview: (o) => removeSub(o),
    identifier: (o) => (o.identifier == null ? NULL : ns(o.identifier)), "setIdentifier:": (o, s) => { o.identifier = obj(s).value; },
    isHidden: (o) => (o.hidden ? 1 : 0), "setHidden:": (o, h) => { o.hidden = !!h; },
    "setTranslatesAutoresizingMaskIntoConstraints:": (o, on) => { o.autoresizing = !!on; },
    leadingAnchor: (o) => anchorOf(o, "leading"), trailingAnchor: (o) => anchorOf(o, "trailing"),
    centerYAnchor: (o) => anchorOf(o, "centerY"), widthAnchor: (o) => anchorOf(o, "width"),
    fittingSize: (o) => [120, 24], "setFrameSize:": (o, size) => { o.frame = size; },
  });
  defClass("NSStackView", "NSView", {
    orientation: (o) => o.orientation ?? 0, "setOrientation:": (o, n) => { o.orientation = Number(n); },
    "setSpacing:": (o, n) => { o.spacing = n; }, "setAlignment:": (o, n) => { o.alignment = Number(n); },
    arrangedSubviews: (o) => arr(o.arranged || []),
    "addArrangedSubview:": (o, v) => { o.arranged = o.arranged || []; const c = obj(v); addSub(o, c); o.arranged.push(c); },
    "insertArrangedSubview:atIndex:": (o, v, i) => { o.arranged = o.arranged || []; const c = obj(v); addSub(o, c); o.arranged.splice(Number(i), 0, c); },
  });
  defClass("NSControl", "NSView", {
    "setTarget:": (o, t) => { o.target = obj(t); }, "setAction:": (o, s) => { o.action = selName.get(s.v); },
    stringValue: (o) => ns(o.value ?? ""), "setStringValue:": (o, s) => { o.value = obj(s).value; },
    "setDelegate:": (o, d) => { o.delegate = obj(d); },
  });
  defClass("NSButton", "NSControl", {
    "+buttonWithTitle:target:action:": (c, t, target, sel) => view("NSButton", { title: obj(t).value, target: obj(target), action: selName.get(sel.v), rc: 1 }).p,
    "+checkboxWithTitle:target:action:": (c, t, target, sel) => view("NSButton", { title: obj(t).value, target: obj(target), action: selName.get(sel.v), checkbox: true, state: 0 }).p,
    title: (o) => ns(o.title), "setTitle:": (o, s) => { o.title = obj(s).value; },
    state: (o) => o.state || 0, "setState:": (o, n) => { o.state = Number(n); },
  });
  defClass("NSTextField", "NSControl", {
    "+labelWithString:": (c, s) => view("NSTextField", { value: obj(s).value, editable: false }).p,
    "+textFieldWithString:": (c, s) => view("NSTextField", { value: obj(s).value, editable: true }).p,
    isEditable: (o) => (o.editable ? 1 : 0), "setPlaceholderString:": (o, s) => { o.placeholder = obj(s).value; },
  });
  defClass("NSTitlebarAccessoryViewController", "NSObject", {
    "setView:": (o, v) => { o.view = obj(v); }, "setLayoutAttribute:": (o, n) => { o.layout = Number(n); },
    removeFromParentViewController: (o) => { world.accessories = world.accessories.filter((x) => x !== o); o.window = null; },
  });

  function findMethod(o, name) {
    if (o.isClass) { for (let c = o; c; c = c.superclass) if (c.methods["+" + name]) return c.methods["+" + name]; return null; }
    for (let c = o.cls; c; c = c.superclass) { if (c.methods[name]) return c.methods[name]; if (c.imps?.[name]) return c.imps[name]; }
    return null;
  }
  define("objc_msgSend", (self, sel, ...args) => {
    const o = obj(self), name = selName.get(sel.v);
    if (!o) throw new Error(`message ${name} to nil or a stranger`);
    const m = findMethod(o, name);
    if (!m) throw new Error(`${o.isClass ? "+" : ""}[${o.isClass ? o.name : o.cls.name} ${name}]: unrecognized selector`);
    return m(o, ...args);
  });
  define("objc_getClass", (p) => classes.get(p.readUtf8String())?.p || NULL);
  define("sel_registerName", (p) => { const n = p.readUtf8String(); if (!sels.has(n)) { const s = rt.fake(); sels.set(n, s); selName.set(s.v, n); } return sels.get(n); });
  define("object_getClassName", (o) => cstr(obj(o).isClass ? obj(o).name : obj(o).cls.name));
  define("objc_allocateClassPair", (sup, name) => { const c = defClass(name.readUtf8String(), obj(sup).name, {}); c.imps = {}; return c.p; });
  define("class_addMethod", (cls, sel, imp) => { const c = obj(cls); const n = selName.get(sel.v); c.imps[n] = (o, ...a) => imp.__cb(o.p, sel, ...a); return 1; });
  define("objc_registerClassPair", () => {});
  define("class_getMethodImplementation", (cls, sel) => { const m = obj(cls).methods[selName.get(sel.v)], p = rt.fake(); p.__cb = (self) => m(obj(self)); return p; });
  define("class_replaceMethod", (cls, sel, imp) => { obj(cls).imps[selName.get(sel.v)] = (o, ...a) => imp.__cb(o.p, sel, ...a); return NULL; });
  // The main thread's work: one after the other, as soon as it is free.
  const queue = [];
  const next = () => queue.shift()?.();
  const onMain = (job) => { queue.push(job); setImmediate(next); };
  define("dispatch_async_f", (q, ctx, cb) => onMain(() => cb.__cb(ctx)));
  define("dispatch_time", () => 0);
  define("dispatch_semaphore_create", () => { const p = rt.fake(); world.signals = 0; return p; });
  define("dispatch_semaphore_signal", () => {}).__cb = () => { world.signals++; };
  define("dispatch_semaphore_wait", () => { while (!world.signals && queue.length) next(); world.signals--; return 0; });
  rt.meanwhile = next;
  rt.nameOf = (name, a) => (name === "objc_msgSend" ? selName.get(a[1].v) : name);
  define("_dispatch_main_q", () => {});

  // The app: a window whose content view holds a toolbar row (an NSStackView
  // with two buttons and a search field) and a plain panel with a button laid
  // out by frames.
  world.app = make(classes.get("NSApplication"));
  const content = view("NSView");
  const toolbar = view("NSStackView", { orientation: 0, identifier: "toolbar" });
  const compose = view("NSButton", { title: "Compose", identifier: "compose" });
  const archive = view("NSButton", { title: "Archive" });
  const search = view("NSTextField", { value: "secret search words", editable: true });
  for (const v of [compose, archive, search]) { addSub(toolbar, v); (toolbar.arranged ||= []).push(v); }
  const panel = view("NSView", { identifier: "panel" });
  const send = view("NSButton", { title: "Send" });
  addSub(panel, send);
  addSub(content, toolbar); addSub(content, panel);
  const win = make(classes.get("NSWindow"), { content, title: "Mail" });
  world.windows.push(win); world.key = win;
  Object.assign(world, { content, toolbar, compose, archive, search, panel, send, win });

  // What the person does.
  const callAction = (control, name) => {
    const t = control.target, imp = t && findMethod(t, name);
    if (!imp) throw new Error("no action " + name);
    return imp(t, control.p);
  };
  world.click = (b) => { if (b.checkbox) b.state = b.state ? 0 : 1; return callAction(b, b.action); };
  world.type = (f, text) => { f.value = text; if (f.delegate) { const imp = findMethod(f.delegate, "controlTextDidChange:"); imp(f.delegate, make(classes.get("NSNotification"), { object: f }).p); } };
  world.enter = (f) => callAction(f, f.action);
  world.byId = (id) => { const walk = (v) => { if (v.identifier === id) return v; for (const k of v.subviews || []) { const f = walk(k); if (f) return f; } return null; }; return walk(content) || world.accessories.map((a) => a.view && walk(a.view)).find(Boolean) || null; };
  return { rt, world, obj };
}

// ---- Win32 windows -------------------------------------------------------------
export function fakeWin32() {
  const rt = makeRuntime({ platform: "windows" });
  const { FP, NULL, define } = rt;
  const W = new Map();     // hwnd address -> window
  let nextId = 1;
  const UI_TID = 7;
  const names = [];
  const def = (name, fn) => { names.push(name); define(name, fn); };
  const win = (cls, props = {}) => { const p = rt.fake(); const w = { p, cls, text: "", parent: null, kids: [], x: 0, y: 0, w: 0, h: 0, visible: true, alive: true, subs: [], id: 0, check: 0, font: NULL, ...props }; W.set(p.v, w); if (w.parent) w.parent.kids.push(w); return w; };
  const of = (p) => (p && !p.isNull() ? W.get(p.v) : null);
  const screen = (w) => { let x = 0, y = 0; for (let c = w; c; c = c.parent) { x += c.x; y += c.y; } return { x, y }; };
  const world = { destroyed: [], posted: 0 };

  // Messages through each window's subclass chain, newest first, then the window's own.
  const depth = new Map();
  function dispatch(w, msg, wp, lp, i = w.subs.length - 1) {
    if (i < 0) return w.proc ? w.proc(msg, wp, lp) : NULL;
    const prev = depth.get(w.p.v);
    depth.set(w.p.v, i);
    try { const s = w.subs[i]; return s.cb.__cb(w.p, msg, wp, lp, s.id, s.ref); }
    finally { depth.set(w.p.v, prev); }
  }
  const font = rt.fake(), stockFont = rt.fake();
  def("EnumWindows", (cb, lp) => { for (const w of W.values()) if (!w.parent && w.alive) if (!cb.__cb(w.p, lp)) break; return 1; });
  def("GetWindowThreadProcessId", (h, pp) => { const w = of(h); if (!w) return 0; if (pp && !pp.isNull()) pp.writeU32(w.pid ?? rt.context.Process.id); return UI_TID; });
  def("IsWindowVisible", (h) => (of(h)?.visible ? 1 : 0));
  def("IsWindow", (h) => (of(h)?.alive ? 1 : 0));
  def("GetWindow", (h, cmd) => {
    const w = of(h); if (!w) return NULL;
    if (cmd === 5) return w.kids[0]?.p || NULL;
    if (cmd === 2) { const sib = w.parent ? w.parent.kids : []; return sib[sib.indexOf(w) + 1]?.p || NULL; }
    if (cmd === 4) return w.owner?.p || NULL;
    return NULL;
  });
  def("GetForegroundWindow", () => world.main.p);
  def("GetClassNameW", (h, buf, n) => rt.writeUtf16(buf, of(h).cls, n));
  def("GetWindowTextLengthW", (h) => of(h).text.length);
  def("GetWindowTextW", (h, buf, n) => rt.writeUtf16(buf, of(h).text, n));
  def("SetWindowTextW", (h, s) => { of(h).text = s.readUtf16String(); return 1; });
  def("GetDlgCtrlID", (h) => of(h).id);
  def("GetParent", (h) => of(h)?.parent?.p || NULL);
  def("CreateWindowExW", (ex, cls, text, style, x, y, w, h, parent, menu, inst) => {
    const c = win(cls.readUtf16String().toUpperCase() === "BUTTON" ? "Button" : cls.readUtf16String().toUpperCase() === "STATIC" ? "Static" : "Edit", { text: text.readUtf16String(), style, ex, parent: of(parent), x, y, w, h, morse: true });
    return c.p;
  });
  def("DestroyWindow", (h) => { const w = of(h); w.alive = false; if (w.parent) w.parent.kids = w.parent.kids.filter((k) => k !== w); world.destroyed.push(w); return 1; });
  def("ShowWindow", (h, cmd) => { of(h).visible = cmd !== 0; return 1; });
  def("SendMessageW", (h, msg, wp, lp) => {
    const w = of(h);
    if (msg === 0x30) { w.font = wp; return NULL; }
    if (msg === 0x31) return w.font;
    if (msg === 0xF1) { w.check = wp.toInt32(); return NULL; }
    if (msg === 0xF0) return new FP(w.check);
    if (msg === 0x1501) { w.cue = lp.readUtf16String(); return new FP(1); }
    return dispatch(w, msg, wp, lp);
  });
  def("PostMessageW", (h, msg) => {
    world.posted++;
    // The window's thread wakes, and asks for its next message.
    setImmediate(() => { rt.setThread(UI_TID); for (const hk of [...rt.hooks]) hk.h.onEnter?.call({}, []); rt.setThread(1); });
    return 1;
  });
  def("GetWindowRect", (h, r) => { const w = of(h), s = screen(w); r.writeS32(s.x); r.add(4).writeS32(s.y); r.add(8).writeS32(s.x + w.w); r.add(12).writeS32(s.y + w.h); return 1; });
  def("GetClientRect", (h, r) => { const w = of(h); r.writeS32(0); r.add(4).writeS32(0); r.add(8).writeS32(w.w); r.add(12).writeS32(w.h); return 1; });
  def("MapWindowPoints", (from, to, pts, n) => { const t = screen(of(to)); for (let i = 0; i < n; i++) { const q = pts.add(i * 8); q.writeS32(q.readS32() - t.x); q.add(4).writeS32(q.add(4).readS32() - t.y); } return 0; });
  def("MoveWindow", (h, x, y, w, hh) => { Object.assign(of(h), { x, y, w, h: hh }); return 1; });
  def("GetDC", () => rt.fake());
  def("ReleaseDC", () => 1);
  def("GetDpiForWindow", () => 96);
  def("SelectObject", () => rt.fake());
  def("GetTextExtentPoint32W", (dc, s, n, size) => { size.writeS32(7 * n); size.add(4).writeS32(15); return 1; });
  def("GetStockObject", () => stockFont);
  def("SetWindowSubclass", (h, cb, id, ref) => { of(h).subs.push({ cb, id, ref }); return 1; });
  def("RemoveWindowSubclass", (h, cb, id) => { const w = of(h); w.subs = w.subs.filter((s) => !(s.cb.equals(cb) && s.id.equals(id))); return 1; });
  def("DefSubclassProc", (h, msg, wp, lp) => { const w = of(h); return dispatch(w, msg, wp, lp, (depth.get(w.p.v) ?? w.subs.length) - 1); });
  def("GetModuleHandleW", () => rt.fake());
  for (const n of ["GetMessageW", "PeekMessageW", "MsgWaitForMultipleObjectsEx"]) def(n, () => 0);

  const user = ["EnumWindows", "GetWindowThreadProcessId", "IsWindowVisible", "IsWindow", "GetWindow", "GetForegroundWindow", "GetClassNameW", "GetWindowTextLengthW", "GetWindowTextW", "SetWindowTextW", "GetDlgCtrlID", "GetParent", "CreateWindowExW", "DestroyWindow", "ShowWindow", "SendMessageW", "PostMessageW", "GetWindowRect", "GetClientRect", "MapWindowPoints", "MoveWindow", "GetDC", "ReleaseDC", "GetDpiForWindow", "GetMessageW", "PeekMessageW", "MsgWaitForMultipleObjectsEx"];
  rt.modules.set("user32.dll", rt.moduleOf("user32.dll", user));
  rt.modules.set("gdi32.dll", rt.moduleOf("gdi32.dll", ["SelectObject", "GetTextExtentPoint32W", "GetStockObject"]));
  rt.modules.set("comctl32.dll", rt.moduleOf("comctl32.dll", ["SetWindowSubclass", "RemoveWindowSubclass", "DefSubclassProc"]));
  rt.modules.set("kernel32.dll", rt.moduleOf("kernel32.dll", ["GetModuleHandleW"]));

  // The app: a main window 800x600 at (100, 100) holding a toolbar panel with
  // two buttons, and a text field with what the person typed. Its own WM_SIZE
  // stretches the toolbar and moves the second button to the right edge.
  const main = win("NotesMain", { text: "Notes", x: 100, y: 100, w: 800, h: 600 });
  const toolbar = win("ToolbarPanel", { parent: main, x: 0, y: 0, w: 800, h: 40, id: 100, font });
  const newBtn = win("Button", { parent: toolbar, text: "New", x: 8, y: 8, w: 60, h: 24, id: 101 });
  const delBtn = win("Button", { parent: toolbar, text: "Delete", x: 76, y: 8, w: 70, h: 24, id: 102 });
  const body = win("Edit", { parent: main, text: "private note text", x: 0, y: 40, w: 800, h: 560, id: 200 });
  toolbar.proc = (msg) => { if (msg === 5) { toolbar.w = main.w; } return NULL; };
  main.proc = (msg) => { if (msg === 5) { dispatch(toolbar, 5, NULL, NULL); delBtn.x = 76; } return NULL; };
  Object.assign(world, { main, toolbar, newBtn, delBtn, body, font });

  const morseKids = (w) => w.kids.filter((k) => k.morse);
  world.morseKids = morseKids;
  world.click = (b) => { if ((b.style & 0xF) === 3) b.check = b.check ? 0 : 1; return dispatch(b.parent, 0x111, new FP((0 << 16) | b.id), b.p); };
  world.type = (e, text) => { e.text = text; return dispatch(e.parent, 0x111, new FP(0x300 << 16), e.p); };
  world.enter = (e) => dispatch(e, 0x102, new FP(13), NULL);
  world.resize = (w, width, height) => { w.w = width; w.h = height; return dispatch(w, 5, NULL, NULL); };
  return { rt, world, W };
}
