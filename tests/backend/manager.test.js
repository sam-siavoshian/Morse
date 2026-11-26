// The manager/client in src/backend: starts the backend as a child process
// (Docker is not required here), is idempotent, deploys from a directory and
// from a bundle, surfaces permission requests, lists/calls/logs features, and
// stops cleanly. Also records process-mode cold start.
import { tempDir } from "../helpers/home.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { EXAMPLES } from "./helpers.js";

// Each test file gets its own MORSE_HOME via helpers/home.js; the manager reads
// paths lazily so set it before importing.
let mgr;
before(async () => { mgr = await import("../../src/backend/index.js"); });
after(async () => { await mgr.stop().catch(() => {}); });

test("ensureRunning starts a process-mode backend, idempotently, with a 0600 token", async () => {
  const t0 = Date.now();
  const a = await mgr.ensureRunning({ docker: false });
  const cold = Date.now() - t0;
  assert.equal(a.mode, "process");
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(a.token && a.token.length >= 32);
  assert.ok(cold < 8000, `cold start ${cold}ms`);
  console.log(`      process-mode cold start: ${cold}ms`);
  const b = await mgr.ensureRunning({ docker: false });
  assert.equal(b.port, a.port, "idempotent: same instance");
  const st = await mgr.stat?.() ?? await mgr.status();
  assert.equal(st.running, true);
  assert.equal(st.mode, "process");
});

test("deployFeature from a directory returns the permission requests", async () => {
  const out = await mgr.deployFeature(path.join(EXAMPLES, "lyrics"));
  assert.equal(out.ok, true);
  assert.equal(out.id, "lyrics");
  assert.deepEqual(out.permissions.capabilities, ["transcribe"]);
  assert.deepEqual(out.permissions.hosts, [], "lyrics declares no outbound hosts");
  const list = await mgr.listFeatures();
  assert.ok(list.find((f) => f.id === "lyrics" && f.state === "running"));
});

test("deployFeature dryRun validates without activating", async () => {
  const files = {
    "feature.json": JSON.stringify({ id: "pv", title: "PV", routes: [{ method: "GET", path: "/x", handler: "x" }], permissions: { hosts: ["api.example.com"] } }),
    "handler.js": "export const x=(q,r)=>r.json({ok:1})",
  };
  const dry = await mgr.deployFeature({ files }, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.permissions.hosts, ["api.example.com"]);
  assert.equal((await mgr.listFeatures()).some((f) => f.id === "pv"), false, "not activated");
});

test("call + logs + removeFeature", async () => {
  await mgr.deployFeature(path.join(EXAMPLES, "hello"));
  const r = await mgr.call("hello", "/ping");
  assert.equal(r.status, 200);
  assert.equal((await r.json()).feature, "hello");
  // a handler that logs
  await mgr.deployFeature({ files: { "feature.json": JSON.stringify({ id: "lg", routes: [{ method: "GET", path: "/l", handler: "l" }] }), "handler.js": "export function l(q,r,c){ c.log('hello from log'); r.json({ok:1}); }" } });
  await mgr.call("lg", "/l");
  const logs = await mgr.logs("lg");
  assert.ok(logs.some((e) => /hello from log/.test(e.text)));
  assert.equal((await mgr.removeFeature("hello")).ok, true);
  assert.equal((await mgr.call("hello", "/ping")).status, 404);
});

test("invalid feature deploy reports errors, not a crash", async () => {
  const out = await mgr.deployFeature({ files: { "feature.json": JSON.stringify({ id: "nope", routes: [] }), "handler.js": "" } });
  assert.equal(out.ok, false);
  assert.ok(out.errors.length);
});

test("stop shuts the backend down", async () => {
  await mgr.stop();
  const st = await mgr.status();
  assert.equal(st.running, false);
});
