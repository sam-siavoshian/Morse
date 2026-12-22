// morse.backend(featureId) routing, Node side.
//
// A web part can call the Morse Backend. The page must not see the bearer
// token and must not be stopped by its own CSP, so the page never fetches the
// backend itself:
//
//   page:  morse.backend(id).get("/x") -> __morseBackendCall(id, "/x", init)
//          -> __morseBackendBinding(JSON.stringify({ rid, featureId, path, init }))
//   node:  Runtime.bindingCalled -> fetch <backend>/f/<id>/<path> with the token
//          -> Runtime.evaluate __morseBackendResolve(rid, result) in the SAME
//             execution context the call came from
//
// The page is untrusted (any script on it — the app's, a third party's — can
// call the binding), so the bridge only lets it reach:
//   - features a mod declared: grant(feature, endpoint) adds one, its release
//     function removes it (counted, so two mods can share a feature), and of
//     those only the ones of a feature with a part in the document that asks
//     (allow): a server is for the pages its feature is on, not for every page;
//   - paths under /f/<feature>/ on the backend's own origin: "..", encoded
//     dots, absolute and protocol-relative URLs are refused, so a page can never
//     reach the backend's management API (deploy/remove features) with the token;
//   - without the page's Authorization / Cookie / Host headers.
//
// What mod code gets (morse.backend(id).call(path, init) / .get / .post):
//   - path may carry a query string: get("/_morse/events?since=3&wait=25000")
//     long-polls the feature's push feed, which is the supported push path
//     (an SSE stream can't cross the bridge: the answer is delivered whole).
//   - init.body: a string, a JSON value, or bytes (ArrayBuffer, a typed array,
//     a Blob) — bytes cross as base64 and reach the backend as raw bytes.
//   - the answer: { ok, status, contentType, body }. A JSON reply is parsed, a
//     text reply is a string, anything else is a Uint8Array.
//   - a call is given up after 60s (the event feed holds a request for ≤30s).
//   - POST /_morse/audio { action: "start"|"mark"|"stop", track, positionMs, playing }
//     never reaches the backend: it goes to the service's `audio` hook, which
//     hears the app for a feature the person allowed to (src/audio). The
//     /_morse/ prefix is reserved, so no feature can declare that route.

import { anyDocument } from "./documents.js";

const BINDING = "__morseBackendBinding";
const FEATURE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const DROP_HEADERS = new Set(["authorization", "cookie", "host", "proxy-authorization"]);
const MAX_SOCKETS = 16;

// The page side: turns a call into a binding call and awaits the answer.
// Installed (top frame) on the current document and every new one. Holds no
// secret of Morse's. Its mark tells this document's calls from another one's
// (documents.js): a page can read its own, and no other site's.
export const PAGE_SHIM = `(() => {
  if (globalThis.top !== globalThis || typeof globalThis.__morseBackendCall === "function") return;
  const pending = new Map(); let seq = 0;
  let doc; // through globalThis: a page can have a crypto of its own. Without a mark it works too.
  try { doc = globalThis.crypto.getRandomValues(new globalThis.Uint32Array(4)).join("-"); } catch {}
  Object.defineProperty(globalThis, "__morseBackendDoc", { configurable: true, enumerable: false, value: doc });
  const bind = globalThis.${BINDING};
  const toB64 = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = b => { const s = atob(b), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const serialize = async init => {
    init = init || {};
    const out = { method: init.method || "GET", headers: init.headers || {} };
    const b = init.body;
    if (b == null) return out;
    if (typeof b === "string") out.body = b;
    else if (b instanceof ArrayBuffer) { out.body = toB64(new Uint8Array(b)); out.bodyEncoding = "base64"; }
    else if (ArrayBuffer.isView(b)) { out.body = toB64(new Uint8Array(b.buffer, b.byteOffset, b.byteLength)); out.bodyEncoding = "base64"; }
    else if (typeof Blob !== "undefined" && b instanceof Blob) { out.body = toB64(new Uint8Array(await b.arrayBuffer())); out.bodyEncoding = "base64"; }
    else out.body = JSON.stringify(b);
    return out;
  };
  Object.defineProperty(globalThis, "__morseBackendCall", { configurable: true, enumerable: false, value: async (featureId, path, init) => {
    const req = await serialize(init);
    return new Promise((resolve, reject) => {
      const rid = ++seq;
      pending.set(rid, { resolve, reject });
      try { bind(JSON.stringify({ rid, doc, featureId: String(featureId), path: String(path || ""), init: req })); }
      catch (e) { pending.delete(rid); reject(e); }
    });
  } });
  Object.defineProperty(globalThis, "__morseBackendResolve", { configurable: true, enumerable: false, value: (rid, result) => {
    const p = pending.get(rid); if (!p) return; pending.delete(rid);
    if (result && result.error) return p.reject(new Error(result.error));
    if (result && result.bodyEncoding === "base64") { result.body = fromB64(result.body); delete result.bodyEncoding; }
    p.resolve(result);
  } });
  const wsHandlers = new Map();
  Object.defineProperty(globalThis, "__morseBackendWsEvent", { configurable: true, enumerable: false, value: (sid, ev, data) => {
    const h = wsHandlers.get(sid); if (!h) return;
    if (ev === "close") wsHandlers.delete(sid);
    for (const fn of (h[ev] || [])) { try { fn(data); } catch {} }
  } });
  Object.defineProperty(globalThis, "__morseBackendWs", { configurable: true, enumerable: false, value: (featureId, path) => {
    const sid = "ws-" + (++seq);
    const h = { open: [], message: [], error: [], close: [] };
    wsHandlers.set(sid, h);
    bind(JSON.stringify({ rid: ++seq, doc, wsOp: "open", sid, featureId: String(featureId), path: String(path || "/_morse/ws") }));
    return {
      on(ev, fn) { if (h[ev] && typeof fn === "function") h[ev].push(fn); return () => { if (h[ev]) h[ev] = h[ev].filter(f => f !== fn); }; },
      send(data) { bind(JSON.stringify({ rid: ++seq, doc, wsOp: "send", sid, data: typeof data === "string" ? data : JSON.stringify(data) })); },
      close() { wsHandlers.delete(sid); bind(JSON.stringify({ rid: ++seq, doc, wsOp: "close", sid })); },
    };
  } });
})();`;

// Build the backend URL for a feature-relative path, or throw. Exported for tests.
export function featureUrl(baseUrl, featureId, path) {
  if (!FEATURE_ID.test(String(featureId))) throw new Error(`not a feature id: ${JSON.stringify(featureId)}`);
  const base = new URL(String(baseUrl).replace(/\/+$/, "") + "/");
  const prefix = new URL(`f/${featureId}/`, base);
  const rel = String(path || "").replace(/^\/+/, "");
  const pathPart = rel.split(/[?#]/)[0]; // the query string is the feature's business
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel) || /%2e|%2f|%5c|\\/i.test(pathPart)) throw new Error("that path isn't allowed");
  const url = new URL(rel, prefix);
  if (url.origin !== base.origin || !url.pathname.startsWith(prefix.pathname)) throw new Error("that path isn't allowed");
  return url.href;
}

// The one answer for a feature that isn't on and one that isn't on this page: which
// features the person has is none of a page's business.
export const mayNotUse = (feature) => `This page may not use the Morse Backend feature "${feature}": no part on it belongs to that feature, or names it in its js, as in morse.backend("${feature}").`;

// Lets pages reach a feature: grant(feature, endpoint?) -> release(). With the last
// release nobody hears the app for it either.
export const granting = ({ grants, hearing, onRelease = () => {} }) => (feature, ep = null) => {
  if (!FEATURE_ID.test(String(feature))) throw new Error(`not a feature id: ${JSON.stringify(feature)}`);
  const g = grants.get(feature) || { count: 0, endpoint: null };
  g.count++; if (ep) g.endpoint = ep;
  grants.set(feature, g);
  let released = false;
  return () => {
    if (released) return; released = true;
    const cur = grants.get(feature);
    if (cur && --cur.count <= 0) { grants.delete(feature); hearing.delete(feature); try { onRelease(feature); } catch {} }
  };
};

// Wire the bridge onto one CDP target session.
//   endpoint: optional default { url, token } (a resolver function is fine too)
//   features: optional list of features allowed from the start
//   grants:   a grants Map shared with other pages' bridges (one program, one
//             set of granted features); a fresh one by default
//   documents: the page's documents (documents.js): which one a call came from,
//             asked once, as the call arrives, and when one goes
//   allow(feature, caller): null when that document may call the feature now, else
//             the reason it may not (the adapter: only with a part of it there)
//   onRefused(feature, caller): a document's own call was refused
//   hearing:  feature -> the tabs that hear the app for it, shared like grants
// Returns { install, grant(feature, endpoint?) -> release(), allowed(), partOff(), dispose }.
//   audio(req):  the service's app_audio hook ({ featureId, body } → result), or null
//   onRelease(feature): a feature's last grant here went (its mod is off), or no tab
//             hears for it any more: stop hearing for it
export function createBackendBridge(session, { endpoint = null, features = [], fetchImpl = fetch, timeoutMs = 60000, grants = new Map(), documents = anyDocument, allow = () => null, onRefused = () => {}, audio = null, hearing = new Map(), onRelease = () => {} } = {}) {
  let disposed = false, offBinding = null, scriptId = null;
  // feature -> { count, endpoint }
  for (const f of features) if (!grants.has(f)) grants.set(f, { count: 1, endpoint: null });

  async function endpointFor(feature, own = grants.get(feature)?.endpoint) {
    const ep = own || (typeof endpoint === "function" ? await endpoint() : endpoint);
    return ep && ep.url && ep.token ? ep : null;
  }

  const refusal = (feature, who) => (grants.has(feature) ? allow(feature, who) : mayNotUse(feature));

  async function answer(req, who) {
    const { featureId, path, init = {} } = req;
    // As it is now: a part on its way off still gets its last word out (cleanup()).
    const refused = refusal(featureId, who), own = grants.get(featureId)?.endpoint;
    if (!(await who.sure(req.doc))) return null;
    if (refused) { onRefused(featureId, who); return { ok: false, error: refused }; }
    if (/^\/?_morse\/audio\/?$/.test(String(path || ""))) {
      if (String(init.method || "GET").toUpperCase() !== "POST") return { ok: false, error: "use POST for /_morse/audio" };
      if (typeof audio !== "function") return { ok: false, error: "Hearing the app isn't available here." };
      let body = {};
      try { body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : {}; } catch { return { ok: false, error: "the body must be JSON" }; }
      const there = documents.now();
      if (body?.action !== "stop" && (gone || (there && refusal(featureId, { doc: there })))) return null;
      try {
        const r = await hear(featureId, body);
        return { ok: r?.ok !== false, status: r?.ok === false ? 403 : 200, contentType: "application/json", body: r };
      } catch (e) { return { ok: false, error: e?.message || String(e) }; }
    }
    const ep = await endpointFor(featureId, own);
    if (!ep) return { ok: false, error: "No Morse Backend is connected to this session." };
    let url;
    try { url = featureUrl(ep.url, featureId, path); } catch (e) { return { ok: false, error: e.message }; }
    const method = String(init.method || "GET").toUpperCase();
    if (!METHODS.has(method)) return { ok: false, error: `method ${method} isn't allowed` };
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) if (!DROP_HEADERS.has(k.toLowerCase())) headers[k] = String(v);
    headers.authorization = `Bearer ${ep.token}`;
    let body;
    if (method !== "GET" && method !== "HEAD" && init.body != null) {
      body = init.bodyEncoding === "base64" ? Buffer.from(String(init.body), "base64") : String(init.body);
      if (init.bodyEncoding === "base64" && !Object.keys(headers).some(k => k.toLowerCase() === "content-type")) headers["content-type"] = "application/octet-stream";
    }
    try {
      const res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
      const contentType = res.headers?.get?.("content-type") || "";
      const buf = Buffer.from(await res.arrayBuffer());
      const out = { ok: res.ok, status: res.status, contentType };
      if (/\bjson\b/i.test(contentType)) { try { out.body = JSON.parse(buf.toString("utf8")); } catch { out.body = buf.toString("utf8"); } }
      else if (!contentType || /^text\/|xml|javascript|x-www-form-urlencoded/i.test(contentType)) out.body = buf.toString("utf8");
      else { out.body = buf.toString("base64"); out.bodyEncoding = "base64"; }
      return out;
    } catch (e) {
      return { ok: false, error: `backend call failed: ${e.message}` };
    }
  }

  // Hearing the app belongs to the tab and the feature, not to one document: a reload,
  // or another page of the feature, goes on hearing without a break, also what the
  // person started with a click. The document that is there decides (hearOn).
  const tab = {};
  let gone = false; // the page crashed, or its tab closed
  async function hear(feature, body) {
    if (body?.action === "stop") { hearing.delete(feature); return audio({ featureId: feature, body }); }
    const tabs = hearing.get(feature) || new Map(), before = tabs.get(tab), h = { body, at: Date.now(), away: null };
    hearing.set(feature, tabs.set(tab, h));
    let r = null;
    try { r = await audio({ featureId: feature, body }); }
    finally {
      if ((!r || r.ok === false) && tabs.get(tab) === h) { if (before) tabs.set(tab, { ...before, away: h.away || before.away }); else tabs.delete(tab); }
    }
    // That can take a while. Meanwhile the feature was turned off, or the tab went elsewhere.
    const now = hearing.get(feature)?.get(tab);
    if (r?.ok === false || (now && !now.away)) return r;
    quiet(feature);
    return { ok: false, error: mayNotUse(feature) };
  }
  function quiet(feature) {
    if ([...(hearing.get(feature)?.values() || [])].some((h) => !h.away)) return; // another tab hears for it
    try { onRelease(feature); } catch {}
  }
  // The tab shows this document now, or none. Hearing ends at once where the feature
  // isn't on. If the browser then brings back the document it ended with (was), whose js
  // doesn't start again, hearing goes on from there.
  function hearOn(doc, was) {
    gone = !doc;
    for (const [feature, tabs] of hearing) {
      const h = tabs.get(tab), may = doc && !refusal(feature, { doc });
      if (!h) continue;
      if (h.away) { if (may && h.away === doc) hear(feature, h.body).catch(() => {}); continue; }
      if (may) continue;
      if (doc && was && was !== doc) {
        h.away = was;
        h.body = { ...h.body, action: "start", positionMs: h.body?.positionMs + (h.body?.playing === false ? 0 : Date.now() - h.at) };
      } else tabs.delete(tab);
      quiet(feature);
    }
  }

  // Run in the document that asked, and in no other.
  async function run(who, expression) {
    const to = disposed ? null : who.to();
    if (to) await session.send("Runtime.evaluate", { expression, ...to, returnByValue: true }).catch(() => {}); // that document is gone; nothing to answer
  }

  // A line (WebSocket) belongs to the document that opened it: a page names its lines
  // itself, and the next page in the tab can use the same names. ws is null until it is
  // let through, and while the browser keeps the document in its memory.
  const lines = new Set(); // { sid, who, feature, path, ws, queue }
  const lineOf = (who, sid) => [...lines].find((l) => l.who.doc === who.doc && l.sid === sid);
  const tell = ({ sid, who }, ev, data) => run(who, `globalThis.__morseBackendWsEvent && globalThis.__morseBackendWsEvent(${JSON.stringify(sid)}, ${JSON.stringify(ev)}, ${JSON.stringify(data)})`);

  async function connect(line) {
    const { who, feature, path } = line;
    const no = (why) => { lines.delete(line); return tell(line, "error", why); };
    const refused = refusal(feature, who);
    if (refused) { onRefused(feature, who); return no(refused); }
    const ep = await endpointFor(feature);
    if (!lines.has(line) || line.ws || !who.here()) return;
    if (!ep) return no("No Morse Backend is connected.");
    let url;
    try { url = featureUrl(ep.url, feature, path); } catch (e) { return no(e.message); }
    // The token goes in a header, never the URL (logs and the backend refuse it there).
    const ws = line.ws = new WebSocket(url.replace(/^http/i, "ws"), { headers: { authorization: `Bearer ${ep.token}` } });
    const on = (ev, fn) => ws.addEventListener(ev, (e) => { if (line.ws === ws) fn(e); });
    on("open", () => {
      while (line.queue.length && ws.readyState === 1) ws.send(line.queue.shift());
      tell(line, "open", true);
    });
    // Its feature may have gone off the page since, and the page kept the line.
    on("message", (ev) => { if (refusal(feature, who)) ws.close(); else tell(line, "message", String(ev.data ?? "")); });
    on("error", () => tell(line, "error", "WebSocket error"));
    on("close", () => { lines.delete(line); tell(line, "close", true); });
  }
  function hangUp(line) {
    const { ws } = line;
    line.ws = null; line.queue = [];
    try { ws?.close(); } catch {}
  }

  // Lines end with their document, at once. One the browser brings back goes on where it
  // was, so its lines are opened again (it is told "open" again).
  function left(doc, forGood) {
    for (const line of lines) if (line.who.doc === doc) { hangUp(line); if (forGood) lines.delete(line); }
  }
  function back(doc) {
    for (const line of lines) if (line.who.doc === doc) connect(line).catch(() => {});
  }

  async function onWsOp(req, who) {
    const { wsOp, sid, featureId, path, data } = req;
    if (wsOp === "open") {
      const line = { sid, who, feature: featureId, path: path || "/_morse/ws", ws: null, queue: [] };
      const full = [...lines].filter((l) => l.who.doc === who.doc).length >= MAX_SOCKETS;
      if (!full) lines.add(line); // there from now on: what the page sends before it is open waits
      if (!(await who.sure(req.doc))) return void lines.delete(line);
      return full ? tell(line, "error", `A page can keep at most ${MAX_SOCKETS} backend sockets open.`) : connect(line);
    }
    if (!(await who.sure(req.doc))) return;
    const line = lineOf(who, sid);
    if (!line) return;
    if (wsOp === "close") { lines.delete(line); return hangUp(line); }
    if (wsOp !== "send") return;
    if (refusal(line.feature, who)) return line.ws?.close();
    const msg = String(data ?? "");
    if (line.ws?.readyState === 1) line.ws.send(msg);
    else if (!line.ws || line.ws.readyState === 0) line.queue.push(msg);
  }

  async function onCall({ name, payload, executionContextId }) {
    if (name !== BINDING || disposed) return;
    let req;
    try { req = JSON.parse(payload); } catch { return; }
    if (!req || !Number.isInteger(req.rid)) return;
    let who = documents.caller(executionContextId);
    if (who?.then) who = await who;
    if (!who) return; // that document is gone, or it's a frame's: nobody to answer
    if (req.wsOp) return onWsOp(req, who);
    const result = await answer(req, who);
    if (result) await run(who, `globalThis.__morseBackendResolve && globalThis.__morseBackendResolve(${JSON.stringify(req.rid)}, ${JSON.stringify(result)})`);
  }

  return {
    async install() {
      await session.send("Runtime.addBinding", { name: BINDING });
      offBinding = session.on("Runtime.bindingCalled", p => { onCall(p).catch(() => {}); });
      const r = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SHIM }).catch(() => null);
      scriptId = r?.identifier || null;
      await session.send("Runtime.evaluate", { expression: PAGE_SHIM, returnByValue: true }).catch(() => {});
      documents.watch({ left, back, now: hearOn });
    },
    grant: granting({ grants, hearing, onRelease }),
    allowed() { return [...grants.keys()]; },
    // A part went off this page: another feature can still have the same server.
    partOff() { const doc = documents.now(); if (doc) hearOn(doc); },
    // Remove the binding and the new-document shim. The page globals go with
    // the kit's dispose().
    async dispose() {
      disposed = true;
      for (const line of lines) hangUp(line);
      lines.clear();
      offBinding?.();
      if (scriptId) await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      await session.send("Runtime.removeBinding", { name: BINDING }).catch(() => {});
    },
  };
}

export { BINDING as BACKEND_BINDING };
