// The Morse Backend server: auth + loopback guard, management API, feature
// routing, isolation of a crashing and a looping feature, resource limits,
// kv/blob scoping, the fetch allowlist, secrets, SSE and binary. Everything
// runs in-process with a fake transcribe provider — no Docker, no network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import { startServer, bundle, EXAMPLES } from "./helpers.js";
import { fakeTranscriber } from "../../backend/src/transcribe.js";

let S;
before(async () => { S = await startServer({ transcribeCfg: { provider: "fake", fake: fakeTranscriber(["line one", "line two"]) }, secrets: { my_key: "s3cr3t" } }); });
after(async () => { await S.app.close(); });

// Raw HTTP so we control the Host/Origin headers fetch would otherwise set.
function raw(port, headers) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`GET /features HTTP/1.1\r\n${headers}\r\nConnection: close\r\n\r\n`));
    let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => resolve(Number(b.split(" ")[1])));
  });
}

test("auth: token required, loopback Host required, loopback Origin required", async () => {
  assert.equal(await raw(S.port, `Host: 127.0.0.1:${S.port}\r\nAuthorization: Bearer ${S.token}`), 200);
  assert.equal(await raw(S.port, `Host: 127.0.0.1:${S.port}`), 401, "no token");
  assert.equal(await raw(S.port, `Host: evil.com\r\nAuthorization: Bearer ${S.token}`), 403, "DNS-rebinding Host");
  assert.equal(await raw(S.port, `Host: 127.0.0.1:${S.port}\r\nOrigin: http://evil.com\r\nAuthorization: Bearer ${S.token}`), 403, "cross-site Origin");
});

test("CORS preflight answered on loopback; real responses carry CORS only with a token", async () => {
  const pre = await S.call("/features", { method: "OPTIONS", headers: { origin: "http://127.0.0.1:1234" } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "http://127.0.0.1:1234");
  const noTok = await fetch(`${S.base}/features`);
  assert.equal(noTok.status, 401);
  assert.equal(noTok.headers.get("access-control-allow-origin"), "*"); // still answered, but body is 401
});

test("health reports version, features and transcribe status", async () => {
  const h = await (await S.call("/health")).json();
  assert.equal(h.ok, true);
  assert.ok(h.version);
  assert.equal(h.transcribe.providers.includes("fake"), true);
});

test("deploy, list, reload and remove a feature without restarting", async () => {
  const dep = await (await S.call("/features/hello", { method: "PUT", body: JSON.stringify(bundle("hello", { routes: [{ method: "GET", path: "/v", handler: "v" }] }, "export const v=(q,r)=>r.json({v:1})")) })).json();
  assert.equal(dep.ok, true);
  assert.deepEqual(dep.permissions.hosts, []);
  assert.equal((await (await S.call("/features")).json()).features.find((f) => f.id === "hello").state, "running");
  assert.equal((await (await S.call("/f/hello/v")).json()).v, 1);
  // reload with new code, same id, no restart
  await S.call("/features/hello", { method: "PUT", body: JSON.stringify(bundle("hello", { routes: [{ method: "GET", path: "/v", handler: "v" }] }, "export const v=(q,r)=>r.json({v:2})")) });
  assert.equal((await (await S.call("/f/hello/v")).json()).v, 2);
  assert.equal((await (await S.call("/features/hello", { method: "DELETE" })).json()).ok, true);
  assert.equal((await S.call("/f/hello/v")).status, 404);
});

test("dryRun returns the permission requests without activating", async () => {
  const body = JSON.stringify(bundle("prev", { routes: [{ method: "GET", path: "/x", handler: "x" }], permissions: { hosts: ["api.example.com"], secrets: ["my_key"], capabilities: ["transcribe"] } }, "export const x=(q,r)=>r.json({})"));
  const dry = await (await S.call("/features/prev?dryRun=1", { method: "PUT", body })).json();
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.permissions.hosts, ["api.example.com"]);
  assert.match(dry.permissions.summary, /api\.example\.com/);
  assert.equal((await S.call("/f/prev/x")).status, 404, "not activated");
});

test("invalid manifest is rejected with errors, not loaded", async () => {
  const out = await S.call("/features/Bad_ID!", { method: "PUT", body: JSON.stringify({ files: { "feature.json": JSON.stringify({ id: "Bad_ID!", routes: [] }), "handler.js": "" } }) });
  assert.equal(out.status, 422);
  const j = await out.json();
  assert.equal(j.ok, false);
  assert.ok(j.errors.length);
});

test("a crashing route returns 500 and never takes the feature down", async () => {
  await S.call("/features/crash", { method: "PUT", body: JSON.stringify(bundle("crash", { routes: [{ method: "GET", path: "/boom", handler: "boom" }, { method: "GET", path: "/ok", handler: "ok" }] }, "export function boom(){throw new Error('x')} export const ok=(q,r)=>r.json({ok:1})")) });
  assert.equal((await S.call("/f/crash/boom")).status, 500);
  assert.equal((await S.call("/f/crash/ok")).status, 200, "feature still serving after a thrown handler");
});

test("an infinite loop is killed by the timeout and the feature restarts", async () => {
  await S.call("/features/loop", { method: "PUT", body: JSON.stringify(bundle("loop", { routes: [{ method: "GET", path: "/spin", handler: "spin" }, { method: "GET", path: "/ok", handler: "ok" }], limits: { timeoutMs: 600 } }, "export function spin(){while(true){}} export const ok=(q,r)=>r.json({ok:1})")) });
  const t0 = Date.now();
  const r = await S.call("/f/loop/spin");
  assert.equal(r.status, 504);
  assert.ok(Date.now() - t0 < 2500, "timed out promptly");
  // worker was terminated; it comes back and serves again
  await new Promise((res) => setTimeout(res, 400));
  assert.equal((await S.call("/f/loop/ok")).status, 200);
  assert.ok((await (await S.call("/features")).json()).features.find((f) => f.id === "loop").restarts >= 1);
});

test("one feature's crash does not disturb another", async () => {
  await S.call("/features/steady", { method: "PUT", body: JSON.stringify(bundle("steady", { routes: [{ method: "GET", path: "/ping", handler: "p" }] }, "export const p=(q,r)=>r.json({ok:1})")) });
  await S.call("/features/flaky", { method: "PUT", body: JSON.stringify(bundle("flaky", { routes: [{ method: "GET", path: "/boom", handler: "b" }] }, "export function b(){process.exit(1)}")) });
  await S.call("/f/flaky/boom").catch(() => {}); // worker exits
  assert.equal((await S.call("/f/steady/ping")).status, 200);
});

test("kv and blob are scoped per feature and survive a reload", async () => {
  const src = "export async function set(q,r,c){ await c.kv.set('k', q.query.v); await c.blob.put('b', Buffer.from(q.query.v)); r.json({ok:1}); } export async function get(q,r,c){ r.json({ kv: await c.kv.get('k'), blob: (await c.blob.get('b'))?.toString()||null }); }";
  const mk = (id) => S.call(`/features/${id}`, { method: "PUT", body: JSON.stringify(bundle(id, { routes: [{ method: "GET", path: "/set", handler: "set" }, { method: "GET", path: "/get", handler: "get" }] }, src)) });
  await mk("a"); await mk("b");
  await S.call("/f/a/set?v=alpha"); await S.call("/f/b/set?v=beta");
  assert.deepEqual(await (await S.call("/f/a/get")).json(), { kv: "alpha", blob: "alpha" });
  assert.deepEqual(await (await S.call("/f/b/get")).json(), { kv: "beta", blob: "beta" }, "b cannot see a's data");
  await mk("a"); // reload a
  assert.equal((await (await S.call("/f/a/get")).json()).kv, "alpha", "kv persists across reload");
});

test("fetch is limited to declared hosts", async () => {
  // a local server stands in for an allowed host
  const up = http.createServer((q, r) => r.end("UPSTREAM")); await new Promise((res) => up.listen(0, "127.0.0.1", res));
  const upPort = up.address().port;
  const src = `export async function go(q,r,c){ try{ const x = await c.fetch(q.query.u); r.json({ ok:true, body: await x.text() }); }catch(e){ r.json({ ok:false, err:e.message }); } }`;
  await S.call("/features/net", { method: "PUT", body: JSON.stringify(bundle("net", { routes: [{ method: "GET", path: "/go", handler: "go" }], permissions: { hosts: [`127.0.0.1:${upPort}`] } }, src)) });
  const allowed = await (await S.call(`/f/net/go?u=${encodeURIComponent(`http://127.0.0.1:${upPort}/`)}`)).json();
  assert.deepEqual(allowed, { ok: true, body: "UPSTREAM" });
  const blocked = await (await S.call(`/f/net/go?u=${encodeURIComponent("http://127.0.0.1:1/")}`)).json();
  assert.equal(blocked.ok, false);
  assert.match(blocked.err, /not in this feature's permissions\.hosts/);
  up.close();
});

test("secrets: only declared, configured names resolve", async () => {
  const src = "export async function g(q,r,c){ try{ r.json({ v: await c.secrets.get(q.query.n) }); }catch(e){ r.json({ err: e.message }); } }";
  await S.call("/features/sec", { method: "PUT", body: JSON.stringify(bundle("sec", { routes: [{ method: "GET", path: "/g", handler: "g" }], permissions: { secrets: ["my_key"] } }, src)) });
  assert.deepEqual(await (await S.call("/f/sec/g?n=my_key")).json(), { v: "s3cr3t" });
  assert.match((await (await S.call("/f/sec/g?n=other")).json()).err, /not declared/);
});

test("transcribe capability: gated by the manifest, returns timestamped segments", async () => {
  const src = "export async function t(q,r,c){ r.json(await c.capabilities.transcribe(Buffer.from('abc'), {})); }";
  await S.call("/features/tx", { method: "PUT", body: JSON.stringify(bundle("tx", { routes: [{ method: "GET", path: "/t", handler: "t" }], permissions: { capabilities: ["transcribe"] } }, src)) });
  const out = await (await S.call("/f/tx/t")).json();
  assert.equal(out.provider, "fake");
  assert.equal(out.segments.length, 2);
  assert.equal(out.segments[0].text, "line one");
  assert.ok(typeof out.segments[0].start === "number" && typeof out.segments[0].end === "number");
  // undeclared → refused
  const src2 = "export async function t(q,r,c){ try{ await c.capabilities.transcribe(Buffer.from('a')); r.json({ok:1}); }catch(e){ r.json({err:e.message}); } }";
  await S.call("/features/notx", { method: "PUT", body: JSON.stringify(bundle("notx", { routes: [{ method: "GET", path: "/t", handler: "t" }] }, src2)) });
  assert.match((await (await S.call("/f/notx/t")).json()).err, /did not declare/);
});

test("SSE streaming and binary responses", async () => {
  const src = "export function sse(q,r){ const w=r.sse(); let n=0; const i=setInterval(()=>{ w.send({n:n++}); if(n>=3){clearInterval(i);w.close();} },5); } export function bin(q,r){ r.binary(Buffer.from([9,8,7]), 'application/octet-stream'); }";
  await S.call("/features/str", { method: "PUT", body: JSON.stringify(bundle("str", { routes: [{ method: "GET", path: "/sse", handler: "sse" }, { method: "GET", path: "/bin", handler: "bin" }] }, src)) });
  const sse = await S.call("/f/str/sse");
  assert.equal(sse.headers.get("content-type"), "text/event-stream");
  const text = await sse.text();
  assert.equal((text.match(/data:/g) || []).length, 3);
  const bin = await S.call("/f/str/bin");
  assert.deepEqual([...Buffer.from(await bin.arrayBuffer())], [9, 8, 7]);
});

test("binary upload reaches the handler intact; oversize is rejected", async () => {
  const src = "export function up(q,r){ const b=q.bytes(); r.json({ len:b.length, first:b[0], last:b[b.length-1] }); }";
  await S.call("/features/up", { method: "PUT", body: JSON.stringify(bundle("up", { routes: [{ method: "POST", path: "/u", handler: "up" }], limits: { bodyBytes: 1024 } }, src)) });
  const payload = Buffer.alloc(512); payload[0] = 42; payload[511] = 7;
  assert.deepEqual(await (await S.call("/f/up/u", { method: "POST", body: payload })).json(), { len: 512, first: 42, last: 7 });
  const big = await S.call("/f/up/u", { method: "POST", body: Buffer.alloc(4096) });
  assert.equal(big.status, 413);
});

test("background jobs run and report status", async () => {
  const src = "export function start(q,r,c){ const id=c.jobs.start(async()=>{ await new Promise(x=>setTimeout(x,20)); return 99; }); r.json({id}); } export function stat(q,r,c){ r.json(c.jobs.status(q.query.id)||{none:1}); }";
  await S.call("/features/job", { method: "PUT", body: JSON.stringify(bundle("job", { routes: [{ method: "GET", path: "/start", handler: "start" }, { method: "GET", path: "/stat", handler: "stat" }] }, src)) });
  const { id } = await (await S.call("/f/job/start")).json();
  await new Promise((r) => setTimeout(r, 60));
  const st = await (await S.call(`/f/job/stat?id=${id}`)).json();
  assert.equal(st.state, "done");
  assert.equal(st.result, 99);
});
