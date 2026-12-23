// In-window views on Windows: real Win32 child controls (BUTTON, STATIC,
// EDIT) made children of the app's own window, in the app's own font.
//
// Win32 has no layout boxes, so Morse lays its controls out itself, beside an
// anchor control (before or after it, centred on it), or inside an anchor
// window at its start or end, or with no anchor at the top right of the
// window's client area. It lays them out again each time that window is
// resized, after the app has moved its own controls.
//
// Win32 windows belong to the thread that made them: everything runs on that
// thread, caught as it next asks for a message (GetMessageW / PeekMessageW),
// and a WM_NULL posted to the window makes sure it asks. Clicks and typing
// arrive as WM_COMMAND at the controls' parent, read through a subclass
// (SetWindowSubclass); Return in a field, through one on the field.
//
// Apps whose controls aren't windows (WPF, WinUI, Qt, Electron, games) have
// none of this to build into; there the agent uses an overlay part.

// Frida agent source, appended to the view source. Uses __viewCore,
// __viewDone, installed and report.
export const WIN32_VIEW_SOURCE = String.raw`
// ---- Win32 (src/adapters/native/view-win32.js) ------------------------------
var __w32Api = null;
var __w32Keep = [];   // subclass procedures: alive while any window might call them
var __w32In = new Set();   // the windows Morse's controls are in, one entry per view: { h }
function __win32() {
  if (__w32Api) return __w32Api;
  if (Process.platform !== "windows") return null;
  var user = Process.findModuleByName("user32.dll");
  if (!user) return null;
  var gdi = Process.findModuleByName("gdi32.dll") || Module.load("gdi32.dll");
  var cc = Process.findModuleByName("comctl32.dll") || Module.load("comctl32.dll");
  var abi = Process.arch === "ia32" ? "stdcall" : "default";
  function f(mod, names, ret, args) {
    names = [].concat(names);
    for (var i = 0; i < names.length; i++) { var p = mod.findExportByName(names[i]); if (p) return new NativeFunction(p, ret, args, abi); }
    throw new Error("Win32 function not found: " + names[0]);
  }
  var P = "pointer", U = "uint32", I = "int";
  __w32Api = {
    abi: abi,
    user: user,
    enumWindows: f(user, "EnumWindows", I, [P, P]),
    threadPid: f(user, "GetWindowThreadProcessId", U, [P, P]),
    isVisible: f(user, "IsWindowVisible", I, [P]),
    isWindow: f(user, "IsWindow", I, [P]),
    getWindow: f(user, "GetWindow", P, [P, U]),
    foreground: f(user, "GetForegroundWindow", P, []),
    className: f(user, "GetClassNameW", I, [P, P, I]),
    textLength: f(user, "GetWindowTextLengthW", I, [P]),
    getText: f(user, "GetWindowTextW", I, [P, P, I]),
    setText: f(user, "SetWindowTextW", I, [P, P]),
    ctrlId: f(user, "GetDlgCtrlID", I, [P]),
    parent: f(user, "GetParent", P, [P]),
    create: f(user, "CreateWindowExW", P, [U, P, P, U, I, I, I, I, P, P, P, P]),
    destroy: f(user, "DestroyWindow", I, [P]),
    show: f(user, "ShowWindow", I, [P, I]),
    send: f(user, "SendMessageW", P, [P, U, P, P]),
    letGo: f(user, "RegisterWindowMessageW", U, [P])(Memory.allocUtf16String("MorseLetGo")),
    post: f(user, "PostMessageW", I, [P, U, P, P]),
    windowRect: f(user, "GetWindowRect", I, [P, P]),
    clientRect: f(user, "GetClientRect", I, [P, P]),
    mapPoints: f(user, "MapWindowPoints", I, [P, P, P, U]),
    move: f(user, "MoveWindow", I, [P, I, I, I, I, I]),
    getDC: f(user, "GetDC", P, [P]),
    releaseDC: f(user, "ReleaseDC", I, [P, P]),
    dpi: (function () { try { return f(user, "GetDpiForWindow", U, [P]); } catch (e) { return null; } })(),
    select: f(gdi, "SelectObject", P, [P, P]),
    extent: f(gdi, "GetTextExtentPoint32W", I, [P, P, I, P]),
    stockObject: f(gdi, "GetStockObject", P, [I]),
    subclass: f(cc, ["SetWindowSubclass"], I, [P, P, P, P]),
    unsubclass: f(cc, ["RemoveWindowSubclass"], I, [P, P, P]),
    defSubclass: f(cc, ["DefSubclassProc"], P, [P, U, P, P]),
    instance: f(Process.getModuleByName("kernel32.dll"), "GetModuleHandleW", P, [P])(NULL),
  };
  Script.bindWeak(__w32Api, __w32LetGo);
  return __w32Api;
}

// The script is ending (Morse was killed, or its connection dropped) and its
// functions with it: a window that still had one of them would run freed
// memory. Each view is asked, by a message of our own, to go on its window's
// thread. SendMessage returns when it has, and that thread is out of our code.
function __w32LetGo() {
  Array.from(__w32In).forEach(function (v) { try { if (__w32Api.isWindow(v.h)) __w32Api.send(v.h, __w32Api.letGo, NULL, NULL); } catch (e) {} });
}

var __w32Queue = [];
var __w32Hooks = [];
// Run fn on the thread that owns hwnd: the next time it asks for a message.
function __onWin32(hwnd, fn, ms) {
  var w = __win32();
  var tid = w.threadPid(hwnd, NULL);
  return new Promise(function (resolve, reject) {
    var job = { tid: tid, fn: fn, resolve: resolve, reject: reject, done: false };
    job.timer = setTimeout(function () { if (!job.done) { job.done = true; reject(new Error("the app's window thread didn't run Morse's code within " + ((ms || 5000) / 1000) + " s (is it busy?)")); } }, ms || 5000);
    __w32Queue.push(job);
    if (!__w32Hooks.length) {
      ["GetMessageW", "PeekMessageW", "GetMessageA", "PeekMessageA", "MsgWaitForMultipleObjectsEx", "MsgWaitForMultipleObjects"].forEach(function (nm) {
        var p = w.user.findExportByName(nm);
        if (!p) return;
        try { __w32Hooks.push(Interceptor.attach(p, { onEnter: function () { __w32Run(Process.getCurrentThreadId()); } })); } catch (e) {}
      });
      if (!__w32Hooks.length) { job.done = true; clearTimeout(job.timer); __w32Queue.splice(__w32Queue.indexOf(job), 1); reject(new Error("couldn't reach the app's window thread")); return; }
    }
    // An idle thread waits inside GetMessage: a message wakes it so it asks again.
    w.post(hwnd, 0 /* WM_NULL */, NULL, NULL);
  });
}
function __w32Run(tid) {
  if (!__w32Queue.length) return;
  var mine = __w32Queue.filter(function (j) { return j.tid === tid; });
  if (!mine.length) return;
  __w32Queue = __w32Queue.filter(function (j) { return j.tid !== tid; });
  mine.forEach(function (j) {
    if (j.done) return;
    j.done = true; clearTimeout(j.timer);
    try { j.resolve(j.fn()); } catch (e) { j.reject(e); }
  });
  if (!__w32Queue.length) setTimeout(function () { if (!__w32Queue.length) __w32Hooks.splice(0).forEach(function (h) { try { h.detach(); } catch (e) {} }); }, 0);
}

function __w32Str(w, fn, h, max) {
  var buf = Memory.alloc(((max || 256) + 1) * 2);
  var n = fn(h, buf, max || 256);
  return n > 0 ? buf.readUtf16String(n) : "";
}
function __w32Class(w, h) { return __w32Str(w, w.className, h, 128); }
function __w32Text(w, h) {
  // A control's caption, never what the person typed into a field.
  if (/^(Edit|RichEdit|RICHEDIT)/i.test(__w32Class(w, h))) return null;
  var n = w.textLength(h);
  return n > 0 && n < 400 ? __w32Str(w, w.getText, h, n + 1) : null;
}
function __w32Name(w, h) { var id = w.ctrlId(h); return id > 0 ? "id:" + id : null; }
function __w32Kids(w, h) {
  var out = [], k = w.getWindow(h, 5 /* GW_CHILD */);
  while (!k.isNull() && out.length < 400) { out.push(k); k = w.getWindow(k, 2 /* GW_HWNDNEXT */); }
  return out;
}
function __w32Rect(w, h, inside) {
  // { left, top, right, bottom } of h, in inside's client coordinates.
  var r = Memory.alloc(16);
  w.windowRect(h, r);
  if (inside) w.mapPoints(NULL, inside, r, 2);
  return { left: r.readS32(), top: r.add(4).readS32(), right: r.add(8).readS32(), bottom: r.add(12).readS32() };
}
function __w32Window(w) {
  var pid = Process.id, found = [];
  var cb = new NativeCallback(function (h) {
    var p = Memory.alloc(4);
    w.threadPid(h, p);
    if (p.readU32() === pid && w.isVisible(h) && w.getWindow(h, 4 /* GW_OWNER */).isNull()) found.push(h);
    return 1;
  }, "int", ["pointer", "pointer"], w.abi);
  w.enumWindows(cb, NULL);
  var front = w.foreground();
  return found.filter(function (h) { return h.equals(front); })[0] || found[0] || null;
}
function __w32Describe(w, h, depth, budget) {
  var d = { type: __w32Class(w, h) };
  var name = __w32Name(w, h);
  if (name) d.name = name;
  var text = __w32Text(w, h);
  if (text) d.label = text.slice(0, 60);
  if (!w.isVisible(h)) d.hidden = true;
  if (depth > 0 && budget.n > 0) {
    var kids = __w32Kids(w, h);
    if (kids.length) d.children = kids.slice(0, 40).map(function (k) { budget.n--; return __w32Describe(w, k, depth - 1, budget); });
  }
  return d;
}
function __w32Find(w, root, an) {
  var hits = [], queue = [root], seen = 0;
  while (queue.length && seen < 5000) {
    var h = queue.shift(); seen++;
    var ok = true;
    if (an.type && __w32Class(w, h) !== an.type) ok = false;
    if (ok && an.name && __w32Name(w, h) !== an.name) ok = false;
    if (ok && an.label) { var t = __w32Text(w, h); if (!t || t.indexOf(an.label) < 0) ok = false; }
    if (ok) hits.push(h);
    queue.push.apply(queue, __w32Kids(w, h));
  }
  return hits[an.index || 0] || null;
}

function __w32ViewWidgets(depth) {
  var w = __win32();
  var win = __w32Window(w);
  if (!win) return Promise.resolve({ toolkit: "win32", window: null, note: "the app shows no window right now" });
  return __onWin32(win, function () {
    var kids = __w32Kids(w, win);
    var note = kids.length ? "Anchor on a control (type is its window class, name is id:<control id>). With no anchor, a view goes at the top right of the window." : "This window has no child controls: the app draws its own (WPF, WinUI, Qt, a game). Use a ui overlay part.";
    return { toolkit: "win32", window: { title: __w32Text(w, win), tree: __w32Describe(w, win, depth, { n: 400 }) }, note: note };
  });
}

function __w32InstallView(spec) {
  var w = __win32();
  var act = spec.action;
  var made = [];        // every control Morse made, in order
  var procs = [];       // [hwnd, proc, id] subclasses to remove
  var commands = new Map();   // control -> fn(code)
  var container = null, anchor = null, place = null, root = null, font = NULL, scale = 1, inApp = null;
  var WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000, WS_TABSTOP = 0x00010000;
  var BM_GETCHECK = 0xF0, BM_SETCHECK = 0xF1, WM_SETFONT = 0x30, WM_GETFONT = 0x31, WM_COMMAND = 0x111, WM_SIZE = 0x5, WM_CHAR = 0x102, WM_NCDESTROY = 0x82;
  var wide = function (s) { return Memory.allocUtf16String(String(s == null ? "" : s)); };
  var core = __viewCore(spec, {
    run: function (fn) { return __onWin32(container, fn); },
    set: function (e, v) {
      if (e.type === "toggle") w.send(e.w, BM_SETCHECK, ptr(v ? 1 : 0), NULL);
      else { w.setText(e.w, wide(v)); e.text = String(v == null ? "" : v); layout(); }
    },
    get: function (e) {
      if (e.type === "toggle") return w.send(e.w, BM_GETCHECK, NULL, NULL).toInt32() === 1;
      return __w32Str(w, w.getText, e.w, Math.max(1, w.textLength(e.w)) + 1);
    },
    show: function (e, on) { w.show(e.w, on ? 5 /* SW_SHOW */ : 0 /* SW_HIDE */); },
  });
  function measure(text) {
    var dc = w.getDC(container), old = w.select(dc, font), size = Memory.alloc(8);
    var t = String(text || " ");
    w.extent(dc, wide(t), t.length, size);
    w.select(dc, old); w.releaseDC(container, dc);
    return { cx: size.readS32(), cy: size.add(4).readS32() };
  }
  function sizeOf(e) {
    var m = measure(e.text), s = scale;
    if (e.type === "button") return { w: m.cx + Math.round(24 * s), h: Math.max(m.cy + Math.round(10 * s), Math.round(23 * s)) };
    if (e.type === "entry") return { w: Math.max(Math.round(160 * s), m.cx + Math.round(12 * s)), h: m.cy + Math.round(8 * s) };
    if (e.type === "toggle") return { w: m.cx + Math.round(22 * s), h: Math.max(m.cy, Math.round(17 * s)) };
    return { w: m.cx + 2, h: m.cy };
  }
  // A group's size, and where each control goes (x, y from the group's corner).
  function arrange(g) {
    var gap = Math.round(6 * scale), along = 0, across = 0, row = g.horizontal;
    g.items.forEach(function (it) {
      it.size = it.group ? arrange(it.group) : sizeOf(it.e);
      along += (along ? gap : 0) + (row ? it.size.w : it.size.h);
      across = Math.max(across, row ? it.size.h : it.size.w);
    });
    var at = 0;
    g.items.forEach(function (it) {
      it.x = row ? at : 0;
      it.y = row ? Math.round((across - it.size.h) / 2) : at;
      at += (row ? it.size.w : it.size.h) + gap;
    });
    return row ? { w: along, h: across } : { w: across, h: along };
  }
  function moveAll(g, x, y) {
    g.items.forEach(function (it) {
      if (it.group) moveAll(it.group, x + it.x, y + it.y);
      else w.move(it.e.w, x + it.x, y + it.y, it.size.w, it.size.h, 1);
    });
  }
  // Where the whole view goes in the container, from the anchor as it is now.
  function layout() {
    if (!root || core.gone) return;
    var size = arrange(root), m = Math.round(8 * scale), x, y;
    if (anchor) {
      var r = __w32Rect(w, anchor, container);
      x = place === "before" ? r.left - m - size.w : r.right + m;
      y = r.top + Math.round((r.bottom - r.top - size.h) / 2);
    } else {
      var c = Memory.alloc(16);
      w.clientRect(container, c);
      x = place === "start" ? m : c.add(8).readS32() - size.w - m;
      y = m;
    }
    moveAll(root, x, y);
    return { x: x, y: y, w: size.w, h: size.h };
  }
  function subclass(h, proc) {
    var cb = new NativeCallback(proc, "pointer", ["pointer", "uint32", "pointer", "pointer", "pointer", "pointer"], w.abi);
    __w32Keep.push(cb);
    var id = ptr(0x4D4F0000 + procs.length);
    if (!w.subclass(h, cb, id, NULL)) throw new Error("couldn't listen to the app's window for clicks");
    procs.push([h, cb, id]);
  }
  function control(cls, style, exStyle, text) {
    var h = w.create(exStyle, wide(cls), wide(text), WS_CHILD | WS_VISIBLE | WS_TABSTOP | style, 0, 0, 10, 10, container, NULL, w.instance, NULL);
    if (h.isNull()) throw new Error("couldn't make a " + cls + " control in the app's window");
    w.send(h, WM_SETFONT, font, ptr(1));
    made.push(h);
    return h;
  }
  function build(list, horizontal) {
    var g = { horizontal: horizontal, items: [] };
    list.forEach(function (el) {
      var id = core.id(el);
      if (el.type === "group") { g.items.push({ group: build(el.elements, el.direction !== "column") }); return; }
      var e = { id: id, type: el.type, text: el.label || el.text || "" };
      if (el.type === "button") {
        e.w = control("BUTTON", 0 /* BS_PUSHBUTTON */, 0, e.text);
        var click = core.handler(e, "onClick", el);
        if (click) commands.set(e.w.toString(), function (code) { if (code === 0 /* BN_CLICKED */) click({ id: id }); });
      } else if (el.type === "label") {
        e.text = el.text || el.label || "";
        e.w = control("STATIC", 0x200 /* SS_CENTERIMAGE */, 0, e.text);
      } else if (el.type === "entry") {
        e.text = el.placeholder || el.text || "";
        e.w = control("EDIT", 0x80 /* ES_AUTOHSCROLL */, 0x200 /* WS_EX_CLIENTEDGE */, el.text || "");
        if (el.placeholder) w.send(e.w, 0x1501 /* EM_SETCUEBANNER */, ptr(1), wide(el.placeholder));
        var value = function () { return __w32Str(w, w.getText, e.w, Math.max(1, w.textLength(e.w)) + 1); };
        var change = core.handler(e, "onChange", el), submit = core.handler(e, "onSubmit", el);
        if (change) commands.set(e.w.toString(), function (code) { if (code === 0x300 /* EN_CHANGE */) change({ id: id, value: value() }); });
        if (submit) subclass(e.w, function (h, msg, wp, lp) {
          if (msg === WM_CHAR && wp.toUInt32() === 13) { if (!core.gone) submit({ id: id, value: value() }); return NULL; }
          return w.defSubclass(h, msg, wp, lp);
        });
      } else if (el.type === "toggle") {
        e.w = control("BUTTON", 3 /* BS_AUTOCHECKBOX */, 0, e.text);
        if (el.checked) w.send(e.w, BM_SETCHECK, ptr(1), NULL);
        var tog = core.handler(e, "onChange", el);
        if (tog) commands.set(e.w.toString(), function (code) { if (code === 0) tog({ id: id, value: w.send(e.w, BM_GETCHECK, NULL, NULL).toInt32() === 1 }); });
      }
      core.els.set(id, e);
      g.items.push({ e: e });
    });
    return g;
  }
  var ready = Promise.resolve().then(function () {
    var win = __w32Window(w);
    if (!win) throw new Error("the app shows no window to put the view in");
    container = win;
    return __onWin32(win, function () {
      if (core.gone) return { toolkit: "win32", reverted: true };
      place = act.place;
      if (act.anchor) {
        var hit = __w32Find(w, win, act.anchor);
        if (!hit) throw new Error("no control in the app's window matches the anchor " + JSON.stringify(act.anchor) + " (see native_inspect what=widgets)");
        if ((place === "start" || place === "end") && __w32Kids(w, hit).length) { container = hit; anchor = null; }
        else {
          var p = w.parent(hit);
          if (p.isNull()) throw new Error("the anchor is the window itself: anchor on a control inside it, or give place start or end");
          container = p; anchor = hit; place = place === "before" ? "before" : "after";
        }
      } else place = place === "start" ? "start" : "end";
      font = w.send(anchor || container, WM_GETFONT, NULL, NULL);
      if (font.isNull()) font = w.send(container, WM_GETFONT, NULL, NULL);
      if (font.isNull()) font = w.stockObject(17 /* DEFAULT_GUI_FONT */);
      scale = w.dpi ? (w.dpi(container) || 96) / 96 : 1;
      root = build(act.elements, true);
      // Clicks and typing come to the controls' parent; a resize moves them again.
      subclass(container, function (h, msg, wp, lp) {
        if (msg === w.letGo) { core.gone = true; takeOut(); return NULL; }
        if (msg === WM_COMMAND && !lp.isNull()) {
          var fn = commands.get(lp.toString());
          if (fn) { if (!core.gone) fn(wp.toUInt32() >>> 16); return NULL; }
        }
        var r = w.defSubclass(h, msg, wp, lp);
        if (msg === WM_SIZE) try { layout(); } catch (e) {}
        return r;
      });
      __w32In.add(inApp = { h: container });
      var at = layout();
      return { toolkit: "win32", in: __w32Class(w, container), place: place, at: at, elements: Array.from(core.els.keys()) };
    });
  }).then(core.runJs);
  function takeOut() {
    __w32In.delete(inApp);
    procs.splice(0).forEach(function (s) { try { w.unsubclass(s[0], s[1], s[2]); } catch (e) {} });
    made.splice(0).forEach(function (h) { w.destroy(h); });
    commands.clear();
    root = null;
  }
  installed.set(spec.id, {
    advanced: true,
    ready: ready,
    cleanup: function () {
      core.gone = true;
      // On the window's own thread; a window the app already closed took the controls with it.
      var out = function () { return container && w.isWindow(container) ? __onWin32(container, takeOut) : (procs.length = 0, made.length = 0, null); };
      __viewDone(ready.then(out, out));
    },
  });
}
`;
