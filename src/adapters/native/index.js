// The native adapter: a write path into a process the user owns, through Frida.
//
// Implements the one adapter interface (ARCHITECTURE.md):
//   { name, probe(target) -> { ok, reason },
//     attach(target) -> session }
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn)
//
// inspect  — modules, exports, imports, memory ranges, read memory, ObjC
//            classes/methods, a live byte-signature scan.
// apply    — one native part (observe | replace on export|signature|offset, or
//            an advanced instrumentation script body). Each hook try/caught and
//            individually revertible.
// detach   — leaves the process exactly as found. Target exit is surfaced as the
//            "detached" event.

import { EventEmitter } from "node:events";
import { assess, authorizeTarget } from "../boundaries.js";
import { NativeFridaSession, loadFrida, fridaMissingMessage } from "./session.js";
import { validateNativePart, partId } from "./schema.js";

export const name = "native";

// { ok, reason }. Does not attach; it says whether this adapter *could*.
export async function probe(target) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  const frida = await loadFrida();
  if (!frida) return { ok: false, reason: fridaMissingMessage() };
  const verdict = assess(target);
  if (!verdict.gate.ok) return { ok: false, reason: verdict.gate.reason };
  if (!verdict.attachable) return { ok: false, reason: verdict.text };
  return { ok: true, reason: "a user-owned process Frida can attach to" };
}

// Attach and return a session. `opts.spawn` ({ program, options }) drives the
// identical hooking path via Frida spawn, for containers whose ptrace config
// stalls attach-to-running (the example uses it; real attach uses plain attach).
export async function attach(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) throw new Error(`native adapter refused: ${gate.reason}`);
  const verdict = assess(target);
  if (!opts.spawn && !verdict.attachable) throw new Error(`native adapter can't attach: ${verdict.text}`);

  const fsess = new NativeFridaSession(target);
  const emitter = new EventEmitter();
  // forward raw agent events
  fsess.on("mod", e => emitter.emit("mod", e));
  fsess.on("tap", e => emitter.emit("tap", e));
  fsess.on("error", e => emitter.emit("error", e));
  fsess.on("detached", e => emitter.emit("detached", e));
  fsess.on("output", e => emitter.emit("output", e));

  const res = await fsess.attach({ spawn: opts.spawn || null });
  if (!res.ok) throw new Error(res.diagnostics || res.reason || "attach failed");

  // handle -> the agent spec id we installed, so revert can address it.
  const handles = new Map();

  return {
    name,
    target,
    get pid() { return fsess.spawnedPid || target.pid; },

    // Read-only reflection. query.what: modules | exports | imports | ranges |
    // read | scan | objc-classes | objc-methods (see agent.js).
    async inspect(query) { return fsess.inspect(query); },

    // Install one native part. Returns { handle } or throws with the reason.
    async apply(part) {
      const v = validateNativePart(part);
      if (!v.ok) throw new Error(`invalid native part: ${v.errors.join("; ")}`);
      const id = partId(part, "native-" + (handles.size + 1) + "-" + Date.now().toString(36));
      const spec = { id, target: part.target, action: part.action };
      const results = await fsess.apply([spec]);
      const r = Array.isArray(results) ? results[0] : results;
      if (!r || r.status !== "applied") throw new Error(r?.error || "the process wouldn't take that hook");
      const handle = { adapter: name, id };
      handles.set(handle, id);
      return { handle };
    },

    async revert(handle) {
      const id = handles.get(handle) || handle?.id;
      if (!id) return false;
      const ok = await fsess.revert(id);
      if (ok) handles.delete(handle);
      return ok;
    },

    async detach() { await fsess.detach(); },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },

    // escape hatch for the registry / tests
    _frida: fsess,
  };
}

export default { name, probe, attach };
