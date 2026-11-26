// A minimal fake MCP server over stdio (newline-delimited JSON-RPC 2.0), for
// unit-testing ReaClient without the real REA. Behaviour is steered by argv:
//   --slow=<ms>            delay every tools/call by <ms> (to test timeouts)
//   --crash-on=<toolname>  exit(1) when that tool is called (to test restart)
// It implements initialize, tools/list and a few canned tools.

const slow = Number((process.argv.find(a => a.startsWith("--slow=")) || "").split("=")[1] || 0);
const crashOn = (process.argv.find(a => a.startsWith("--crash-on=")) || "").split("=")[1] || null;

const TOOLS = [
  { name: "inspect_binary_hardening", description: "fake", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "echo", description: "echo back args", inputSchema: { type: "object", properties: {} } },
  { name: "boom", description: "returns a tool error", inputSchema: { type: "object", properties: {} } },
];

function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
process.stdin.on("data", d => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(line);
  }
});

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") return;
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-rea", version: "9.9.9" } } });
  }
  if (msg.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (crashOn && name === crashOn) process.exit(1);
    if (slow) await new Promise(r => setTimeout(r, slow));
    if (name === "boom") {
      return send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "fake tool failure" }] } });
    }
    const payload = { ok: true, tool: name, echoed: msg.params?.arguments ?? null, evidence_id: "ev_fake_" + name };
    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
}
