// morse.backend(featureId) routing, Node side.
//
// A web part can call the Morse Backend. The page must NOT see the bearer token
// and must not be stopped by its own CSP. So the page never fetches the backend
// itself: it calls a CDP binding, the request crosses to Node, Node does the
// fetch with the token (CSP doesn't apply in Node), and the answer is handed
// back into the page by resolving a pending promise.
//
//   page:  morse.backend(id).get("/x")  ->  __morseBackendCall(id,"/x",{...})
//          -> new Promise; __morseBackendBinding(JSON.stringify({rid,...}))
//   node:  Runtime.bindingCalled -> fetch http://127.0.0.1:<port>/f/<id>/<path>
//          with Authorization: Bearer <token> -> Runtime.evaluate
//          __morseBackendResolve(rid, result) in the page
//
// `backend` is { url, token } supplied at attach time. Omit it and the page's
// backend calls reject with a clear message.

const BINDING = "__morseBackendBinding";

// The page shim that turns morse.backend(...).call(...) into a binding call and
// awaits a resolution. Installed on every document (new + current).
export const PAGE_SHIM = `(() => {
  if (globalThis.__morseBackendCall) return;
  const pending = new Map(); let seq = 0;
  globalThis.__morseBackendCall = (featureId, path, init) => new Promise((resolve, reject) => {
    const rid = ++seq;
    pending.set(rid, { resolve, reject });
    try { globalThis.${BINDING}(JSON.stringify({ rid, featureId, path, init: serializeInit(init) })); }
    catch (e) { pending.delete(rid); reject(e); }
  });
  globalThis.__morseBackendResolve = (rid, result) => {
    const p = pending.get(rid); if (!p) return; pending.delete(rid);
    if (result && result.ok === false && result.error) p.reject(new Error(result.error));
    else p.resolve(result);
  };
  function serializeInit(init) {
    init = init || {};
    return { method: init.method || "GET", headers: init.headers || {}, body: typeof init.body === "string" ? init.body : (init.body != null ? JSON.stringify(init.body) : undefined) };
  }
})();`;

// Wire a backend bridge onto one CDP target session. Returns { install, dispose }.
export function createBackendBridge(session, backend, { fetchImpl = fetch } = {}) {
  let disposed = false, offBinding = null;

  async function handleCall(payload) {
    let req;
    try { req = JSON.parse(payload); } catch { return; }
    const { rid, featureId, path, init } = req;
    let result;
    if (!backend || !backend.url || !backend.token) {
      result = { ok: false, error: "No Morse Backend is connected to this session." };
    } else {
      try {
        const base = backend.url.replace(/\/+$/, "");
        const clean = String(path || "").replace(/^\/+/, "");
        const res = await fetchImpl(`${base}/f/${encodeURIComponent(featureId)}/${clean}`, {
          method: init?.method || "GET",
          headers: { ...(init?.headers || {}), authorization: `Bearer ${backend.token}` },
          body: init?.body,
        });
        const text = await res.text();
        let body; try { body = JSON.parse(text); } catch { body = text; }
        result = { ok: res.ok, status: res.status, body };
      } catch (e) {
        result = { ok: false, error: `backend call failed: ${e.message}` };
      }
    }
    if (disposed) return;
    try {
      await session.send("Runtime.evaluate", {
        expression: `globalThis.__morseBackendResolve && globalThis.__morseBackendResolve(${JSON.stringify(rid)}, ${JSON.stringify(result)})`,
        awaitPromise: false, returnByValue: true,
      });
    } catch {}
  }

  return {
    async install() {
      await session.send("Runtime.addBinding", { name: BINDING });
      offBinding = session.on("Runtime.bindingCalled", ({ name, payload }) => { if (name === BINDING) handleCall(payload); });
      // install the shim now and on every future document
      await session.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SHIM });
      await session.send("Runtime.evaluate", { expression: PAGE_SHIM, returnByValue: true }).catch(() => {});
    },
    dispose() { disposed = true; if (offBinding) offBinding(); },
  };
}

export { BINDING as BACKEND_BINDING };
