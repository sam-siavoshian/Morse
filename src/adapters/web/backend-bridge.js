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
//     function removes it (counted, so two mods can share a feature);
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

const BINDING = "__morseBackendBinding";
const FEATURE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const DROP_HEADERS = new Set(["authorization", "cookie", "host", "proxy-authorization"]);
const MAX_SOCKETS = 16;

// The page side: turns a call into a binding call and awaits the answer.
// Installed (top frame) on the current document and every new one. Holds no
// secret.
export const PAGE_SHIM = `(() => {
  if (globalThis.top !== globalThis || typeof globalThis.__morseBackendCall === "function") return;
  const pending = new Map(); let seq = 0;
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
      try { bind(JSON.stringify({ rid, featureId: String(featureId), path: String(path || ""), init: req })); }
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
    bind(JSON.stringify({ rid: ++seq, wsOp: "open", sid, featureId: String(featureId), path: String(path || "/_morse/ws") }));
    return {
      on(ev, fn) { if (h[ev] && typeof fn === "function") h[ev].push(fn); return () => { if (h[ev]) h[ev] = h[ev].filter(f => f !== fn); }; },
      send(data) { bind(JSON.stringify({ rid: ++seq, wsOp: "send", sid, data: typeof data === "string" ? data : JSON.stringify(data) })); },
      close() { wsHandlers.delete(sid); bind(JSON.stringify({ rid: ++seq, wsOp: "close", sid })); },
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

// Wire the bridge onto one CDP target session.
//   endpoint: optional default { url, token } (a resolver function is fine too)
//   features: optional list of features allowed from the start
//   grants:   a grants Map shared with other pages' bridges (one program, one
//             set of granted features); a fresh one by default
//   allow():  null when this page may call the backend now, else the reason
//             it may not (the adapter: only pages a part is installed on)
// Returns { install, grant(feature, endpoint?) -> release(), allowed(), dispose }.
//   audio(req):  the service's app_audio hook ({ featureId, body } → result), or null
//   onRelease(feature): a feature's last grant here went (its mod is off): stop hearing for it
export function createBackendBridge(session, { endpoint = null, features = [], fetchImpl = fetch, timeoutMs = 60000, grants = new Map(), allow = () => null, audio = null, onRelease = () => {} } = {}) {
  let disposed = false, offBinding = null, scriptId = null;
  // feature -> { count, endpoint }
  for (const f of features) if (!grants.has(f)) grants.set(f, { count: 1, endpoint: null });

  async function endpointFor(feature) {
    const own = grants.get(feature)?.endpoint;
    const ep = own || (typeof endpoint === "function" ? await endpoint() : endpoint);
    return ep && ep.url && ep.token ? ep : null;
  }

  async function answer(req) {
    const { featureId, path, init = {} } = req;
    const refused = allow();
    if (refused) return { ok: false, error: refused };
    if (!grants.has(featureId)) return { ok: false, error: `This page may not use the Morse Backend feature "${featureId}" (no mod declares it).` };
    if (/^\/?_morse\/audio\/?$/.test(String(path || ""))) {
      if (String(init.method || "GET").toUpperCase() !== "POST") return { ok: false, error: "use POST for /_morse/audio" };
      if (typeof audio !== "function") return { ok: false, error: "Hearing the app isn't available here." };
      let body = {};
      try { body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : {}; } catch { return { ok: false, error: "the body must be JSON" }; }
      try {
        const r = await audio({ featureId, body });
        return { ok: r?.ok !== false, status: r?.ok === false ? 403 : 200, contentType: "application/json", body: r };
      } catch (e) { return { ok: false, error: e?.message || String(e) }; }
    }
    const ep = await endpointFor(featureId);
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

  const sockets = new Map(); // sid -> { ws, queue }

  async function emitWs(sid, ev, data, ctxId) {
    if (disposed) return;
    await session.send("Runtime.evaluate", {
      expression: `globalThis.__morseBackendWsEvent && globalThis.__morseBackendWsEvent(${JSON.stringify(sid)}, ${JSON.stringify(ev)}, ${JSON.stringify(data)})`,
      ...(ctxId != null ? { contextId: ctxId } : {}),
      returnByValue: true,
    }).catch(() => {});
  }

  async function onWsOp(req, executionContextId) {
    const { wsOp, sid, featureId, path: p, data } = req;
    if (wsOp === "close") {
      const entry = sockets.get(sid);
      sockets.delete(sid);
      try { entry?.ws?.close(); } catch {}
      return;
    }
    if (wsOp === "send") {
      const entry = sockets.get(sid);
      if (!entry) return;
      const msg = String(data ?? "");
      if (entry.ws.readyState === 1) entry.ws.send(msg);
      else if (entry.ws.readyState === 0) entry.queue.push(msg);
      return;
    }
    if (wsOp === "open") {
      const refused = allow();
      if (refused) return emitWs(sid, "error", refused, executionContextId);
      if (!grants.has(featureId)) return emitWs(sid, "error", `This page may not use "${featureId}".`, executionContextId);
      const ep = await endpointFor(featureId);
      if (!ep) return emitWs(sid, "error", "No Morse Backend is connected.", executionContextId);
      let url;
      try { url = featureUrl(ep.url, featureId, p || "/_morse/ws"); } catch (e) { return emitWs(sid, "error", e.message, executionContextId); }
      if (sockets.size >= MAX_SOCKETS) return emitWs(sid, "error", `A page can keep at most ${MAX_SOCKETS} backend sockets open.`, executionContextId);
      // The token goes in a header, never the URL (logs and the backend refuse it there).
      const ws = new WebSocket(url.replace(/^http/i, "ws"), { headers: { authorization: `Bearer ${ep.token}` } });
      const entry = { ws, queue: [] };
      sockets.set(sid, entry);
      ws.addEventListener("open", () => {
        while (entry.queue.length && ws.readyState === 1) ws.send(entry.queue.shift());
        emitWs(sid, "open", true, executionContextId);
      });
      ws.addEventListener("message", (ev) => emitWs(sid, "message", String(ev.data ?? ""), executionContextId));
      ws.addEventListener("error", () => emitWs(sid, "error", "WebSocket error", executionContextId));
      ws.addEventListener("close", () => { sockets.delete(sid); emitWs(sid, "close", true, executionContextId); });
    }
  }

  async function onCall({ name, payload, executionContextId }) {
    if (name !== BINDING || disposed) return;
    let req;
    try { req = JSON.parse(payload); } catch { return; }
    if (!req || !Number.isInteger(req.rid)) return;
    if (req.wsOp) return onWsOp(req, executionContextId);
    const result = await answer(req);
    if (disposed) return;
    await session.send("Runtime.evaluate", {
      expression: `globalThis.__morseBackendResolve && globalThis.__morseBackendResolve(${JSON.stringify(req.rid)}, ${JSON.stringify(result)})`,
      ...(executionContextId != null ? { contextId: executionContextId } : {}),
      returnByValue: true,
    }).catch(() => {}); // that document is gone; nothing to answer
  }

  return {
    async install() {
      await session.send("Runtime.addBinding", { name: BINDING });
      offBinding = session.on("Runtime.bindingCalled", p => { onCall(p).catch(() => {}); });
      const r = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SHIM }).catch(() => null);
      scriptId = r?.identifier || null;
      await session.send("Runtime.evaluate", { expression: PAGE_SHIM, returnByValue: true }).catch(() => {});
    },
    // Allow the page to reach `feature`; returns the release function.
    grant(feature, ep = null) {
      if (!FEATURE_ID.test(String(feature))) throw new Error(`not a feature id: ${JSON.stringify(feature)}`);
      const g = grants.get(feature) || { count: 0, endpoint: null };
      g.count++; if (ep) g.endpoint = ep;
      grants.set(feature, g);
      let released = false;
      return () => {
        if (released) return; released = true;
        const cur = grants.get(feature);
        if (cur && --cur.count <= 0) { grants.delete(feature); try { onRelease(feature); } catch {} }
      };
    },
    allowed() { return [...grants.keys()]; },
    // Remove the binding and the new-document shim. The page globals go with
    // the kit's dispose().
    async dispose() {
      disposed = true;
      for (const entry of sockets.values()) { try { entry.ws.close(); } catch {} }
      sockets.clear();
      offBinding?.();
      if (scriptId) await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      await session.send("Runtime.removeBinding", { name: BINDING }).catch(() => {});
    },
  };
}

export { BINDING as BACKEND_BINDING };
