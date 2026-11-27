// The shell's service is always this app's version (app/daemon.js): an update
// can't leave an old service running against a new app. Unit tests over a fake
// service, then the real service over its socket.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureService, stopService } from "../../app/daemon.js";
import { VERSION } from "../../src/service/version.js";
import { RPC, RpcError } from "../../src/service/errors.js";
import { startTestService, waitUntil } from "../service/helper.js";
import { createClient, ping as realPing } from "../../src/service/client.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// A service as the shell sees it: up or not, its version, whether it is working.
function fakeService({ version = "2.0.0", working = 0, knowsShutdown = true, stopsAfter = 2, ignoresStop = false } = {}) {
  const svc = { up: true, version, working, pid: 4242, calls: [], kills: [], spawned: 0, pings: 0, stopIn: null };
  svc.ping = async () => {
    svc.pings++;
    if (svc.stopIn != null && --svc.stopIn <= 0) { svc.up = false; svc.stopIn = null; }
    return svc.up ? { up: true, status: { version: svc.version, pid: svc.pid, sessions: svc.working, working: svc.working } } : { up: false, status: null };
  };
  svc.request = async (method, params) => {
    svc.calls.push([method, params]);
    if (!knowsShutdown) throw new RpcError("Unknown method: shutdown", RPC.methodNotFound);
    if (params.ifIdle && svc.working > 0) throw new RpcError("Morse is working on a request", RPC.busy);
    if (!ignoresStop) svc.stopIn = stopsAfter;
    return { ok: true };
  };
  svc.kill = (pid, sig) => { svc.kills.push([pid, sig]); if (sig === "SIGKILL" || !ignoresStop) svc.stopIn = 1; };
  svc.spawn = () => { svc.spawned++; svc.up = true; svc.version = "2.0.1"; svc.working = 0; };
  svc.sleep = async () => {};
  return svc;
}
const deps = (s) => ({ ping: s.ping, request: s.request, kill: s.kill, spawn: s.spawn, sleep: s.sleep });

test("app/package.json and the service say the same version", () => {
  const app = JSON.parse(readFileSync(path.join(ROOT, "app", "package.json"), "utf8"));
  assert.equal(app.version, VERSION, "bump both together (docs/dev/releasing.md)");
});

test("a service of this version is used as it is", async () => {
  const s = fakeService({ version: "2.0.1" });
  const r = await ensureService({ expected: "2.0.1", ...deps(s) });
  assert.equal(r.replaced, false);
  assert.deepEqual(s.calls, []);
  assert.equal(s.spawned, 0);
});

test("none running: one is started", async () => {
  const s = fakeService();
  s.up = false;
  const r = await ensureService({ expected: "2.0.1", ...deps(s) });
  assert.equal(s.spawned, 1);
  assert.equal(r.status.version, "2.0.1");
});

test("the old service after an update is stopped (for an update) and the new one started", async () => {
  const s = fakeService({ version: "2.0.0" });
  const r = await ensureService({ expected: "2.0.1", ...deps(s) });
  assert.equal(r.replaced, true);
  assert.deepEqual(s.calls, [["shutdown", { ifIdle: true, reason: "update" }]]);
  assert.equal(s.spawned, 1);
  assert.equal(r.status.version, "2.0.1");
  assert.deepEqual(s.kills, [], "it stopped by itself: no signal");
});

test("an old service that is working finishes first; after the wait it is replaced anyway", async () => {
  const s = fakeService({ version: "2.0.0", working: 1 });
  let slept = 0;
  s.sleep = async () => { if (++slept === 3) s.working = 0; };
  const r = await ensureService({ expected: "2.0.1", ...deps(s), busyPollMs: 1000 });
  assert.equal(r.replaced, true);
  assert.ok(s.calls.length >= 3 && s.calls.every(([, p]) => p.ifIdle === true), "every ask was 'when idle'");

  const stuck = fakeService({ version: "2.0.0", working: 1 }); // a session left by a shell that crashed
  const r2 = await ensureService({ expected: "2.0.1", ...deps(stuck), busyWaitMs: 4000, busyPollMs: 1000 });
  assert.equal(r2.replaced, true);
  assert.equal(stuck.calls.at(-1)[1].ifIdle, false);
});

test("a service too old to know shutdown is signalled; one that won't stop is ended", async () => {
  const old = fakeService({ version: "1.9.0", knowsShutdown: false });
  assert.equal(await stopService({ status: { pid: 4242, sessions: 0 }, ...deps(old) }), "stopped");
  assert.deepEqual(old.kills, [[4242, "SIGTERM"]]);
  const oldBusy = fakeService({ version: "1.9.0", knowsShutdown: false });
  assert.equal(await stopService({ status: { pid: 4242, sessions: 2 }, ...deps(oldBusy) }), "busy", "it has sessions open: not now");
  assert.deepEqual(oldBusy.kills, []);

  const wedged = fakeService({ ignoresStop: true });
  const logs = [];
  assert.equal(await stopService({ status: { pid: 4242 }, ...deps(wedged), waitMs: 1000, log: (...a) => logs.push(a.join(" ")) }), "stopped");
  assert.deepEqual(wedged.kills, [[4242, "SIGKILL"]]);
  assert.ok(logs.some((l) => /didn't stop/.test(l)));
});

test("the real service: status says if it is working, shutdown refuses while it is, then stops with the Morse Backend", async (t) => {
  const ctx = await startTestService();
  t.after(ctx.stop);
  const s0 = await ctx.client.call("status");
  assert.equal(s0.version, VERSION);
  assert.equal(s0.working, 0);

  // A change on the app, with a server part, that isn't kept yet: working.
  const { sessionId } = await ctx.client.call("session.open", {});
  await ctx.client.call("session.request", { sessionId, text: "export to csv with a backend" });
  await waitUntil(async () => (await ctx.client.call("session.list"))[0]?.hasPreview, 8000, "the change to be on the app");
  assert.equal((await ctx.client.call("status")).working, 1);
  await assert.rejects(ctx.client.call("shutdown", { ifIdle: true, reason: "update" }), (e) => e.code === RPC.busy);
  assert.equal((await realPing({ socketPath: ctx.sock })).up, true, "still running");
  assert.equal((await ctx.composition.backend.status()).running, true);

  await ctx.client.call("session.undo", { sessionId });
  await ctx.client.call("session.close", { sessionId });
  assert.equal((await ctx.client.call("status")).working, 0);
  const one = createClient({ socketPath: ctx.sock });
  assert.deepEqual(await one.call("shutdown", { ifIdle: true, reason: "update" }), { ok: true, version: VERSION });
  one.close();
  await waitUntil(async () => !(await realPing({ socketPath: ctx.sock, timeout: 300 })).up, 8000, "the service to stop");
  assert.equal((await ctx.composition.backend.status()).running, false, "an update stops the Morse Backend too: its server is this version's");
});
