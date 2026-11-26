import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { Writable, Readable } from "node:stream";
import {
  handleRpc, createMorseServer, SUPPORTED_PROTOCOLS, LATEST_PROTOCOL,
} from "../../src/agent/mcp-server.js";
import {
  createToolHandlers, startBridgeServer, bridgeCall, dispatch, toMcpResult, ToolError,
} from "../../src/agent/bridge.js";
import { TOOL_NAMES } from "../../src/agent/tools.js";

// ---- JSON-RPC protocol ----

test("initialize negotiates a supported protocol version, else latest", async () => {
  const call = async () => null;
  const good = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: SUPPORTED_PROTOCOLS[1] } }, { call });
  assert.equal(good.result.protocolVersion, SUPPORTED_PROTOCOLS[1]);
  assert.equal(good.result.serverInfo.name, "morse");

  const odd = await handleRpc({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, { call });
  assert.equal(odd.result.protocolVersion, LATEST_PROTOCOL);
});

test("tools/list returns exactly the Morse tools with schemas", async () => {
  const res = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { call: async () => null });
  const names = res.result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), [...TOOL_NAMES].sort());
  for (const t of res.result.tools) {
    assert.ok(t.description && t.description.length > 10, `${t.name} needs a description`);
    assert.equal(t.inputSchema.type, "object");
  }
});

test("notifications get no response; unknown method is an error", async () => {
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { call: async () => null }), null);
  const err = await handleRpc({ jsonrpc: "2.0", id: 5, method: "no/such" }, { call: async () => null });
  assert.equal(err.error.code, -32601);
});

test("tools/call forwards to call() and bounds the result; tool error is a soft result", async () => {
  const call = async (name, args) => (name === "report" ? { ok: true, echo: args } : { big: "x".repeat(50000) });
  const ok = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report", arguments: { message: "hi" } } }, { call });
  assert.match(ok.result.content[0].text, /"ok": true/);

  const bounded = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "web_inspect", arguments: {} } }, { call });
  assert.match(bounded.result.content[0].text, /truncated/);

  const unknown = await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope" } }, { call });
  assert.equal(unknown.error.code, -32602);

  const failing = async () => { throw new ToolError("the web adapter is not attached"); };
  const soft = await handleRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "web_eval", arguments: { expression: "1" } } }, { call: failing });
  assert.equal(soft.result.isError, true);
  assert.match(soft.result.content[0].text, /not attached/);
});

test("createMorseServer runs the stdio loop against an injected call", async () => {
  const lines = [];
  const output = new Writable({ write(chunk, _enc, cb) { lines.push(...String(chunk).split("\n").filter(Boolean)); cb(); } });
  const input = new Readable({ read() {} });
  const srv = createMorseServer({ call: async (name) => ({ tool: name }), input, output });
  input.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  input.push(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "target_info" } }) + "\n");
  await new Promise((r) => setTimeout(r, 50));
  input.push(null);
  await srv.ended;
  const parsed = lines.map((l) => JSON.parse(l));
  assert.equal(parsed[0].result.serverInfo.name, "morse");
  assert.match(parsed[1].result.content[0].text, /"tool": "target_info"/);
});

// ---- Handler table (service side) ----

function fakeDeps(overrides = {}) {
  const emitted = [];
  const deps = {
    target: { name: "Spotify", kind: "electron" },
    dossier: { summary: "an electron app", js: { modules: ["a"] } },
    sessions: {
      web: { inspect: async (q) => ({ inspected: q }), eval: async (e) => ({ value: e }) },
      native: { inspect: async () => ({ n: 1 }), hook: async (s) => ({ handle: "h1", spec: s }) },
      ui: { tree: async () => ({ root: {} }), act: async () => ({ ok: true }), screenshot: async () => ({ mime: "image/png", base64: "QUJD" }) },
    },
    mods: {
      preview: async (parts) => ({ handle: "p1", parts }),
      revert: async () => ({ reverted: true }),
      save: async (m) => ({ id: "mod_1", title: m.title }),
      list: async () => [],
    },
    backend: {
      deployFeature: async (dir) => ({ id: "f1", url: "http://127.0.0.1:9/f/f1", dir }),
      call: async (a) => ({ status: 200, body: a }),
      logs: async () => ["line1"],
    },
    workspace: path.join(os.tmpdir(), "morse-ws-test"),
    emit: (e) => emitted.push(e),
    ...overrides,
  };
  return { deps, emitted };
}

test("handlers route each tool to the right capability", async () => {
  const { deps } = fakeDeps();
  const h = createToolHandlers(deps);
  assert.deepEqual(await h.target_info(), { name: "Spotify", kind: "electron" });
  assert.deepEqual((await h.dossier({ section: "js" })), { js: { modules: ["a"] } });
  assert.deepEqual(await h.web_eval({ expression: "2+2" }), { value: "2+2" });
  assert.equal((await h.native_hook({ target: { kind: "export" }, action: { kind: "observe" } })).handle, "h1");
  assert.equal((await h.backend_call({ feature: "f1", path: "/x" })).status, 200);
  const shot = await h.screenshot({});
  assert.ok(shot.__image && shot.__image.data === "QUJD");
});

test("missing adapter is a clean ToolError, not a crash", async () => {
  const { deps } = fakeDeps({ sessions: {} });
  const h = createToolHandlers(deps);
  await assert.rejects(() => h.web_inspect({ selector: "x" }), /web adapter is not available/i);
});

test("report emits progress; ask_user awaits the service's answer", async () => {
  const { deps, emitted } = fakeDeps({ ask: async ({ question }) => `answer to: ${question}` });
  const h = createToolHandlers(deps);
  await h.report({ message: "found it" });
  assert.deepEqual(emitted.at(-1), { type: "progress", text: "found it" });
  assert.deepEqual(await h.ask_user({ question: "left or right?" }), { answer: "answer to: left or right?" });
});

test("backend_deploy_feature refuses a path outside the workspace", async () => {
  const { deps } = fakeDeps();
  const h = createToolHandlers(deps);
  const ok = await h.backend_deploy_feature({ dir: "feature-a" });
  assert.equal(ok.id, "f1");
  await assert.rejects(() => h.backend_deploy_feature({ dir: "../../etc" }), /inside your workspace/i);
});

test("dispatch never throws; reports unknown tools and errors", async () => {
  const h = { boom: async () => { throw new Error("kaboom"); } };
  assert.deepEqual(await dispatch(h, "nope", {}), { ok: false, error: "Unknown tool: nope" });
  assert.deepEqual(await dispatch(h, "boom", {}), { ok: false, error: "kaboom" });
});

// ---- Bridge over a real socket ----

test("bridge forwards calls over the socket; a bad token is rejected", async (t) => {
  const { deps } = fakeDeps();
  const handlers = createToolHandlers(deps);
  const token = "secret-token";
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\morse-test-${Date.now()}` : path.join(os.tmpdir(), `morse-test-${Date.now()}.sock`);
  const bridge = await startBridgeServer({ handlers, token, socketPath });
  t.after(() => bridge.close());

  const r = await bridgeCall({ socketPath, token }, "target_info", {});
  assert.deepEqual(r, { name: "Spotify", kind: "electron" });

  await assert.rejects(() => bridgeCall({ socketPath, token: "wrong" }, "target_info", {}), /closed|aborted|reply/);
});

test("toMcpResult returns image content for screenshots", () => {
  const img = toMcpResult({ __image: { data: "QUJD", mimeType: "image/png" } });
  assert.equal(img.content[0].type, "image");
  assert.equal(img.content[0].data, "QUJD");
});
