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

export const AGENT_SOURCE = String.raw`
"use strict";

// id -> { listener? | replaced+target+keepAlive | advanced+cleanup }
const installed = new Map();

function report(level, modId, message, extra) {
  send({ type: "mod", level: level, id: modId, message: message, extra: extra || null });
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

// ---- apply / revert -------------------------------------------------------

function installOne(spec) {
  if (installed.has(spec.id) && !revertOne(spec.id)) throw new Error("couldn't revert the existing hook for " + spec.id + " before replacing it");
  var a = spec.action;

  if (a.kind === "observe") {
    var addr = resolveTarget(spec.target);
    var onEnter = a.onEnter ? new Function("args", "log", "emit", a.onEnter) : null;
    var onLeave = a.onLeave ? new Function("retval", "log", "emit", a.onLeave) : null;
    var log = function (m) { report("info", spec.id, String(m)); };
    var emit = function (obj) { try { send({ type: "tap", id: spec.id, data: obj }); } catch (e) { report("error", spec.id, "emit: " + e.message); } };
    var listener = Interceptor.attach(addr, {
      onEnter: function (args) { if (onEnter) { try { onEnter(args, log, emit); } catch (e) { report("error", spec.id, "onEnter: " + e.message); } } },
      onLeave: function (retval) { if (onLeave) { try { onLeave(retval, log, emit); } catch (e) { report("error", spec.id, "onLeave: " + e.message); } } },
    });
    installed.set(spec.id, { listener: listener });
    return;
  }

  if (a.kind === "replace") {
    var addr2 = resolveTarget(spec.target);
    var argTypes = a.argTypes || [];
    var orig = new NativeFunction(addr2, a.retType, argTypes);
    var make = new Function("orig", "log", "args", a.body);
    var log2 = function (m) { report("info", spec.id, String(m)); };
    var cb = new NativeCallback(function () {
      var args = Array.prototype.slice.call(arguments);
      try { return make(orig, log2, args); }
      catch (e) { report("error", spec.id, "replacement threw: " + e.message); return orig.apply(null, args); }
    }, a.retType, argTypes);
    Interceptor.replace(addr2, cb);
    installed.set(spec.id, { target: addr2, replaced: true, keepAlive: cb });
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
    var body = new Function("log", "emit", "spec", "address", a.script);
    var cleanup = body(log3, emit2, spec, address);
    if (typeof cleanup !== "function") {
      if (cleanup && typeof cleanup.detach === "function") { var l = cleanup; cleanup = function () { l.detach(); }; }
      else throw new Error("advanced script must return a cleanup function");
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
    if (rec.listener) rec.listener.detach();
    if (rec.replaced) Interceptor.revert(rec.target);
    if (rec.advanced) rec.cleanup();
  } catch (e) { report("error", id, "revert: " + e.message); return false; }
  installed.delete(id);
  return true;
}

function applyAll(specs) {
  Interceptor.flush();
  var results = [];
  for (var i = 0; i < specs.length; i++) {
    var spec = specs[i];
    try {
      installOne(spec);
      results.push({ id: spec.id, status: "applied" });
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

rpc.exports = {
  inspect: function (query) { return inspect(query); },
  apply: function (specs) { return applyAll(specs || []); },
  revert: function (id) { return { id: id, ok: revertOne(id) }; },
  detach: function () { return detachAll(); },
  installed: function () { return Array.from(installed.keys()); },
};
`;
