// Validation for a native mod part (the `kind:"native"` part of a mod v2).
//
//   { kind:"native",
//     target: { kind:"export",    module?, symbol }
//             { kind:"signature", module,  pattern }   // sigscan syntax
//             { kind:"offset",    module,  offset },    // number or "0x…"
//     action: { kind:"observe",  onEnter?, onLeave? }   // agent-side JS bodies
//             { kind:"replace",  retType, argTypes, body }
//             { kind:"advanced", script } }             // caller-supplied instrumentation
//
// The onEnter/onLeave/body/script strings are evaluated *inside the target* by
// the agent. Observe (read-only) is the kind the docs steer people to; replace
// and advanced change behaviour and are opt-in.

export const TARGET_KINDS = ["export", "signature", "offset"];
export const ACTION_KINDS = ["observe", "replace", "advanced"];

const HEX = /^0x[0-9a-fA-F]+$/;

// { ok, errors:[string] }. Messages a person could read; the adapter surfaces
// them rather than throwing.
export function validateNativePart(part) {
  const errors = [];
  const bad = m => errors.push(m);
  if (!part || typeof part !== "object") return { ok: false, errors: ["native part is not an object"] };
  if (part.kind !== "native") bad(`native part kind must be "native", got ${JSON.stringify(part.kind)}`);

  const t = part.target;
  if (!t || typeof t !== "object") bad("native part needs a target");
  else if (!TARGET_KINDS.includes(t.kind)) bad(`target.kind must be one of ${TARGET_KINDS.join(", ")}`);
  else {
    if (t.kind === "export") { if (!t.symbol || typeof t.symbol !== "string") bad("export target needs target.symbol"); }
    else {
      if (!t.module || typeof t.module !== "string") bad("target.module (a loaded module name) is required");
      if (t.kind === "signature" && (!t.pattern || typeof t.pattern !== "string")) bad("signature target needs target.pattern");
      if (t.kind === "offset") {
        const ok = Number.isInteger(t.offset) || (typeof t.offset === "string" && HEX.test(t.offset));
        if (!ok) bad("offset target needs target.offset as an integer or 0x-hex string");
      }
    }
  }

  const a = part.action;
  if (!a || typeof a !== "object") bad("native part needs an action");
  else if (!ACTION_KINDS.includes(a.kind)) bad(`action.kind must be one of ${ACTION_KINDS.join(", ")}`);
  else if (a.kind === "observe") {
    if (!a.onEnter && !a.onLeave) bad("observe action needs onEnter and/or onLeave");
    for (const k of ["onEnter", "onLeave"]) if (a[k] != null && typeof a[k] !== "string") bad(`action.${k} must be a string of agent JS`);
  } else if (a.kind === "replace") {
    if (typeof a.body !== "string" || !a.body.trim()) bad("replace action needs a body (NativeCallback JS)");
    if (!a.retType || typeof a.retType !== "string") bad("replace action needs retType (e.g. 'int', 'pointer', 'void')");
    if (!Array.isArray(a.argTypes)) bad("replace action needs argTypes (an array, possibly empty)");
  } else if (a.kind === "advanced") {
    if (typeof a.script !== "string" || !a.script.trim()) bad("advanced action needs a script (instrumentation body that returns a cleanup function)");
  }

  return { ok: errors.length === 0, errors };
}

// An id the agent/session key an installed hook by; a part may carry its own.
export function partId(part, fallback) {
  return (part && typeof part.id === "string" && part.id) || fallback || ("native-" + Math.random().toString(36).slice(2, 9));
}
