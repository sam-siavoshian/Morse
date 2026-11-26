// The web adapter: a write path into a Chromium-family renderer (Electron, CEF,
// browsers, WebView2/Tauri where reachable) of an ALREADY-RUNNING app.
//
// Implements the one adapter interface (ARCHITECTURE.md):
//   { name, probe(target) -> { ok, reason },
//     attach(target) -> session }
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn)
//
// The debugging transport (transport.js + discovery.js) is internal to this
// directory; nothing outside knows the mechanism. apply installs CSS or JS
// through the tracked kit (kit.js) so every element/listener/timer/observer/
// stylesheet is undone on revert, and re-applies parts after reload/navigation.
// A web part can call the Morse Backend through the adapter (backend-bridge.js);
// the page never sees the bearer token.

import { EventEmitter } from "node:events";
import { authorizeTarget, screenPart } from "../boundaries.js";
import { BrowserConnection } from "./transport.js";
import { discoverEndpoint, browserWsUrl as wsUrlOf } from "./discovery.js";
import { KIT_SOURCE, wrapJs, cssSource, offSource } from "./kit.js";
import { createBackendBridge, PAGE_SHIM } from "./backend-bridge.js";

export const name = "web";

const CHROMIUM_KINDS = new Set(["electron", "cef", "browser", "tauri", "webview2", "chromium"]);
const INTERNAL = /^(devtools|chrome|chrome-extension|chrome-untrusted|edge|brave|view-source):/i;

function isChromium(target) {
  if (target?.kind && CHROMIUM_KINDS.has(target.kind)) return true;
  return (target?.runtimes || []).some(r => ["electron", "chromium", "cef"].includes(r.type));
}

// { ok, reason, needsRelaunch?, relaunch? }
export async function probe(target, opts = {}) {
  if (!isChromium(target)) return { ok: false, reason: "not a Chromium-family app (no renderer to reach)" };
  const gate = authorizeTarget(target);
  if (!gate.ok) return { ok: false, reason: gate.reason };
  const ep = await discoverEndpoint(target, opts);
  if (ep.ok) return { ok: true, reason: `reachable via ${ep.how}` };
  if (ep.needsRelaunch) return { ok: false, reason: ep.reason, needsRelaunch: true, relaunch: ep.relaunch };
  return { ok: false, reason: ep.reason || "no debugging endpoint" };
}

// opts.backend: { url, token } for morse.backend(). opts.endpoint: { port } to
// skip discovery (tests). opts.selectTarget: (targets)=>target id override.
export async function attach(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) throw new Error(`web adapter refused: ${gate.reason}`);

  let port = opts.endpoint?.port;
  if (!port) {
    const ep = await discoverEndpoint(target, opts);
    if (!ep.ok) { const e = new Error(ep.reason || "no debugging endpoint"); e.needsRelaunch = ep.needsRelaunch; e.relaunch = ep.relaunch; throw e; }
    port = ep.port;
  }

  const wsUrl = await wsUrlOf(port);
  const conn = await BrowserConnection.connect(wsUrl, { timeoutMs: 8000 });
  const emitter = new EventEmitter();
  conn.on("Target.detachedFromTarget", () => {});
  conn.ws.addEventListener?.("close", () => emitter.emit("detached", { reason: "connection closed" }));

  // Pick the renderer to drive.
  const targets = await conn.listTargets();
  const pick = opts.selectTarget ? opts.selectTarget(targets) : primaryTarget(targets);
  if (!pick) { conn.close(); throw new Error("no attachable renderer target in this app"); }
  const session = await conn.attachToTarget(pick.id);

  await session.send("Page.enable").catch(() => {});
  await session.send("Runtime.enable").catch(() => {});
  await session.send("DOM.enable").catch(() => {});

  // Backend bridge (token stays in Node) + kit, on this document and future ones.
  const bridge = createBackendBridge(session, opts.backend || null);
  await bridge.install();
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source: KIT_SOURCE }).catch(() => {});
  await evaluate(session, KIT_SOURCE);

  // Active parts, so we can re-apply after a reload/navigation.
  const active = new Map(); // id -> { kind, css?|js? }
  const handles = new Map(); // handle -> id

  async function reinject() {
    await evaluate(session, PAGE_SHIM).catch(() => {});
    await evaluate(session, KIT_SOURCE).catch(() => {});
    for (const [id, part] of active) {
      try { await evaluate(session, sourceFor(id, part)); } catch (e) { emitter.emit("error", e); }
    }
    emitter.emit("navigated", {});
  }
  // A new document cleared our world: re-apply.
  session.on("Runtime.executionContextsCleared", () => { reinject().catch(() => {}); });
  session.on("Page.frameNavigated", ({ frame }) => { if (frame && !frame.parentId) reinject().catch(() => {}); });

  function sourceFor(id, part) {
    return part.kind === "css" ? cssSource(id, part.css) : wrapJs(id, part.js);
  }

  return {
    name,
    target,
    port,

    // Read-only reflection of the renderer.
    async inspect(query) { return inspect(session, query || {}); },

    // Install one web part: { kind:"css", css } or { kind:"js", js }. Also
    // accepts a generic web part { css?, js? } (applies whichever is present).
    async apply(part) {
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      const id = part.id || `web-${active.size + 1}-${Date.now().toString(36)}`;
      const norm = part.kind === "css" || (part.css && !part.js) ? { kind: "css", css: part.css ?? part.source ?? "" }
        : part.kind === "js" || part.js ? { kind: "js", js: part.js ?? part.source ?? "" }
        : null;
      if (!norm) throw new Error("web part needs css or js");
      const res = await evaluate(session, sourceFor(id, norm));
      if (res && res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || "mod JS threw");
      active.set(id, norm);
      const handle = { adapter: name, id };
      handles.set(handle, id);
      return { handle };
    },

    async revert(handle) {
      const id = handles.get(handle) || handle?.id;
      if (!id) return false;
      await evaluate(session, offSource(id)).catch(() => {});
      active.delete(id);
      handles.delete(handle);
      return true;
    },

    async detach() {
      for (const id of [...active.keys()]) await evaluate(session, offSource(id)).catch(() => {});
      active.clear();
      bridge.dispose();
      try { await session.send("Page.removeScriptToEvaluateOnNewDocument", {}).catch(() => {}); } catch {}
      try { session.detachTarget(); } catch {}
      try { conn.close(); } catch {}
      emitter.emit("detached", { reason: "requested" });
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },

    _conn: conn, _session: session,
  };
}

// The main renderer to drive: a top-level page document the person looks at.
export function primaryTarget(targets = []) {
  const pages = targets.filter(t => (t.type === "page" || t.type === "webview") && t.url && t.url !== "about:blank" && !INTERNAL.test(t.url));
  // Prefer http(s)/app/file UI over everything else; first wins.
  return pages.find(t => /^(https?|app|file):/i.test(t.url)) || pages[0] || null;
}

// ---- inspect ---------------------------------------------------------------

async function inspect(session, query) {
  const what = query.what || "outline";
  if (what === "eval") {
    // Read-only expression eval in the page. returnByValue; no side effects
    // intended (it's the caller's expression — observe, don't mutate).
    const r = await session.send("Runtime.evaluate", { expression: String(query.expression || ""), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description || "eval error" };
    return { value: r.result?.value };
  }
  if (what === "globals") {
    const r = await session.send("Runtime.evaluate", {
      expression: `(() => { const skip = new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(globalThis))); return Object.getOwnPropertyNames(globalThis).filter(k => !skip.has(k) && !/^(webkit|chrome|_|\\$)/.test(k)).slice(0, 400); })()`,
      returnByValue: true });
    return { globals: r.result?.value || [] };
  }
  if (what === "computed") {
    const r = await session.send("Runtime.evaluate", {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(query.selector || "body")}); if (!el) return null; const cs = getComputedStyle(el); const out = {}; for (const p of (${JSON.stringify(query.props || null)} || ["display","color","background-color","font-size","visibility","position"])) out[p] = cs.getPropertyValue(p); return out; })()`,
      returnByValue: true });
    return { selector: query.selector, computed: r.result?.value || null };
  }
  if (what === "listeners") {
    // DOMDebugger.getEventListeners needs an object id.
    const node = await session.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(query.selector || "body")})`, returnByValue: false });
    if (!node.result?.objectId) return { listeners: [] };
    const l = await session.send("DOMDebugger.getEventListeners", { objectId: node.result.objectId }).catch(() => ({ listeners: [] }));
    return { selector: query.selector, listeners: (l.listeners || []).map(x => ({ type: x.type, useCapture: x.useCapture, passive: x.passive })) };
  }
  // default: a DOM outline with a stable selector per node.
  const depth = Math.min(query.depth || 3, 6);
  const r = await session.send("Runtime.evaluate", {
    expression: `(${domOutline.toString()})(${depth}, ${JSON.stringify(query.root || "body")})`,
    returnByValue: true });
  return { outline: r.result?.value || null };
}

// Runs in the page: a compact DOM outline with a stable-ish selector per node.
function domOutline(maxDepth, rootSel) {
  const root = document.querySelector(rootSel) || document.body;
  const sel = el => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 4; e = e.parentElement) {
      let s = e.tagName.toLowerCase();
      if (e.classList.length) s += "." + Array.from(e.classList).slice(0, 2).map(c => CSS.escape(c)).join(".");
      const sibs = e.parentElement ? Array.from(e.parentElement.children).filter(c => c.tagName === e.tagName) : [];
      if (sibs.length > 1) s += `:nth-of-type(${sibs.indexOf(e) + 1})`;
      parts.unshift(s);
      if (e.id) { parts[0] = "#" + CSS.escape(e.id); break; }
    }
    return parts.join(" > ");
  };
  const walk = (el, depth) => {
    const node = { tag: el.tagName.toLowerCase(), selector: sel(el) };
    if (el.id) node.id = el.id;
    if (el.classList.length) node.classes = Array.from(el.classList).slice(0, 5);
    const text = (el.childNodes.length === 1 && el.firstChild.nodeType === 3) ? el.textContent.trim().slice(0, 60) : "";
    if (text) node.text = text;
    if (depth < maxDepth) {
      const kids = Array.from(el.children).slice(0, 20).map(c => walk(c, depth + 1));
      if (kids.length) node.children = kids;
    }
    return node;
  };
  return walk(root, 0);
}

async function evaluate(session, expression) {
  return session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false });
}

export default { name, probe, attach, primaryTarget };
