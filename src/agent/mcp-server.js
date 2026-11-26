// The `morse` MCP server. It runs as a child of the agent CLI, speaks MCP over
// stdio (newline-delimited JSON-RPC 2.0), and exposes exactly the Morse tools
// (src/agent/tools.js). It holds no sessions itself: every tools/call is
// forwarded over the local bridge socket to the service, which owns the real
// adapter/backend sessions (src/agent/bridge.js).
//
// Run directly, it reads MORSE_BRIDGE_SOCKET and MORSE_BRIDGE_TOKEN from the
// env the runner set and bridges to the service. For tests, createMorseServer
// takes an injected `call(tool, args, signal) -> value`, so the protocol can be
// exercised with no socket and no model.

import { TOOL_DEFS, toolDef } from "./tools.js";
import { toMcpResult, bridgeCall, ToolError } from "./bridge.js";

// MCP protocol versions this server understands, newest first.
export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0];
export const SERVER_INFO = { name: "morse", version: "2.0.0" };

function negotiate(requested) {
  if (requested && SUPPORTED_PROTOCOLS.includes(requested)) return requested;
  return LATEST_PROTOCOL;
}

// Handle one decoded JSON-RPC message. Returns a response object to send, or
// null for a notification (no response). `call` performs a tool call.
export async function handleRpc(msg, { call, signal } = {}) {
  if (!msg || msg.jsonrpc !== "2.0") return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
  const err = (code, message, data) =>
    isNotification ? null : { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };

  try {
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: negotiate(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({
          tools: TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        });
      case "tools/call": {
        const name = params?.name;
        if (!toolDef(name)) return err(-32602, `Unknown tool: ${name}`);
        try {
          const value = await call(name, params?.arguments || {}, signal);
          return ok(toMcpResult(value));
        } catch (e) {
          // Tool failures are reported to the model as an error result, not a
          // protocol error, so it can recover.
          const text = e instanceof ToolError ? e.message : `tool error: ${e?.message || e}`;
          return ok({ content: [{ type: "text", text }], isError: true });
        }
      }
      default:
        return err(-32601, `Method not found: ${method}`);
    }
  } catch (e) {
    return err(-32603, e?.message || "internal error");
  }
}

// Wire a readable/writable stdio pair to handleRpc. Messages are newline-
// delimited JSON. Returns a handle with a promise that resolves when input ends.
export function createMorseServer({ call, input = process.stdin, output = process.stdout } = {}) {
  let buf = "";
  const send = (obj) => { if (obj) output.write(JSON.stringify(obj) + "\n"); };
  input.setEncoding("utf8");
  const queue = [];
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    while (queue.length) {
      const msg = queue.shift();
      send(await handleRpc(msg, { call }));
    }
    draining = false;
  };
  input.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      queue.push(msg);
    }
    drain();
  });
  const ended = new Promise((resolve) => input.on("end", resolve).on("close", resolve));
  return { ended, drain };
}

// Entrypoint: bridge to the service over the socket named in the environment.
export async function main() {
  const socketPath = process.env.MORSE_BRIDGE_SOCKET;
  const token = process.env.MORSE_BRIDGE_TOKEN;
  if (!socketPath || !token) {
    process.stderr.write("morse mcp-server: MORSE_BRIDGE_SOCKET and MORSE_BRIDGE_TOKEN must be set\n");
    process.exit(2);
  }
  const call = (tool, args, signal) => bridgeCall({ socketPath, token }, tool, args, signal);
  const srv = createMorseServer({ call });
  await srv.ended;
}

// Run only when executed directly (not when imported by the service/tests).
import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
