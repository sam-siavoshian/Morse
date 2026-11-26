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

rpc.exports = {
  inspect: function (query) { return inspect(query); },
  apply: function (specs) { return applyAll(specs || []); },
  revert: function (id) { return { id: id, ok: revertOne(id) }; },
  detach: function () { return detachAll(); },
  installed: function () { return Array.from(installed.keys()); },
};
`;
