// Runtime method bridges loaded inside the Frida agent (AGENT_SOURCE):
// handles target.kind === "method" for objc, swift, jvm, qt, dart, and clr.
// Runs in Frida's JS runtime inside the target process — string template only.

export const METHOD_BRIDGES_SOURCE = String.raw`
// ---- runtime method bridges (objc, swift, jvm, qt, dart, clr) -------------

function __escapeRx(s) { return String(s).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"); }

// Resolve an ObjC method's IMP even when Frida 17 doesn't bundle the ObjC bridge.
function __resolveObjcImp(clsName, methodName) {
  if (typeof ObjC !== "undefined" && ObjC.available && ObjC.classes[clsName]) {
    var cls = ObjC.classes[clsName];
    var m = cls[methodName] || cls["- " + methodName] || cls["+ " + methodName];
    if (!m) throw new Error("ObjC method not found: " + clsName + " " + methodName);
    return { address: m.implementation, objcMethod: m, cls: cls };
  }
  var getClass = Module.findGlobalExportByName("objc_getClass");
  var selReg = Module.findGlobalExportByName("sel_registerName");
  var getInst = Module.findGlobalExportByName("class_getInstanceMethod");
  var getCls = Module.findGlobalExportByName("class_getClassMethod");
  var getImp = Module.findGlobalExportByName("method_getImplementation");
  if (!getClass || !selReg || !getInst || !getImp) {
    throw new Error("ObjC runtime exports (objc_getClass/method_getImplementation) not loaded in this process");
  }
  var fnGetClass = new NativeFunction(getClass, "pointer", ["pointer"]);
  var fnSel = new NativeFunction(selReg, "pointer", ["pointer"]);
  var fnInst = new NativeFunction(getInst, "pointer", ["pointer", "pointer"]);
  var fnCls = getCls ? new NativeFunction(getCls, "pointer", ["pointer", "pointer"]) : null;
  var fnImp = new NativeFunction(getImp, "pointer", ["pointer"]);

  var isClass = String(methodName).trim().charAt(0) === "+";
  var selName = String(methodName).trim().replace(/^[+-]\s*/, "");
  var clsPtr = fnGetClass(Memory.allocUtf8String(clsName));
  if (clsPtr.isNull()) throw new Error("ObjC class not found: " + clsName);
  var selPtr = fnSel(Memory.allocUtf8String(selName));
  var methPtr = isClass && fnCls ? fnCls(clsPtr, selPtr) : fnInst(clsPtr, selPtr);
  if (methPtr.isNull() && !isClass && fnCls) methPtr = fnCls(clsPtr, selPtr);
  if (methPtr.isNull()) throw new Error("ObjC method not found: " + clsName + " " + methodName);
  var imp = fnImp(methPtr);
  if (imp.isNull()) throw new Error("ObjC method has NULL IMP: " + clsName + " " + methodName);
  return { address: imp, clsPtr: clsPtr, selPtr: selPtr, isClass: isClass };
}

// Resolve a Qt / C++ class::method symbol across loaded modules (Itanium or MSVC mangling).
function __resolveQtAddress(t) {
  var cls = String(t["class"] || "");
  var meth = String(t.method || "");
  var mods = t.module ? [findModule(t.module)].filter(Boolean) : Process.enumerateModules();
  if (!mods.length) throw new Error("module not loaded: " + t.module);
  // Match Itanium _ZN...<len><cls>...<len><meth>E... or MSVC ?<meth>@<cls>@@... or exact name.
  var clsSeg = cls.split("::").filter(Boolean).map(function (p) { return p.length + __escapeRx(p); }).join("");
  var methSeg = meth.length + __escapeRx(meth);
  var itaniumRx = new RegExp("^_Z.*?" + clsSeg + ".*?" + methSeg + "(?:E|$)");
  var msvcRx = new RegExp("^\\?" + __escapeRx(meth) + "@" + cls.split("::").reverse().map(__escapeRx).join("@") + "@@");
  var looseRx = new RegExp(__escapeRx(cls.split("::").pop()) + ".*" + __escapeRx(meth));
  var fallback = null;
  for (var i = 0; i < mods.length; i++) {
    var ex;
    try { ex = mods[i].enumerateExports(); } catch (e) { continue; }
    for (var j = 0; j < ex.length; j++) {
      var nm = ex[j].name;
      if (nm === meth || itaniumRx.test(nm) || msvcRx.test(nm)) return ex[j].address;
      if (!fallback && looseRx.test(nm)) fallback = ex[j].address;
    }
    try {
      var syms = mods[i].enumerateSymbols();
      for (var k = 0; k < syms.length; k++) {
        var sn = syms[k].name;
        if (sn === meth || itaniumRx.test(sn) || msvcRx.test(sn)) return syms[k].address;
        if (!fallback && looseRx.test(sn)) fallback = syms[k].address;
      }
    } catch (e) {}
  }
  if (fallback) return fallback;
  throw new Error("Qt method not found: " + cls + "::" + meth);
}

// Resolve a Dart AOT function by offset (or symbol) in libapp / specified module.
function __resolveDartAddress(t) {
  var modName = t.module || "libapp";
  var mod = findModule(modName) || findModule("libapp.so") || findModule("App");
  if (!mod) throw new Error("Dart module not loaded: " + modName);
  if (t.offset != null) {
    var off = typeof t.offset === "string" ? parseInt(t.offset, 16) : t.offset;
    if (!(off >= 0)) throw new Error("bad Dart offset: " + t.offset);
    return mod.base.add(off);
  }
  var sym = t.symbol || t.method;
  var p = sym ? mod.findExportByName(sym) : null;
  if (!p) throw new Error("Dart symbol not found: " + sym + " in " + mod.name);
  return p;
}

// Resolve a Mono / Unity or CoreCLR (.NET 6–9) CLR method via runtime exports.
function __resolveClrAddress(t) {
  var getDomain = Module.findGlobalExportByName("mono_domain_get");
  var classFromName = Module.findGlobalExportByName("mono_class_from_name");
  var methFromName = Module.findGlobalExportByName("mono_class_get_method_from_name");
  var compileMeth = Module.findGlobalExportByName("mono_compile_method");
  var imgLoaded = Module.findGlobalExportByName("mono_image_loaded");
  if (getDomain && classFromName && methFromName && compileMeth) {
    var full = String(t["class"] || "");
    var dot = full.lastIndexOf(".");
    var ns = dot > 0 ? full.slice(0, dot) : "";
    var name = dot > 0 ? full.slice(dot + 1) : full;
    var fnImg = imgLoaded ? new NativeFunction(imgLoaded, "pointer", ["pointer"]) : null;
    var fnCls = new NativeFunction(classFromName, "pointer", ["pointer", "pointer", "pointer"]);
    var fnMeth = new NativeFunction(methFromName, "pointer", ["pointer", "pointer", "int"]);
    var fnCompile = new NativeFunction(compileMeth, "pointer", ["pointer"]);
    var asmName = t.module || "Assembly-CSharp";
    var img = fnImg ? fnImg(Memory.allocUtf8String(asmName)) : NULL;
    if (img.isNull()) throw new Error("CLR image not loaded: " + asmName);
    var cls = fnCls(img, Memory.allocUtf8String(ns), Memory.allocUtf8String(name));
    if (cls.isNull()) throw new Error("CLR class not found: " + full);
    var paramCount = Number.isInteger(t.paramCount) ? t.paramCount : -1;
    var meth = fnMeth(cls, Memory.allocUtf8String(t.method), paramCount);
    if (meth.isNull()) throw new Error("CLR method not found: " + full + "." + t.method);
    var code = fnCompile(meth);
    if (code.isNull()) throw new Error("CLR method did not compile to native code: " + full + "." + t.method);
    return code;
  }

  // CoreCLR (.NET 6-9) fallback: locate native/R2R/JIT symbol in coreclr or target module.
  var coreclr = findModule("coreclr") || findModule("libcoreclr");
  var mods = t.module ? [findModule(t.module)].filter(Boolean) : Process.enumerateModules();
  var clsTail = String(t["class"] || "").split(".").pop();
  var methName = String(t.method || "");
  var rx = new RegExp(__escapeRx(clsTail) + ".*" + __escapeRx(methName));
  for (var i = 0; i < mods.length; i++) {
    try {
      var syms = mods[i].enumerateSymbols();
      for (var j = 0; j < syms.length; j++) {
        if (syms[j].name === methName || rx.test(syms[j].name)) return syms[j].address;
      }
    } catch (e) {}
  }
  throw new Error(coreclr
    ? "CoreCLR is loaded, but " + t["class"] + "." + t.method + " is JIT-only with no exported native symbol; launch with DOTNET_STARTUP_HOOKS or supply an offset/export target"
    : "CLR method lookup needs Mono C exports or a CoreCLR native address (provide an offset or export target)");
}

// Pure C-ABI JVM fallback via JNI_GetCreatedJavaVMs + JVMTI when frida-java-bridge
// is not bundled (Frida 17 desktop JVMs). Resolves jclass + jmethodID and supports
// JVMTI MethodEntry observation or direct static/void invocation.
function __installJvmCAbi(spec, getVmsPtr) {
  var t = spec.target, a = spec.action;
  var st = newStats(spec, null);
  var emit = function (obj) { try { send({ type: "tap", id: spec.id, data: obj }); } catch (e) {} };
  var fnGetVms = new NativeFunction(getVmsPtr, "int", ["pointer", "int", "pointer"]);
  var vmBuf = Memory.alloc(Process.pointerSize);
  var countBuf = Memory.alloc(4);
  if (fnGetVms(vmBuf, 1, countBuf) !== 0 || countBuf.readS32() < 1) {
    throw new Error("JVM is loaded, but JNI_GetCreatedJavaVMs returned 0 active VMs");
  }
  var jvm = vmBuf.readPointer();
  var jvmVtbl = jvm.readPointer();
  // JavaVM vtable: [4] AttachCurrentThread(vm, **env, args), [6] GetEnv(vm, **env, version)
  var fnAttach = new NativeFunction(jvmVtbl.add(4 * Process.pointerSize).readPointer(), "int", ["pointer", "pointer", "pointer"]);
  var fnGetEnv = new NativeFunction(jvmVtbl.add(6 * Process.pointerSize).readPointer(), "int", ["pointer", "pointer", "int"]);

  var envPtrBuf = Memory.alloc(Process.pointerSize);
  // JNI_VERSION_1_8 = 0x00010008
  if (fnGetEnv(jvm, envPtrBuf, 0x00010008) !== 0) {
    if (fnAttach(jvm, envPtrBuf, NULL) !== 0) throw new Error("JNI AttachCurrentThread failed");
  }
  var jni = envPtrBuf.readPointer();
  var jniVtbl = jni.readPointer();
  // JNIEnv vtable: [6] FindClass, [33] GetMethodID, [113] GetStaticMethodID, [141] CallStaticVoidMethodA
  var fnFindClass = new NativeFunction(jniVtbl.add(6 * Process.pointerSize).readPointer(), "pointer", ["pointer", "pointer"]);
  var fnGetMeth = new NativeFunction(jniVtbl.add(33 * Process.pointerSize).readPointer(), "pointer", ["pointer", "pointer", "pointer", "pointer"]);
  var fnGetStatic = new NativeFunction(jniVtbl.add(113 * Process.pointerSize).readPointer(), "pointer", ["pointer", "pointer", "pointer", "pointer"]);

  var slashCls = String(t["class"] || "").replace(/\./g, "/");
  var jcls = fnFindClass(jni, Memory.allocUtf8String(slashCls));
  if (jcls.isNull()) throw new Error("JVM class not found via JNI FindClass: " + t["class"]);

  var sig = String(t.signature || "()V");
  var mid = fnGetStatic(jni, jcls, Memory.allocUtf8String(t.method), Memory.allocUtf8String(sig));
  var isStatic = !mid.isNull();
  if (mid.isNull()) mid = fnGetMeth(jni, jcls, Memory.allocUtf8String(t.method), Memory.allocUtf8String(sig));
  if (mid.isNull()) throw new Error("JVM method not found via JNI: " + t["class"] + "." + t.method + " " + sig);

  if (a.kind === "call" && isStatic && sig === "()V") {
    var fnCallStaticVoid = new NativeFunction(jniVtbl.add(141 * Process.pointerSize).readPointer(), "void", ["pointer", "pointer", "pointer", "pointer"]);
    fnCallStaticVoid(jni, jcls, mid, NULL);
    st.hits++; st.last = Date.now();
    installed.set(spec.id, { advanced: true, stats: st, cleanup: function () {} });
    return { result: null };
  }

  // Try JVMTI MethodEntry observation when available (JVMTI_VERSION_1_2 = 0x30010200).
  var jvmtiBuf = Memory.alloc(Process.pointerSize);
  var jvmtiOk = fnGetEnv(jvm, jvmtiBuf, 0x30010200) === 0 && !jvmtiBuf.readPointer().isNull();
  if (jvmtiOk && a.kind === "observe") {
    var jvmti = jvmtiBuf.readPointer();
    var jvmtiVtbl = jvmti.readPointer();
    // jvmtiEnv: [2] SetEventNotificationMode(jvmti, mode, eventType, thread), [122] SetEventCallbacks(jvmti, callbacks, size)
    var fnSetMode = new NativeFunction(jvmtiVtbl.add(2 * Process.pointerSize).readPointer(), "int", ["pointer", "int", "int", "pointer"]);
    var fnSetCbs = new NativeFunction(jvmtiVtbl.add(122 * Process.pointerSize).readPointer(), "int", ["pointer", "pointer", "int"]);
    var targetMidStr = mid.toString();
    var cb = new NativeCallback(function (_jvmti, _jni, _thread, method) {
      if (method.toString() === targetMidStr) {
        st.hits++; st.last = Date.now();
        emit({ phase: "enter", method: t["class"] + "." + t.method });
      }
    }, "void", ["pointer", "pointer", "pointer", "pointer"]);
    // jvmtiEventCallbacks: MethodEntry is slot index 14 (0-based in JVMTI 1.2 struct)
    var cbStruct = Memory.alloc(40 * Process.pointerSize);
    cbStruct.add(14 * Process.pointerSize).writePointer(cb);
    fnSetCbs(jvmti, cbStruct, 40 * Process.pointerSize);
    // JVMTI_ENABLE = 1, JVMTI_EVENT_METHOD_ENTRY = 64
    fnSetMode(jvmti, 1, 64, NULL);
    installed.set(spec.id, {
      advanced: true,
      stats: st,
      _cb: cb,
      cleanup: function () { try { fnSetMode(jvmti, 0, 64, NULL); } catch (e) {} },
    });
    return { result: null };
  }

  throw new Error("JVM method " + t["class"] + "." + t.method + " resolved via JNI, but action '" + a.kind + "' needs JVMTI capability or frida-java-bridge");
}

// Install a JVM method hook/call using Frida's Java bridge or pure JNI/JVMTI C ABI.
function __installJvmMethod(spec) {
  var t = spec.target, a = spec.action;
  if (typeof Java === "undefined" || !Java.available) {
    var getVms = Module.findGlobalExportByName("JNI_GetCreatedJavaVMs");
    if (getVms) return __installJvmCAbi(spec, getVms);
    throw new Error("no JVM runtime loaded in this process");
  }
  var log = function (m) { report("info", spec.id, String(m)); };
  var emit = function (obj) { try { send({ type: "tap", id: spec.id, data: obj }); } catch (e) {} };
  var kit = kitFor(spec);
  var st = newStats(spec, null);
  var restore = null;
  var callResult = null;

  Java.performNow(function () {
    var Cls = Java.use(t["class"]);
    var group = Cls[t.method];
    if (!group) throw new Error("JVM method not found: " + t["class"] + "." + t.method);
    var ov = t.signature
      ? group.overloads.find(function (o) { return o.argumentTypes.map(function (x) { return x.className; }).join(",") === t.signature; })
      : group.overloads[0];
    if (!ov) throw new Error("JVM overload not found: " + t["class"] + "." + t.method + "(" + (t.signature || "") + ")");

    if (a.kind === "call") {
      callResult = { ok: true, value: ov.apply(Cls, a.args || []) };
      return;
    }
    var origImpl = ov.implementation;
    if (a.kind === "observe") {
      var onEnter = a.onEnter ? compile(["args", "log", "emit", "morse"], a.onEnter, "onEnter") : null;
      var onLeave = a.onLeave ? compile(["retval", "log", "emit", "morse"], a.onLeave, "onLeave") : null;
      ov.implementation = function () {
        var args = Array.prototype.slice.call(arguments);
        st.hits++; st.last = Date.now();
        if (onEnter) { try { onEnter.call(this, args, log, emit, kit); } catch (e) { failed(st, spec.id, "onEnter", e); } }
        var ret = ov.apply(this, args);
        if (onLeave) { try { onLeave.call(this, ret, log, emit, kit); } catch (e) { failed(st, spec.id, "onLeave", e); } }
        return ret;
      };
    } else if (a.kind === "replace") {
      var body = compile(["orig", "log", "args", "morse"], a.body, "body");
      ov.implementation = function () {
        var self = this, args = Array.prototype.slice.call(arguments);
        var orig = function () { return ov.apply(self, arguments.length ? arguments : args); };
        st.hits++; st.last = Date.now();
        try { return body.call(self, orig, log, args, kit); }
        catch (e) { failed(st, spec.id, "replacement", e); return ov.apply(self, args); }
      };
    } else {
      throw new Error("unsupported action kind for JVM method: " + a.kind);
    }
    restore = function () { Java.performNow(function () { ov.implementation = origImpl; }); };
  });

  if (a.kind === "call") {
    installed.set(spec.id, { call: { stop: function () {} }, first: callResult });
    return;
  }
  installed.set(spec.id, { advanced: true, cleanup: restore || function () {}, stats: st });
}

function resolveMethodTarget(t) {
  if (t.runtime === "objc" || t.runtime === "swift") return __resolveObjcImp(t["class"], t.method).address;
  if (t.runtime === "qt") return __resolveQtAddress(t);
  if (t.runtime === "dart") return __resolveDartAddress(t);
  if (t.runtime === "clr") return __resolveClrAddress(t);
  throw new Error("unsupported method runtime: " + t.runtime);
}

function installMethod(spec) {
  var t = spec.target, a = spec.action;
  if (t.runtime === "jvm") { __installJvmMethod(spec); return; }
  var addr = resolveMethodTarget(t);

  if (a.kind === "observe") {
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
    var retType = a.retType || "pointer";
    var argTypes = a.argTypes || (t.runtime === "objc" || t.runtime === "swift" ? ["pointer", "pointer"] : []);
    var orig = new NativeFunction(addr, retType, argTypes);
    var make = compile(["orig", "log", "args", "morse"], a.body, "body");
    var log2 = function (m) { report("info", spec.id, String(m)); };
    var kit2 = kitFor(spec), st2 = newStats(spec, addr);
    var cb = new NativeCallback(function () {
      var args = Array.prototype.slice.call(arguments);
      st2.hits++; st2.last = Date.now();
      try { return make(orig, log2, args, kit2); }
      catch (e) { failed(st2, spec.id, "replacement", e); return orig.apply(null, args); }
    }, retType, argTypes);
    Interceptor.replace(addr, cb);
    installed.set(spec.id, { target: addr, replaced: true, keepAlive: cb, stats: st2 });
    return;
  }

  if (a.kind === "call") {
    var resolvedSpec = {
      id: spec.id,
      target: { kind: "offset", module: Process.enumerateModules()[0].name, offset: addr.sub(Process.enumerateModules()[0].base).toString() },
      action: a,
    };
    // Direct call using resolved address
    var retT = a.retType || "pointer";
    var argT = a.argTypes || [];
    var fn = new NativeFunction(addr, retT, argT);
    var keep = [], args = (a.args || []).map(function (v, i) { return convertArg(argT[i] || "pointer", v, keep, null); });
    var r = fn.apply(null, args);
    var val = retValue(retT, r);
    installed.set(spec.id, { call: { stop: function () {} }, first: { ok: true, value: val } });
    return;
  }

  throw new Error("unsupported action kind for method target: " + a.kind);
}
`;
