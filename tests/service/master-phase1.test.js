import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { TOOL_DEFS } from "../../src/agent/tools.js";
import { autoAttachFilter } from "../../src/adapters/web/index.js";
import { createBackendBridge } from "../../src/adapters/web/backend-bridge.js";
import { attach as attachAudio } from "../../src/adapters/audio/index.js";
import { startHostBroker } from "../../src/backend/host-broker.js";
import { createServer } from "../../backend/src/server.js";

test("Phase 1: tools.js exposes bidi, targetTypes, network, multi-app targets, scope, and routes", () => {
  const preview = TOOL_DEFS.find((t) => t.name === "mod_preview");
  assert.ok(preview);
  assert.ok(preview.inputSchema.properties.scope);
  assert.ok(preview.inputSchema.properties.targets);
  assert.ok(preview.inputSchema.properties.routes);
  const partProps = preview.inputSchema.properties.parts.items.properties;
  assert.ok(partProps.via.enum.includes("bidi"));
  assert.ok(partProps.network);
  assert.ok(partProps.target);
  assert.ok(partProps.where.anyOf[0].properties.targetTypes);
});

test("Phase 1: autoAttachFilter includes workers and OOPIFs when requested", () => {
  const base = autoAttachFilter(false);
  assert.ok(!base.some((f) => f.type === "service_worker"));
  const full = autoAttachFilter(true);
  for (const t of ["service_worker", "worker", "shared_worker", "iframe", "background_page"]) {
    assert.ok(full.some((f) => f.type === t), `missing ${t}`);
  }
});

test("Phase 1: audio session.update sends live JSON-lines patches without restarting the tap", async () => {
  const writes = [];
  const fakeChild = {
    stdin: { write: (s) => writes.push(s), end: () => {} },
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    kill: () => {},
  };
  const sess = await attachAudio(
    { id: "spotify", name: "Spotify", pid: 1234, platform: "darwin" },
    { platform: "darwin", tapBin: "/fake/morse-audio-tap", spawn: () => fakeChild },
  );
  const applied = await sess.apply({ kind: "audio", where: "outside", filter: { gain: 0.8 } });
  const upd = await sess.update(applied.handle, { gain: 0.35, pitch: -2 });
  assert.equal(upd.ok, true);
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0]), { gain: 0.35, pitch: -2 });
  await sess.detach();
});

test("Phase 1: backend-bridge streams WebSocket messages from /f/<id>/_morse/ws without exposing token", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p1-ws-"));
  const token = "secret-ws-tok";
  const srv = await createServer({
    host: "127.0.0.1", port: 0, token, instance: "p1-inst",
    featuresDir: path.join(dir, "features"), dataDir: path.join(dir, "data"), log: () => {},
  });
  try {
    const addr = await srv.listen();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    await fetch(`${baseUrl}/features/ws-bridge-test`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files: {
          "feature.json": JSON.stringify({ id: "ws-bridge-test", routes: [{ method: "GET", path: "/hi" }], permissions: { capabilities: ["realtime"] } }),
          "handler.js": `export default async function (req, res, ctx) { await ctx.push("live", { n: 7 }); return res.json({ ok: true }); }`,
        },
      }),
    });

    const evals = [];
    let bindingCb = null;
    const fakeCdp = {
      on(ev, fn) { if (ev === "Runtime.bindingCalled") bindingCb = fn; return () => {}; },
      async send(method, params) {
        if (method === "Runtime.evaluate") evals.push(params.expression);
        return {};
      },
    };
    const bridge = createBackendBridge(fakeCdp, { endpoint: { url: baseUrl, token }, features: ["ws-bridge-test"] });
    await bridge.install();
    await bindingCb({
      name: "__morseBackendBinding",
      payload: JSON.stringify({ rid: 1, wsOp: "open", sid: "ws-1", featureId: "ws-bridge-test", path: "/_morse/ws" }),
    });
    for (let i = 0; i < 40 && !evals.some((e) => e.includes('"open"')); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(evals.some((e) => e.includes('"open"')));
    await bindingCb({
      name: "__morseBackendBinding",
      payload: JSON.stringify({ rid: 2, wsOp: "send", sid: "ws-1", data: JSON.stringify({ type: "ping" }) }),
    });
    for (let i = 0; i < 40 && !evals.some((e) => e.includes("pong")); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(evals.some((e) => e.includes("pong")));
    assert.ok(!evals.some((e) => e.includes(token)), "bearer token must never reach page");
    await bridge.dispose();
  } finally {
    await srv.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Phase 1: Host Broker executes manifest-allowed exec & fs_local and blocks unauthorized calls", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-p1-broker-"));
  const broker = await startHostBroker();
  try {
    // Unauthorized token rejected
    const unauth = await fetch(`${broker.url}/op`, { method: "POST", body: JSON.stringify({ op: "exec" }) });
    assert.equal(unauth.status, 401);

    // Allowed exec succeeds
    const rExec = await fetch(`${broker.url}/op`, {
      method: "POST",
      headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        op: "exec",
        args: { command: process.execPath, args: ["-e", "console.log('broker-ok')"] },
        permissions: { commands: [path.basename(process.execPath)] },
      }),
    });
    const jExec = await rExec.json();
    assert.equal(jExec.ok, true);
    assert.equal(jExec.result.stdout.trim(), "broker-ok");

    // Allowed fs.write + fs.read succeeds; outside path blocked
    const p = path.join(dir, "hello.txt");
    const rW = await fetch(`${broker.url}/op`, {
      method: "POST",
      headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "fs.write", args: { path: p, data: "via-broker" }, permissions: { paths: [dir] } }),
    });
    assert.equal((await rW.json()).ok, true);
    const rEsc = await fetch(`${broker.url}/op`, {
      method: "POST",
      headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "fs.read", args: { path: "/etc/hosts" }, permissions: { paths: [dir] } }),
    });
    assert.equal(rEsc.status, 403);
  } finally {
    await broker.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
