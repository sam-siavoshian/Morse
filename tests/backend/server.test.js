// The Morse Backend server: who can reach it, what a feature can and cannot
// touch, and what happens when a feature misbehaves. In-process, no Docker.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, bundle, route, raw, sleep, until } from "./helpers.js";

let S;
// Crashed workers restart after 10-160 ms here, not 250 ms-5 s (supervisor.js BACKOFF): the same
// sequence of waits, shorter, so the five crashes below take a fraction of a second.
before(async () => { S = await startServer({ secrets: { my_key: "s3cr3t" }, restartBackoffMs: [10, 20, 40, 80, 160] }); });
after(async () => { await S.app.close(); });

const GET = (path, ...h) => [`GET ${path} HTTP/1.1`, ...h];

// Every test deploys features of its own (ids nobody else uses) on the one server, so they run at the same time.
// The keys test, which replaces what every feature was allowed, has a server of its own.
describe("the Morse Backend server", { concurrency: true }, () => {
  test("reachability: loopback Host, loopback Origin and the token are all required", async () => {
    const auth = `Authorization: Bearer ${S.token}`;
    const host = `Host: 127.0.0.1:${S.port}`;
    assert.equal((await raw(S.port, GET("/features", host, auth))).status, 200);
    assert.equal((await raw(S.port, GET("/features", `Host: localhost:${S.port}`, auth))).status, 200);
    assert.equal((await raw(S.port, GET("/features", `Host: [::1]:${S.port}`, auth))).status, 200);
    assert.equal((await raw(S.port, GET("/features", host))).status, 401, "no token");
    assert.equal((await raw(S.port, GET("/features", host, "Authorization: Bearer wrong"))).status, 401, "wrong token");
    assert.equal((await raw(S.port, GET("/features", host, `Authorization: Bearer ${S.token}x`))).status, 401, "token prefix is not enough");
    assert.equal((await raw(S.port, GET("/features", "Host: evil.example", auth))).status, 403, "DNS rebinding: foreign Host");
    assert.equal((await raw(S.port, GET("/features", "Host: 127.0.0.1.evil.example", auth))).status, 403);
    assert.equal((await raw(S.port, GET("/features", auth))).status, 400, "HTTP/1.1 without Host is rejected by Node itself");
    assert.equal((await raw(S.port, GET("/features", host, "Origin: https://evil.example", auth))).status, 403, "cross-site Origin, even with the token");
    assert.equal((await raw(S.port, GET("/features", host, "Origin: null", auth))).status, 403, "opaque origin");
    assert.equal((await raw(S.port, GET("/features", host, "Origin: http://localhost:5173", auth))).status, 200, "a loopback page that holds the token");
  });

  test("no CORS: preflights need the token and no response carries Access-Control headers", async () => {
    const pre = await raw(S.port, [`OPTIONS /features HTTP/1.1`, `Host: 127.0.0.1:${S.port}`, "Origin: http://localhost:3000", "Access-Control-Request-Method: GET", "Access-Control-Request-Headers: authorization"]);
    assert.equal(pre.status, 401);
    assert.equal(pre.headers["access-control-allow-origin"], undefined);
    const ok = await raw(S.port, GET("/health", `Host: 127.0.0.1:${S.port}`, `Authorization: Bearer ${S.token}`, "Origin: http://localhost:3000"));
    assert.equal(ok.status, 200);
    assert.equal(Object.keys(ok.headers).some((k) => k.startsWith("access-control-")), false);
  });

  test("health reports version, pid, features and transcribe status", async () => {
    const h = await S.json("/health");
    assert.equal(h.ok, true);
    assert.equal(h.pid, process.pid);
    assert.deepEqual(h.transcribe.providers, ["fake"]);
  });

  test("deploy, redeploy in place, and remove", async () => {
    const v = (n) => bundle("hello", { routes: [route("GET", "/v", "v")] }, `export const v=(q,r)=>r.json({v:${n}})`);
    const dep = await S.deploy("hello", v(1));
    assert.equal(dep.ok, true, JSON.stringify(dep));
    assert.equal(dep.feature.state, "running");
    assert.equal((await S.json("/f/hello/v")).v, 1);
    assert.equal((await S.deploy("hello", v(2))).ok, true);
    assert.equal((await S.json("/f/hello/v")).v, 2);
    assert.equal((await S.json("/features/hello", { method: "DELETE" })).ok, true);
    assert.equal((await S.call("/f/hello/v")).status, 404);
  });

  test("a deploy whose module does not load fails, and the previous version keeps serving", async () => {
    const good = bundle("keep", { routes: [route("GET", "/v", "v")] }, "export const v=(q,r)=>r.json({v:'good'})");
    assert.equal((await S.deploy("keep", good)).ok, true);
    const syntax = await S.deploy("keep", bundle("keep", { routes: [route("GET", "/v", "v")] }, "export const v = ("));
    assert.equal(syntax.ok, false);
    assert.equal(syntax.rolledBack, true);
    assert.match(syntax.errors.join(), /SyntaxError|Unexpected/);
    const missing = await S.deploy("keep", bundle("keep", { routes: [route("GET", "/v", "nope")] }, "export const v=()=>1"));
    assert.match(missing.errors.join(), /does not export: nope/);
    assert.equal((await S.json("/f/keep/v")).v, "good", "old code still running");
    // A brand-new feature that fails to load is simply absent.
    assert.equal((await S.deploy("never", bundle("never", { routes: [route("GET", "/x", "x")] }, "throw new Error('top-level boom')"))).ok, false);
    assert.equal((await S.call("/f/never/x")).status, 404);
  });

  test("concurrent deploys of one feature are applied one after another", async () => {
    const v = (n) => bundle("race", { routes: [route("GET", "/v", "v")] }, `export const v=(q,r)=>r.json({v:${n}})`);
    const outs = await Promise.all([1, 2, 3, 4].map((n) => S.deploy("race", v(n))));
    assert.deepEqual(outs.map((o) => o.ok), [true, true, true, true]);
    assert.equal((await S.json("/f/race/v")).v, 4, "the last one wins");
  });

  test("deploy rejects bundles that would write outside the feature folder", async () => {
    for (const bad of ["../escape.js", "/etc/x.js", "a/../../x.js", "..\\x.js", "C:/x.js"]) {
      const out = await S.deploy("trav", bundle("trav", { routes: [route("GET", "/x", "x")] }, "export const x=()=>1", { [bad]: "pwned" }));
      assert.equal(out.ok, false, bad);
      assert.match(out.errors.join(), /inside the feature folder/, bad);
    }
    assert.equal((await S.deploy("trav", bundle("trav", { routes: [route("GET", "/x", "x")], handler: "../x.js" }, ""))).ok, false);
    assert.equal((await S.deploy("other", bundle("trav", { routes: [route("GET", "/x", "x")] }, ""))).ok, false, "id must match the path");
    const ent = await S.call("/features/..%2F..%2Fetc", { method: "PUT", body: JSON.stringify(bundle("x", {}, "")) });
    assert.equal(ent.status, 422);
  });

  test("the server's token is not forwarded to the feature, and its process.env is empty", async () => {
    process.env.MORSE_TEST_SERVICE_SECRET = "do-not-leak";
    try {
      await S.deploy("peek", bundle("peek", { routes: [route("GET", "/p", "p")] }, "export function p(q,r){ r.json({ auth: q.headers.authorization ?? null, env: Object.keys(process.env) }); }"));
      const out = await S.json("/f/peek/p");
      assert.equal(out.auth, null);
      assert.equal(out.env.includes("MORSE_TEST_SERVICE_SECRET"), false);
      assert.equal(out.env.includes("PATH"), false);
    } finally { delete process.env.MORSE_TEST_SERVICE_SECRET; }
  });

  test("request bodies: per-feature limit enforced, from Content-Length and while streaming", async () => {
    await S.deploy("up", bundle("up", { routes: [route("POST", "/u", "up")], limits: { bodyBytes: 1024 } }, "export function up(q,r){ const b=q.bytes(); r.json({ len:b.length, first:b[0], last:b[b.length-1] }); }"));
    const payload = Buffer.alloc(512); payload[0] = 42; payload[511] = 7;
    assert.deepEqual(await S.json("/f/up/u", { method: "POST", body: payload }), { len: 512, first: 42, last: 7 });
    assert.equal((await S.call("/f/up/u", { method: "POST", body: Buffer.alloc(4096) })).status, 413);
    // chunked, no Content-Length
    const chunked = await new Promise((resolve) => {
      const req = http.request({ port: S.port, method: "POST", path: "/f/up/u", headers: { authorization: `Bearer ${S.token}` } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", () => resolve("reset"));
      for (let i = 0; i < 8; i++) req.write(Buffer.alloc(512));
      req.end();
    });
    assert.ok(chunked === 413 || chunked === "reset", String(chunked));
  });

  test("a throwing handler is a 500 and the feature keeps serving", async () => {
    await S.deploy("crash", bundle("crash", { routes: [route("GET", "/boom", "boom"), route("GET", "/ok", "ok")] }, "export function boom(){throw new Error('x')} export const ok=(q,r)=>r.json({ok:1})"));
    assert.equal((await S.call("/f/crash/boom")).status, 500);
    assert.equal((await S.call("/f/crash/ok")).status, 200);
    assert.equal((await S.json("/features")).features.find((f) => f.id === "crash").restarts, 0, "a thrown error is not a crash");
  });

  test("a hang is killed at timeoutMs; concurrent requests fail once, and the new worker is not killed by stale timers", async () => {
    await S.deploy("loop", bundle("loop", { routes: [route("GET", "/spin", "spin"), route("GET", "/ok", "ok")], limits: { timeoutMs: 250 } }, "export function spin(){ while(true){} } export const ok=(q,r)=>r.json({ok:1})"));
    const t0 = Date.now();
    const [a, b] = await Promise.all([S.call("/f/loop/spin"), S.call("/f/loop/ok")]);
    assert.equal(a.status, 504);
    assert.ok([200, 503].includes(b.status), String(b.status)); // ok either won the race or died with the worker
    assert.ok(Date.now() - t0 < 2000);
    await until(async () => (await S.call("/f/loop/ok")).status === 200);
    await sleep(375); // past any timer from the first worker (1.5 × timeoutMs, as 600 ms was for 400 ms)
    assert.equal((await S.call("/f/loop/ok")).status, 200);
    const info = (await S.json("/features")).features.find((f) => f.id === "loop");
    assert.equal(info.restarts, 1, "one hang = one fault");
    assert.equal(info.state, "running");
  });

  test("a feature over its JS heap limit is stopped, restarted, and the server survives", async () => {
    await S.deploy("hog", bundle("hog", { routes: [route("GET", "/eat", "eat"), route("GET", "/ok", "ok")], limits: { memoryMb: 32, timeoutMs: 20000 } }, "export function eat(){ const a=[]; for(;;) a.push(new Array(1e5).fill(Math.random())); } export const ok=(q,r)=>r.json({ok:1})"));
    const r = await S.call("/f/hog/eat");
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /crashed/);
    await until(async () => (await S.call("/f/hog/ok")).status === 200, { timeoutMs: 8000 });
    assert.equal((await S.json("/health")).ok, true);
  });

  test("one feature's crash does not disturb another; repeated crashes disable it", async () => {
    await S.deploy("steady", bundle("steady", { routes: [route("GET", "/ping", "p")] }, "export const p=(q,r)=>r.json({ok:1})"));
    await S.deploy("flaky", bundle("flaky", { routes: [route("GET", "/boom", "b")] }, "export function b(){ process.exit(1) }"));
    for (let i = 0; i < 5; i++) {
      await until(async () => (await S.json("/features")).features.find((f) => f.id === "flaky").state !== "backoff", { timeoutMs: 10000 });
      await S.call("/f/flaky/boom");
      assert.equal((await S.call("/f/steady/ping")).status, 200);
    }
    const flaky = (await S.json("/features")).features.find((f) => f.id === "flaky");
    assert.equal(flaky.state, "disabled");
    assert.match(flaky.lastError, /disabled after 5 faults/);
    assert.equal((await S.call("/f/flaky/boom")).status, 503);
  });

  test("hostile worker messages and bad response headers do not take the server down", async () => {
    // A feature can no longer reach its worker's message port (the sandbox
    // refuses node:worker_threads), so forged messages can't be sent at all.
    const forged = await S.deploy("hostile-port", bundle("hostile-port", { routes: [route("GET", "/junk", "junk")] }, `import { parentPort } from "node:worker_threads";
    export function junk(q,r){ parentPort.postMessage(null); r.json({ ok: 1 }); }`));
    assert.equal(forged.ok, false);
    assert.match(forged.errors.join(" "), /can't use "node:worker_threads"/);
    const src = `export function hdr(q,r){ r.json({ ok: 1 }, 200, { "x-bad": "a\\r\\nset-cookie: x=1" }); }
    export function status(q,r){ r.json({ ok: 1 }, 99); }`;
    await S.deploy("hostile", bundle("hostile", { routes: [route("GET", "/hdr", "hdr"), route("GET", "/status", "status")] }, src));
    assert.equal((await S.call("/f/hostile/hdr")).status, 500);
    assert.equal((await S.call("/f/hostile/status")).status, 500);
    assert.equal((await S.json("/health")).ok, true);
  });

  test("a malformed percent-escape is a 400, not a crash", async () => {
    await S.deploy("pct", bundle("pct", { routes: [route("GET", "/x/:name", "x")] }, "export const x=(q,r)=>r.json(q.params)"));
    assert.equal((await S.call("/f/pct/x/%E0%A4%A")).status, 400);
    assert.deepEqual(await S.json("/f/pct/x/a%20b"), { name: "a b" });
    assert.equal((await S.json("/features")).features.find((f) => f.id === "pct").restarts, 0);
  });

  test("a client that disconnects aborts ctx.signal", async () => {
    const src = "let aborted = 0; export async function slow(q,r,c){ await new Promise((res)=>c.signal.addEventListener('abort', res)); aborted++; } export const seen=(q,r)=>r.json({aborted})";
    await S.deploy("cancel", bundle("cancel", { routes: [route("GET", "/slow", "slow"), route("GET", "/seen", "seen")], limits: { timeoutMs: 10000 } }, src));
    const ac = new AbortController();
    const p = S.call("/f/cancel/slow", { signal: ac.signal }).catch(() => null);
    await sleep(150); ac.abort(); await p;
    await until(async () => (await S.json("/f/cancel/seen")).aborted === 1);
  });

  test("kv and blob are scoped per feature, survive a redeploy, and DELETE removes them", async () => {
    const src = "export async function set(q,r,c){ await c.kv.set('k', q.query.v); await c.blob.put('b', Buffer.from(q.query.v)); r.json({ok:1}); } export async function get(q,r,c){ r.json({ kv: await c.kv.get('k'), blob: (await c.blob.get('b'))?.toString() ?? null, keys: await c.kv.list(''), blobs: await c.blob.list('') }); }";
    const mk = (id) => S.deploy(id, bundle(id, { routes: [route("GET", "/set", "set"), route("GET", "/get", "get")] }, src));
    await mk("a"); await mk("b");
    await S.call("/f/a/set?v=alpha"); await S.call("/f/b/set?v=beta");
    assert.deepEqual(await S.json("/f/a/get"), { kv: "alpha", blob: "alpha", keys: ["k"], blobs: ["b"] });
    assert.deepEqual(await S.json("/f/b/get"), { kv: "beta", blob: "beta", keys: ["k"], blobs: ["b"] });
    await mk("a");
    assert.equal((await S.json("/f/a/get")).kv, "alpha", "kept across redeploy");
    await S.call("/features/a", { method: "DELETE" });
    await mk("a");
    assert.deepEqual(await S.json("/f/a/get"), { kv: null, blob: null, keys: [], blobs: [] }, "data went with the feature");
  });

  test("fetch reaches only declared hosts, including across redirects", async () => {
    const up = http.createServer((q, r) => {
      if (q.url === "/hop") { r.writeHead(302, { location: "http://localhost:1/stolen" }); return r.end(); }
      if (q.url === "/same") { r.writeHead(302, { location: "/final" }); return r.end(); }
      r.end(`UPSTREAM ${q.url}`);
    });
    await new Promise((res) => up.listen(0, "127.0.0.1", res));
    const host = `127.0.0.1:${up.address().port}`;
    try {
      const src = "export async function go(q,r,c){ try{ const x = await c.fetch(q.query.u); r.json({ ok:true, status:x.status, body: await x.text() }); }catch(e){ r.json({ ok:false, err:e.message }); } }";
      // Not allowed yet: refused. Allowed: deploys.
      assert.match((await S.deploy("net", bundle("net", { routes: [route("GET", "/go", "go")], permissions: { hosts: [host] } }, src))).errors.join(" "), /connect to/);
      await S.grant({ net: { hosts: [host] } });
      await S.deploy("net", bundle("net", { routes: [route("GET", "/go", "go")], permissions: { hosts: [host] } }, src));
      const go = (u) => S.json(`/f/net/go?u=${encodeURIComponent(u)}`);
      assert.deepEqual(await go(`http://${host}/x`), { ok: true, status: 200, body: "UPSTREAM /x" });
      assert.deepEqual(await go(`http://${host}/same`), { ok: true, status: 200, body: "UPSTREAM /final" });
      assert.match((await go(`http://${host}/hop`)).err, /not in this feature's permissions\.hosts/);
      assert.match((await go("http://127.0.0.1:1/")).err, /not in this feature's permissions\.hosts/);
      assert.match((await go("file:///etc/passwd")).err, /blocked protocol/);
    } finally { up.close(); }
  });

  test("secrets: only declared and configured names resolve", async () => {
    const src = "export async function g(q,r,c){ try{ r.json({ v: await c.secrets.get(q.query.n) }); }catch(e){ r.json({ err: e.message }); } }";
    await S.deploy("sec", bundle("sec", { routes: [route("GET", "/g", "g")], permissions: { secrets: ["MY_KEY", "unset"] } }, src));
    assert.deepEqual(await S.json("/f/sec/g?n=my_key"), { v: "s3cr3t" });
    assert.deepEqual(await S.json("/f/sec/g?n=MY_KEY"), { v: "s3cr3t" });
    assert.match((await S.json("/f/sec/g?n=other")).err, /not declared/);
    assert.match((await S.json("/f/sec/g?n=unset")).err, /isn't available to this feature/);
  });

  test("keys: each feature gets only the keys the person allowed it, in memory, and they never reach its logs", async (t) => {
    // A server of its own: PUT /keys replaces every feature's keys and grants, and the fetch test grants on S at the same time.
    const K = await startServer();
    t.after(() => K.app.close());
    const src = "export async function g(q,r,c){ try{ const v = await c.secrets.get(q.query.n); c.log('using ' + v); r.json({ v }); }catch(e){ r.json({ err: e.message }); } }";
    const manifest = { routes: [route("GET", "/g", "g")], permissions: { secrets: ["openai_api_key"] } };
    await K.deploy("trans", bundle("trans", manifest, src));
    await K.deploy("other", bundle("other", manifest, src));
    assert.match((await K.json("/f/trans/g?n=openai_api_key")).err, /isn't available to this feature/, "nothing until the person allows it");
    const KEY = "sk-proj-THISISAFAKEKEY0123456789";
    // Only the token holder can hand keys over.
    assert.equal((await fetch(`${K.base}/keys`, { method: "PUT", body: "{}" })).status, 401);
    assert.equal((await K.call("/keys", { method: "PUT", body: JSON.stringify({ features: { trans: "nope" } }) })).status, 400);
    assert.deepEqual(await K.json("/keys", { method: "PUT", body: JSON.stringify({ features: { trans: { openai_api_key: KEY, "bad name": "x" } } }) }), { ok: true, features: 1 });
    assert.deepEqual(await K.json("/f/trans/g?n=openai_api_key"), { v: KEY });
    // The same key name in another feature the person didn't allow: nothing.
    assert.match((await K.json("/f/other/g?n=openai_api_key")).err, /isn't available to this feature/);
    // The feature printed the key; its logs show it wiped.
    const logs = (await K.json("/features/trans/logs")).logs.map((l) => l.text).join("\n");
    assert.match(logs, /using ‹key›/);
    assert.ok(!logs.includes(KEY));
    // Taking it away works at once.
    await K.json("/keys", { method: "PUT", body: JSON.stringify({ features: {} }) });
    assert.match((await K.json("/f/trans/g?n=openai_api_key")).err, /isn't available/);
  });

  test("transcribe is gated by the manifest and the feature cannot pick the provider", async () => {
    const src = "export async function t(q,r,c){ try { r.json(await c.capabilities.transcribe(q.bytes(), { mime: 'audio/wav', provider: 'openai' })); } catch(e) { r.json({ err: e.message }); } }";
    await S.deploy("tx", bundle("tx", { routes: [route("POST", "/t", "t")], permissions: { capabilities: ["transcribe"] } }, src));
    const out = await S.json("/f/tx/t", { method: "POST", body: "line one|line two" });
    assert.equal(out.provider, "fake", "the user's provider, not the one the feature asked for");
    assert.deepEqual(out.segments.map((s) => [s.start, s.end, s.text]), [[0, 1, "line one"], [1, 2, "line two"]]);
    await S.deploy("notx", bundle("notx", { routes: [route("POST", "/t", "t")] }, src));
    assert.match((await S.json("/f/notx/t", { method: "POST", body: "a" })).err, /did not declare/);
  });

  test("response kinds: SSE on one request, binary, HEAD, and a returned value", async () => {
    const src = "export function sse(q,r){ const w=r.sse(); let n=0; const i=setInterval(()=>{ w.send({n:n++},{event:'tick',id:n}); if(n>=3){clearInterval(i);w.close();} },5); } export function bin(q,r){ r.binary(Buffer.from([9,8,7])); } export const ret=()=>({ returned: true });";
    await S.deploy("str", bundle("str", { routes: [route("GET", "/sse", "sse"), route("GET", "/bin", "bin"), route("GET", "/ret", "ret")] }, src));
    const sse = await S.call("/f/str/sse");
    assert.equal(sse.headers.get("content-type"), "text/event-stream");
    const text = await sse.text();
    assert.equal((text.match(/^event: tick$/gm) || []).length, 3);
    assert.deepEqual([...Buffer.from(await (await S.call("/f/str/bin")).arrayBuffer())], [9, 8, 7]);
    const head = await S.call("/f/str/ret", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.deepEqual(await S.json("/f/str/ret"), { returned: true });
  });

  test("manifest validation reports every problem and loads nothing", async () => {
    const out = await S.deploy("bad", bundle("bad", { routes: [{ method: "FETCH", path: "x" }, route("GET", "/_morse/x", "x")], permissions: { hosts: ["*.evil.com"], capabilities: ["shell"] }, schedules: [{ job: "nope", every: "1s" }] }, ""));
    assert.equal(out.ok, false);
    for (const re of [/method/, /reserved/, /hostname/, /capability/, /schedules\[0\]/]) assert.match(out.errors.join("\n"), re);
    assert.equal((await S.call("/f/bad/x")).status, 404);
  });

  test("the supervisor still shrugs off forged worker messages (defence behind the sandbox)", async () => {
    await S.deploy("forge", bundle("forge", { routes: [route("GET", "/ok", "ok")] }, "export function ok(q,r){ r.json({ ok: 1 }); }"));
    assert.equal((await S.call("/f/forge/ok")).status, 200);
    const w = S.app.registry.get("forge").worker;
    for (const m of [null, 42, { type: "res-head", rid: 999, headers: null }, { type: "host-call", cid: 1, op: "kv.get", args: null }, { type: "res-full", rid: "x" }]) w.emit("message", m);
    assert.equal((await S.call("/f/forge/ok")).status, 200);
    assert.equal((await S.json("/health")).ok, true);
  });
});
