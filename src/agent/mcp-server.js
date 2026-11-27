// The `morse` MCP server: a child of the agent CLI that speaks MCP over stdio
// (newline-delimited JSON-RPC 2.0) and offers exactly the tools in tools.js.
// It holds nothing itself: each tools/call goes over the bridge socket to the
// Morse service (bridge.js).
//
// Calls run concurrently (the agent may issue several at once, and ask_user can
// wait minutes for a person). notifications/cancelled aborts the named call.
// When stdin closes (the agent exited) the process exits.
//
// Run directly, it reads MORSE_BRIDGE_SOCKET and MORSE_BRIDGE_TOKEN. Tests drive
// createMorseServer with an injected `call(tool, args, signal)`.

import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { TOOL_DEFS, toolDef, resultText } from "./tools.js";
import { toMcpResult, bridgeCall, ToolError } from "./bridge.js";

export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0];
export const SERVER_INFO = { name: "morse", version: "2.0.0" };

const TOOL_LIST = TOOL_DEFS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

// One decoded message → the response to send, or null (notifications, junk).
export async function handleRpc(msg, { call, signal } = {}) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return null;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // a notification: never answered
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return ok({
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOL_LIST });
    case "tools/call": {
      const name = params?.name;
      if (!toolDef(name)) return err(-32602, `Unknown tool: ${name}`);
      try {
        return ok(toMcpResult(await call(name, params?.arguments || {}, signal), name));
      } catch (e) {
        // A failed tool is a result the model reads and recovers from.
        const text = resultText(name, e instanceof ToolError ? e.message : `Tool error: ${e?.message || e}`, { error: true });
        return ok({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return err(-32601, `Method not found: ${method}`);
  }
}

export function createMorseServer({ call, input = process.stdin, output = process.stdout } = {}) {
  const inflight = new Map(); // request id → AbortController
  const send = (obj) => { if (obj && output.writable !== false) output.write(JSON.stringify(obj) + "\n"); };

  const onMessage = (msg) => {
    if (msg?.method === "notifications/cancelled") {
      inflight.get(msg.params?.requestId)?.abort();
      return;
    }
    const ac = new AbortController();
    const key = msg?.id;
    if (key != null) inflight.set(key, ac);
    handleRpc(msg, { call, signal: ac.signal })
      .then((res) => { if (!ac.signal.aborted) send(res); })
      .catch(() => {})
      .finally(() => { if (key != null) inflight.delete(key); });
  };

  let buf = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
      onMessage(msg);
    }
  });
  const ended = new Promise((resolve) => { input.once("end", resolve); input.once("close", resolve); })
    .then(() => { for (const ac of inflight.values()) ac.abort(); });
  return { ended };
}

export async function main() {
  const socketPath = process.env.MORSE_BRIDGE_SOCKET;
  // The token comes in a file Morse wrote (MORSE_BRIDGE_TOKEN_FILE), so it is
  // never on a command line; MORSE_BRIDGE_TOKEN is kept for tests and hand runs.
  let token = process.env.MORSE_BRIDGE_TOKEN;
  if (!token && process.env.MORSE_BRIDGE_TOKEN_FILE) {
    try { token = readFileSync(process.env.MORSE_BRIDGE_TOKEN_FILE, "utf8").trim(); } catch {}
  }
  if (!socketPath || !token) {
    process.stderr.write("morse mcp-server: MORSE_BRIDGE_SOCKET and MORSE_BRIDGE_TOKEN_FILE (or MORSE_BRIDGE_TOKEN) must be set\n");
    process.exit(2);
  }
  const srv = createMorseServer({ call: (tool, args, signal) => bridgeCall({ socketPath, token }, tool, args, signal) });
  await srv.ended;
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
