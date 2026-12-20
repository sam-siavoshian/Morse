// Validation for a native mod part (the `kind:"native"` part of a mod v2).
//
//   { kind:"native",
//     target: { kind:"export",    module?, symbol }
//             { kind:"signature", module,  pattern }   // sigscan syntax
//             { kind:"offset",    module,  offset },    // number or "0x…"
//     action: { kind:"observe",  onEnter?, onLeave? }   // agent-side JS bodies
//             { kind:"replace",  retType, argTypes, body }
//             { kind:"advanced", script }               // returns its own cleanup
//             { kind:"call", retType, argTypes, args,    // call the function in the
//               thread?, when?, every?, times?, undo? }  // process (see agent.js)
//             { kind:"view", anchor?, place?, elements, js? } } // UI inside the app's window (view.js)
//
// The onEnter/onLeave/body/script strings are evaluated *inside the target* by
// the agent. An advanced action's target is optional (when given, the script
// receives the resolved `address`).

import { parsePattern } from "./sigscan.js";
import { validateView } from "./view.js";

export const TARGET_KINDS = ["export", "signature", "offset", "method"];
export const METHOD_RUNTIMES = ["objc", "swift", "jvm", "clr", "qt", "dart"];
export const ACTION_KINDS = ["observe", "replace", "advanced", "call", "webview", "view"];
export const WEBVIEW_ENGINES = ["auto", "webview2", "wkwebview", "webkit2gtk"];
export const CALL_THREADS = ["any", "main"];

const MANAGED_METHOD_RUNTIMES = new Set(["objc", "swift", "jvm", "clr", "qt"]);

const HEX = /^0x[0-9a-fA-F]+$/;
// The types Frida's NativeFunction / NativeCallback accept.
export const NATIVE_TYPES = ["void", "pointer", "int", "uint", "long", "ulong", "char", "uchar", "size_t", "ssize_t", "float", "double", "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "bool"];

// { ok, errors:[string] }. Messages a person could read; the adapter surfaces
// them rather than throwing.
export function validateNativePart(part) {
  const errors = [];
  const bad = m => errors.push(m);
  if (!part || typeof part !== "object") return { ok: false, errors: ["native part is not an object"] };
  if (part.kind !== "native") bad(`native part kind must be "native", got ${JSON.stringify(part.kind)}`);

  const t = part.target;
  const targetOptional = part.action && (part.action.kind === "advanced" || part.action.kind === "webview" || part.action.kind === "view");
  if (t == null && targetOptional) { /* optional for advanced / webview */ }
  else if (!t || typeof t !== "object") bad("native part needs a target");
  else if (!TARGET_KINDS.includes(t.kind)) bad(`target.kind must be one of ${TARGET_KINDS.join(", ")}`);
  else {
    if (t.kind === "export") { if (!t.symbol || typeof t.symbol !== "string") bad("export target needs target.symbol"); }
    else if (t.kind === "method") {
      if (!METHOD_RUNTIMES.includes(t.runtime)) bad(`method target needs target.runtime, one of ${METHOD_RUNTIMES.join(", ")}`);
      else if (t.runtime === "dart") {
        const hasOff = Number.isInteger(t.offset) || (typeof t.offset === "string" && HEX.test(t.offset));
        const hasSym = (typeof t.symbol === "string" && t.symbol) || (typeof t.method === "string" && t.method);
        if (!hasOff && !hasSym) bad("dart method target needs target.offset (integer or 0x-hex) or target.method/symbol");
      } else {
        if (!t.class || typeof t.class !== "string") bad("method target needs target.class");
        if (!t.method || typeof t.method !== "string") bad("method target needs target.method");
      }
      if (t.signature != null && typeof t.signature !== "string") bad("method target.signature must be a string");
      if (t.module != null && typeof t.module !== "string") bad("method target.module must be a string");
    } else {
      if (!t.module || typeof t.module !== "string") bad("target.module (a loaded module name) is required");
      if (t.kind === "signature") {
        if (!t.pattern || typeof t.pattern !== "string") bad("signature target needs target.pattern");
        else { try { parsePattern(t.pattern); } catch (e) { bad(`signature target.pattern: ${e.message}`); } }
      }
      if (t.kind === "offset") {
        const ok = Number.isInteger(t.offset) || (typeof t.offset === "string" && HEX.test(t.offset));
        if (!ok) bad("offset target needs target.offset as an integer or 0x-hex string");
      }
    }
  }

  const managedMethod = t?.kind === "method" && MANAGED_METHOD_RUNTIMES.has(t.runtime);
  const a = part.action;
  if (!a || typeof a !== "object") bad("native part needs an action");
  else if (!ACTION_KINDS.includes(a.kind)) bad(`action.kind must be one of ${ACTION_KINDS.join(", ")}`);
  else if (a.kind === "observe") {
    if (!a.onEnter && !a.onLeave) bad("observe action needs onEnter and/or onLeave");
    for (const k of ["onEnter", "onLeave"]) if (a[k] != null && typeof a[k] !== "string") bad(`action.${k} must be a string of agent JS`);
  } else if (a.kind === "replace") {
    if (typeof a.body !== "string" || !a.body.trim()) bad("replace action needs a body (NativeCallback JS)");
    if (!managedMethod || a.retType != null) {
      if (!NATIVE_TYPES.includes(a.retType)) bad(`replace action needs retType, one of ${NATIVE_TYPES.join(", ")}`);
    }
    if (!managedMethod || a.argTypes != null) {
      if (!Array.isArray(a.argTypes) || !a.argTypes.every(x => NATIVE_TYPES.includes(x) && x !== "void")) bad("replace action needs argTypes: an array (possibly empty) of native types");
    }
  } else if (a.kind === "call") {
    if (managedMethod && a.argTypes == null) {
      if (a.args != null && !Array.isArray(a.args)) bad("action.args must be an array");
    } else {
      validateCall(a, "action", bad, { top: true });
    }
  } else if (a.kind === "advanced") {
    if (typeof a.script !== "string" || !a.script.trim()) bad("advanced action needs a script (instrumentation body that returns a cleanup function)");
  } else if (a.kind === "view") {
    for (const e of validateView(a).errors) bad(e);
  } else if (a.kind === "webview") {
    if (!a.css && !a.js) bad("webview action needs css and/or js");
    if (a.css != null && typeof a.css !== "string") bad("webview action css must be a string");
    if (a.js != null && typeof a.js !== "string") bad("webview action js must be a string");
    if (a.engine != null && !WEBVIEW_ENGINES.includes(a.engine)) bad(`webview action engine must be one of ${WEBVIEW_ENGINES.join(", ")}`);
  }

  return { ok: errors.length === 0, errors };
}

// A call (or its undo). Arguments are JSON: numbers, "0x…" strings, null, or
// { utf8 } | { utf16 } | { bytes } | { alloc } | { hookArg } objects.
const ARG_FORMS = ["utf8", "utf16", "bytes", "alloc", "hookArg"];
function validateCall(c, where, bad, { top = false } = {}) {
  if (!NATIVE_TYPES.includes(c.retType ?? "void")) bad(`${where}.retType must be one of ${NATIVE_TYPES.join(", ")}`);
  const types = c.argTypes ?? [];
  const args = c.args ?? [];
  if (!Array.isArray(types) || !types.every(x => NATIVE_TYPES.includes(x) && x !== "void")) bad(`${where}.argTypes must be an array of native types`);
  else if (!Array.isArray(args) || args.length !== types.length) bad(`${where}.args must be an array with one value per argType (${types.length})`);
  else args.forEach((v, i) => {
    if (v === null || typeof v === "number" || typeof v === "boolean") return;
    if (typeof v === "string") { if (!/^-?(0x[0-9a-f]+|\d+)$/i.test(v.trim())) bad(`${where}.args[${i}]: a string argument must be a number or 0x-hex (pass text as { utf8: "…" })`); return; }
    if (typeof v === "object" && Object.keys(v).length === 1 && ARG_FORMS.includes(Object.keys(v)[0])) {
      if (v.hookArg !== undefined && (!top || !c.when)) bad(`${where}.args[${i}]: { hookArg } needs a \`when\` trigger`);
      return;
    }
    bad(`${where}.args[${i}] must be a number, a 0x-hex string, null, or one of { ${ARG_FORMS.join(" | ")} }`);
  });
  if (!top) {
    if (c.target != null && (typeof c.target !== "object" || !TARGET_KINDS.includes(c.target.kind))) bad(`${where}.target must be a target like the part's`);
    return;
  }
  if (c.thread != null && !CALL_THREADS.includes(c.thread)) bad(`action.thread must be one of ${CALL_THREADS.join(", ")}`);
  if (c.when != null && (typeof c.when !== "object" || !c.when.target || !TARGET_KINDS.includes(c.when.target.kind))) bad("action.when needs { target } (a target like the part's)");
  if (c.when && c.thread === "main") bad("action.when and action.thread:'main' can't be combined");
  if (c.every != null && !(Number.isInteger(c.every) && c.every >= 50)) bad("action.every must be an integer number of ms, at least 50");
  if (c.times != null && !(Number.isInteger(c.times) && c.times >= 1)) bad("action.times must be a positive integer");
  if (c.timeoutMs != null && !(Number.isInteger(c.timeoutMs) && c.timeoutMs >= 100)) bad("action.timeoutMs must be an integer ≥ 100");
  if (c.undo != null) {
    if (typeof c.undo !== "object") bad("action.undo must be a call");
    else validateCall(c.undo, "action.undo", bad);
  }
}
