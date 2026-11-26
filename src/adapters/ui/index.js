// The ui adapter: the fallback that needs neither a renderer nor a debuggable
// process. It reads the OS accessibility tree, performs accessibility actions,
// captures the window, and applies overlay parts: declarative UI that Morse's
// own overlay window draws over the target window.
//
//   probe(target)        -> { ok, reason }
//   attach(target, opts) -> session
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn)        events: overlay, detached
//
// inspect: { what:"tree", role?, query?, depth? } | { what:"find", text, role? }
//          | { what:"bounds" } | { what:"screenshot" } -> { mime, base64 }
//          (a screenshot that can't be taken rejects with code "unavailable")
// apply:   { kind:"ui", overlay:{…} }  → an "overlay" event { id, visible:true,
//          overlay, bounds, region }, re-sent when the window moves; revert sends
//          { id, visible:false }. The adapter only describes the overlay; the
//          desktop shell draws it.
//          { kind:"ui", automation:{ kind|action, path | element | selector, value? } }
//          → one accessibility action. setValue is revertible (the previous
//          value is restored); press and focus happen once and revert is a no-op.

import { EventEmitter } from "node:events";
import { authorizeTarget, screenPart } from "../boundaries.js";
import { readTree, windowBounds, performAction, captureWindow, findNodes, nodeAt, ACTION_KINDS } from "./ax.js";
import { validateOverlayPart, overlayPayload } from "./overlay.js";

export const name = "ui";

export async function probe(target) {
  const gate = authorizeTarget(target);
  if (!gate.ok) return { ok: false, reason: gate.reason };
  return { ok: true, reason: "overlay parts over the window; the accessibility tree and actions where the OS gives them" };
}

// opts: run (injected shell), helper (macOS AX helper path), platform,
//       pollMs (window-follow interval, default 500), subscribe(fn)->unsubscribe
//       (a push source of window moves, replaces polling).
export async function attach(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) throw new Error(`ui adapter refused: ${gate.reason}`);

  const env = { run: opts.run, helper: opts.helper || null, ...(opts.platform ? { platform: opts.platform } : {}) };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const emitter = new EventEmitter();
  const overlays = new Map(); // id -> overlay
  let lastBounds = null, timer = null, unsubscribe = null, polling = false, gone = false, seq = 0;

  const bounds = () => windowBounds(target, env);

  async function follow() {
    if (polling || gone || !overlays.size) return;
    polling = true;
    try {
      const b = await bounds();
      const next = b.ok ? b.bounds : null;
      if (JSON.stringify(next) !== JSON.stringify(lastBounds)) {
        lastBounds = next;
        for (const [id, o] of overlays) emitter.emit("overlay", overlayPayload(id, o, next));
      }
    } finally { polling = false; }
  }
  function startFollowing() {
    if (timer || unsubscribe) return;
    if (opts.subscribe) unsubscribe = opts.subscribe(() => { follow().catch(() => {}); });
    else { timer = setInterval(() => { follow().catch(() => {}); }, opts.pollMs || 500); timer.unref?.(); }
  }
  function stopFollowing() {
    if (timer) clearInterval(timer);
    if (typeof unsubscribe === "function") unsubscribe();
    timer = null; unsubscribe = null;
  }

  const tree = async () => {
    const t = await readTree(target, env);
    if (!t.ok) throw Object.assign(new Error(t.reason), { code: "unavailable" });
    return t.tree;
  };

  return {
    name,
    target,

    async inspect(query = {}) {
      const what = query.what || "tree";
      if (what === "bounds") return bounds();
      if (what === "screenshot") {
        const shot = await captureWindow(target, env);
        if (shot.ok === false) throw Object.assign(new Error(shot.reason), { code: "unavailable" });
        return shot;
      }
      if (what === "tree" || what === "find") {
        const t = await readTree(target, env);
        if (!t.ok) return t;
        const text = what === "find" ? (query.text ?? query.name ?? "") : query.query;
        if (text != null || query.role) return { ok: true, source: t.source, matches: findNodes(t.tree, text, { role: query.role, limit: query.limit || 50 }) };
        return { ok: true, source: t.source, tree: prune(t.tree, Number.isInteger(query.depth) && query.depth > 0 ? query.depth : Infinity) };
      }
      throw new Error(`unknown ui inspect query: ${what}`);
    },

    async apply(part) {
      if (gone) throw new Error("the ui adapter is detached");
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      if (part?.automation) return act(part.automation);

      const v = validateOverlayPart(part);
      if (!v.ok) throw new Error(`invalid ui overlay part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `ui-overlay-${++seq}-${Date.now().toString(36)}`;
      overlays.set(id, part.overlay);
      const b = await bounds();
      lastBounds = b.ok ? b.bounds : null;
      emitter.emit("overlay", overlayPayload(id, part.overlay, lastBounds));
      startFollowing();
      return { handle: { adapter: name, id } };
    },

    async revert(handle) {
      if (!handle?.id) return false;
      if (handle.oneShot) return true; // a press or focus has nothing to undo
      if (handle.restore) {
        const r = await performAction(target, { kind: "setValue", path: handle.restore.path, value: handle.restore.value }, env);
        return r.ok;
      }
      if (!overlays.delete(handle.id)) return true;
      emitter.emit("overlay", { id: handle.id, visible: false });
      if (!overlays.size) stopFollowing();
      return true;
    },

    async detach() {
      if (gone) return;
      gone = true;
      stopFollowing();
      for (const id of overlays.keys()) emitter.emit("overlay", { id, visible: false });
      overlays.clear();
      emitter.emit("detached", { reason: "requested" });
      emitter.removeAllListeners();
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };

  // One accessibility action. The element is given by path, by `element`
  // (a node id from the tree: JSON of its path) or by `selector` (text the
  // node's name/value contains).
  async function act(a) {
    const kind = a.kind || a.action;
    if (!ACTION_KINDS.includes(kind)) throw new Error(`ui automation needs kind ${ACTION_KINDS.join(" | ")}`);
    let p = Array.isArray(a.path) ? a.path : null;
    if (!p && typeof a.element === "string") { try { const j = JSON.parse(a.element); if (Array.isArray(j)) p = j; } catch {} }
    const needTree = !p || kind === "setValue";
    const t = needTree ? await tree() : null;
    if (!p) {
      const text = a.selector ?? a.element;
      if (text == null) throw new Error("ui automation needs the element (path, element id, or selector text)");
      const hit = findNodes(t, text, { limit: 1 })[0];
      if (!hit) throw new Error(`no element matching ${JSON.stringify(text)} in the accessibility tree`);
      p = hit.path;
    }
    const before = kind === "setValue" ? nodeAt(t, p) : null;
    const r = await performAction(target, { kind, path: p, value: a.value }, env);
    if (!r.ok) throw Object.assign(new Error(r.reason), r.unavailable ? { code: "unavailable" } : {});
    const id = `ui-act-${++seq}-${Date.now().toString(36)}`;
    if (kind === "setValue") return { handle: { adapter: name, id, restore: { path: p, value: before?.value ?? "" } } };
    return { handle: { adapter: name, id, oneShot: true } };
  }
}

function prune(n, depth, d = 0) {
  return { ...n, children: d + 1 >= depth ? [] : n.children.map(c => prune(c, depth, d + 1)) };
}

export default { name, probe, attach };
