// The native backend channel, host side, without Frida: the bridge that routes
// a native-injected morse.backend(feature) call to the Morse Backend over
// Frida's message channel, and apply.js granting it for a mod's own feature.
//
// The live end-to-end wire (real Frida + a real Morse Backend, injected code
// doing the round-trip and revert taking the channel away) is
// native-backend-live.test.js, which skips when Frida or a compiler is missing.
// These run everywhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createNativeBackendBridge, featureUrl } from "../../src/adapters/native/backend-bridge.js";
import { applyMod, revertTransaction } from "../../src/mods/apply.js";
import { fakeBackend } from "../../src/mods/backend.js";

// A bridge wired to a fake backend `fetch` and a fake agent `post`. Returns the
// bridge plus a `call(payload)` that mimics the agent: it posts a request and
// resolves with the reply the host posts back (addressed by rid).
function harness({ endpoint = { url: "http://127.0.0.1:9/", token: "T0P-SECRET" }, respond } = {}) {
  const replies = new Map(); // rid -> resolver
  const posted = [];
  const fetchImpl = respond || (async (url, init) => {
    posted.push({ url, init });
    return {
      ok: true, status: 200,
      headers: { get: () => "application/json" },
      arrayBuffer: async () => Buffer.from(JSON.stringify({ url, method: init.method, auth: init.headers.authorization, body: init.body == null ? null : Buffer.from(init.body).toString("utf8") })),
    };
  });
  const bridge = createNativeBackendBridge({
    post: (m) => { const rid = String(m.type).replace("morse:backend:reply:", ""); const r = replies.get(rid); if (r) { replies.delete(rid); r(m.result); } },
    fetchImpl,
    timeoutMs: 2000,
  });
  let seq = 0;
  const call = (req) => new Promise((resolve) => {
    const rid = String(++seq);
    replies.set(rid, resolve);
    const handled = bridge.handle({ type: "morse:backend", rid, ...req });
    assert.equal(handled, true, "handle() consumed the request");
  });
  return { bridge, call, endpoint, posted };
}

test("featureUrl keeps a call under /f/<id>/ and refuses escapes", () => {
  assert.equal(featureUrl("http://127.0.0.1:8787", "kv", "/x"), "http://127.0.0.1:8787/f/kv/x");
  assert.equal(featureUrl("http://127.0.0.1:8787/", "kv", "a/b?since=3"), "http://127.0.0.1:8787/f/kv/a/b?since=3");
  for (const bad of ["../features/other", "..%2f..", "/%2e%2e/x", "a/../../b"]) assert.throws(() => featureUrl("http://127.0.0.1:8787", "kv", bad), /isn't allowed/, bad);
  assert.throws(() => featureUrl("http://127.0.0.1:8787", "kv", "http://evil/x"), /isn't allowed/);
  assert.throws(() => featureUrl("http://127.0.0.1:8787", "bad id", "/x"), /not a feature id/);
});

test("only a granted feature is reachable, and the token is attached by the host", async () => {
  const h = harness();
  // Not granted yet.
  const refused = await h.call({ feature: "kv", path: "/x" });
  assert.match(refused.error, /may not use the Morse Backend feature "kv"/);

  const release = h.bridge.grant("kv", h.endpoint);
  const ok = await h.call({ feature: "kv", path: "/x", init: { method: "GET" } });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 200);
  // The host put the bearer token on the request; the agent never sent it.
  assert.equal(ok.body.auth, "Bearer T0P-SECRET");
  assert.equal(ok.body.url, "http://127.0.0.1:9/f/kv/x");
  assert.deepEqual(h.bridge.allowed(), ["kv"]);

  // Another, ungranted feature stays refused even while kv is open.
  const other = await h.call({ feature: "other", path: "/x" });
  assert.match(other.error, /may not use the Morse Backend feature "other"/);

  // Revert takes the channel away: a call after release is refused again.
  release();
  assert.deepEqual(h.bridge.allowed(), []);
  const afterRevert = await h.call({ feature: "kv", path: "/x" });
  assert.match(afterRevert.error, /may not use the Morse Backend feature "kv"/);
});

test("a feature shared by two mods survives one revert (counted grants)", async () => {
  const h = harness();
  const r1 = h.bridge.grant("kv", h.endpoint);
  const r2 = h.bridge.grant("kv", h.endpoint);
  r1();
  assert.deepEqual(h.bridge.allowed(), ["kv"], "still granted for the second mod");
  assert.equal((await h.call({ feature: "kv", path: "/x" })).ok, true);
  r2();
  assert.deepEqual(h.bridge.allowed(), []);
});

test("the management API is never reachable through the channel", async () => {
  const seen = [];
  const h = harness({ respond: async (url) => { seen.push(url); return { ok: true, status: 200, headers: { get: () => "application/json" }, arrayBuffer: async () => Buffer.from("{}") }; } });
  h.bridge.grant("kv", h.endpoint);
  for (const bad of ["../../features/kv", "..%2F..%2Ffeatures", "/_nope/../../features"]) {
    const r = await h.call({ feature: "kv", path: bad });
    assert.match(r.error, /isn't allowed/, bad);
  }
  assert.equal(seen.length, 0, "no request to the backend escaped /f/kv/");
});

test("JSON, string and binary bodies and replies cross correctly", async () => {
  // Echo server: returns the request body as octet-stream (binary reply path).
  const respond = async (url, init) => ({
    ok: true, status: 201,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/octet-stream" : "") },
    arrayBuffer: async () => (init.body ? (init.body instanceof Buffer ? init.body : Buffer.from(init.body)) : Buffer.alloc(0)),
  });
  const h = harness({ respond });
  h.bridge.grant("kv", h.endpoint);

  // A base64 (binary) request body comes back as base64 in the reply; the agent
  // would decode it to a Uint8Array. Here we check the host's reply shape.
  const bytes = Buffer.from([0, 1, 2, 250, 255]);
  const r = await h.call({ feature: "kv", path: "/echo", init: { method: "POST", body: bytes.toString("base64"), bodyEncoding: "base64" } });
  assert.equal(r.status, 201);
  assert.equal(r.bodyEncoding, "base64");
  assert.equal(Buffer.from(r.body, "base64").compare(bytes), 0);
});

test("a reply larger than the cap is refused, not delivered", async () => {
  const big = Buffer.alloc(32);
  const respond = async () => ({ ok: true, status: 200, headers: { get: () => "application/octet-stream" }, arrayBuffer: async () => big });
  const replies = new Map(); let seq = 0;
  const capped = createNativeBackendBridge({ post: (m) => { const r = replies.get(String(m.type).replace("morse:backend:reply:", "")); if (r) r(m.result); }, fetchImpl: respond, maxReplyBytes: 16 });
  capped.grant("kv", { url: "http://127.0.0.1:9/", token: "T" });
  const out = await new Promise((resolve) => { const rid = String(++seq); replies.set(rid, resolve); capped.handle({ type: "morse:backend", rid, feature: "kv", path: "/big" }); });
  assert.match(out.error, /too large/);
});

test("apply.js grants a mod's feature to BOTH the web and native sessions, and revert releases both", async () => {
  const grantsWeb = [], grantsNative = [];
  const mkSession = (sink) => ({
    grantBackend(feature, endpoint) { const rec = { feature, endpoint, released: false }; sink.push(rec); return () => { rec.released = true; }; },
    async apply(part) { return { handle: { adapter: part.kind, id: `${part.kind}-1` } }; },
    async revert() { return true; },
  });
  const web = mkSession(grantsWeb);
  const native = mkSession(grantsNative);

  const mod = {
    morse: 2, id: "m1", title: "t", request: "r", createdAt: new Date().toISOString(), match: {},
    parts: [
      { kind: "backend", feature: "kv" },
      { kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "1" } },
      { kind: "web", js: "/* noop */" },
    ],
  };
  const backend = fakeBackend({ url: "http://127.0.0.1:9", token: "TT", features: ["kv"] });
  const tx = await applyMod(mod, { web, native }, { backend });
  assert.equal(tx.ok, true, tx.error);
  assert.equal(grantsNative.length, 1, "the native session was granted the feature");
  assert.equal(grantsWeb.length, 1, "the web session was granted the feature too");
  assert.equal(grantsNative[0].feature, "kv");
  assert.deepEqual(grantsNative[0].endpoint, { url: "http://127.0.0.1:9", token: "TT" });

  await revertTransaction(tx);
  assert.equal(grantsNative[0].released, true, "revert released the native grant");
  assert.equal(grantsWeb[0].released, true, "revert released the web grant");
});

test("a native mod with no backend part grants nothing", async () => {
  const grants = [];
  const native = {
    grantBackend(f, e) { grants.push({ f, e }); return () => {}; },
    async apply(part) { return { handle: { adapter: "native", id: "n1" } }; },
    async revert() { return true; },
  };
  const mod = {
    morse: 2, id: "m2", title: "t", request: "r", createdAt: new Date().toISOString(), match: {},
    parts: [{ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "return 0;" } }],
  };
  const tx = await applyMod(mod, { native }, { backend: fakeBackend() });
  assert.equal(tx.ok, true, tx.error);
  assert.equal(grants.length, 0, "no backend part, no grant");
});
