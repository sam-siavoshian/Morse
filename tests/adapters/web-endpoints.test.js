// The endpoint recorder's pure parts, and the recorder driven by CDP events
// from a fake page session: patterns, shapes, sign-in facts, callers, and
// never a value.

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { segmentPattern, urlPattern, shapeOf, mergeShape, bodyShape, headerFacts, initiatorOf, createRecorder, earlierPatterns } from "../../src/adapters/web/endpoints.js";

test("segmentPattern: ids become placeholders, words and versions stay", () => {
  const cases = {
    "42": ":n", "3fa85f64-5717-4562-b3fc-2c963f66afa6": ":uuid", "a3f9c2e81b7d4e60": ":hex",
    "4uLU6hMCjMI75M1A2tKUQC": ":id", "C01ABC2DEF3": ":id", "me%40example.com": ":email",
    "spotify:track:4uLU6hMCjMI75M1A2tKUQC": "spotify:track:id",
    "api": "api", "v2": "v2", "messages": "messages", "color-lyrics": "color-lyrics", "oauth2": "oauth2", "": "",
  };
  for (const [seg, want] of Object.entries(cases)) assert.equal(segmentPattern(seg), want, seg);
});

test("urlPattern: origin, pattern and query names; null for data and blob URLs", () => {
  assert.deepEqual(urlPattern("https://api.example.com/v1/users/123/posts?b=1&a=2&a=3"), { origin: "https://api.example.com", path: "/v1/users/123/posts", pattern: "/v1/users/:n/posts", query: ["a", "b"] });
  assert.equal(urlPattern("wss://x.test/live").origin, "wss://x.test");
  assert.equal(urlPattern("data:text/plain,hi"), null);
  assert.equal(urlPattern("blob:https://x.test/abc"), null);
  assert.equal(urlPattern("not a url"), null);
});

test("shapeOf keeps structure and types, never values; mergeShape unites samples", () => {
  const s = shapeOf({ id: 7, score: 1.5, name: "Ana", at: "2026-12-20T10:00:00Z", url: "https://x.test/a", ok: true, none: null, tags: ["a", "b"], deep: { a: { b: { c: { d: 1 } } } } });
  assert.deepEqual(s, { id: "integer", score: "number", name: "string", at: "date", url: "url", ok: "boolean", none: "null", tags: ["string"], deep: { a: { b: { c: "{…}" } } } });
  assert.ok(!JSON.stringify(s).includes("Ana"));
  assert.deepEqual(shapeOf([{ a: 1 }, { b: "x" }]), [{ a: "integer", b: "string" }]);
  const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
  assert.equal(Object.keys(shapeOf(many)).length, 41);
  assert.deepEqual(mergeShape({ a: "string" }, { a: "null", b: "integer" }), { a: "null|string", b: "integer" });
  assert.deepEqual(mergeShape([], ["string"]), ["string"]);
});

test("bodyShape: JSON, forms, other kinds", () => {
  assert.deepEqual(bodyShape('{"q":"secret"}', "application/json"), { json: { q: "string" } });
  assert.deepEqual(bodyShape("user=me&pass=hunter2", "application/x-www-form-urlencoded"), { form: ["pass", "user"] });
  assert.deepEqual(bodyShape("<xml/>", "application/xml"), { kind: "application/xml", bytes: 6 });
  assert.equal(bodyShape("", "application/json"), null);
});

test("headerFacts: how it signs in, by name only", () => {
  const f = headerFacts({ Authorization: "Bearer abc", Cookie: "s=1", "X-CSRF-Token": "t", "X-Client-Version": "1", Accept: "*/*", "content-type": "application/json" });
  assert.deepEqual(f.auth, ["bearer", "cookie", "header:x-csrf-token"]);
  assert.deepEqual(f.headers, ["x-client-version", "x-csrf-token"]);
  assert.ok(!JSON.stringify(f).includes("abc"));
});

test("initiatorOf: the app's own frames, skipping Morse's and the browser's", () => {
  const fr = initiatorOf({ type: "script", stack: { callFrames: [
    { functionName: "", url: "", lineNumber: 1, columnNumber: 1 },
    { functionName: "fetchLyrics", url: "https://open.spotify.com/xpui.js?v=1", lineNumber: 9, columnNumber: 4 },
  ], parent: { callFrames: [{ functionName: "onClick", url: "https://open.spotify.com/vendor.js", lineNumber: 0, columnNumber: 0 }] } } });
  assert.deepEqual(fr, [{ fn: "fetchLyrics", script: "/xpui.js?…", line: 10, column: 5 }, { fn: "onClick", script: "/vendor.js", line: 1, column: 1 }]);
  assert.deepEqual(initiatorOf({ type: "parser", url: "https://a.test/index.html", lineNumber: 3 }), [{ fn: null, script: "/index.html", line: 4 }]);
  assert.deepEqual(initiatorOf(null), []);
});

function fakeSession(bodies = {}) {
  const em = new EventEmitter();
  const sent = [];
  return {
    em, sent,
    on(ev, fn) { em.on(ev, fn); return () => em.off(ev, fn); },
    async send(method, params) {
      sent.push(method);
      if (method === "Network.getResponseBody") return { body: bodies[params.requestId] ?? "", base64Encoded: false };
      return {};
    },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test("createRecorder groups requests and keeps shapes, statuses and callers; stop turns the domain off", async () => {
  const s = fakeSession({ r1: JSON.stringify({ items: [{ id: 1, title: "private" }] }), r2: JSON.stringify({ items: [{ id: 2, cover: null }] }) });
  const rec = createRecorder(s);
  await rec.start();
  assert.ok(s.sent.includes("Network.enable"));
  const req = (id, url, extra = {}) => s.em.emit("Network.requestWillBeSent", { requestId: id, type: "Fetch", request: { method: "GET", url, headers: { authorization: "Bearer x" }, ...extra }, initiator: { type: "script", stack: { callFrames: [{ functionName: "loadAlbum", url: "https://a.test/app.js", lineNumber: 4, columnNumber: 0 }] } } });
  req("r1", "https://a.test/albums/11/tracks");
  req("r2", "https://a.test/albums/22/tracks");
  for (const id of ["r1", "r2"]) {
    s.em.emit("Network.responseReceived", { requestId: id, response: { status: 200, mimeType: "application/json" } });
    s.em.emit("Network.loadingFinished", { requestId: id, encodedDataLength: 50 });
  }
  // Assets are counted, not listed.
  s.em.emit("Network.requestWillBeSent", { requestId: "img", type: "Image", request: { method: "GET", url: "https://a.test/a.png", headers: {} } });
  await tick(); await tick();
  const snap = rec.snapshot();
  assert.equal(snap.endpoints.length, 1);
  const e = snap.endpoints[0];
  assert.equal(e.url, "https://a.test/albums/:n/tracks");
  assert.equal(e.calls, 2);
  assert.deepEqual(e.status, { 200: 2 });
  assert.deepEqual(e.auth, ["bearer"]);
  assert.deepEqual(e.response.json, { items: [{ id: "integer", title: "string", cover: "null" }] });
  assert.equal(e.sentBy.length, 1, "the same caller once");
  assert.equal(snap.ignoredAssets, 1);
  assert.ok(!JSON.stringify(snap).includes("private"));
  assert.equal(rec.snapshot({ filter: "loadalbum" }).endpoints.length, 1, "filter matches the caller too");
  assert.equal(rec.snapshot({ filter: "nothing" }).endpoints.length, 0);
  await rec.stop();
  assert.ok(s.sent.includes("Network.disable"));
  assert.equal(s.em.listenerCount("Network.requestWillBeSent"), 0);
});

test("createRecorder: big or binary bodies are not read; failures are counted", async () => {
  const s = fakeSession();
  const rec = createRecorder(s);
  await rec.start();
  s.em.emit("Network.requestWillBeSent", { requestId: "a", type: "XHR", request: { method: "GET", url: "https://a.test/dump", headers: {} } });
  s.em.emit("Network.responseReceived", { requestId: "a", response: { status: 200, mimeType: "application/json" } });
  s.em.emit("Network.loadingFinished", { requestId: "a", encodedDataLength: 10 * 1024 * 1024 });
  s.em.emit("Network.requestWillBeSent", { requestId: "b", type: "XHR", request: { method: "GET", url: "https://a.test/pic", headers: {} } });
  s.em.emit("Network.responseReceived", { requestId: "b", response: { status: 200, mimeType: "image/png" } });
  s.em.emit("Network.loadingFinished", { requestId: "b", encodedDataLength: 10 });
  s.em.emit("Network.requestWillBeSent", { requestId: "c", type: "Fetch", request: { method: "DELETE", url: "https://a.test/x/1", headers: {} } });
  s.em.emit("Network.loadingFailed", { requestId: "c", errorText: "net::ERR_FAILED" });
  await tick();
  assert.ok(!s.sent.includes("Network.getResponseBody"));
  const by = Object.fromEntries(rec.snapshot().endpoints.map((e) => [e.url, e]));
  assert.deepEqual(by["https://a.test/pic"].response, { kind: "image/png" });
  assert.equal(by["https://a.test/x/:n"].failed, 1);
});

test("earlierPatterns counts what the page fetched before, by pattern", () => {
  const out = earlierPatterns([{ url: "https://a.test/u/1", via: "fetch" }, { url: "https://a.test/u/2", via: "fetch" }, { url: "data:x", via: "other" }]);
  assert.deepEqual(out, [{ url: "https://a.test/u/:n", via: "fetch", calls: 2 }]);
});
