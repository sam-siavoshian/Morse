// The Frida agent: this source is loaded *inside the target process* by the
// native session (session.createScript). It runs in Frida's JS runtime with the
// Frida API (Module, Interceptor, Memory, NativeCallback, ObjC, rpc) in scope —
// not in Node. It is a string/template to Node; don't import it as code.
//
// Two jobs:
//   1. inspect — read-only reflection of the process (modules, exports, memory
//      ranges, bytes, ObjC classes/methods, a live signature scan).
//   2. apply/revert — install native parts one at a time, each hook wrapped so a
//      failure is isolated: a part that throws is reverted and reported and the
//      host process keeps running. Nothing is persisted; detach() reverts
//      everything (and Frida itself reverts any Interceptor hook when the
//      script unloads, so a dropped connection doesn't leave hooks behind).
//
// Written against the Frida 17 API (instance Module#findExportByName,
// Module.findGlobalExportByName, NativePointer#readByteArray). It takes no
// inlined data — the session drives it over rpc.

import { METHOD_BRIDGES_SOURCE } from "./bridges.js";
import { WEBVIEW_AGENT_SOURCE } from "./webview.js";
import { VIEW_AGENT_SOURCE } from "./view.js";

export const AGENT_SOURCE = String.raw`
"use strict";

// id -> { listener? | replaced+target+keepAlive | advanced+cleanup }
const installed = new Map();

function report(level, modId, message, extra) {
  send({ type: "mod", level: level, id: modId, message: message, extra: extra || null });
}

// ---- morse kit (given to every injected body) -----------------------------
//
// morse.backend(feature) lets a native-injected body call the Morse Backend
// through the Node host (backend-bridge.js). The injected code never holds the
// backend URL or token: it asks the host, which performs the HTTP and posts the
// answer back. Each call is async (returns a Promise). An observe or advanced
// body can fire a request and handle the result when it resolves; a replace
// body runs on the target's own thread and must return synchronously, so it can
// start a call but cannot await its result before returning (the host's answer
// can only be delivered once the body has returned and the Frida runtime is
// idle). Only features a backend part granted to this session are reachable.

var __b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function __b64encode(u8) {
  var out = "", len = u8.length, i = 0;
  for (; i + 3 <= len; i += 3) {
    var n = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
    out += __b64[(n >> 18) & 63] + __b64[(n >> 12) & 63] + __b64[(n >> 6) & 63] + __b64[n & 63];
  }
  var rem = len - i;
  if (rem === 1) { var a = u8[i] << 16; out += __b64[(a >> 18) & 63] + __b64[(a >> 12) & 63] + "=="; }
  else if (rem === 2) { var b = (u8[i] << 16) | (u8[i + 1] << 8); out += __b64[(b >> 18) & 63] + __b64[(b >> 12) & 63] + __b64[(b >> 6) & 63] + "="; }
  return out;
}
function __b64decode(str) {
  var s = String(str), bytes = [], buffer = 0, bits = 0;
  for (var i = 0; i < s.length; i++) {
    var c = __b64.indexOf(s.charAt(i));
    if (c < 0) continue; // ignore padding and whitespace
    buffer = (buffer << 6) | c; bits += 6;
    if (bits >= 8) { bits -= 8; bytes.push((buffer >> bits) & 0xff); }
  }
  var u8 = new Uint8Array(bytes.length);
  for (var j = 0; j < bytes.length; j++) u8[j] = bytes[j];
  return u8;
}
function __hasHeader(h, name) { for (var k in h) if (k.toLowerCase() === name) return true; return false; }
function __serializeInit(init) {
  init = init || {};
  var out = { method: String(init.method || "GET").toUpperCase(), headers: init.headers || {} };
  var b = init.body;
  if (b === null || b === undefined) return out;
  if (typeof b === "string") { out.body = b; return out; }
  if (b instanceof ArrayBuffer) { out.body = __b64encode(new Uint8Array(b)); out.bodyEncoding = "base64"; return out; }
  if (ArrayBuffer.isView(b)) { out.body = __b64encode(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)); out.bodyEncoding = "base64"; return out; }
  out.body = JSON.stringify(b);
  if (!__hasHeader(out.headers, "content-type")) { var h = {}; for (var k in out.headers) h[k] = out.headers[k]; h["content-type"] = "application/json"; out.headers = h; }
  return out;
}

var __backendSeq = 0;
function __backendCall(feature, path, init) {
  return new Promise(function (resolve, reject) {
    var rid = String(++__backendSeq);
    // recv is registered before send, so the host's reply (which it posts only
    // after receiving the send) can never arrive before we are listening.
    recv("morse:backend:reply:" + rid, function (msg) {
      var r = msg && msg.result;
      if (!r) return reject(new Error("the Morse Backend channel gave no reply"));
      if (r.error) return reject(new Error(r.error));
      if (r.bodyEncoding === "base64") { r.body = __b64decode(r.body); delete r.bodyEncoding; }
      resolve(r);
    });
    try { send({ type: "morse:backend", rid: rid, feature: String(feature), path: String(path == null ? "" : path), init: __serializeInit(init) }); }
    catch (e) { reject(e); }
  });
}
// morse.backend(id): .call(path, init), .get(path[, init]), .post(path, body[, init]).
// Each resolves { ok, status, contentType, body }: a JSON reply's body is the
// parsed value, a text reply a string, anything else a Uint8Array. .post sends a
// JSON value as application/json; a string or bytes (ArrayBuffer / typed array)
// as they are.
function __makeBackend(feature) {
  return {
    call: function (path, init) { return __backendCall(feature, path, init); },
    get: function (path, init) { var i = {}; for (var k in (init || {})) i[k] = init[k]; i.method = "GET"; return __backendCall(feature, path, i); },
    post: function (path, body, init) { var i = { method: "POST" }; for (var k in (init || {})) i[k] = init[k]; if (body !== undefined) i.body = body; return __backendCall(feature, path, i); },
  };
}
var morse = { backend: __makeBackend };

// The rest of the kit: small, safe helpers so an injected body doesn't have to
// rebuild the same plumbing (and get it subtly wrong) every time.
//   morse.fn(where, retType, argTypes)   a NativeFunction, cached. 'where' is an
//        export name ("g_free"), "module!symbol", a target object
//        ({kind:"export"|"offset"|"signature", ...}) or a NativePointer.
//   morse.call(where, retType, argTypes, ...args)   call it once.
//   morse.cstr(p, max?)   the UTF-8 string at p, or null for NULL / unreadable.
//   morse.str(text)       a UTF-8 copy in memory the target can read (kept alive).
//   morse.main(fn)        run fn on the app's main thread (the next time it
//        waits for events) and resolve with what it returns. UI toolkit calls
//        (GTK, Qt, AppKit, Win32 windows) must run there: an advanced script
//        runs on Morse's own thread, so its UI work goes through morse.main.
//        An observe/replace body already runs on the thread that called the
//        function (for a UI handler: the main thread) and needs no main().
//   morse.overlay.set(id, text)   show text in the element with that id of this
//        mod's ui overlay part (drawn over the window; no widgets in the app).
//   morse.state           an object kept for this part across calls (shared by
//        onEnter and onLeave); morse.shared is one object every part shares.
var __fnCache = new Map();
var __kept = [];
var __shared = {};
function __where(w) {
  if (w instanceof NativePointer) return w;
  if (w && typeof w === "object") return resolveTarget(w);
  var name = String(w), bang = name.indexOf("!");
  if (bang > 0) return resolveTarget({ kind: "export", module: name.slice(0, bang), symbol: name.slice(bang + 1) });
  return resolveTarget({ kind: "export", symbol: name });
}
function __fn(w, retType, argTypes) {
  var key = (w instanceof NativePointer ? w.toString() : JSON.stringify(w)) + "|" + (retType || "void") + "|" + (argTypes || []).join(",");
  var f = __fnCache.get(key);
  if (!f) { f = new NativeFunction(__where(w), retType || "void", argTypes || []); __fnCache.set(key, f); }
  return f;
}
function __cstr(p, max) {
  try {
    if (p === null || p === undefined) return null;
    var q = p instanceof NativePointer ? p : ptr(String(p));
    if (q.isNull()) return null;
    return max ? q.readUtf8String(max) : q.readUtf8String();
  } catch (e) { return null; }
}
function __str(text) {
  var m = Memory.allocUtf8String(String(text));
  __kept.push(m);
  if (__kept.length > 4096) __kept.splice(0, __kept.length - 4096);
  return m;
}
function kitFor(spec) {
  var state = {};
  return {
    backend: __makeBackend,
    fn: __fn,
    call: function (w, retType, argTypes) { return __fn(w, retType, argTypes).apply(null, Array.prototype.slice.call(arguments, 3)); },
    cstr: __cstr,
    str: __str,
    main: function (fn) { return onMainThread(fn); },
    // Show live text in an element of this mod's ui overlay part (by the
    // element's id): the overlay Morse draws over the window, so a native
    // feature can show what it knows without building widgets in the app.
    overlay: {
      set: function (elementId, text) {
        try { send({ type: "morse:ui", part: spec ? spec.id : null, key: String(elementId), text: text == null ? "" : String(text).slice(0, 2000) }); return true; }
        catch (e) { return false; }
      },
    },
    state: state,
    shared: __shared,
    id: spec ? spec.id : null,
  };
}

// ---- module / target resolution ------------------------------------------

function findModule(name) {
  if (!name) return null;
  const direct = Process.findModuleByName(name);
  if (direct) return direct;
  const all = Process.enumerateModules();
  return all.find(function (m) { return m.name === name; })
      || all.find(function (m) { return m.name.indexOf(name) === 0; })
      || all.find(function (m) { return m.path && m.path.indexOf(name) >= 0; })
      || null;
}

function resolveTarget(t) {
  // export/null module: resolve against the whole address space.
  if (t.kind === "export") {
    var p = null;
    if (t.module) {
      var m = findModule(t.module);
      if (!m) throw new Error("module not loaded: " + t.module);
      p = m.findExportByName(t.symbol);
      if (!p) throw new Error("export not found: " + t.symbol + " in " + m.name);
      return p;
    }
    p = Module.findGlobalExportByName(t.symbol);
    if (!p) throw new Error("export not found: " + t.symbol);
    return p;
  }
  var mod = findModule(t.module);
  if (!mod) throw new Error("module not loaded: " + t.module);
  if (t.kind === "offset") {
    var off = (typeof t.offset === "string") ? parseInt(t.offset, 16) : t.offset;
    if (!(off >= 0)) throw new Error("bad offset");
    return mod.base.add(off);
  }
  if (t.kind === "signature") {
    var ranges = mod.enumerateRanges("r-x");
    var hits = [];
    for (var i = 0; i < ranges.length && hits.length < 2; i++) {
      try {
        var found = Memory.scanSync(ranges[i].base, ranges[i].size, t.pattern);
        for (var j = 0; j < found.length && hits.length < 2; j++) hits.push(found[j].address);
      } catch (e) {}
    }
    if (hits.length === 0) throw new Error("signature not found in " + mod.name);
    if (hits.length > 1) throw new Error("signature is ambiguous in " + mod.name);
    return hits[0];
  }
  throw new Error("unknown target kind: " + t.kind);
}

// ---- inspect (read only) --------------------------------------------------

function inspect(query) {
  query = query || {};
  var what = query.what || "modules";
  if (what === "modules") {
    return Process.enumerateModules().map(function (m) {
      return { name: m.name, base: m.base.toString(), size: m.size, path: m.path };
    });
  }
  if (what === "module") {
    // One module by name or path: where it is loaded (for mapping a static
    // address from REA to this process: base + (address - imageBase)).
    var md = query.module ? findModule(query.module) : Process.enumerateModules()[0];
    if (!md) throw new Error("module not loaded: " + query.module);
    return { name: md.name, base: md.base.toString(), size: md.size, path: md.path, main: md.path === Process.enumerateModules()[0].path };
  }
  if (what === "exports") {
    var mod = findModule(query.module);
    if (!mod) throw new Error("module not loaded: " + query.module);
    var ex = mod.enumerateExports();
    if (query.filter) { var rx = new RegExp(query.filter, "i"); ex = ex.filter(function (e) { return rx.test(e.name); }); }
    return ex.slice(0, query.limit || 500).map(function (e) { return { name: e.name, type: e.type, address: e.address.toString() }; });
  }
  if (what === "imports") {
    var m2 = findModule(query.module);
    if (!m2) throw new Error("module not loaded: " + query.module);
    return m2.enumerateImports().slice(0, query.limit || 500).map(function (e) { return { name: e.name, module: e.module, address: e.address ? e.address.toString() : null }; });
  }
  if (what === "ranges") {
    return Process.enumerateRanges(query.protection || "r-x").slice(0, query.limit || 2000).map(function (r) {
      return { base: r.base.toString(), size: r.size, protection: r.protection, file: r.file ? r.file.path : null };
    });
  }
  if (what === "read") {
    var addr = ptr(query.address);
    var n = Math.max(0, Math.min(query.length || 64, 4096));
    var bytes = addr.readByteArray(n);
    return { address: addr.toString(), length: n, hex: hexOf(bytes) };
  }
  if (what === "scan") {
    // A byte-signature scan in a module's executable ranges (for builds with no
    // symbols). Returns every hit address so the caller can judge uniqueness.
    var mod3 = findModule(query.module);
    if (!mod3) throw new Error("module not loaded: " + query.module);
    var out = [], ranges2 = mod3.enumerateRanges("r-x"), cap = query.limit || 16;
    for (var k = 0; k < ranges2.length && out.length < cap; k++) {
      try {
        var f = Memory.scanSync(ranges2[k].base, ranges2[k].size, query.pattern);
        for (var q = 0; q < f.length && out.length < cap; q++) out.push(f[q].address.toString());
      } catch (e) {}
    }
    return { module: mod3.name, pattern: query.pattern, hits: out };
  }
  if (what === "scan-value") {
    return scanMemoryValue(query);
  }
  if (what === "objc-classes") {
    if (typeof ObjC === "undefined" || !ObjC.available) return { available: false, reason: OBJC_MISSING, classes: [] };
    var names = Object.keys(ObjC.classes);
    if (query.filter) { var rx2 = new RegExp(query.filter, "i"); names = names.filter(function (c) { return rx2.test(c); }); }
    return { available: true, classes: names.slice(0, query.limit || 500) };
  }
  if (what === "objc-methods") {
    if (typeof ObjC === "undefined" || !ObjC.available) return { available: false, reason: OBJC_MISSING, methods: [] };
    var cls = ObjC.classes[query.class];
    if (!cls) throw new Error("no such ObjC class: " + query.class);
    return { available: true, methods: cls.$ownMethods.slice(0, query.limit || 1000) };
  }
  throw new Error("unknown inspect query: " + what);
}

// Frida 17 no longer bundles the ObjC bridge into scripts; without it there is
// no ObjC runtime view here (exports/imports/scan still work).
var OBJC_MISSING = "the Objective-C bridge isn't available in this Frida script (Frida 17 doesn't bundle it)";

function hexOf(buf) {
  if (!buf) return "";
  var v = new Uint8Array(buf), s = "";
  for (var i = 0; i < v.length; i++) s += (v[i] < 16 ? "0" : "") + v[i].toString(16);
  return s;
}

// Differential memory value scanner for stripped processes (Cheat-Engine-style):
// First call: { what: "scan-value", valueType: "i32"|"f32"|"f64"|"utf8", value: 120 }
// Next call:  { what: "scan-value", scanId: "vs-1", mode: "changed"|"unchanged"|"increased"|"decreased"|"exact", value?: 140 }
var __valueScans = new Map();
var __valueScanSeq = 0;

function __encodeValuePattern(valueType, value) {
  var t = String(valueType || "i32").toLowerCase();
  if (t === "utf8" || t === "string") {
    var s = String(value), bytes = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i) & 0xff;
      bytes.push((c < 16 ? "0" : "") + c.toString(16));
    }
    return bytes.join(" ");
  }
  var ab = new ArrayBuffer(8), dv = new DataView(ab), len = 4;
  if (t === "i32" || t === "int32") { dv.setInt32(0, Number(value) | 0, true); len = 4; }
  else if (t === "u32" || t === "uint32") { dv.setUint32(0, Number(value) >>> 0, true); len = 4; }
  else if (t === "f32" || t === "float") { dv.setFloat32(0, Number(value), true); len = 4; }
  else if (t === "f64" || t === "double") { dv.setFloat64(0, Number(value), true); len = 8; }
  else throw new Error("unsupported scan-value type: " + valueType);
  var out = [];
  for (var k = 0; k < len; k++) {
    var b = dv.getUint8(k);
    out.push((b < 16 ? "0" : "") + b.toString(16));
  }
  return out.join(" ");
}

function __readTypedValue(addr, valueType, strLen) {
  var t = String(valueType || "i32").toLowerCase();
  if (t === "i32" || t === "int32") return addr.readS32();
  if (t === "u32" || t === "uint32") return addr.readU32();
  if (t === "f32" || t === "float") return addr.readFloat();
  if (t === "f64" || t === "double") return addr.readDouble();
  if (t === "utf8" || t === "string") return addr.readUtf8String(strLen || 64);
  return null;
}

function scanMemoryValue(query) {
  var cap = Math.min(query.limit || 200, 4096);
  var mode = String(query.mode || "exact").toLowerCase();
  var eps = typeof query.epsilon === "number" ? query.epsilon : 0.001;
  if (query.scanId && __valueScans.has(query.scanId)) {
    var prev = __valueScans.get(query.scanId);
    var nextHits = [];
    for (var i = 0; i < prev.hits.length && nextHits.length < cap; i++) {
      var h = prev.hits[i];
      try {
        var cur = __readTypedValue(ptr(h.address), prev.valueType, prev.strLen);
        var keep = false;
        if (mode === "changed") keep = cur !== h.value;
        else if (mode === "unchanged") keep = cur === h.value;
        else if (mode === "increased") keep = Number(cur) > Number(h.value);
        else if (mode === "decreased") keep = Number(cur) < Number(h.value);
        else if (mode === "exact") {
          keep = (prev.valueType === "f32" || prev.valueType === "float" || prev.valueType === "f64" || prev.valueType === "double")
            ? Math.abs(Number(cur) - Number(query.value)) <= eps
            : cur === query.value;
        }
        if (keep) nextHits.push({ address: h.address, value: cur, previous: h.value });
      } catch (e) {}
    }
    prev.hits = nextHits;
    return { scanId: query.scanId, valueType: prev.valueType, mode: mode, count: nextHits.length, hits: nextHits.slice(0, 100) };
  }
  var valueType = String(query.valueType || "i32").toLowerCase();
  var pat = __encodeValuePattern(valueType, query.value);
  var ranges = Process.enumerateRanges(query.protection || "rw-");
  var hits = [];
  var strLen = valueType === "utf8" || valueType === "string" ? String(query.value).length : 0;
  for (var r = 0; r < ranges.length && hits.length < cap; r++) {
    if (ranges[r].size > 64 * 1024 * 1024) continue;
    try {
      var found = Memory.scanSync(ranges[r].base, ranges[r].size, pat);
      for (var j = 0; j < found.length && hits.length < cap; j++) {
        hits.push({ address: found[j].address.toString(), value: query.value });
      }
    } catch (e) {}
  }
  var scanId = "vs-" + (++__valueScanSeq);
  __valueScans.set(scanId, { valueType: valueType, strLen: strLen, hits: hits });
  return { scanId: scanId, valueType: valueType, mode: "exact", count: hits.length, hits: hits.slice(0, 100) };
}

// ---- apply / revert -------------------------------------------------------

// A body's source as a function. A syntax error says which body and why,
// instead of Frida's bare "SyntaxError".
function compile(params, src, what) {
  try { return Function.apply(null, params.concat([String(src)])); }
  catch (e) { throw new Error(what + " doesn't compile: " + e.message); }
}

// How often each hook ran and how its body failed: what tells the agent that
// a hook took effect (hits > 0 after using the app) or is broken (errors).
function newStats(spec, addr) {
  return { id: spec.id, kind: spec.action.kind, address: addr ? addr.toString() : null, hits: 0, errors: 0, lastError: null, last: null };
}
function failed(st, id, where, e) {
  st.errors++;
  st.lastError = where + ": " + (e && e.message ? e.message : String(e));
  if (st.errors <= 5 || st.errors % 100 === 0) report("error", id, st.lastError + (st.errors > 5 ? " (" + st.errors + " times)" : ""));
}
function hookStatus() {
  var out = [];
  installed.forEach(function (rec, id) {
    if (rec.stats) out.push({ id: id, kind: rec.stats.kind, address: rec.stats.address, hits: rec.stats.hits, errors: rec.stats.errors, lastError: rec.stats.lastError, lastHit: rec.stats.last });
    else out.push({ id: id, kind: rec.call ? "call" : rec.advanced ? "advanced" : "hook" });
  });
  return out;
}

// ---- run on the main thread -------------------------------------------------
// Queue fn; the main thread runs every queued fn the next time it enters one of
// its wait functions (poll / mach_msg / MsgWait…), which is where an event loop
// idles. Listeners exist only while something is queued.
var __mainQueue = [];
var __mainHooks = [];
function onMainThread(fn) {
  return new Promise(function (resolve, reject) {
    __mainQueue.push({ fn: fn, resolve: resolve, reject: reject });
    if (__mainHooks.length) return;
    var tid = mainThreadId(), names = MAIN_WAITS[Process.platform] || MAIN_WAITS.linux;
    names.forEach(function (nm) {
      var p = Module.findGlobalExportByName(nm);
      if (!p) return;
      try {
        __mainHooks.push(Interceptor.attach(p, { onEnter: function () {
          if (Process.getCurrentThreadId() !== tid || !__mainQueue.length) return;
          var q = __mainQueue.splice(0);
          for (var i = 0; i < q.length; i++) { try { q[i].resolve(q[i].fn()); } catch (e) { q[i].reject(e); } }
          setTimeout(function () { if (!__mainQueue.length) { __mainHooks.splice(0).forEach(function (h) { try { h.detach(); } catch (e) {} }); } }, 0);
        } }));
      } catch (e) {}
    });
    if (!__mainHooks.length) { var q = __mainQueue.splice(0); q.forEach(function (x) { x.reject(new Error("no wait function to catch the main thread in on " + Process.platform)); }); }
  });
}

function installOne(spec) {
  if (installed.has(spec.id) && !revertOne(spec.id)) throw new Error("couldn't revert the existing hook for " + spec.id + " before replacing it");
  var a = spec.action;

  if (a.kind === "webview") {
    installWebView(spec);
    return;
  }

  if (a.kind === "view") {
    installView(spec);
    return;
  }

  if (spec.target && spec.target.kind === "method") {
    installMethod(spec);
    return;
  }

  if (a.kind === "observe") {
    var addr = resolveTarget(spec.target);
    var onEnter = a.onEnter ? compile(["args", "log", "emit", "morse"], a.onEnter, "onEnter") : null;
    var onLeave = a.onLeave ? compile(["retval", "log", "emit", "morse"], a.onLeave, "onLeave") : null;
    var log = function (m) { report("info", spec.id, String(m)); };
    var emit = function (obj) { try { send({ type: "tap", id: spec.id, data: obj }); } catch (e) { report("error", spec.id, "emit: " + e.message); } };
    var kit = kitFor(spec), st = newStats(spec, addr);
    var listener = Interceptor.attach(addr, {
      onEnter: function (args) { st.hits++; st.last = Date.now(); if (onEnter) { try { onEnter.call(this, args, log, emit, kit); } catch (e) { failed(st, spec.id, "onEnter", e); } } },
      onLeave: function (retval) { if (onLeave) { try { onLeave.call(this, retval, log, emit, kit); } catch (e) { failed(st, spec.id, "onLeave", e); } } },
    });
    installed.set(spec.id, { listener: listener, stats: st });
    return;
  }

  if (a.kind === "replace") {
    var addr2 = resolveTarget(spec.target);
    var argTypes = a.argTypes || [];
    var orig = new NativeFunction(addr2, a.retType, argTypes);
    var make = compile(["orig", "log", "args", "morse"], a.body, "body");
    var log2 = function (m) { report("info", spec.id, String(m)); };
    var kit2 = kitFor(spec), st2 = newStats(spec, addr2);
    var cb = new NativeCallback(function () {
      var args = Array.prototype.slice.call(arguments);
      st2.hits++; st2.last = Date.now();
      try { return make(orig, log2, args, kit2); }
      catch (e) { failed(st2, spec.id, "replacement", e); return orig.apply(null, args); }
    }, a.retType, argTypes);
    Interceptor.replace(addr2, cb);
    installed.set(spec.id, { target: addr2, replaced: true, keepAlive: cb, stats: st2 });
    return;
  }

  if (a.kind === "call") {
    installCall(spec);
    return;
  }

  if (a.kind === "advanced") {
    // A caller-supplied instrumentation script body. It gets { log, emit } and
    // MUST return a cleanup function; whatever it installs (an Interceptor, a
    // Stalker follow, a Memory patch via a tracked writer) is undone by calling
    // that function on revert. Anything it does outside what it returns to clean
    // up is not tracked — the contract is "return your teardown".
    // spec.target is optional here; when given it is resolved and handed over.
    var log3 = function (m) { report("info", spec.id, String(m)); };
    var emit2 = function (obj) { try { send({ type: "tap", id: spec.id, data: obj }); } catch (e) {} };
    var address = spec.target ? resolveTarget(spec.target) : null;
    var body = compile(["log", "emit", "spec", "address", "morse"], a.script, "script");
    var cleanup = body(log3, emit2, spec, address, kitFor(spec));
    if (typeof cleanup !== "function") {
      if (cleanup && typeof cleanup.detach === "function") { var l = cleanup; cleanup = function () { l.detach(); }; }
      else throw new Error("advanced script must return a cleanup function, but it returned " + (cleanup === undefined ? "nothing" : typeof cleanup) + ": end it with 'return () => { /* detach what it attached */ };' (an Interceptor listener can be returned as it is)");
    }
    installed.set(spec.id, { advanced: true, cleanup: cleanup });
    return;
  }

  throw new Error("unknown action kind: " + a.kind);
}

function revertOne(id) {
  var rec = installed.get(id);
  if (!rec) return true;
  try {
    if (rec.call) rec.call.stop(true);
    if (rec.listener) rec.listener.detach();
    if (rec.replaced) Interceptor.revert(rec.target);
    if (rec.advanced) rec.cleanup();
  } catch (e) { report("error", id, "revert: " + e.message); return false; }
  installed.delete(id);
  return true;
}

// ---- call -----------------------------------------------------------------
//
// action { kind:"call", retType, argTypes, args, thread?, when?, every?, times?, timeoutMs?, undo? }
//   args      JSON values: numbers, "0x…" strings (pointers, 64-bit ints), null
//             (NULL / 0), { utf8 } / { utf16 } (a string Morse allocates and
//             keeps alive), { bytes: "hex" } / { alloc: n } (a buffer), and,
//             with 'when', { hookArg: i } (argument i of the hooked call)
//   thread    "any" (default: Frida's own thread, right now) | "main" (the
//             process's main thread, the next time it enters a wait — the
//             thread UI code must run on)
//   when      { target }: run on the thread that next enters that function
//   every     repeat every N ms (≥ 50), at most 'times' (default 1)
//   undo      a call to make on revert (same shape; its own target optional),
//             for a call whose effect has a counterpart (open ↔ close)
// A call's effect is the program's own; revert stops further calls, removes
// any pending trigger and makes the 'undo' call. Results are taps
// { call:"result"|"error", value?, error?, n }.

var MAIN_WAITS = {
  linux: ["poll", "ppoll", "epoll_wait", "epoll_pwait", "select", "pselect6", "nanosleep", "clock_nanosleep", "g_main_context_iteration"],
  darwin: ["mach_msg", "mach_msg2", "mach_msg_overwrite", "kevent", "kevent64", "poll", "select"],
  windows: ["NtWaitForMultipleObjects", "NtWaitForSingleObject", "MsgWaitForMultipleObjectsEx", "GetMessageW", "PeekMessageW", "NtUserMsgWaitForMultipleObjectsEx"],
};

function mainThreadId() {
  if (Process.platform === "linux") return Process.id;
  var ts = Process.enumerateThreads();
  return ts.length ? ts[0].id : -1;
}

function convertArg(type, v, keep, hookArgs) {
  if (v === null || v === undefined) return type === "pointer" ? NULL : 0;
  if (typeof v === "object") {
    if (v.hookArg !== undefined) {
      if (!hookArgs) throw new Error("{ hookArg } needs a 'when' trigger");
      var h = hookArgs[v.hookArg];
      if (type === "pointer") return h;
      if (type === "int64" || type === "long" || type === "ssize_t") return int64(h.toString());
      if (type === "uint64" || type === "ulong" || type === "size_t") return uint64(h.toString());
      return h.toInt32();
    }
    var m = null;
    if (v.utf8 !== undefined) m = Memory.allocUtf8String(String(v.utf8));
    else if (v.utf16 !== undefined) m = Memory.allocUtf16String(String(v.utf16));
    else if (v.bytes !== undefined) { var hx = String(v.bytes).replace(/\s+/g, ""); m = Memory.alloc(Math.max(1, hx.length / 2)); for (var i = 0; i < hx.length / 2; i++) m.add(i).writeU8(parseInt(hx.substr(i * 2, 2), 16)); }
    else if (v.alloc !== undefined) m = Memory.alloc(Math.max(1, Math.min(Number(v.alloc) | 0, 1 << 20)));
    if (!m) throw new Error("unknown argument form: " + JSON.stringify(v));
    keep.push(m);
    return m;
  }
  if (type === "pointer") return ptr(String(v));
  if (type === "int64" || type === "long" || type === "ssize_t") return int64(String(v));
  if (type === "uint64" || type === "ulong" || type === "size_t") return uint64(String(v));
  if (type === "bool") return v ? 1 : 0;
  if (typeof v === "string") return /^-?0x/i.test(v) ? parseInt(v, 16) : Number(v);
  return v;
}

function retValue(type, r) {
  if (type === "void") return null;
  if (r === null || r === undefined) return null;
  if (typeof r === "object" && typeof r.toString === "function") return r.toString();
  return r;
}

function makeCall(spec, c, label) {
  var addr = c.target ? resolveTarget(c.target) : resolveTarget(spec.target);
  var retType = c.retType || "void", argTypes = c.argTypes || [];
  var fn = new NativeFunction(addr, retType, argTypes);
  return function (hookArgs) {
    var keep = [], args = (c.args || []).map(function (v, i) { return convertArg(argTypes[i], v, keep, hookArgs); });
    if (args.length !== argTypes.length) throw new Error(label + ": " + argTypes.length + " argument type(s) but " + args.length + " argument(s)");
    var r = fn.apply(null, args);
    return retValue(retType, r);
  };
}

function installCall(spec) {
  var a = spec.action;
  var run = makeCall(spec, a, "call");
  var undo = a.undo ? makeCall(spec, a.undo, "undo") : null;
  var times = Math.max(1, Math.min(a.times || 1, 100000));
  var n = 0, timer = null, triggers = [], timeout = null, stopped = false, first = null;
  var tap = function (d) { try { send({ type: "tap", id: spec.id, data: d }); } catch (e) {} };
  var once = function (hookArgs) {
    n++;
    try { var v = run(hookArgs); tap({ call: "result", value: v, n: n }); return { ok: true, value: v }; }
    catch (e) { tap({ call: "error", error: e.message, n: n }); return { ok: false, error: e.message }; }
  };
  var clearTriggers = function () { for (var i = 0; i < triggers.length; i++) { try { triggers[i].detach(); } catch (e) {} } triggers = []; if (timeout) { clearTimeout(timeout); timeout = null; } };
  var arm = function (addrs, pred, then) {
    // Run once on the first thread that enters any of 'addrs' and passes pred.
    var fired = false;
    addrs.forEach(function (ad) {
      triggers.push(Interceptor.attach(ad, { onEnter: function (args) {
        if (fired || stopped || !pred()) return;
        fired = true;
        var r = once(args);
        setTimeout(function () { clearTriggers(); if (then) then(r); }, 0);
      } }));
    });
    timeout = setTimeout(function () { if (!fired) { clearTriggers(); tap({ call: "error", error: "the trigger never ran within " + (a.timeoutMs || 15000) + " ms", n: n }); } }, a.timeoutMs || 15000);
  };
  var schedule = function () {
    if (stopped) return;
    if (a.when) arm([resolveTarget(a.when.target)], function () { return true; }, next);
    else if (a.thread === "main") {
      var tid = mainThreadId(), names = MAIN_WAITS[Process.platform] || MAIN_WAITS.linux, addrs = [];
      names.forEach(function (nm) { var p = Module.findGlobalExportByName(nm); if (p) addrs.push(p); });
      if (!addrs.length) throw new Error("no wait function to catch the main thread in on " + Process.platform);
      arm(addrs, function () { return Process.getCurrentThreadId() === tid; }, next);
    } else {
      first = first || once(null);
      if (first !== null && n < times && a.every) timer = setInterval(function () { if (n >= times) { clearInterval(timer); timer = null; return; } once(null); }, Math.max(50, a.every));
    }
  };
  var next = function () { if (n < times && !stopped) { if (a.every) setTimeout(schedule, Math.max(50, a.every)); else schedule(); } };
  schedule();
  var rec = {
    call: {
      stop: function (withUndo) {
        stopped = true;
        clearTriggers();
        if (timer) { clearInterval(timer); timer = null; }
        if (withUndo && undo) {
          try { tap({ call: "undo", value: undo(null) }); } catch (e) { tap({ call: "error", error: "undo: " + e.message }); }
        }
      },
    },
    first: first,
  };
  installed.set(spec.id, rec);
}

function applyAll(specs) {
  Interceptor.flush();
  var results = [];
  for (var i = 0; i < specs.length; i++) {
    var spec = specs[i];
    try {
      installOne(spec);
      var done = installed.get(spec.id);
      var res = { id: spec.id, status: "applied" };
      if (done && done.call) { if (done.first) res.result = done.first; else res.pending = true; }
      if (done && done.ready) res.ready = done.ready;
      results.push(res);
      report("applied", spec.id, "ok");
    } catch (e) {
      revertOne(spec.id);
      results.push({ id: spec.id, status: "errored", error: e.message });
      report("error", spec.id, e.message);
    }
  }
  Interceptor.flush();
  return results;
}

function detachAll() {
  var ids = Array.from(installed.keys()), failed = [];
  for (var i = ids.length - 1; i >= 0; i--) if (!revertOne(ids[i])) failed.push(ids[i]);
  Interceptor.flush();
  return { reverted: ids.length - failed.length, failed: failed };
}

// A part built on the app's own main loop (a view) answers once it is built:
// applied with what it built, or errored (and taken back) with why.
function settleApplied(results) {
  if (!results.some(function (r) { return r.ready; })) return results;
  return Promise.all(results.map(function (r) {
    if (!r.ready) return r;
    var p = r.ready; delete r.ready;
    return p.then(function (info) { r.result = info; return r; }, function (e) {
      revertOne(r.id);
      report("error", r.id, e.message);
      return { id: r.id, status: "errored", error: e.message };
    });
  }));
}

rpc.exports = {
  inspect: function (query) { return (query && query.what === "widgets") ? __viewWidgets(query) : inspect(query); },
  apply: function (specs) { return settleApplied(applyAll(specs || [])); },
  revert: function (id) { var ok = revertOne(id); return __viewsSettled().then(function () { return { id: id, ok: ok }; }); },
  detach: function () { var r = detachAll(); return __viewsSettled().then(function () { return r; }); },
  installed: function () { return Array.from(installed.keys()); },
  status: function () { return hookStatus(); },
};
` + "\n" + METHOD_BRIDGES_SOURCE + "\n" + WEBVIEW_AGENT_SOURCE + "\n" + VIEW_AGENT_SOURCE;
