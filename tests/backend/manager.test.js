// The manager in src/backend, in process mode (Docker is in docker.test.js):
// starts the real server as a child, reuses it, deploys by folder, bundle or
// id, calls features the way the agent's backend_call does, and stops it.
import { home } from "../helpers/home.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, statSync } from "node:fs";
import path from "node:path";
import { EXAMPLES } from "./helpers.js";

let mgr;
before(async () => {
  process.env.MORSE_TEST_SERVICE_ONLY = "agent-key-material";
  process.env.MORSE_SECRET_DEMO = "from-the-service-env";
  mgr = await import("../../src/backend/index.js");
});
after(async () => { await mgr.stop().catch(() => {}); });

const PEEK = {
  "feature.json": JSON.stringify({ id: "peek", routes: [{ method: "GET", path: "/env", handler: "env" }, { method: "POST", path: "/echo", handler: "echo" }], permissions: { secrets: ["demo"] } }),
  "handler.js": "export async function env(q,r,c){ r.json({ keys: Object.keys(process.env), secret: await c.secrets.get('demo') }); } export const echo=(q,r)=>r.json({ got: q.json(), type: q.headers['content-type'] });",
};

test("ensureRunning starts a process-mode backend once, with a 0600 token", async () => {
  const t0 = Date.now();
  const a = await mgr.ensureRunning({ mode: "process" });
  console.log(`      process-mode cold start: ${Date.now() - t0}ms`);
  assert.equal(a.mode, "process");
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(a.token.length, 64);
  // Windows has no POSIX modes; the token sits in the user's own profile folder there.
  if (process.platform !== "win32") assert.equal(statSync(path.join(home, "backend", "token")).mode & 0o777, 0o600);
  const [b, c] = await Promise.all([mgr.ensureRunning(), mgr.ensureRunning()]);
  assert.equal(b.pid, a.pid, "reused, and concurrent callers share one start");
  assert.equal(c.pid, a.pid);
  const st = await mgr.status();
  assert.equal(st.running, true);
  assert.equal(st.health.pid, a.pid);
});

// The service's wrapper over this manager is what the agent's backend_call and
// the overlay go through; it must read the manager's real answer.
test("the service's backend wrapper calls a feature through the real manager", async () => {
  const { wrapBackend } = await import("../../src/service/compose.js");
  const svc = wrapBackend(mgr);
  await mgr.deployFeature({ files: PEEK });
  const r = await svc.call("peek", "/echo", { method: "POST", body: { a: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.ok, true);
  assert.match(r.contentType, /json/);
  assert.deepEqual(r.body.got, { a: 1 });
  const missing = await svc.call("peek", "/nope");
  assert.equal(missing.status, 404);
  assert.equal(missing.ok, false);
});

test("the backend child gets only what it needs from the service environment", async () => {
  await mgr.deployFeature({ files: PEEK });
  const r = await mgr.call("peek", "/env");
  assert.equal(r.status, 200);
  assert.equal(r.body.keys.length <= 2, true, `feature env: ${r.body.keys}`);
  assert.equal(r.body.secret, "from-the-service-env", "MORSE_SECRET_* is forwarded and brokered");
  if (process.platform === "linux") {
    const environ = await fs.readFile(`/proc/${(await mgr.status()).pid}/environ`, "utf8");
    assert.doesNotMatch(environ, /MORSE_TEST_SERVICE_ONLY/, "the service's other variables stay out of the backend process");
    assert.match(environ, /MORSE_BACKEND_TOKEN=/);
  }
});

test("deployFeature: a folder, a bare id of a deployed feature, and failures that throw", async () => {
  const out = await mgr.deployFeature(path.join(EXAMPLES, "send-later"));
  assert.equal(out.ok, true);
  assert.equal(out.id, "send-later");
  assert.equal(out.feature.state, "running");
  assert.equal((await mgr.deployFeature("send-later")).ok, true, "a saved mod's backend part names only the id");
  await assert.rejects(mgr.deployFeature("not-deployed"), /is not deployed/);
  await assert.rejects(mgr.deployFeature({ files: { "feature.json": JSON.stringify({ id: "nope" }), "handler.js": "" } }), (e) => /at least one route or job/.test(e.message) && Array.isArray(e.errors));
  const dry = await mgr.deployFeature({ files: { ...PEEK, "feature.json": PEEK["feature.json"].replace('"peek"', '"dry"') } }, { dryRun: true });
  assert.equal(dry.applied, false);
  assert.equal((await mgr.listFeatures()).some((f) => f.id === "dry"), false);
});

test("call: the agent's argument shape, JSON bodies, bounded plain results; logs; remove", async () => {
  const r = await mgr.call({ feature: "peek", path: "/echo", method: "POST", body: { a: 1 } });
  assert.deepEqual(r.body, { got: { a: 1 }, type: "application/json" });
  assert.equal(r.ok, true);
  const created = await mgr.call("send-later", "/messages", { method: "POST", body: { conversation: "c", text: "t", sendAt: Date.now() + 60_000 } });
  assert.equal(created.status, 201);
  await mgr.deployFeature({ files: { "feature.json": JSON.stringify({ id: "lg", routes: [{ method: "GET", path: "/l", handler: "l" }] }), "handler.js": "export function l(q,r,c){ c.log('hello from log'); r.json({ok:1}); }" } });
  await mgr.call("lg", "/l");
  assert.ok((await mgr.logs({ feature: "lg", limit: 10 })).some((e) => /hello from log/.test(e.text)));
  assert.equal(await mgr.logs("ghost"), null);
  assert.equal((await mgr.removeFeature("lg")).ok, true);
  assert.equal((await mgr.call("lg", "/l")).status, 404);
});

test("notifications: what a feature's ctx.notify sent, from the real server; null when none runs", async () => {
  await mgr.deployFeature({ files: { "feature.json": JSON.stringify({ id: "pinger", routes: [{ method: "POST", path: "/p", handler: "p" }], permissions: { capabilities: ["notify"] } }), "handler.js": "export async function p(q,r,c){ await c.notify({ title: q.json().t, body: 'b' }); r.json({ok:1}); }" } });
  const first = await mgr.notifications({ since: "latest", wait: 0 });
  assert.deepEqual(first.notes, []);
  const waiting = mgr.notifications({ since: first.next, wait: 5000 });
  await new Promise((r) => setTimeout(r, 100));
  await mgr.call("pinger", "/p", { method: "POST", body: { t: "Ding" } });
  const got = await waiting;
  assert.equal(got.notes.length, 1);
  assert.deepEqual({ feature: got.notes[0].feature, title: got.notes[0].title, body: got.notes[0].body }, { feature: "pinger", title: "Ding", body: "b" });
  assert.ok(got.next > first.next);
  await mgr.removeFeature("pinger");
});

test("backups through the manager: a deploy over an earlier version makes one; list, make, restore", async () => {
  const files = (v) => ({ files: { "feature.json": JSON.stringify({ id: "bk", routes: [{ method: "GET", path: "/v", handler: "v" }] }), "handler.js": `export const v=(q,r)=>r.json({v:${v}})` } });
  await mgr.deployFeature(files(1));
  const second = await mgr.deployFeature(files(2));
  assert.match(second.backup, /-before-deploy$/);
  const list = await mgr.backups({ feature: "bk" });
  assert.deepEqual(list.backups.map((b) => b.name), [second.backup]);
  const made = await mgr.backups({ feature: "bk", action: "make" });
  assert.equal(made.backup.reason, "by-hand");
  const back = await mgr.backups({ feature: "bk", action: "restore", name: second.backup });
  assert.equal(back.ok, true);
  assert.equal((await mgr.call("bk", "/v")).body.v, 1);
  await assert.rejects(mgr.backups({ feature: "bk", action: "restore", name: "nope" }), /not a backup name/);
  await assert.rejects(mgr.backups({ feature: "bk", action: "wipe" }), /list, make or restore/);
  await mgr.removeFeature("bk");
});

test("stop shuts it down; a fresh start reconnects to deployed features", async () => {
  const pid = (await mgr.status()).pid;
  await mgr.stop();
  assert.equal((await mgr.status()).running, false);
  assert.throws(() => process.kill(pid, 0), "the child is gone");
  assert.equal(await mgr.notifications({ wait: 0 }), null, "no server: nothing to read, and none is started");
  assert.equal((await mgr.status()).running, false);
  await mgr.ensureRunning({ mode: "process" });
  assert.ok((await mgr.listFeatures()).find((f) => f.id === "send-later" && f.state === "running"));
  await mgr.stop();
});

test("settings: backendMode off refuses to start", async () => {
  await fs.writeFile(path.join(home, "settings.json"), JSON.stringify({ backendMode: "off" }));
  try { await assert.rejects(mgr.ensureRunning(), /turned off/); }
  finally { await fs.rm(path.join(home, "settings.json"), { force: true }); }
});

test("containerUser: host uid on rootful Linux, root-in-userns on rootless, the image user under Docker Desktop", () => {
  assert.deepEqual(mgr.containerUser({ platform: "linux", uid: 1001, gid: 1002 }), ["--user", "1001:1002"]);
  assert.deepEqual(mgr.containerUser({ platform: "linux", rootless: true, uid: 1001, gid: 1002 }), ["--user", "0:0"]);
  assert.deepEqual(mgr.containerUser({ platform: "darwin", uid: 501, gid: 20 }), []);
  assert.deepEqual(mgr.containerUser({ platform: "win32" }), []);
});

test("dockerAvailable: only a daemon that runs Linux containers counts", async () => {
  const fake = (err, out) => (_f, args, _o, cb) => { assert.deepEqual(args, ["info", "--format", "{{.OSType}}"]); setImmediate(() => cb(err, out)); return { on() {} }; };
  assert.equal(await mgr.dockerAvailable({ run: fake(null, "linux\n") }), true);
  assert.equal(await mgr.dockerAvailable({ run: fake(null, "windows\r\n") }), false, "Windows containers can't build the Linux image");
  assert.equal(await mgr.dockerAvailable({ run: fake(new Error("no daemon"), "") }), false);
});

test("call() refuses paths that would leave /f/<feature>/", async () => {
  for (const p of ["/../features/x", "../x", "/a/%2e%2e/x", "/a%2fb", "/a\\b"]) {
    await assert.rejects(mgr.call("hello", p), /Invalid feature path/, p);
  }
});

// Keys go only to a server that proves it is the one this manager started.
test("keys: the server proves it is Morse's before it gets the token or any key; an impostor on its port gets nothing", async () => {
  const http = await import("node:http");
  const { setSecrets, refreshKeys, proven } = mgr;
  const live = JSON.parse(await fs.readFile(path.join(home, "backend", "manager.json"), "utf8"));
  assert.match(live.instance || "", /^[0-9a-f]{32}$/, "each server started has its own id");
  assert.equal(await proven(live), true);
  assert.equal(await proven({ ...live, instance: "0".repeat(32) }), false, "another server's id doesn't pass");
  assert.equal(await proven({ ...live, token: "f".repeat(64) }), false, "nor does another token");

  // The proof route asks for no token, and answers only a well-formed challenge.
  assert.equal((await fetch(`${live.url}/proof?n=xyz`)).status, 400);
  assert.equal((await fetch(`${live.url}/features`)).status, 401, "everything else still needs the token");

  // An impostor answering on some port: it never sees the token or a key.
  const seen = [];
  const fake = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization || null }); res.setHeader("content-type", "application/json"); res.end(req.url.startsWith("/proof") ? JSON.stringify({ proof: "00" }) : "{}"); });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  try {
    const impostor = { ...live, url: `http://127.0.0.1:${fake.address().port}` };
    assert.equal(await proven(impostor), false);
    assert.ok(seen.every((r) => r.auth === null), "the proof is asked for without the token");
  } finally { fake.close(); }

  // Saving a key reaches the real, proven server.
  await setSecrets({ demo_saved: "saved-key-0123456789" });
  assert.deepEqual((await refreshKeys()).sent, true);
});

test("keys: taking a key away from a server that can't be told stops it, so it holds nothing", async () => {
  const running = await mgr.ensureRunning({ mode: "process" });
  const record = JSON.parse(await fs.readFile(path.join(home, "backend", "manager.json"), "utf8"));
  // The server this service started stops answering for itself (here: the proof can't match): the new set can't be sent.
  const r = await mgr.refreshKeys({ revoke: true, server: { ...record, instance: "1".repeat(32) } });
  assert.deepEqual(r, { sent: false, stopped: true });
  assert.equal((await mgr.status()).running, false, "the server is gone, and the keys in its memory with it");
  // Without revoke, the same failure is an error and nothing is stopped.
  const again = await mgr.ensureRunning({ mode: "process" });
  assert.notEqual(again.pid, running.pid);
  const rec2 = JSON.parse(await fs.readFile(path.join(home, "backend", "manager.json"), "utf8"));
  await assert.rejects(mgr.refreshKeys({ server: { ...rec2, instance: "1".repeat(32) } }), /didn't prove it is Morse's/);
  assert.equal((await mgr.status()).running, true);
});

test("keys: a record from before instance ids is never sent the token; a pid that isn't Morse's server is left alone", async () => {
  const { spawn } = await import("node:child_process");
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const http = await import("node:http");
  const seen = [];
  const fake = http.createServer((req, res) => { seen.push(req.headers.authorization || null); res.end("{}"); });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  try {
    const legacy = { mode: "process", url: `http://127.0.0.1:${fake.address().port}`, port: fake.address().port, token: "a".repeat(64), pid: other.pid };
    const r = await mgr.refreshKeys({ revoke: true, server: legacy });
    assert.deepEqual(r, { sent: false, stopped: false, unconfirmed: true });
    assert.equal(other.exitCode, null, "an unrelated process is not signalled");
    assert.ok(seen.every((a) => a === null), "the token never went to it");
  } finally { other.kill(); fake.close(); }
});

// A server left running by an older Morse is replaced, not reused: it would
// run old code without the newer checks.
test("a running server with older code is replaced, not reused", async () => {
  const a = await mgr.ensureRunning({ mode: "process" });
  const health = async (s) => (await fetch(`${s.url}/health`, { headers: { authorization: `Bearer ${s.token}` } })).json();
  assert.equal((await health(a)).build, mgr.sourceHash(), "the server says which code it runs");
  const same = await mgr.ensureRunning();
  assert.equal(same.pid, a.pid, "the same code: reused");
  const real = mgr.sourceHash();
  mgr.setSourceHashForTests("newer000code");
  try {
    const b = await mgr.ensureRunning();
    assert.notEqual(b.pid, a.pid, "older code: a new server");
    assert.equal((await health(b)).build, "newer000code");
  } finally {
    mgr.setSourceHashForTests(real);
    await mgr.stop();
  }
});

// The person's OK reaches the real server: a feature's commands go from the
// grants file to the backend child with the keys, and nothing beyond them deploys.
test("grants: what the person allowed reaches the real server, and nothing beyond it deploys", async () => {
  const { grants } = await import("../../src/keys/index.js");
  await mgr.ensureRunning({ mode: "process" });
  const feature = (commands) => ({ files: {
    "feature.json": JSON.stringify({ id: "tool-feat", routes: [{ method: "GET", path: "/" }], permissions: { capabilities: ["host_exec"], commands } }),
    "handler.js": "export default async function (q, r) { r.json({ ok: true }); }",
  } });
  await assert.rejects(mgr.deployFeature(feature(["ffmpeg"])), /hasn't allowed this feature to run ffmpeg/);
  await grants.add("tool-feat", { commands: ["ffmpeg"] });
  assert.equal((await mgr.refreshKeys()).sent, true);
  assert.equal((await mgr.deployFeature(feature(["ffmpeg"]))).ok, true);
  await assert.rejects(mgr.deployFeature(feature(["ffmpeg", "sh"])), /run sh/);
  await grants.dropFeature("tool-feat");
  await mgr.refreshKeys();
  await assert.rejects(mgr.deployFeature(feature(["ffmpeg"])), /hasn't allowed/);
});

// Upgrading: a feature already deployed and using its sites keeps them (once),
// instead of losing its network with nothing asking the person again.
test("features already deployed before sites were granted keep their sites, once", async () => {
  const { grants } = await import("../../src/keys/index.js");
  const { paths } = await import("../../src/shared/paths.js");
  await mgr.stop();
  const dir = path.join(paths.backendFeatures, "old-feat");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "feature.json"), JSON.stringify({ id: "old-feat", routes: [{ method: "GET", path: "/" }], permissions: { hosts: ["api.example.com"] } }));
  await fs.writeFile(path.join(dir, "handler.js"), "export default async function (q, r) { r.json({ ok: true }); }");
  await fs.rm(path.join(paths.backend, "hosts-granted-v1"), { force: true });
  await mgr.ensureRunning({ mode: "process" });
  assert.deepEqual((await grants.all())["old-feat"]?.hosts, ["api.example.com"], "kept the sites it already used");
  await fs.access(path.join(paths.backend, "hosts-granted-v1"));
  // Once: a feature that turns up later isn't given its sites this way.
  await grants.dropFeature("old-feat");
  await mgr.refreshKeys();
  assert.equal((await grants.all())["old-feat"], undefined, "not again");
});
