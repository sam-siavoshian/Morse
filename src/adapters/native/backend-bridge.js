// morse.backend(featureId) for native-injected code, Node side.
//
// A native mod part's injected code — an observe/advanced body (and, fire and
// forget, a replace body) that the agent runs *inside the target process*
// through Frida — can call the Morse Backend. The injected script must not hold
// the bearer token or the backend port, so it never fetches the backend itself.
// It asks the Node host over Frida's message channel, exactly as a web page asks
// the Node host over the CDP binding (src/adapters/web/backend-bridge.js):
//
//   agent (in target):  morse.backend(id).post("/x", body)
//     -> send({ type:"morse:backend", rid, feature:id, path:"/x", init })
//        and recv("morse:backend:reply:<rid>", ...)      (agent.js)
//   node (host):        handle(payload) -> fetch <backend>/f/<id>/<path> with the
//        token -> post({ type:"morse:backend:reply:<rid>", result })  (session.js)
//
// The injected code is untrusted, the same way a page is: it is the mod's own
// code, but any script the agent runs in the target could call the channel. So
// the host only lets it reach:
//   - features a mod declared (a backend part): grant(feature, endpoint) adds
//     one, its release removes it (counted, so two mods can share a feature);
//   - paths under /f/<feature>/ on the backend's own origin ("..", encoded dots,
//     absolute/protocol-relative URLs refused, so the management API — deploy /
//     remove features — is never reachable with the token);
//   - without any Authorization / Cookie / Host header the caller tries to set.
// The URL and token live only here in Node; the agent sees only
// { ok, status, contentType, body }. A reply over maxReplyBytes is refused.

const FEATURE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const DROP_HEADERS = new Set(["authorization", "cookie", "host", "proxy-authorization"]);

export const REQUEST_TYPE = "morse:backend";
export const REPLY_PREFIX = "morse:backend:reply:";

// Mirror of src/adapters/web/backend-bridge.js featureUrl: build the backend URL
// for a feature-relative path, or throw. Keeps the call under /f/<id>/ on the
// backend's own origin. Kept here so the native adapter has no dependency on the
// web adapter.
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

// post(message): deliver a JSON message to the agent (Frida script.post).
// Returns { grant, handle, allowed, dispose, pending }.
export function createNativeBackendBridge({ post, fetchImpl = fetch, timeoutMs = 60000, maxReplyBytes = 8 * 1024 * 1024 } = {}) {
  if (typeof post !== "function") throw new Error("the native backend bridge needs a post(message) function");
  const grants = new Map(); // feature -> { count, endpoint }
  const inflight = new Set();
  let disposed = false;

  // Let this mod's native code reach `feature`; returns the release function.
  // Counted, so two mods that use the same feature each hold a grant.
  function grant(feature, endpoint = null) {
    if (!FEATURE_ID.test(String(feature))) throw new Error(`not a feature id: ${JSON.stringify(feature)}`);
    const g = grants.get(feature) || { count: 0, endpoint: null };
    g.count++; if (endpoint) g.endpoint = endpoint;
    grants.set(feature, g);
    let released = false;
    return () => {
      if (released) return; released = true;
      const cur = grants.get(feature);
      if (cur && --cur.count <= 0) grants.delete(feature);
    };
  }

  async function answer(req) {
    const { feature, path, init = {} } = req;
    const g = grants.get(feature);
    if (!g) return { error: `This mod may not use the Morse Backend feature "${feature}" (no backend part declares it).` };
    const ep = g.endpoint;
    if (!ep || !ep.url || !ep.token) return { error: "No Morse Backend is connected to this session." };
    let url;
    try { url = featureUrl(ep.url, feature, path); } catch (e) { return { error: e.message }; }
    const method = String(init.method || "GET").toUpperCase();
    if (!METHODS.has(method)) return { error: `method ${method} isn't allowed` };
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
      if (buf.length > maxReplyBytes) return { error: `the Morse Backend reply is too large (${buf.length} bytes; limit ${maxReplyBytes})` };
      const out = { ok: res.ok, status: res.status, contentType };
      if (/\bjson\b/i.test(contentType)) { try { out.body = JSON.parse(buf.toString("utf8")); } catch { out.body = buf.toString("utf8"); } }
      else if (!contentType || /^text\/|xml|javascript|x-www-form-urlencoded/i.test(contentType)) out.body = buf.toString("utf8");
      else { out.body = buf.toString("base64"); out.bodyEncoding = "base64"; }
      return out;
    } catch (e) {
      return { error: `backend call failed: ${e.message}` };
    }
  }

  // Handle one message from the agent. Returns true if it was a backend request
  // (so the session knows it was consumed), false otherwise. The reply is posted
  // back to the agent, addressed by rid; a grant released mid-flight still lets
  // the in-flight call complete, and a call that arrives after release is
  // refused — that is how revert takes the channel away.
  function handle(payload) {
    if (disposed || !payload || payload.type !== REQUEST_TYPE) return false;
    const rid = payload.rid;
    if (rid == null) return true;
    const p = (async () => {
      let result;
      try { result = await answer(payload); } catch (e) { result = { error: `backend call failed: ${e.message}` }; }
      if (!disposed) { try { post({ type: REPLY_PREFIX + rid, result }); } catch {} }
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    return true;
  }

  return {
    grant,
    handle,
    allowed: () => [...grants.keys()],
    dispose() { disposed = true; grants.clear(); },
    get pending() { return inflight.size; },
  };
}
