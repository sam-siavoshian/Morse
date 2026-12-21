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
//          | { what:"bounds" } (also { window, frontmost } on X11)
//          | { what:"screenshot" } -> { mime, base64 }
//          (a screenshot that can't be taken rejects with code "unavailable")
// apply:   { kind:"ui", overlay:{…} }  → an "overlay" event { id, visible:true,
//          overlay, bounds, region, frontmost? }, re-sent when the window moves
//          or comes to the front or goes behind; revert sends { id, visible:false }.
//          The adapter only describes the overlay; the desktop shell draws it
//          (app/parts.js) and reports clicks back through click(id, key).
//          { kind:"ui", automation:{ kind|action, path | element | selector, role?, value? } }
//          → one accessibility action. setValue is revertible (the previous
//          value is restored); press, focus, type and key happen once and
//          revert is a no-op.
// setText(key, text, { ids? }) → n   new text for an overlay element (by its
//          id), re-sent to the shell: how a native part shows live values.
// click(overlayId, key) → { ok, ran } runs the element's onClick steps (ui
//          automation, the same as above) and emits a "click" event
//          { id, key, ok, error? } so other parts of the mod can act on it too.
// adjust(overlayId, { offset?, timer?:{ key, seconds } }) → the change made:
//          the person dragged the part (offset from its anchor's spot), or set a
//          countdown's length. The overlay is re-sent at its new place.

import { EventEmitter } from "node:events";
import { macAccessibility, readTree, windowBounds, performAction, captureWindow, findNodes, findByIdentifier, nodeAtPosition, clickAtPosition, nodeAt, focusWindow, ACTION_KINDS } from "./ax.js";
import { validateOverlayPart, overlayPayload, normaliseOverlay, elementByKey, clickSteps, cleanOffset, validSeconds } from "./overlay.js";
import { featureUrl } from "../web/backend-bridge.js";

export const name = "ui";

// needsPermission "accessibility": macOS hasn't let Morse use other apps'
// controls yet, so the tree, the actions and the window's place all fail. The
// session asks the person first (src/service/sessions.js _attach).
// opts: platform, run (as attach's).
export async function probe(target, { platform = target?.platform || process.platform, run } = {}) {
  const ok = { ok: true, reason: "overlay parts over the window; the accessibility tree and actions where the OS gives them" };
  if (platform !== "darwin") return ok;
  return (await macAccessibility(run ? { run } : {})) === false ? { ...ok, needsPermission: "accessibility" } : ok;
}

// opts: run (injected shell), helper (macOS AX helper path), platform,
//       pollMs (window-follow interval, default 500), subscribe(fn)->unsubscribe
//       (a push source of window moves, replaces polling),
//       aside(what, fn) (run fn with Morse's bar out of the way of "keys" or a "click").
export async function attach(target, opts = {}) {
  // cache: the window this session follows (X11), so following it is cheap.
  const env = { run: opts.run, helper: opts.helper || null, cache: {}, ...(opts.platform ? { platform: opts.platform } : {}) };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  const aside = opts.aside || ((_what, fn) => fn());
  const emitter = new EventEmitter();
  const overlays = new Map(); // id -> overlay
  const backends = new Map(); // feature -> { url, token }
  const fetchImpl = opts.fetchImpl || fetch;
  let lastBounds = null, lastFront = undefined, timer = null, unsubscribe = null, polling = false, gone = false, seq = 0;

  const bounds = () => windowBounds(target, env);

  async function follow() {
    if (polling || gone || !overlays.size) return;
    polling = true;
    try {
      const b = await bounds();
      const next = b.ok ? b.bounds : null;
      const front = b.ok ? b.frontmost : undefined;
      if (JSON.stringify(next) !== JSON.stringify(lastBounds) || front !== lastFront) {
        lastBounds = next; lastFront = front;
        for (const [id, o] of overlays) emitter.emit("overlay", overlayPayload(id, o, next, { frontmost: front }));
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
      if (part?.automation) return act(part.automation);

      const v = validateOverlayPart(part);
      if (!v.ok) throw new Error(`invalid ui overlay part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `ui-overlay-${++seq}-${Date.now().toString(36)}`;
      const overlay = normaliseOverlay(part.overlay);
      overlays.set(id, overlay);
      const b = await bounds();
      lastBounds = b.ok ? b.bounds : null; lastFront = b.ok ? b.frontmost : undefined;
      emitter.emit("overlay", overlayPayload(id, overlay, lastBounds, { frontmost: lastFront }));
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

    // New text for the element with this key in this session's overlays (only
    // those in `ids` when given): a native part's morse.overlay.set. A button,
    // toggle or timer shows it as its label, a panel as its title. Returns how many
    // elements changed.
    setText(key, text, { ids = null } = {}) {
      if (gone) return 0;
      let n = 0;
      for (const [id, overlay] of overlays) {
        if (ids && !ids.includes(id)) continue;
        const el = elementByKey(overlay, String(key));
        if (!el) continue;
        const t = String(text ?? "").slice(0, 2000);
        if (el.type === "button" || el.type === "toggle" || el.type === "timer") el.label = t;
        else if (el.type === "panel") el.title = t;
        else el.text = t;
        n++;
        emitter.emit("overlay", overlayPayload(id, overlay, lastBounds, { frontmost: lastFront }));
      }
      return n;
    },

    // The person clicked an element of one of this session's overlays.
    async click(overlayId, key) {
      if (gone) throw new Error("the ui adapter is detached");
      const overlay = overlays.get(overlayId);
      if (!overlay) throw Object.assign(new Error("that overlay isn't shown any more"), { code: "gone" });
      const el = elementByKey(overlay, key);
      if (!el) throw new Error(`the overlay has no element ${JSON.stringify(key)}`);
      const steps = clickSteps(el);
      let ran = 0, error = null;
      try { for (const step of steps) { await act(step); ran++; } }
      catch (e) { error = e?.message || String(e); }
      emitter.emit("click", { id: overlayId, key, ok: !error, ran, ...(error && { error }) });
      return { ok: !error, ran, ...(error && { error }) };
    },

    // The person moved a part, or set a countdown's length, on screen.
    adjust(overlayId, change = {}) {
      if (gone) throw new Error("the ui adapter is detached");
      const overlay = overlays.get(overlayId);
      if (!overlay) throw Object.assign(new Error("that overlay isn't shown any more"), { code: "gone" });
      const made = {};
      const offset = cleanOffset(change.offset);
      if (offset) { overlay.offset = offset; made.offset = offset; }
      const t = change.timer;
      if (t && typeof t.key === "string" && validSeconds(t.seconds)) {
        const el = elementByKey(overlay, t.key);
        if (!el || el.type !== "timer" || el.mode !== "countdown") throw new Error(`the overlay has no countdown ${JSON.stringify(t.key)}`);
        el.seconds = t.seconds;
        made.timer = { key: t.key, seconds: t.seconds };
      }
      if (!made.offset && !made.timer) throw new Error("nothing to change: give an offset { x, y } or a countdown's seconds");
      emitter.emit("overlay", overlayPayload(overlayId, overlay, lastBounds, { frontmost: lastFront }));
      return made;
    },

    // Grant a Morse Backend feature to interactive web overlays drawn by this
    // session. The secret token stays here in Node; overlay code calls
    // `morse.backend(feature)` through `callBridge`.
    grantBackend(feature, endpoint) {
      if (!feature || !endpoint?.url) return () => {};
      backends.set(feature, { url: String(endpoint.url).replace(/\/+$/, ""), token: endpoint.token || null });
      return () => { backends.delete(feature); };
    },

    // Bridge call from an interactive web overlay (app/parts.js -> service -> here).
    async callBridge(overlayId, req = {}, { osAct = null, audioApply = null } = {}) {
      if (gone) throw new Error("the ui adapter is detached");
      if (!overlays.has(overlayId)) throw Object.assign(new Error("that overlay isn't shown any more"), { code: "gone" });
      const op = String(req.op || "");
      if (op === "backend") {
        const feature = String(req.feature || "");
        const ep = backends.get(feature);
        if (!ep) throw new Error(`feature "${feature}" is not granted to this overlay`);
        // Only under this feature's own routes (/f/<feature>/): the token here
        // is the Backend's own, so a path like "../keys" or "/features" must
        // never reach the management API or another feature.
        const url = featureUrl(ep.url, feature, String(req.path || "/"));
        const headers = {};
        if (req.headers && typeof req.headers === "object") {
          for (const [k, v] of Object.entries(req.headers).slice(0, 16)) if (/^(content-type|accept|x-[a-z0-9-]{1,40})$/i.test(k) && typeof v === "string" && v.length <= 1024) headers[k] = v;
        }
        if (ep.token) headers.authorization = `Bearer ${ep.token}`;
        const init = { method: String(req.method || "GET").toUpperCase(), headers };
        if (req.body != null && init.method !== "GET" && init.method !== "HEAD") {
          init.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
          if (!headers["content-type"] && !headers["Content-Type"]) headers["content-type"] = "application/json";
        }
        const res = await fetchImpl(url, init);
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { ok: res.ok, status: res.status, text, ...(json !== null && { json }) };
      }
      if (op === "ui.act") return act(req.step || req.automation || {});
      if (op === "ui.tree") {
        const t = await readTree(target, env);
        if (!t.ok) return t;
        if (req.query != null || req.role) return { ok: true, matches: findNodes(t.tree, req.query ?? "", { role: req.role || null, limit: req.limit || 50 }) };
        return { ok: true, tree: prune(t.tree, Number.isInteger(req.depth) && req.depth > 0 ? req.depth : 6) };
      }
      if (op === "os.act") {
        if (typeof osAct !== "function") throw new Error("os surface bridge is not available");
        return osAct(req.part);
      }
      if (op === "audio") {
        if (typeof audioApply !== "function") throw new Error("audio surface bridge is not available");
        return audioApply(req.part);
      }
      if (op === "event") {
        emitter.emit("overlay-event", { id: overlayId, name: String(req.name || "event"), data: req.data });
        return { ok: true };
      }
      throw new Error(`unknown overlay bridge op: ${op}`);
    },

    // Bring the app's window to the front (X11; elsewhere the OS does this when a control is pressed).
    async focusWindow() {
      const r = await focusWindow(target, env);
      if (!r.ok) throw Object.assign(new Error(r.reason), { code: "unavailable" });
      return r;
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };

  // One accessibility action. The element is given by path, by `element`
  // (a node id from the tree: JSON of its path) or by `selector` (text the
  // node's name/value contains, narrowed by `role`). type and key may name no
  // element: they go to whatever has focus in the app. Found in a fresh read
  // of the tree, the element's role and name go with the action, so a control
  // that moved since is not mistaken for another.
  async function act(a) {
    const kind = a.kind || a.action;
    if (!ACTION_KINDS.includes(kind)) throw new Error(`ui automation needs kind ${ACTION_KINDS.join(" | ")}`);
    let p = Array.isArray(a.path) ? a.path : null;
    if (!p && typeof a.element === "string") { try { const j = JSON.parse(a.element); if (Array.isArray(j)) p = j; } catch {} }
    const hasIdent = typeof a.identifier === "string" && a.identifier.length > 0;
    const hasPos = a.position && typeof a.position === "object" && Number.isFinite(a.position.x) && Number.isFinite(a.position.y);
    const text = a.selector ?? (p ? null : a.element);
    const pathless = (kind === "type" || kind === "key") && !p && text == null && !hasIdent && !hasPos;
    const needTree = !pathless && (!p || kind === "setValue" || kind === "type");
    const t = needTree ? await tree().catch(() => null) : null;
    let node = null;
    if (!p && !pathless) {
      if (hasIdent) {
        if (!t) throw new Error("couldn't read the accessibility tree to look up identifier");
        node = findByIdentifier(t, a.identifier);
        if (!node) throw new Error(`no element with identifier ${JSON.stringify(a.identifier)} in the accessibility tree`);
        p = node.path;
      } else if (hasPos) {
        if (t) {
          const b = a.position.relative !== false ? await windowBounds(target, env) : null;
          const pt = b?.ok ? { x: b.bounds.x + a.position.x, y: b.bounds.y + a.position.y } : { x: a.position.x, y: a.position.y };
          node = nodeAtPosition(t, pt);
          if (node) p = node.path;
        }
        if (!p && kind === "press") {
          const c = await aside("click", () => clickAtPosition(target, a.position, env));
          if (!c.ok) throw Object.assign(new Error(c.reason), c.unavailable ? { code: "unavailable" } : {});
          const id = `ui-act-${++seq}-${Date.now().toString(36)}`;
          return { handle: { adapter: name, id, oneShot: true }, position: c.position };
        }
        if (!p) throw new Error(`no element at position (${a.position.x}, ${a.position.y}) in the accessibility tree`);
      } else {
        if (text == null) throw new Error("ui automation needs the element (path, identifier, position, element id, or selector text)");
        if (!t) throw new Error("couldn't read the accessibility tree");
        node = findNodes(t, text, { limit: 1, role: a.role || null })[0];
        if (!node) throw new Error(`no element matching ${JSON.stringify(text)}${a.role ? ` (${a.role})` : ""} in the accessibility tree`);
        p = node.path;
      }
    } else if (p && t) node = nodeAt(t, p);
    if (node?.secret && kind !== "press" && kind !== "focus") throw new Error("Morse doesn't read or fill password fields");
    const expect = a.expect || (node ? { role: node.role, name: node.name } : null);
    const before = kind === "setValue" ? node : null;
    const go = () => performAction(target, { kind, path: p, value: a.value, ...(a.axAction && { axAction: a.axAction }), ...(expect && { expect }) }, env);
    const r = kind === "type" || kind === "key" ? await aside("keys", go) : await go();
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
