// In-window views: UI Morse builds INSIDE a native app's own window, with the
// app's own UI toolkit, instead of drawing an overlay window over it. The
// widgets are the toolkit's real ones, so they take the app's theme, fonts and
// colours by themselves, sit in the app's layout, move and resize with the
// window with no delay, and are part of its keyboard focus. Their events run
// the mod's own code inside the app (with the native kit: morse.backend for
// the Morse Backend, morse.fn / morse.call for the app's functions).
//
// A native part:
//   { kind:"native", action:{ kind:"view",
//       anchor?: { type?, name?, label?, index? },   // a widget in the app (native_inspect what=widgets)
//       place?:  "start" | "end" | "before" | "after",
//       elements: [element],
//       js?: "setup body (morse, view)" } }
// An element: { type, id?, label?, text?, placeholder?, checked?, direction?, elements?, onClick?, onChange?, onSubmit? }
//   type   button | label | entry | toggle | group (group holds `elements`, direction row | column)
//   onClick / onChange / onSubmit   a JS body run in the app as (morse, view, event)
// view (in every body): set(id, value), get(id) -> Promise, show(id, on), ids()
//
// Toolkits, found in the process (GTK first: a GTK app on macOS or Windows
// draws with GTK, not with AppKit or Win32):
//   GTK 3     Linux, and GTK apps anywhere         (this file)
//   AppKit    macOS, through the ObjC runtime      (view-appkit.js)
//   Win32     Windows, child controls of a window  (view-win32.js)
// Where none is loaded (Qt, WPF, WinUI, a game), the part fails with that
// reason and the agent uses an overlay part.

import { APPKIT_VIEW_SOURCE } from "./view-appkit.js";
import { WIN32_VIEW_SOURCE } from "./view-win32.js";

export const VIEW_ELEMENTS = ["button", "label", "entry", "toggle", "group"];
export const VIEW_PLACES = ["start", "end", "before", "after"];
const ID = /^[A-Za-z0-9._-]{1,48}$/;
const MAX_ELEMENTS = 60;

// { ok, errors } for a view action.
export function validateView(a) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!Array.isArray(a?.elements) || !a.elements.length) bad("a view needs `elements`: a list of button, label, entry, toggle or group");
  if (a?.place != null && !VIEW_PLACES.includes(a.place)) bad(`view.place must be one of ${VIEW_PLACES.join(", ")}`);
  if (a?.anchor != null) {
    const an = a.anchor;
    if (typeof an !== "object" || Array.isArray(an)) bad("view.anchor is { type?, name?, label?, index? }");
    else {
      if (![an.type, an.name, an.label].some((x) => typeof x === "string" && x)) bad("view.anchor needs type, name or label (see native_inspect what=widgets)");
      if (an.index != null && !(Number.isInteger(an.index) && an.index >= 0)) bad("view.anchor.index is a whole number from 0");
    }
  }
  if (a?.js != null && typeof a.js !== "string") bad("view.js is a JS body");
  const ids = new Set();
  let n = 0;
  const walk = (list, at, depth) => {
    if (depth > 6) { bad(`${at}: groups nest at most 6 deep`); return; }
    list.forEach((e, i) => {
      const w = `${at}[${i}]`;
      if (++n > MAX_ELEMENTS) { if (n === MAX_ELEMENTS + 1) bad(`a view holds at most ${MAX_ELEMENTS} elements`); return; }
      if (!e || typeof e !== "object") { bad(`${w} is not an element`); return; }
      if (!VIEW_ELEMENTS.includes(e.type)) { bad(`${w}.type must be one of ${VIEW_ELEMENTS.join(", ")}`); return; }
      if (e.id != null) {
        if (typeof e.id !== "string" || !ID.test(e.id)) bad(`${w}.id: letters, digits, . _ - (at most 48)`);
        else if (ids.has(e.id)) bad(`${w}.id "${e.id}" is used twice`);
        else ids.add(e.id);
      }
      for (const k of ["onClick", "onChange", "onSubmit"]) if (e[k] != null && typeof e[k] !== "string") bad(`${w}.${k} is a JS body`);
      if (e.onClick != null && e.type !== "button") bad(`${w}.onClick is for buttons`);
      if (e.onChange != null && e.type !== "toggle" && e.type !== "entry") bad(`${w}.onChange is for toggles and entries`);
      if (e.onSubmit != null && e.type !== "entry") bad(`${w}.onSubmit is for entries`);
      if (e.type === "group") {
        if (e.direction != null && e.direction !== "row" && e.direction !== "column") bad(`${w}.direction is row or column`);
        if (!Array.isArray(e.elements) || !e.elements.length) bad(`${w} needs elements`);
        else walk(e.elements, `${w}.elements`, depth + 1);
      }
    });
  };
  if (Array.isArray(a?.elements)) walk(a.elements, "view.elements", 0);
  return { ok: !errors.length, errors };
}

// The JS bodies a view carries, with the parameters each runs with, for
// code-check.js: [[path, body, params]].
export function viewBodies(a) {
  const out = [];
  if (typeof a?.js === "string") out.push(["js", a.js, ["morse", "view"]]);
  const walk = (list, at) => (list || []).forEach((e, i) => {
    for (const k of ["onClick", "onChange", "onSubmit"]) if (typeof e?.[k] === "string") out.push([`${at}[${i}].${k}`, e[k], ["morse", "view", "event"]]);
    if (e?.type === "group") walk(e.elements, `${at}[${i}].elements`);
  });
  walk(a?.elements, "elements");
  return out;
}

// ---- inside the app (Frida agent source, appended to agent.js) ----------------
// Uses the agent's report, send, compile, kitFor and installed.
export const VIEW_AGENT_SOURCE = String.raw`
// ---- in-window views (src/adapters/native/view.js) ---------------------------
var __viewPending = new Set();
function __viewDone(p) { var q = Promise.resolve(p).then(function () {}, function (e) { report("error", "view", "taking a view out: " + e.message); }); __viewPending.add(q); q.then(function () { __viewPending.delete(q); }); }
// Resolves once every view taken out is gone from the app.
function __viewsSettled() { return Promise.all(Array.from(__viewPending)); }
var __VIEW_NONE = "this app has no UI toolkit Morse can build inside (GTK 3, AppKit or Win32 controls): use a ui overlay part";

// What every toolkit's view shares: its elements, the view API its bodies
// get, and running those bodies. tk: { run(fn) -> Promise (fn on the UI
// thread), set(e, v), get(e), show(e, on) }.
function __viewCore(spec, tk) {
  var core = { els: new Map(), gone: false, kit: kitFor(spec), seq: 0 };
  function on(id, fn) {
    var e = core.els.get(id);
    if (!e) return Promise.reject(new Error("no element " + id + " in this view"));
    return tk.run(function () { return core.gone ? null : fn(e); });
  }
  core.view = {
    ids: function () { return Array.from(core.els.keys()); },
    set: function (id, v) { return on(id, function (e) { tk.set(e, v); }); },
    get: function (id) { return on(id, function (e) { return tk.get(e); }); },
    show: function (id, shown) { return on(id, function (e) { tk.show(e, shown !== false); }); },
  };
  core.id = function (el) { return el.id || ("e" + (core.seq++)); };
  core.name = function (id) { return "morse-" + spec.id + (id == null ? "" : "-" + id); };
  // A body for one of an element's events, or null when it has none.
  core.handler = function (e, key, el) {
    if (typeof el[key] !== "string") return null;
    var body = compile(["morse", "view", "event"], el[key], key);
    return function (ev) {
      if (core.gone) return;
      try { send({ type: "tap", id: spec.id, data: { view: key, element: e.id, value: ev.value } }); } catch (x) {}
      try {
        var r = body(core.kit, core.view, ev);
        if (r && typeof r.then === "function") r.then(null, function (x) { report("error", spec.id, key + " of " + e.id + ": " + (x && x.message || x)); });
      } catch (x) { report("error", spec.id, key + " of " + e.id + ": " + x.message); }
    };
  };
  core.runJs = function (info) {
    var js = spec.action.js;
    if (typeof js === "string") {
      try { var r = compile(["morse", "view"], js, "js")(core.kit, core.view); if (r && typeof r.then === "function") r.then(null, function (x) { report("error", spec.id, "js: " + (x && x.message || x)); }); }
      catch (x) { report("error", spec.id, "js: " + x.message); }
    }
    return info;
  };
  return core;
}

// Which toolkit this app's window is made with.
function __viewToolkit() {
  if (__gtk()) return "gtk3";
  if (__appkit()) return "appkit";
  if (__win32()) return "win32";
  return null;
}
function installView(spec) {
  var t = __viewToolkit();
  if (t === "gtk3") return __gtkInstallView(spec);
  if (t === "appkit") return __akInstallView(spec);
  if (t === "win32") return __w32InstallView(spec);
  throw new Error(__VIEW_NONE);
}
// What the agent reads to pick an anchor: the active window's widget tree.
function __viewWidgets(query) {
  var t = __viewToolkit(), depth = Math.min(Number(query && query.depth) || 8, 14);
  if (t === "gtk3") return __gtkViewWidgets(depth);
  if (t === "appkit") return __akViewWidgets(depth);
  if (t === "win32") return __w32ViewWidgets(depth);
  return Promise.resolve({ toolkit: null, note: "No toolkit Morse can build views in is loaded in this app (GTK 3, AppKit or Win32 controls). Qt, WPF, WinUI and games draw their own controls: use a ui overlay part." });
}

// ---- GTK 3 -------------------------------------------------------------------
var __gtkApi = null;
var __gtkIn = new Set();   // the boxes Morse put in the app's windows, a reference held to each
function __gtk() {
  if (__gtkApi) return __gtkApi;
  // libgtk-3.so.0 (Linux), libgtk-3.0.dylib (macOS), libgtk-3-0.dll (Windows)
  var mods = Process.enumerateModules().filter(function (m) { return /^lib(gtk-3|gdk-3|gobject-2\.0|glib-2\.0)[.-]/.test(m.name); });
  if (!mods.some(function (m) { return /^libgtk-3/.test(m.name); })) return null;
  function at(name) {
    for (var i = 0; i < mods.length; i++) { var p = mods[i].findExportByName(name); if (p) return p; }
    throw new Error("GTK function not found: " + name);
  }
  function f(name, ret, args) { return new NativeFunction(at(name), ret, args); }
  __gtkApi = {
    idle: f("g_idle_add", "uint", ["pointer", "pointer"]),
    idleFull: f("g_idle_add_full", "uint", ["int", "pointer", "pointer", "pointer"]),
    alloc: f("g_malloc0", "pointer", ["size_t"]),
    ref: f("g_object_ref", "pointer", ["pointer"]),
    unref: f("g_object_unref", "void", ["pointer"]),
    sourceRemove: f("g_source_remove", "int", ["uint"]),
    toplevels: f("gtk_window_list_toplevels", "pointer", []),
    listFree: f("g_list_free", "void", ["pointer"]),
    visible: f("gtk_widget_get_visible", "int", ["pointer"]),
    windowType: f("gtk_window_get_window_type", "int", ["pointer"]),
    isActive: f("gtk_window_is_active", "int", ["pointer"]),
    title: f("gtk_window_get_title", "pointer", ["pointer"]),
    children: f("gtk_container_get_children", "pointer", ["pointer"]),
    containerType: f("gtk_container_get_type", "size_t", []),
    boxType: f("gtk_box_get_type", "size_t", []),
    buttonType: f("gtk_button_get_type", "size_t", []),
    labelType: f("gtk_label_get_type", "size_t", []),
    isA: f("g_type_check_instance_is_a", "int", ["pointer", "size_t"]),
    typeName: f("g_type_name", "pointer", ["size_t"]),
    getName: f("gtk_widget_get_name", "pointer", ["pointer"]),
    setName: f("gtk_widget_set_name", "void", ["pointer", "pointer"]),
    parent: f("gtk_widget_get_parent", "pointer", ["pointer"]),
    boxNew: f("gtk_box_new", "pointer", ["int", "int"]),
    packStart: f("gtk_box_pack_start", "void", ["pointer", "pointer", "int", "int", "uint"]),
    packEnd: f("gtk_box_pack_end", "void", ["pointer", "pointer", "int", "int", "uint"]),
    reorder: f("gtk_box_reorder_child", "void", ["pointer", "pointer", "int"]),
    orientation: f("gtk_orientable_get_orientation", "int", ["pointer"]),
    buttonNew: f("gtk_button_new_with_label", "pointer", ["pointer"]),
    buttonSet: f("gtk_button_set_label", "void", ["pointer", "pointer"]),
    buttonGet: f("gtk_button_get_label", "pointer", ["pointer"]),
    labelNew: f("gtk_label_new", "pointer", ["pointer"]),
    labelSet: f("gtk_label_set_text", "void", ["pointer", "pointer"]),
    labelGet: f("gtk_label_get_text", "pointer", ["pointer"]),
    entryNew: f("gtk_entry_new", "pointer", []),
    entryPlaceholder: f("gtk_entry_set_placeholder_text", "void", ["pointer", "pointer"]),
    entryGet: f("gtk_entry_get_text", "pointer", ["pointer"]),
    entrySet: f("gtk_entry_set_text", "void", ["pointer", "pointer"]),
    checkNew: f("gtk_check_button_new_with_label", "pointer", ["pointer"]),
    toggleSet: f("gtk_toggle_button_set_active", "void", ["pointer", "int"]),
    toggleGet: f("gtk_toggle_button_get_active", "int", ["pointer"]),
    showAll: f("gtk_widget_show_all", "void", ["pointer"]),
    setVisible: f("gtk_widget_set_visible", "void", ["pointer", "int"]),
    destroy: f("gtk_widget_destroy", "void", ["pointer"]),
    connect: f("g_signal_connect_data", "ulong", ["pointer", "pointer", "pointer", "pointer", "pointer", "int"]),
    nothing: at("gtk_false"),
    count: at("g_atomic_int_inc"),
  };
  Script.bindWeak(__gtkApi, __gtkLetGo);
  return __gtkApi;
}

// The script is ending (Morse was killed, or its connection dropped) and its
// functions with it: a widget that still had one of them would run freed
// memory. The widgets go on the app's main loop. Then one step made of GLib's
// own functions alone says that the loop is out of ours. An app whose loop
// doesn't turn is not waited for longer than 2 s: it may be quitting.
function __gtkLetGo() {
  try {
    var g = __gtkApi, out = g.alloc(4), cb = new NativeCallback(function () { __gtkIn.forEach(__gtkOut); return 0; }, "int", ["pointer"]);
    g.idle(cb, NULL);
    g.idleFull(200 /* as g_idle_add: after it */, g.nothing, out, g.count);
    for (var i = 0; i < 200 && out.readS32() === 0; i++) Thread.sleep(0.01);
  } catch (e) {}
}
function __gtkOut(box) { if (__gtkIn.delete(box)) { __gtkApi.destroy(box); __gtkApi.unref(box); } }

// Run fn on the app's GTK main loop (g_idle_add is safe from any thread).
function __onGtk(fn, ms) {
  var g = __gtk();
  return new Promise(function (resolve, reject) {
    var done = false, cb, source = 0;
    var timer = setTimeout(function () { if (!done) { done = true; if (source) g.sourceRemove(source); reject(new Error("the app's main loop didn't run Morse's code within " + ((ms || 5000) / 1000) + " s (is it busy, or not a GTK main loop?)")); } }, ms || 5000);
    cb = new NativeCallback(function () {
      if (done) return 0;
      done = true; clearTimeout(timer);
      try { resolve(fn()); } catch (e) { reject(e); }
      setTimeout(function () { cb = null; }, 0);
      return 0;
    }, "int", ["pointer"]);
    source = g.idle(cb, NULL);
  });
}

function __gtkTypeName(g, w) {
  // GTypeInstance { GTypeClass *g_class } and GTypeClass { GType g_type }.
  try { var cls = w.readPointer(); var t = Process.pointerSize === 8 ? cls.readU64() : uint64(cls.readU32()); return g.typeName(t).readUtf8String(); } catch (e) { return "?"; }
}
function __gtkList(g, list) {
  var out = [], node = list;
  // GList { gpointer data; GList *next; GList *prev; }
  while (!node.isNull()) { out.push(node.readPointer()); node = node.add(Process.pointerSize).readPointer(); }
  return out;
}
function __gtkChildren(g, w) {
  if (!g.isA(w, g.containerType())) return [];
  var l = g.children(w);
  var out = __gtkList(g, l);
  if (!l.isNull()) g.listFree(l);
  return out;
}
function __gtkText(g, w) {
  var p = null;
  if (g.isA(w, g.buttonType())) p = g.buttonGet(w);
  else if (g.isA(w, g.labelType())) p = g.labelGet(w);
  return p && !p.isNull() ? p.readUtf8String() : null;
}
function __gtkWindow(g) {
  var l = g.toplevels(), wins = __gtkList(g, l);
  if (!l.isNull()) g.listFree(l);
  var shown = wins.filter(function (w) { return g.windowType(w) === 0 && g.visible(w); });
  return shown.filter(function (w) { return g.isActive(w); })[0] || shown[0] || null;
}
function __gtkDescribe(g, w, depth, budget) {
  var name = g.getName(w).readUtf8String();
  var d = { type: __gtkTypeName(g, w) };
  if (name && name !== d.type) d.name = name;
  var text = __gtkText(g, w);
  if (text) d.label = text.slice(0, 60);
  if (g.isA(w, g.boxType())) d.direction = g.orientation(w) === 0 ? "row" : "column";
  if (depth > 0 && budget.n > 0) {
    var kids = __gtkChildren(g, w);
    if (kids.length) d.children = kids.slice(0, 40).map(function (k) { budget.n--; return __gtkDescribe(g, k, depth - 1, budget); });
  }
  return d;
}
function __gtkFind(g, root, an) {
  var hits = [], stack = [root], seen = 0;
  while (stack.length && seen < 5000) {
    var w = stack.shift(); seen++;
    var ok = true;
    if (an.type && __gtkTypeName(g, w) !== an.type) ok = false;
    if (ok && an.name && g.getName(w).readUtf8String() !== an.name) ok = false;
    if (ok && an.label) { var t = __gtkText(g, w); if (!t || t.indexOf(an.label) < 0) ok = false; }
    if (ok) hits.push(w);
    stack.push.apply(stack, __gtkChildren(g, w));
  }
  return hits[an.index || 0] || null;
}

function __gtkViewWidgets(depth) {
  var g = __gtk();
  return __onGtk(function () {
    var win = __gtkWindow(g);
    if (!win) return { toolkit: "gtk3", window: null, note: "the app shows no window right now" };
    var t = g.title(win);
    return { toolkit: "gtk3", window: { title: t.isNull() ? null : t.readUtf8String(), tree: __gtkDescribe(g, win, depth, { n: 400 }) } };
  });
}

function __gtkInstallView(spec) {
  var g = __gtk();
  var a = spec.action;
  var keep = [];             // NativeCallbacks and strings the widgets use
  var root = null;
  var cstr = function (s) { var m = Memory.allocUtf8String(String(s == null ? "" : s)); keep.push(m); return m; };
  var core = __viewCore(spec, {
    run: function (fn) { return __onGtk(fn); },
    set: function (e, v) {
      if (e.type === "label") g.labelSet(e.w, cstr(v));
      else if (e.type === "button") g.buttonSet(e.w, cstr(v));
      else if (e.type === "entry") g.entrySet(e.w, cstr(v));
      else if (e.type === "toggle") g.toggleSet(e.w, v ? 1 : 0);
    },
    get: function (e) {
      if (e.type === "entry") return g.entryGet(e.w).readUtf8String();
      if (e.type === "toggle") return !!g.toggleGet(e.w);
      return __gtkText(g, e.w);
    },
    show: function (e, on) { g.setVisible(e.w, on ? 1 : 0); },
  });
  function on(w, signal, fn) {
    var cb = new NativeCallback(function () { if (!core.gone) fn(); }, "void", ["pointer", "pointer"]);
    keep.push(cb);
    g.connect(w, cstr(signal), cb, NULL, NULL, 0);
  }
  function build(list, horizontal) {
    var box = g.boxNew(horizontal ? 0 : 1, 6);
    list.forEach(function (el) {
      var id = core.id(el);
      var w, e = { id: id, type: el.type };
      if (el.type === "group") w = build(el.elements, el.direction !== "column");
      else if (el.type === "button") {
        w = g.buttonNew(cstr(el.label || el.text || ""));
        var click = core.handler(e, "onClick", el);
        if (click) on(w, "clicked", function () { click({ id: id }); });
      } else if (el.type === "label") w = g.labelNew(cstr(el.text || el.label || ""));
      else if (el.type === "entry") {
        w = g.entryNew();
        if (el.placeholder) g.entryPlaceholder(w, cstr(el.placeholder));
        if (el.text) g.entrySet(w, cstr(el.text));
        var submit = core.handler(e, "onSubmit", el), change = core.handler(e, "onChange", el);
        if (submit) on(w, "activate", function () { submit({ id: id, value: g.entryGet(w).readUtf8String() }); });
        if (change) on(w, "changed", function () { change({ id: id, value: g.entryGet(w).readUtf8String() }); });
      } else if (el.type === "toggle") {
        w = g.checkNew(cstr(el.label || el.text || ""));
        if (el.checked) g.toggleSet(w, 1);
        var tog = core.handler(e, "onChange", el);
        if (tog) on(w, "toggled", function () { tog({ id: id, value: !!g.toggleGet(w) }); });
      }
      g.setName(w, cstr(core.name(id)));
      e.w = w;
      core.els.set(id, e);
      g.packStart(box, w, 0, 0, 0);
    });
    return box;
  }
  var ready = __onGtk(function () {
    var win = __gtkWindow(g);
    if (!win) throw new Error("the app shows no window to put the view in");
    var place = a.place, container, anchor = null;
    if (a.anchor) {
      anchor = __gtkFind(g, win, a.anchor);
      if (!anchor) throw new Error("no widget in the app's window matches the anchor " + JSON.stringify(a.anchor) + " (see native_inspect what=widgets)");
      if (g.isA(anchor, g.boxType()) && (place === "start" || place === "end" || place == null)) { container = anchor; place = place || "end"; anchor = null; }
      else {
        container = g.parent(anchor);
        if (container.isNull() || !g.isA(container, g.boxType())) throw new Error("the widget next to the anchor (" + __gtkTypeName(g, anchor) + ") isn't in a box, so nothing can go beside it: anchor on a box, or on a widget inside one");
        place = place === "before" ? "before" : "after";
      }
    } else {
      container = __gtkFind(g, win, { type: "GtkBox" });
      if (!container) throw new Error("the app's window has no box to add to: give an anchor (see native_inspect what=widgets)");
      place = place === "start" ? "start" : "end";
    }
    if (core.gone) return { toolkit: "gtk3", reverted: true };
    // The same direction as the box it sits in: a row in a toolbar, a column in a sidebar.
    root = build(a.elements, g.orientation(container) === 0);
    g.setName(root, cstr(core.name()));
    if (place === "start") { g.packStart(container, root, 0, 0, 0); g.reorder(container, root, 0); }
    else if (place === "end") g.packStart(container, root, 0, 0, 0);
    else {
      g.packStart(container, root, 0, 0, 0);
      var kids = __gtkChildren(g, container), at = -1;
      for (var i = 0; i < kids.length; i++) if (kids[i].equals(anchor)) at = i;
      g.reorder(container, root, place === "before" ? at : at + 1);
    }
    g.showAll(root);
    __gtkIn.add(g.ref(root));
    return { toolkit: "gtk3", in: __gtkTypeName(g, container), place: place, elements: Array.from(core.els.keys()) };
  }).then(core.runJs);
  installed.set(spec.id, {
    advanced: true,
    ready: ready,
    // Returns when the widgets are gone: until then their callbacks must stay
    // alive (the agent waits on __viewPending before it is unloaded).
    cleanup: function () {
      core.gone = true;
      var r = root;
      root = null;
      if (!r) { ready.then(function () { if (root) { var late = root; root = null; __viewDone(__onGtk(function () { __gtkOut(late); })); } }, function () {}); return; }
      __viewDone(__onGtk(function () { __gtkOut(r); }).then(function () { keep = []; }));
    },
  });
}
` + "\n" + APPKIT_VIEW_SOURCE + "\n" + WIN32_VIEW_SOURCE;
