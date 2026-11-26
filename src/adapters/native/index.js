// The native adapter: a write path into a process the user owns, through Frida.
//
//   probe(target)        -> { ok, reason }
//   attach(target, opts) -> session
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn)        events: detached, error, mod, tap, output
//
// inspect: query.what = modules | exports | imports | ranges | read | scan |
//          objc-classes | objc-methods (see agent.js). No screenshots here.
// apply:   one native part (observe | replace | advanced on export | signature |
//          offset). Each hook is try/caught in the target and revertible.
// detach:  reverts every hook and leaves the process running, as found.

import { EventEmitter } from "node:events";
import { assess, screenPart } from "../boundaries.js";
import { NativeFridaSession, loadFrida, fridaMissingMessage } from "./session.js";
import { validateNativePart } from "./schema.js";
import { toFridaPattern } from "./sigscan.js";

// Signatures go to Frida in its own syntax.
const fridaTarget = t => (t && t.kind === "signature" ? { ...t, pattern: toFridaPattern(t.pattern) } : t || null);

export const name = "native";

export async function probe(target) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  const verdict = assess(target);
  if (!verdict.gate.ok) return { ok: false, reason: verdict.gate.reason };
  if (!verdict.attachable) return { ok: false, reason: verdict.text };
  if (!(await loadFrida())) return { ok: false, reason: fridaMissingMessage() };
  return { ok: true, reason: verdict.restrictions.length ? verdict.text : "a process you own that Frida can attach to" };
}

// opts.spawn ({ program, argv? }): start that program under Frida instead of
// attaching to target.pid (tests; containers that refuse attach-to-running).
// A spawned process is Morse's own child, so the target gate doesn't apply to
// it, and detach() ends it.
export async function attach(target, opts = {}) {
  if (!opts.spawn) {
    const verdict = assess(target);
    if (!verdict.gate.ok) throw new Error(`native adapter refused: ${verdict.gate.reason}`);
    if (!verdict.attachable) throw new Error(`native adapter can't attach: ${verdict.text}`);
  }

  const fsess = new NativeFridaSession(target);
  const emitter = new EventEmitter();
  for (const ev of ["mod", "tap", "output", "error"]) fsess.on(ev, e => { if (ev !== "error" || emitter.listenerCount("error")) emitter.emit(ev, e); });
  fsess.on("detached", e => { emitter.emit("detached", e); emitter.removeAllListeners(); });

  const res = await fsess.attach({ spawn: opts.spawn || null });
  if (!res.ok) throw new Error(res.diagnostics || res.reason || "attach failed");

  let seq = 0;
  return {
    name,
    target,
    get pid() { return fsess.pid; },

    async inspect(query = {}) {
      if ((query.what || "") === "screenshot") throw Object.assign(new Error("the native adapter can't take screenshots; use the web or ui adapter"), { code: "unavailable" });
      return fsess.inspect(query.what === "scan" && query.pattern ? { ...query, pattern: toFridaPattern(query.pattern) } : query);
    },

    async apply(part) {
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      const v = validateNativePart(part);
      if (!v.ok) throw new Error(`invalid native part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `native-${++seq}-${Date.now().toString(36)}`;
      const [r] = await fsess.apply([{ id, target: fridaTarget(part.target), action: part.action }]);
      if (!r || r.status !== "applied") throw new Error(r?.error || "the process wouldn't take that hook");
      return { handle: { adapter: name, id } };
    },

    async revert(handle) {
      if (!handle?.id) return false;
      return fsess.revert(handle.id);
    },

    detach: () => fsess.detach(),

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

export default { name, probe, attach };
