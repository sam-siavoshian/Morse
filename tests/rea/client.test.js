// ReaClient against the fake MCP server: handshake, tools/list, tools/call,
// tool errors, timeout+cancellation, and one restart on crash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { ReaClient } from "../../src/rea/client.js";

const SERVER = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));
const mk = (extra = []) => new ReaClient({ command: process.execPath, args: [SERVER, ...extra] });

test("start performs the initialize handshake and exposes serverInfo", async () => {
  const c = mk();
  await c.start();
  assert.equal(c.serverInfo.name, "fake-rea");
  assert.equal(c.serverInfo.version, "9.9.9");
  await c.stop();
});

test("listTools returns the catalog and caches it", async () => {
  const c = mk();
  await c.start();
  const tools = await c.listTools();
  assert.ok(tools.find(t => t.name === "inspect_binary_hardening"));
  assert.equal(await c.listTools(), tools); // cached instance
  await c.stop();
});

test("call parses the JSON text result", async () => {
  const c = mk();
  await c.start();
  const r = await c.call("echo", { a: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.echoed, { a: 1 });
  await c.stop();
});

test("a tool error throws with the message", async () => {
  const c = mk();
  await c.start();
  await assert.rejects(() => c.call("boom", {}), /fake tool failure/);
  await c.stop();
});

test("a slow call times out and is cancellable", async () => {
  const c = mk(["--slow=1000"]);
  await c.start();
  await assert.rejects(() => c.call("echo", {}, { timeoutMs: 100 }), /timed out/);
  await c.stop();
});

test("AbortSignal cancels an in-flight call", async () => {
  const c = mk(["--slow=1000"]);
  await c.start();
  const ac = new AbortController();
  const p = c.call("echo", {}, { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(() => p, /cancelled/);
  await c.stop();
});

test("one restart on crash, then the retried call succeeds", async () => {
  // Crash only the first time 'echo' is hit? The fake crashes every time for the
  // named tool, so crash a tool we call once then verify a different call works
  // after the auto-restart.
  const c = mk(["--crash-on=boom"]);
  await c.start();
  await assert.rejects(() => c.call("boom", {})); // process exits; pending rejects
  // After the crash the client auto-restarts on the next call.
  const r = await c.call("echo", { x: 2 });
  assert.equal(r.echoed.x, 2);
  await c.stop();
});
