import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPeer } from "../../src/service/jsonrpc.js";
import { listen, probe, connect } from "../../src/service/transport.js";
import { createSettings } from "../../src/service/settings.js";
import { doctor } from "../../src/service/doctor.js";
import { installLoginItem } from "../../src/service/cli.js";

test("jsonrpc: request/response round-trip across a pipe", async () => {
  // Two peers that feed each other.
  let a, b;
  a = createPeer({ send: (line) => b.feed(Buffer.from(line)), methods: {} });
  b = createPeer({ send: (line) => a.feed(Buffer.from(line)), methods: { add: ({ x, y }) => x + y, boom: () => { throw new Error("nope"); } } });
  assert.equal(await a.request("add", { x: 2, y: 3 }), 5);
  await assert.rejects(() => a.request("boom"), /nope/);
  await assert.rejects(() => a.request("missing"), /Unknown method/);
});

test("jsonrpc: notifications and partial frames", async () => {
  const got = [];
  const server = createPeer({ methods: {}, onNotify: (m, p) => got.push([m, p]) });
  const client = createPeer({ send: (line) => {
    // split each line into two chunks to prove reassembly
    const mid = Math.floor(line.length / 2);
    server.feed(Buffer.from(line.slice(0, mid))); server.feed(Buffer.from(line.slice(mid)));
  } });
  client.notify("hello", { a: 1 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [["hello", { a: 1 }]]);
});

test("jsonrpc: junk lines are tolerated", () => {
  const peer = createPeer({ methods: {} });
  assert.doesNotThrow(() => peer.feed(Buffer.from("not json\n{bad}\n")));
});

test("transport: single instance + stale socket recovery", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-tp-"));
  const sock = path.join(dir, "t.sock");
  const server = await listen(sock, (s) => s.end(), {});
  assert.equal(await probe(sock), true);
  // A second listen while the first is alive fails.
  await assert.rejects(() => listen(sock, () => {}, {}), (e) => e.code === "ALREADY_RUNNING");
  await new Promise((r) => server.close(r));
  // Socket file lingers but nobody answers -> stale -> recovered.
  await fs.writeFile(sock, ""); // leave a stale file
  const server2 = await listen(sock, (s) => s.end(), {});
  assert.equal(await probe(sock), true);
  await new Promise((r) => server2.close(r));
  await fs.rm(dir, { recursive: true, force: true });
});

test("settings: defaults, platform hotkey, persist + reload", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-set-"));
  const file = path.join(dir, "settings.json");
  const s = createSettings({ file });
  const r = await s.resolved();
  assert.ok(r.effectiveHotkey); // non-empty platform default
  assert.equal(r.agent, "auto");
  await s.set({ agent: "claude-code", hotkey: "Ctrl+Alt+KeyM", notAKey: 1 });
  const s2 = createSettings({ file });
  const r2 = await s2.resolved();
  assert.equal(r2.agent, "claude-code");
  assert.equal(r2.effectiveHotkey, "Ctrl+Alt+KeyM");
  assert.ok(!("notAKey" in r2));
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o077, 0); // 0600
  await fs.rm(dir, { recursive: true, force: true });
});

test("settings: corrupt file falls back to defaults", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-set2-"));
  const file = path.join(dir, "settings.json");
  await fs.writeFile(file, "{ not json");
  const s = createSettings({ file });
  assert.equal((await s.load()).agent, "auto");
  await fs.rm(dir, { recursive: true, force: true });
});

test("doctor: returns structured rows and reports the hotkey", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-doc-"));
  const settings = createSettings({ file: path.join(dir, "s.json") });
  const r = await doctor({ settings, home: dir, env: {} });
  assert.ok(Array.isArray(r.rows));
  assert.ok(r.rows.find((x) => x.label === "node"));
  assert.ok(r.rows.find((x) => x.label === "hotkey"));
  assert.equal(typeof r.ok, "boolean");
  await fs.rm(dir, { recursive: true, force: true });
});

test("cli: install-login-item writes and removes a per-platform entry", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-login-"));
  for (const platform of ["darwin", "win32", "linux"]) {
    const r = await installLoginItem({ platform, home: dir, exec: "/usr/bin/node" });
    assert.ok(r.ok);
    assert.ok(await fs.stat(r.file).then(() => true).catch(() => false), `${platform} wrote ${r.file}`);
    const rm = await installLoginItem({ platform, home: dir, remove: true });
    assert.ok(rm.ok);
  }
  await fs.rm(dir, { recursive: true, force: true });
});
