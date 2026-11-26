// The web adapter: a write path into a Chromium-family renderer (Electron, CEF,
// Chromium browsers, WebView2 on Windows) of an ALREADY-RUNNING app.
//
//   probe(target, opts)  -> { ok, reason, needsRelaunch?, relaunch? }
//   attach(target, opts) -> session
//   session: inspect(query), apply(part) -> { handle }, revert(handle),
//            detach(), on(event, fn), grantBackend(feature, endpoint) -> release
//
// The debugging transport (transport.js, discovery.js) is internal to this
// directory. A part is installed twice: evaluated in the current document now,
// and registered for every new document (Page.addScriptToEvaluateOnNewDocument),
// so it survives reloads and navigations without the adapter racing the page.
// revert() removes both; detach() reverts everything, removes the kit, the
// backend binding and every registered script, and closes the connection.
//
// Tauri on macOS/Linux and other WebKit views have no Chromium debugging
// protocol; they are left to the native and ui adapters.

import { EventEmitter } from "node:events";
import { authorizeTarget, screenPart } from "../boundaries.js";
import { BrowserConnection } from "./transport.js";
import { discoverEndpoint, versionAt } from "./discovery.js";
import { runNowSource, onNewDocumentSource, offSource, DISPOSE_SOURCE } from "./kit.js";
import { createBackendBridge } from "./backend-bridge.js";

export const name = "web";

const INTERNAL = /^(devtools|chrome|chrome-extension|chrome-untrusted|edge|brave|view-source):/i;

// Whether this target has a Chromium renderer we could reach at all.
export function isChromium(target, platform = target?.platform || process.platform) {
  const kind = target?.kind;
  const types = (target?.runtimes || []).map(r => r?.type);
  if (["electron", "cef", "browser", "chromium"].includes(kind)) return true;
  if (types.some(t => ["electron", "chromium", "cef"].includes(t))) return true;
  // WebView2 (and Tauri, which uses it) only on Windows.
  if (platform === "win32" && (["webview", "webview2", "tauri"].includes(kind) || types.includes("webview2"))) return true;
  return false;
}

export async function probe(target, opts = {}) {
  if (!isChromium(target)) return { ok: false, reason: "not a Chromium-family app (no renderer to reach)" };
  const gate = authorizeTarget(target);
  if (!gate.ok) return { ok: false, reason: gate.reason };
  const ep = await discoverEndpoint(target, opts);
  if (ep.ok) return { ok: true, reason: `reachable via ${ep.how}` };
  return { ok: false, reason: ep.reason, needsRelaunch: true, relaunch: ep.relaunch };
}

// opts.endpoint: { port } or { wsUrl } skips discovery (tests).
// opts.backend:  default { url, token } (or a function returning it) for
//                morse.backend(); features still need grantBackend().
// opts.features: features allowed from the start.
// opts.pickPage: (pages, target) => page, to override which renderer to drive.
export async function attach(target, opts = {}) {
  const gate = authorizeTarget(target);
  if (!gate.ok) throw new Error(`web adapter refused: ${gate.reason}`);
  let ep = opts.endpoint || null;
  if (!ep) {
    ep = await discoverEndpoint(target, opts);
    if (!ep.ok) throw Object.assign(new Error(ep.reason), { needsRelaunch: true, relaunch: ep.relaunch });
  }
  const wsUrl = ep.wsUrl || (await versionAt(ep.port))?.wsUrl;
  if (!wsUrl) throw new Error(`no DevTools endpoint answers on 127.0.0.1:${ep.port}`);

  const conn = await BrowserConnection.connect(wsUrl, { timeoutMs: 8000 });
  let session, bridge;
  const scripts = new Map(); // body id -> new-document script identifier
  const emitter = new EventEmitter();
  let gone = false, seq = 0;
  const ended = reason => {
    if (gone) return;
    gone = true;
    emitter.emit("detached", { reason });
    emitter.removeAllListeners();
  };

  try {
    const pages = (await conn.listTargets()).filter(t => t.type === "page" || t.type === "webview");
    const pick = opts.pickPage ? opts.pickPage(pages, target) : primaryTarget(pages, { windowTitle: target?.window?.title });
    if (!pick) throw new Error("no page in this app to attach to");
    session = await conn.attachToTarget(pick.id);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    bridge = createBackendBridge(session, { endpoint: opts.backend || null, features: opts.features || [] });
    await bridge.install();
  } catch (e) {
    conn.close();
    throw e;
  }

  conn.root.on("close", () => ended("the app closed its debugging connection"));
  session.on("close", () => ended("the page went away"));
  session.on("Page.frameNavigated", ({ frame }) => { if (frame && !frame.parentId) emitter.emit("navigated", { url: frame.url }); });
  session.on("Inspector.targetCrashed", () => { if (emitter.listenerCount("error")) emitter.emit("error", new Error("the page crashed")); });

  const evaluate = (expression, awaitPromise = false) =>
    session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });

  async function removePart(id) {
    const sid = scripts.get(id);
    scripts.delete(id);
    if (sid) await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: sid }).catch(() => {});
    await evaluate(offSource(id)).catch(() => {});
  }

  return {
    name,
    target,
    port: ep.port,

    async inspect(query = {}) {
      if (gone) throw new Error("the web adapter is detached");
      return inspect(session, query);
    },

    // part: { kind:"web", css?, js? } (both present: CSS first, then JS, as two
    // tracked bodies under one handle), or { kind:"css", css } / { kind:"js", js }.
    async apply(part) {
      if (gone) throw new Error("the web adapter is detached");
      const screen = screenPart(part);
      if (!screen.ok) throw new Error(screen.reason);
      const bodies = normalize(part);
      if (!bodies.length) throw new Error("a web part needs css or js");
      const id = typeof part.id === "string" && part.id ? part.id : `web-${++seq}-${Date.now().toString(36)}`;
      // Re-applying a part id replaces what that id installed before.
      for (const old of [...scripts.keys()]) if (old === id || old.startsWith(`${id}#`)) await removePart(old);
      const ids = bodies.map((b, i) => (bodies.length > 1 ? `${id}#${i}` : id));
      const applied = [];
      try {
        for (let i = 0; i < bodies.length; i++) {
          const r = await evaluate(runNowSource(ids[i], bodies[i]), true);
          if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
          if (r.result?.value?.ok === false) throw new Error(`mod code threw: ${r.result.value.error}`);
          applied.push(ids[i]);
          const reg = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: onNewDocumentSource(ids[i], bodies[i]) });
          scripts.set(ids[i], reg.identifier);
        }
      } catch (e) {
        for (const a of applied) await removePart(a);
        throw e;
      }
      return { handle: { adapter: name, id, ids } };
    },

    async revert(handle) {
      const ids = handle?.ids || (handle?.id ? [handle.id] : []);
      if (!ids.length) return false;
      if (gone) return true; // the page and our connection are gone; nothing is left applied
      for (const id of ids) await removePart(id);
      return true;
    },

    // Let the page reach one Morse Backend feature (a mod's backend part).
    grantBackend(feature, endpoint) { return bridge.grant(feature, endpoint); },

    async detach() {
      if (gone) return;
      for (const id of [...scripts.keys()]) await removePart(id);
      await evaluate(DISPOSE_SOURCE).catch(() => {});
      await bridge.dispose().catch(() => {});
      try { session.detachTarget(); } catch {}
      conn.close();
      ended("requested");
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

function normalize(part) {
  if (!part || typeof part !== "object") return [];
  if (part.kind === "css") return typeof part.css === "string" ? [{ kind: "css", css: part.css }] : [];
  if (part.kind === "js") return typeof part.js === "string" ? [{ kind: "js", js: part.js }] : [];
  const out = [];
  if (typeof part.css === "string" && part.css) out.push({ kind: "css", css: part.css });
  if (typeof part.js === "string" && part.js) out.push({ kind: "js", js: part.js });
  return out;
}

function describeException(d) {
  return d?.exception?.description || d?.text || "mod code failed to run";
}

// The renderer the person looks at: a top-level page, not DevTools/extension/
// blank. With the window title (browsers put the active tab's title in it),
// the page whose title the window shows wins.
export function primaryTarget(pages = [], { windowTitle = null } = {}) {
  const real = pages.filter(t => (t.type === "page" || t.type === "webview") && t.url && t.url !== "about:blank" && !INTERNAL.test(t.url));
  if (windowTitle) {
    const titled = real.filter(t => t.title && windowTitle.startsWith(t.title));
    if (titled.length) return titled.sort((a, b) => b.title.length - a.title.length)[0];
  }
  return real.find(t => /^(https?|app|file):/i.test(t.url)) || real[0] || null;
}

// ---- inspect -----------------------------------------------------------------
//
// query.what:
//   "outline" (default) — a compact DOM outline from query.root, query.depth
//   "element"           — the elements matching query.selector (or at query.at
//                          {x,y}), with query.fields of text|html|styles|rect|attributes
//   "computed"          — computed style of query.selector, query.props
//   "globals"           — non-standard globals the page defines
//   "listeners"         — event listeners on query.selector
//   "eval"              — evaluate query.expression and return its value. This
//                          is NOT read-only: anything it changes is outside any
//                          mod and is not undone by revert or detach.
//   "screenshot"        — { mime, base64 } PNG of the page's viewport
// A selector/at without `what` means "element".

async function inspect(session, query) {
  const what = query.what || (query.selector || query.at ? "element" : "outline");
  const ev = async (expression, { awaitPromise = false, byValue = true } = {}) => {
    const r = await session.send("Runtime.evaluate", { expression, returnByValue: byValue, awaitPromise });
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails));
    return r.result;
  };
  switch (what) {
    case "eval": {
      const r = await session.send("Runtime.evaluate", { expression: String(query.expression || ""), returnByValue: true, awaitPromise: query.awaitPromise !== false });
      if (r.exceptionDetails) return { error: describeException(r.exceptionDetails) };
      return { value: r.result?.value };
    }
    case "element":
      return { elements: (await ev(`(${pageElements.toString()})(${JSON.stringify({ selector: query.selector || null, at: query.at || null, fields: query.fields || null, limit: query.limit || 10 })})`)).value };
    case "computed":
      return { selector: query.selector || "body", computed: (await ev(`(${pageComputed.toString()})(${JSON.stringify(query.selector || "body")}, ${JSON.stringify(query.props || null)})`)).value };
    case "globals":
      return { globals: (await ev(`(${pageGlobals.toString()})()`)).value };
    case "listeners": {
      const group = "morse-inspect";
      try {
        const node = await session.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(query.selector || "body")})`, objectGroup: group });
        if (!node.result?.objectId) return { selector: query.selector, listeners: [] };
        const l = await session.send("DOMDebugger.getEventListeners", { objectId: node.result.objectId });
        return { selector: query.selector, listeners: (l.listeners || []).map(x => ({ type: x.type, useCapture: x.useCapture, passive: x.passive, once: x.once })) };
      } finally { await session.send("Runtime.releaseObjectGroup", { objectGroup: group }).catch(() => {}); }
    }
    case "screenshot": {
      const r = await session.send("Page.captureScreenshot", { format: "png" }, { timeoutMs: 15000 });
      return { mime: "image/png", base64: r.data };
    }
    case "outline":
      return { outline: (await ev(`(${domOutline.toString()})(${Math.min(Number(query.depth) || 3, 6)}, ${JSON.stringify(query.root || "body")})`)).value };
    default:
      throw new Error(`unknown web inspect query: ${what}`);
  }
}

// These run in the page.
function pageElements({ selector, at, fields, limit }) {
  const want = new Set(fields && fields.length ? fields : ["text", "rect", "attributes"]);
  let els = [];
  if (at) { const e = document.elementFromPoint(at.x, at.y); if (e) els = [e]; }
  else els = Array.from(document.querySelectorAll(selector)).slice(0, limit);
  return els.map(el => {
    const o = { tag: el.tagName.toLowerCase() };
    if (el.id) o.id = el.id;
    if (want.has("text")) o.text = (el.innerText || el.textContent || "").trim().slice(0, 500);
    if (want.has("html")) o.html = el.outerHTML.slice(0, 2000);
    if (want.has("rect")) { const r = el.getBoundingClientRect(); o.rect = { x: r.x, y: r.y, width: r.width, height: r.height }; }
    if (want.has("attributes")) o.attributes = Object.fromEntries(Array.from(el.attributes).slice(0, 30).map(a => [a.name, a.value.slice(0, 200)]));
    if (want.has("styles")) { const cs = getComputedStyle(el); o.styles = Object.fromEntries(["display", "visibility", "position", "color", "background-color", "font-size", "z-index"].map(p => [p, cs.getPropertyValue(p)])); }
    return o;
  });
}
function pageComputed(selector, props) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const out = {};
  for (const p of props || ["display", "color", "background-color", "font-size", "visibility", "position"]) out[p] = cs.getPropertyValue(p);
  return out;
}
function pageGlobals() {
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  document.documentElement.appendChild(frame);
  const stock = new Set(Object.getOwnPropertyNames(frame.contentWindow));
  frame.remove();
  return Object.getOwnPropertyNames(globalThis).filter(k => !stock.has(k) && !k.startsWith("__morse")).slice(0, 400);
}
function domOutline(maxDepth, rootSel) {
  const root = document.querySelector(rootSel) || document.body || document.documentElement;
  const sel = el => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 5; e = e.parentElement) {
      if (e.id) { parts.unshift("#" + CSS.escape(e.id)); break; }
      let s = e.tagName.toLowerCase();
      if (e.classList.length) s += "." + Array.from(e.classList).slice(0, 2).map(c => CSS.escape(c)).join(".");
      const sibs = e.parentElement ? Array.from(e.parentElement.children).filter(c => c.tagName === e.tagName) : [];
      if (sibs.length > 1) s += `:nth-of-type(${sibs.indexOf(e) + 1})`;
      parts.unshift(s);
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

export default { name, probe, attach, primaryTarget, isChromium };
