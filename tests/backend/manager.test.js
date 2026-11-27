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

test("stop shuts it down; a fresh start reconnects to deployed features", async () => {
  const pid = (await mgr.status()).pid;
  await mgr.stop();
  assert.equal((await mgr.status()).running, false);
  assert.throws(() => process.kill(pid, 0), "the child is gone");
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
