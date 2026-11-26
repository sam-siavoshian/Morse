// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0) for testing
// ReaClient without REA. Steered by argv:
//   --slow=<ms>              delay every tools/call
//   --crash-on=<tool>        exit(1) whenever that tool is called
//   --crash-once=<tool>:<f>  exit(1) the first time that tool is called (marker file f)
//   --server-requests        before answering a tools/call, send the client a
//                            ping and a roots/list request that reuse low ids
//   --die-at-start           print to stderr and exit(2) before reading anything
// Tools: echo (returns its args), boom (isError, plain text), rea_error
// (isError with REA's JSON error body), pid (the server's pid).
import fs from "node:fs";

const flag = name => (process.argv.find(a => a.startsWith(`--${name}=`)) || "").slice(name.length + 3) || null;
const has = name => process.argv.includes(`--${name}`);
const slow = Number(flag("slow") || 0);
const crashOn = flag("crash-on");
const crashOnce = flag("crash-once");

if (has("die-at-start")) { process.stderr.write("fake-rea: cannot load engine\n"); process.exit(2); }

const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const answers = [];

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", d => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});

async function handle(msg) {
  if (!msg.method) { answers.push(msg); return; } // a response to our own request
  if (msg.method.startsWith("notifications/")) return;
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-rea", version: "9.9.9" } } });
  }
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo" }, { name: "boom" }, { name: "rea_error" }, { name: "pid" }] } });
  if (msg.method !== "tools/call") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });

  const name = msg.params?.name;
  if (crashOn && name === crashOn) process.exit(1);
  if (crashOnce) {
    const [tool, marker] = crashOnce.split(":");
    if (name === tool && !fs.existsSync(marker)) { fs.writeFileSync(marker, "1"); process.exit(1); }
  }
  if (has("server-requests")) {
    send({ jsonrpc: "2.0", id: msg.id, method: "roots/list", params: {} });
    send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await new Promise(r => setTimeout(r, 50));
  }
  if (slow) await new Promise(r => setTimeout(r, slow));
  const text = t => ({ content: [{ type: "text", text: t }] });
  if (name === "boom") return send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, ...text("fake tool failure") } });
  if (name === "rea_error") return send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, ...text(JSON.stringify({ error: { code: "invalid_request", message: "Unrecognized key: \"detail\"" } })) } });
  const payload = name === "pid" ? { pid: process.pid } : { tool: name, echoed: msg.params?.arguments ?? null, answers };
  send({ jsonrpc: "2.0", id: msg.id, result: text(JSON.stringify(payload)) });
}
