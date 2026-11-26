// The ui adapter: the universal fallback. It works on everything because it
// doesn't need a renderer or a debuggable process — it reads the OS
// accessibility tree, performs accessibility actions, and applies "overlay
// parts": declarative UI Morse draws over the target window.
//
// Implements the one adapter interface (ARCHITECTURE.md):
//   { name, probe(target) -> { ok, reason },
//     attach(target) -> session }
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn)
//
// The drawing of an overlay belongs to the overlay engineer's window; this
// adapter emits the overlay part + target-window bounds via on("overlay", …)
// and tracks the handle so revert removes it (on("overlay", {visible:false})).
// Accessibility helpers that can't run on this machine report unverified rather
// than pretend; they are unit-tested against recorded fixtures.

import { EventEmitter } from "node:events";
import { authorizeTarget, screenPart } from "../boundaries.js";
import { readTree, windowBounds, performAction } from "./ax.js";
import { validateOverlayPart, overlayPayload } from "./overlay.js";

export const name = "ui";

// The fallback: ok as long as the process is the current user's. It can always
// draw an overlay over the window; the accessibility tree is best-effort.
export async function probe(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) return { ok: false, reason: gate.reason };
  return { ok: true, reason: "the universal fallback: overlay parts always; the accessibility tree where the OS provides it" };
}

export async function attach(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) throw new Error(`ui adapter refused: ${gate.reason}`);

  const emitter = new EventEmitter();
  const helper = opts.helper || null;         // macOS morse-picker path
  const run = opts.run || undefined;          // injectable for tests/fixtures
  const overlays = new Map();                 // handle -> { id, overlay }
  let boundsTimer = null;

  // Re-anchor overlays when the window moves. A native helper (AXObserver /
  // SetWinEventHook) can push bounds via opts.subscribe; otherwise poll slowly.
  function currentBounds() { return windowBounds(target, { run, helper }); }

  function emitOverlay(handle) {
    const rec = overlays.get(handle);
    if (!rec) return;
    const b = currentBounds();
    emitter.emit("overlay", overlayPayload(rec.id, rec.overlay, b.ok ? b.bounds : null));
  }

  function startAnchoring() {
    if (opts.subscribe) { opts.subscribe(() => { for (const h of overlays.keys()) emitOverlay(h); }); return; }
    if (boundsTimer) return;
    boundsTimer = setInterval(() => { if (overlays.size) for (const h of overlays.keys()) emitOverlay(h); }, opts.pollMs || 500);
    boundsTimer.unref?.();
  }

  return {
    name,
    target,

    // Read the accessibility tree, the window bounds, or find nodes by text.
    async inspect(query = {}) {
      const what = query.what || "tree";
      if (what === "bounds") return currentBounds();
      if (what === "tree") return readTree(target, { run, helper });
      if (what === "find") {
        const t = readTree(target, { run, helper });
        if (!t.ok) return t;
        const rx = new RegExp(query.text || query.name || ".", "i");
        const hits = [];
        const walk = n => { if (rx.test(n.name) || rx.test(n.role)) hits.push({ role: n.role, name: n.name, path: n.path, bounds: n.bounds, actions: n.actions }); n.children.forEach(walk); };
        walk(t.tree);
        return { ok: true, matches: hits.slice(0, query.limit || 50) };
      }
      return { ok: false, reason: `unknown ui inspect query: ${what}` };
    },

    // apply one ui part:
    //   { kind:"ui", overlay:{…} }      → emit an overlay part + bounds (tracked)
    //   { kind:"ui", automation:{…} }   → perform an accessibility action
    async apply(part) {
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);

      if (part.automation) {
        const res = performAction(target, part.automation, { run, helper });
        if (!res.ok) throw new Error(res.reason || (res.unverified ? "accessibility actions aren't available on this machine" : "action failed"));
        // An automation action is a one-shot (a press); the handle lets a caller
        // record it, but there's nothing to undo for a press. setValue records
        // the prior value for revert when the reader can read it.
        const handle = { adapter: name, id: `ui-act-${Date.now().toString(36)}`, automation: true };
        return { handle };
      }

      const v = validateOverlayPart(part);
      if (!v.ok) throw new Error(`invalid ui overlay part: ${v.errors.join("; ")}`);
      const id = part.id || `ui-overlay-${overlays.size + 1}-${Date.now().toString(36)}`;
      const handle = { adapter: name, id };
      overlays.set(handle, { id, overlay: part.overlay });
      startAnchoring();
      emitOverlay(handle);
      return { handle };
    },

    async revert(handle) {
      if (overlays.has(handle)) {
        const rec = overlays.get(handle);
        overlays.delete(handle);
        emitter.emit("overlay", { id: rec.id, visible: false }); // overlay window removes it
        if (!overlays.size && boundsTimer) { clearInterval(boundsTimer); boundsTimer = null; }
        return true;
      }
      // automation handles: a press has nothing to undo.
      return true;
    },

    async detach() {
      for (const rec of overlays.values()) emitter.emit("overlay", { id: rec.id, visible: false });
      overlays.clear();
      if (boundsTimer) { clearInterval(boundsTimer); boundsTimer = null; }
      emitter.emit("detached", { reason: "requested" });
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

export default { name, probe, attach };
