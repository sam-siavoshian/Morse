// In-window views on macOS: AppKit's own controls (NSButton, NSTextField,
// NSStackView), built inside the app's window through the Objective-C runtime.
// Frida 17 no longer ships the ObjC bridge to scripts, so this talks to the
// runtime's C functions (objc_msgSend, sel_registerName, objc_getClass)
// directly. Everything runs on the app's main thread, as AppKit requires.
//
// Where it goes:
//   anchor inside an NSStackView      in the stack, before or after the anchor
//   anchor elsewhere                  beside the anchor, held there by Auto Layout
//   anchor that is an NSStackView     at its start or end
//   no anchor                         the window's title bar, at the right
//                                     (NSTitlebarAccessoryViewController)
//
// Clicks, Return in a field, typing and the work Morse sends to the main
// thread reach one small class Morse registers (MorseViewTarget...).
//
// When Morse is killed, or its connection drops, Frida ends this script and
// frees its functions while the views are still in the app: the next click
// would run freed memory. __akLetGo, called as the script ends, sees to it
// that the app holds nothing of Morse's by then.
//
// The controls are AppKit's own, so they follow the app's light or dark look,
// its accent colour and the system font. Most Mac apps are signed with the
// hardened runtime, which refuses an attach: those are reached through the
// shadow copy (src/targets/shadow.js).

// Frida agent source, appended to the view source. Uses __viewCore,
// __viewDone, installed and report.
export const APPKIT_VIEW_SOURCE = String.raw`
// ---- AppKit (src/adapters/native/view-appkit.js) ----------------------------
var __akApi = null;
var __akHandlers = new Map();   // sender pointer -> { tap?, change? }
var __akKeep = [];              // the target class's methods: alive as long as the class
var __akIn = new Set();         // what is in the app's windows: { o, out: the selector that takes it out }
var __akJobs = [];              // sent to the main thread and not begun
var __akCalls = 0, __akRunning = 0;   // times the app came into this script's functions, and those not back yet
var __akEnding = false;
function __appkit() {
  if (__akApi) return __akApi;
  if (Process.platform !== "darwin" || !Process.findModuleByName("AppKit")) return null;
  function ex(name) { var p = Module.findGlobalExportByName(name); if (!p) throw new Error("ObjC runtime function not found: " + name); return p; }
  var msgSend = ex("objc_msgSend"), fns = {}, sels = {}, classes = {};
  var a = {
    getClass: new NativeFunction(ex("objc_getClass"), "pointer", ["pointer"]),
    sel: new NativeFunction(ex("sel_registerName"), "pointer", ["pointer"]),
    className: new NativeFunction(ex("object_getClassName"), "pointer", ["pointer"]),
    allocPair: new NativeFunction(ex("objc_allocateClassPair"), "pointer", ["pointer", "pointer", "size_t"]),
    addMethod: new NativeFunction(ex("class_addMethod"), "bool", ["pointer", "pointer", "pointer", "pointer"]),
    registerPair: new NativeFunction(ex("objc_registerClassPair"), "void", ["pointer"]),
    dispatchAsync: new NativeFunction(ex("dispatch_async_f"), "void", ["pointer", "pointer", "pointer"]),
    mainQueue: ex("_dispatch_main_q"),
    // For __akLetGo, made beforehand: as the script ends it only has to use them.
    nothing: NULL,
    replaceMethod: new NativeFunction(ex("class_replaceMethod"), "pointer", ["pointer", "pointer", "pointer", "pointer"]),
    semaphore: new NativeFunction(ex("dispatch_semaphore_create"), "pointer", ["long"]),
    signal: ex("dispatch_semaphore_signal"),
    wait: new NativeFunction(ex("dispatch_semaphore_wait"), "long", ["pointer", "uint64"]),
    time: new NativeFunction(ex("dispatch_time"), "uint64", ["uint64", "int64"]),
    target: null,
    targetClass: null,
    methods: [], // of the target class: { sel, types }
  };
  a.S = function (name) { return sels[name] || (sels[name] = a.sel(Memory.allocUtf8String(name))); };
  a.C = function (name) {
    if (!classes[name]) { var c = a.getClass(Memory.allocUtf8String(name)); if (c.isNull()) throw new Error("no ObjC class " + name); classes[name] = c; }
    return classes[name];
  };
  // [obj sel:args...] with the C types of the result and each argument.
  a.msg = function (obj, sel, ret, types) {
    var key = JSON.stringify([ret, types || []]);
    var fn = fns[key] || (fns[key] = new NativeFunction(msgSend, ret, ["pointer", "pointer"].concat(types || [])));
    return fn.apply(null, [obj, a.S(sel)].concat(Array.prototype.slice.call(arguments, 4)));
  };
  a.onMain = function (obj, sel) { a.msg(obj, "performSelectorOnMainThread:withObject:waitUntilDone:", "void", ["pointer", "pointer", "bool"], a.S(sel), NULL, 0); };
  a.ns = function (s) { return a.msg(a.C("NSString"), "stringWithUTF8String:", "pointer", ["pointer"], Memory.allocUtf8String(String(s == null ? "" : s))); };
  a.js = function (o) { if (!o || o.isNull()) return null; var p = a.msg(o, "UTF8String", "pointer"); return p.isNull() ? null : p.readUtf8String(); };
  a.is = function (o, cls) { try { return !!a.msg(o, "isKindOfClass:", "bool", ["pointer"], a.C(cls)); } catch (e) { return false; } };
  a.can = function (o, sel) { return !!a.msg(o, "respondsToSelector:", "bool", ["pointer"], a.S(sel)); };
  a.type = function (o) { return a.className(o).readUtf8String(); };
  a.list = function (arr) {
    var out = [];
    if (!arr || arr.isNull()) return out;
    var n = Number(a.msg(arr, "count", "ulong"));
    for (var i = 0; i < n && i < 500; i++) out.push(a.msg(arr, "objectAtIndex:", "pointer", ["ulong"], i));
    return out;
  };
  a.nothing = new NativeFunction(ex("class_getMethodImplementation"), "pointer", ["pointer", "pointer"])(a.C("NSObject"), a.S("self"));
  ["removeFromSuperview", "removeFromParentViewController"].forEach(a.S);
  __akTarget(a);
  __akApi = a;
  Script.bindWeak(a, function () { __akLetGo(a); });
  return a;
}
// What the app calls: counted, and nothing once the script is ending.
function __akCall(fn) {
  return function (x, y, z) { __akCalls++; __akRunning++; try { if (!__akEnding) fn(x, y, z); } finally { __akRunning--; } };
}

// The script is ending. After this the app runs none of its functions, and
// what is left to do is done by the system's own code alone:
//   1. From here on our functions return at once.
//   2. Our methods become one of the system's that does nothing. The system
//      looks a method up as it calls it, so this goes for clicks and for what
//      the main thread was sent and has not begun.
//   3. The main thread may be in one of them. It is counted there, but for
//      the first and last few instructions: so it is asked to answer. It may
//      do that from inside a dialog one of them opened, so none may be running
//      when it is asked, and none have come in since. Half a second without
//      an answer is as good as one: nothing stays in a few instructions for
//      that long, so it is in the app's own code.
//      Waiting on would keep Frida in the app, and Morse coming back
//      meanwhile puts a second one in, which the app doesn't survive.
//   4. The views come out.
// Should one step fail, the others are still taken.
function __akLetGo(a) {
  __akEnding = true;
  var step = function (fn) { try { fn(); } catch (e) {} }, calls;
  do {
    while (__akRunning) Thread.sleep(0.05);
    calls = __akCalls;
    a.methods.forEach(function (m) { step(function () { a.replaceMethod(a.targetClass, m.sel, a.nothing, m.types); }); });
    var answered = false;
    step(function () { var done = a.semaphore(0); a.dispatchAsync(a.mainQueue, done, a.signal); a.wait(done, a.time(0, 5e8)); answered = true; });
    if (!answered) Thread.sleep(0.5);
  } while (__akRunning || calls !== __akCalls);
  __akIn.forEach(function (v) { step(function () { a.onMain(v.o, v.out); }); });
}

// The one object every control sends its action to, and the main thread's work goes to.
function __akTarget(a) {
  var name = "MorseViewTarget" + Process.id + "x" + Math.floor(Math.random() * 1e9);
  var cls = a.allocPair(a.C("NSObject"), Memory.allocUtf8String(name), 0);
  if (cls.isNull()) throw new Error("couldn't make the class Morse's controls send their clicks to");
  var fire = function (sender, kind) { var h = __akHandlers.get(sender.toString()); if (h && h[kind]) h[kind](); };
  var add = function (sel, types, args, fn) {
    var m = new NativeCallback(__akCall(fn), "void", args);
    __akKeep.push(m);
    a.methods.push({ sel: a.S(sel), types: Memory.allocUtf8String(types) });
    a.addMethod(cls, a.S(sel), m, a.methods[a.methods.length - 1].types);
  };
  add("morseTap:", "v@:@", ["pointer", "pointer", "pointer"], function (self, sel, sender) { fire(sender, "tap"); });
  add("controlTextDidChange:", "v@:@", ["pointer", "pointer", "pointer"], function (self, sel, note) { fire(a.msg(note, "object", "pointer"), "change"); });
  add("morseRun", "v@:", ["pointer", "pointer"], function () { var job = __akJobs.shift(); if (job) job(); });
  a.registerPair(cls);
  a.targetClass = cls;
  a.target = a.msg(a.msg(cls, "alloc", "pointer"), "init", "pointer");
}

// Run fn on the main thread, where AppKit must be used.
function __onAppKit(fn, ms) {
  var a = __appkit();
  return new Promise(function (resolve, reject) {
    if (__akEnding) throw new Error("Morse is gone");
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; reject(new Error("the app's main thread didn't run Morse's code within " + ((ms || 5000) / 1000) + " s (is it busy?)")); } }, ms || 5000);
    __akJobs.push(function () {
      if (done) return;
      done = true; clearTimeout(timer);
      try { resolve(fn()); } catch (e) { reject(e); }
    });
    a.onMain(a.target, "morseRun");
  });
}

function __akWindow(a) {
  var app = a.msg(a.C("NSApplication"), "sharedApplication", "pointer");
  var w = a.msg(app, "keyWindow", "pointer");
  if (w.isNull()) w = a.msg(app, "mainWindow", "pointer");
  if (w.isNull()) w = a.list(a.msg(app, "windows", "pointer")).filter(function (x) { return a.msg(x, "isVisible", "bool"); })[0] || NULL;
  return w.isNull() ? null : w;
}
function __akText(a, v) {
  if (a.is(v, "NSButton")) return a.js(a.msg(v, "title", "pointer"));
  // A label's text, never what the person typed into a field.
  if (a.is(v, "NSTextField") && !a.msg(v, "isEditable", "bool")) return a.js(a.msg(v, "stringValue", "pointer"));
  return null;
}
function __akName(a, v) {
  if (!a.can(v, "identifier")) return null;
  var id = a.js(a.msg(v, "identifier", "pointer"));
  return id && !/^_NS:/.test(id) ? id : null;
}
function __akDescribe(a, v, depth, budget) {
  var d = { type: a.type(v) };
  var name = __akName(a, v);
  if (name) d.name = name;
  var text = __akText(a, v);
  if (text) d.label = text.slice(0, 60);
  if (a.is(v, "NSStackView")) d.direction = Number(a.msg(v, "orientation", "long")) === 0 ? "row" : "column";
  if (a.msg(v, "isHidden", "bool")) d.hidden = true;
  if (depth > 0 && budget.n > 0) {
    var kids = a.list(a.msg(v, "subviews", "pointer"));
    if (kids.length) d.children = kids.slice(0, 40).map(function (k) { budget.n--; return __akDescribe(a, k, depth - 1, budget); });
  }
  return d;
}
function __akFind(a, root, an) {
  var hits = [], queue = [root], seen = 0;
  while (queue.length && seen < 5000) {
    var v = queue.shift(); seen++;
    var ok = true;
    if (an.type && a.type(v) !== an.type) ok = false;
    if (ok && an.name && __akName(a, v) !== an.name) ok = false;
    if (ok && an.label) { var t = __akText(a, v); if (!t || t.indexOf(an.label) < 0) ok = false; }
    if (ok) hits.push(v);
    queue.push.apply(queue, a.list(a.msg(v, "subviews", "pointer")));
  }
  return hits[an.index || 0] || null;
}

function __akViewWidgets(depth) {
  var a = __appkit();
  return __onAppKit(function () {
    var win = __akWindow(a);
    if (!win) return { toolkit: "appkit", window: null, note: "the app shows no window right now" };
    return { toolkit: "appkit", window: { title: a.js(a.msg(win, "title", "pointer")), tree: __akDescribe(a, a.msg(win, "contentView", "pointer"), depth, { n: 400 }) }, note: "With no anchor, a view goes in the window's title bar, at the right." };
  });
}

function __akInstallView(spec) {
  var a = __appkit();
  var act = spec.action;
  var owned = [];          // objects Morse holds a reference to: released when it's taken out
  var senders = [];        // the controls registered in __akHandlers
  var root = null, accessory = null, inApp = null;
  var own = function (o) { owned.push(o); return o; };
  var core = __viewCore(spec, {
    run: function (fn) { return __onAppKit(fn); },
    set: function (e, v) {
      if (e.type === "toggle") a.msg(e.w, "setState:", "void", ["long"], v ? 1 : 0);
      else if (e.type === "button") a.msg(e.w, "setTitle:", "void", ["pointer"], a.ns(v));
      else a.msg(e.w, "setStringValue:", "void", ["pointer"], a.ns(v));
    },
    get: function (e) {
      if (e.type === "toggle") return Number(a.msg(e.w, "state", "long")) === 1;
      if (e.type === "button") return a.js(a.msg(e.w, "title", "pointer"));
      return a.js(a.msg(e.w, "stringValue", "pointer"));
    },
    show: function (e, on) { a.msg(e.w, "setHidden:", "void", ["bool"], on ? 0 : 1); },
  });
  function listen(w, kind, fn) {
    var k = w.toString(), h = __akHandlers.get(k) || {};
    h[kind] = function () { if (!core.gone) fn(); };
    __akHandlers.set(k, h);
    senders.push(k);
  }
  function stack(horizontal) {
    var s = own(a.msg(a.msg(a.C("NSStackView"), "alloc", "pointer"), "init", "pointer"));
    a.msg(s, "setOrientation:", "void", ["long"], horizontal ? 0 : 1);
    a.msg(s, "setSpacing:", "void", ["double"], 6);
    // Centred across the row (a column: lined up at the start).
    a.msg(s, "setAlignment:", "void", ["long"], horizontal ? 10 : 5);
    return s;
  }
  function build(list, horizontal) {
    var box = stack(horizontal), target = a.target;
    list.forEach(function (el) {
      var id = core.id(el);
      var w, e = { id: id, type: el.type };
      if (el.type === "group") w = build(el.elements, el.direction !== "column");
      else if (el.type === "button") {
        w = own(a.msg(a.msg(a.C("NSButton"), "buttonWithTitle:target:action:", "pointer", ["pointer", "pointer", "pointer"], a.ns(el.label || el.text || ""), target, a.S("morseTap:")), "retain", "pointer"));
        var click = core.handler(e, "onClick", el);
        if (click) listen(w, "tap", function () { click({ id: id }); });
      } else if (el.type === "label") {
        w = own(a.msg(a.msg(a.C("NSTextField"), "labelWithString:", "pointer", ["pointer"], a.ns(el.text || el.label || "")), "retain", "pointer"));
      } else if (el.type === "entry") {
        w = own(a.msg(a.msg(a.C("NSTextField"), "textFieldWithString:", "pointer", ["pointer"], a.ns(el.text || "")), "retain", "pointer"));
        if (el.placeholder) a.msg(w, "setPlaceholderString:", "void", ["pointer"], a.ns(el.placeholder));
        var c = a.msg(a.msg(w, "widthAnchor", "pointer"), "constraintGreaterThanOrEqualToConstant:", "pointer", ["double"], 160);
        a.msg(c, "setActive:", "void", ["bool"], 1);
        var submit = core.handler(e, "onSubmit", el), change = core.handler(e, "onChange", el);
        var value = function () { return a.js(a.msg(w, "stringValue", "pointer")); };
        if (submit) { a.msg(w, "setTarget:", "void", ["pointer"], target); a.msg(w, "setAction:", "void", ["pointer"], a.S("morseTap:")); listen(w, "tap", function () { submit({ id: id, value: value() }); }); }
        if (change) { a.msg(w, "setDelegate:", "void", ["pointer"], target); listen(w, "change", function () { change({ id: id, value: value() }); }); }
      } else if (el.type === "toggle") {
        w = own(a.msg(a.msg(a.C("NSButton"), "checkboxWithTitle:target:action:", "pointer", ["pointer", "pointer", "pointer"], a.ns(el.label || el.text || ""), target, a.S("morseTap:")), "retain", "pointer"));
        if (el.checked) a.msg(w, "setState:", "void", ["long"], 1);
        var tog = core.handler(e, "onChange", el);
        if (tog) listen(w, "tap", function () { tog({ id: id, value: Number(a.msg(w, "state", "long")) === 1 }); });
      }
      a.msg(w, "setIdentifier:", "void", ["pointer"], a.ns(core.name(id)));
      e.w = w;
      core.els.set(id, e);
      a.msg(box, "addArrangedSubview:", "void", ["pointer"], w);
    });
    return box;
  }
  function pin(view, anchor, place) {
    // Beside the anchor in a view laid out by frames or constraints: Auto Layout holds it there.
    a.msg(view, "setTranslatesAutoresizingMaskIntoConstraints:", "void", ["bool"], 0);
    var gap = place === "before" ? -8 : 8;
    var mine = a.msg(view, place === "before" ? "trailingAnchor" : "leadingAnchor", "pointer");
    var theirs = a.msg(anchor, place === "before" ? "leadingAnchor" : "trailingAnchor", "pointer");
    a.msg(a.msg(mine, "constraintEqualToAnchor:constant:", "pointer", ["pointer", "double"], theirs, gap), "setActive:", "void", ["bool"], 1);
    a.msg(a.msg(a.msg(view, "centerYAnchor", "pointer"), "constraintEqualToAnchor:", "pointer", ["pointer"], a.msg(anchor, "centerYAnchor", "pointer")), "setActive:", "void", ["bool"], 1);
  }
  function indexIn(stackView, v) {
    var kids = a.list(a.msg(stackView, "arrangedSubviews", "pointer"));
    for (var i = 0; i < kids.length; i++) if (kids[i].equals(v)) return i;
    return kids.length;
  }
  var ready = __onAppKit(function () {
    var win = __akWindow(a);
    if (!win) throw new Error("the app shows no window to put the view in");
    if (core.gone) return { toolkit: "appkit", reverted: true };
    var place = act.place, where;
    if (act.anchor) {
      var anchor = __akFind(a, a.msg(win, "contentView", "pointer"), act.anchor);
      if (!anchor) throw new Error("no view in the app's window matches the anchor " + JSON.stringify(act.anchor) + " (see native_inspect what=widgets)");
      var parent = a.msg(anchor, "superview", "pointer");
      if (a.is(anchor, "NSStackView") && (place == null || place === "start" || place === "end")) {
        root = build(act.elements, Number(a.msg(anchor, "orientation", "long")) === 0);
        if (place === "start") a.msg(anchor, "insertArrangedSubview:atIndex:", "void", ["pointer", "long"], root, 0);
        else a.msg(anchor, "addArrangedSubview:", "void", ["pointer"], root);
        where = { in: a.type(anchor), place: place || "end" };
      } else if (!parent.isNull() && a.is(parent, "NSStackView")) {
        place = place === "before" ? "before" : "after";
        root = build(act.elements, Number(a.msg(parent, "orientation", "long")) === 0);
        var at = indexIn(parent, anchor);
        a.msg(parent, "insertArrangedSubview:atIndex:", "void", ["pointer", "long"], root, place === "before" ? at : at + 1);
        where = { in: a.type(parent), place: place };
      } else {
        if (parent.isNull()) throw new Error("the anchor isn't inside the window's views");
        place = place === "before" ? "before" : "after";
        root = build(act.elements, true);
        a.msg(parent, "addSubview:", "void", ["pointer"], root);
        pin(root, anchor, place);
        where = { in: a.type(parent), place: place, pinned: true };
      }
    } else {
      // The title bar, at the right: inside the window, out of the app's own layout.
      root = build(act.elements, true);
      var size = a.msg(root, "fittingSize", ["double", "double"]);
      a.msg(root, "setFrameSize:", "void", [["double", "double"]], [Math.max(1, size[0]), Math.max(1, size[1])]);
      accessory = a.msg(a.msg(a.C("NSTitlebarAccessoryViewController"), "alloc", "pointer"), "init", "pointer");
      a.msg(accessory, "setView:", "void", ["pointer"], root);
      a.msg(accessory, "setLayoutAttribute:", "void", ["long"], 2); // NSLayoutAttributeRight
      a.msg(win, "addTitlebarAccessoryViewController:", "void", ["pointer"], accessory);
      where = { in: "title bar", place: "end" };
    }
    a.msg(root, "setIdentifier:", "void", ["pointer"], a.ns(core.name()));
    __akIn.add(inApp = accessory ? { o: accessory, out: "removeFromParentViewController" } : { o: root, out: "removeFromSuperview" });
    return { toolkit: "appkit", in: where.in, place: where.place, elements: Array.from(core.els.keys()) };
  }).then(core.runJs);
  function takeOut() {
    __akIn.delete(inApp);
    if (accessory) { a.msg(accessory, "removeFromParentViewController", "void"); a.msg(accessory, "release", "void"); accessory = null; }
    else if (root) a.msg(root, "removeFromSuperview", "void");
    root = null;
    senders.forEach(function (k) { __akHandlers.delete(k); });
    owned.splice(0).forEach(function (o) { a.msg(o, "release", "void"); });
  }
  installed.set(spec.id, {
    advanced: true,
    ready: ready,
    cleanup: function () {
      core.gone = true;
      // Taken out on the main thread once it's built (or at once, if it never was).
      __viewDone(ready.then(function () { return __onAppKit(takeOut); }, function () { return __onAppKit(takeOut); }));
    },
  });
}
`;
