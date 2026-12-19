// ReaClient against a fake MCP server subprocess.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

import { ReaClient, parseToolResult } from "../../src/rea/client.js";

const SERVER = fileURLToPath(new URL("./fake-mcp-server.mjs", import.meta.url));
const mk = (...extra) => new ReaClient({ command: process.execPath, args: [SERVER, ...extra] });

async function withClient(extra, fn) {
  const c = mk(...extra);
  await c.start();
  try { return await fn(c); } finally { await c.stop(); }
}

// Each test starts its own fake REA process: they run at the same time.
describe("ReaClient", { concurrency: true }, () => {
  test("start does the initialize handshake", () => withClient([], async c => {
    assert.deepEqual(c.serverInfo, { name: "fake-rea", version: "9.9.9" });
  }));

  test("listTools fetches once and caches", () => withClient([], async c => {
    const tools = await c.listTools();
    assert.deepEqual(tools.map(t => t.name), ["echo", "boom", "rea_error", "pid"]);
    assert.equal(await c.listTools(), tools);
  }));

  test("call returns the parsed JSON text result", () => withClient([], async c => {
    const r = await c.call("echo", { a: 1 });
    assert.deepEqual(r.echoed, { a: 1 });
  }));

  test("tool errors throw with REA's message, not its raw JSON", () => withClient([], async c => {
    await assert.rejects(() => c.call("boom", {}), /^Error: fake tool failure$/);
    await assert.rejects(() => c.call("rea_error", {}), e => e.toolError && e.message === 'Unrecognized key: "detail" (invalid_request)');
  }));

  // Every call takes 200 ms (it took 400): four times the 50 ms timeout.
  test("a timeout rejects the call but keeps the same child for the next one", () => withClient(["--slow=200"], async c => {
    const { pid } = await c.call("pid", {});
    await assert.rejects(() => c.call("echo", {}, { timeoutMs: 50 }), /timed out after 50ms/);
    assert.equal((await c.call("pid", {})).pid, pid, "no restart after a timeout");
  }));

  test("an AbortSignal cancels an in-flight call", () => withClient(["--slow=1000"], async c => {
    const ac = new AbortController();
    const p = c.call("echo", {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(() => p, e => e.cancelled === true);
    await assert.rejects(() => c.call("echo", {}, { signal: ac.signal }), e => e.cancelled, "an already-aborted signal is refused up front");
  }));

  test("server-to-client requests are answered and never taken for responses", () => withClient(["--server-requests"], async c => {
    // The fake sends roots/list with the same id as our call, then ping id 1.
    const r = await c.call("echo", { x: 1 });
    assert.deepEqual(r.echoed, { x: 1 }, "our call got its own response");
    const second = await c.call("echo", {});
    const answers = second.answers;
    assert.ok(answers.some(a => a.id === 1 && a.result && !a.error), "ping answered with a result");
    assert.ok(answers.some(a => a.error?.code === -32601), "roots/list refused as unsupported");
  }));

  test("a crash during a call restarts the server and retries that call once", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "morse-rea-"));
    try {
      await withClient([`--crash-once=echo:${path.join(dir, "crashed")}`], async c => {
        const before = (await c.call("pid", {})).pid;
        const r = await c.call("echo", { y: 2 });
        assert.deepEqual(r.echoed, { y: 2 }, "the crashed call was retried and answered");
        assert.notEqual((await c.call("pid", {})).pid, before, "a new child");
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a server that crashes every time is given up on, not restarted forever", () => withClient(["--crash-on=boom"], async c => {
    let last;
    for (let i = 0; i < 6; i++) last = await c.call("boom", {}).catch(e => e);
    assert.match(last.message, /keeps crashing/);
  }));

  test("a server that dies at startup fails start() with its stderr, without crashing Node", async () => {
    const c = mk("--die-at-start");
    await assert.rejects(() => c.start(), /couldn't start REA.*cannot load engine/);
    await assert.rejects(() => c.request("tools/list", {}), /not running/);
    await c.stop();
  });

  test("a missing command fails start() cleanly", async () => {
    const c = new ReaClient({ command: "/nonexistent/rea-binary" });
    await assert.rejects(() => c.start(), /couldn't start REA/);
  });

  test("stop then start: the old child's late exit doesn't break the new one", async () => {
    const c = mk();
    await c.start();
    await c.stop();
    await c.start();
    try {
      await new Promise(r => setTimeout(r, 100)); // let the first child's exit arrive
      assert.deepEqual((await c.call("echo", { z: 3 })).echoed, { z: 3 });
    } finally { await c.stop(); }
  });

  test("stop fails calls in flight and refuses new ones", async () => {
    const c = mk("--slow=1000");
    await c.start();
    const p = c.call("echo", {});
    await new Promise(r => setTimeout(r, 30));
    await c.stop();
    await assert.rejects(() => p, /stopped/);
    await assert.rejects(() => c.call("echo", {}), /closed/);
  });

  test("parseToolResult prefers structuredContent, then JSON text, then text", () => {
    assert.deepEqual(parseToolResult({ structuredContent: { a: 1 }, content: [{ type: "text", text: "{}" }] }), { a: 1 });
    assert.deepEqual(parseToolResult({ content: [{ type: "text", text: "{\"b\":2}" }] }), { b: 2 });
    assert.equal(parseToolResult({ content: [{ type: "text", text: "plain" }] }), "plain");
  });
});
