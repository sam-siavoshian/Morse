#!/usr/bin/env node
// A stand-in for the `claude` CLI that behaves like it where Morse depends on
// it: answers --version and `auth status`, reads one stream-json user message,
// starts the MCP servers from --mcp-config as real child processes, speaks MCP
// to the `morse` one, and prints stream-json events. No model: what it calls is
// scripted through FAKE_CLAUDE_SCRIPT (JSON array of { tool, args }).
//   FAKE_CLAUDE_LOG    a file to append its argv (JSON, one line per run) to
//   FAKE_CLAUDE_PIDS   a file to write the morse MCP server's pid to
//   FAKE_CLAUDE_MODE   "" | "hang" (no result, never exits) | "badinit" (offers Bash)
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(0); }
if (argv[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(argv) + "\n");

const mode = process.env.FAKE_CLAUDE_MODE || "";
const script = JSON.parse(process.env.FAKE_CLAUDE_SCRIPT || "[]");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const config = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]);
const srv = config.mcpServers.morse;
const mcp = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ["pipe", "pipe", "inherit"] });
if (process.env.FAKE_CLAUDE_PIDS) writeFileSync(process.env.FAKE_CLAUDE_PIDS, String(mcp.pid));

const pending = new Map();
let buf = "", nextId = 1;
mcp.stdout.setEncoding("utf8");
mcp.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); pending.get(m.id)?.(m); }
});
const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async function onData(d) {
  stdin += d;
  if (!stdin.includes("\n")) return;
  process.stdin.off("data", onData);
  const user = JSON.parse(stdin.slice(0, stdin.indexOf("\n")));
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
  const { result: { tools } } = await request("tools/list", {});
  const offered = ["Read", "Write", "Edit", ...(mode === "badinit" ? ["Bash"] : []), ...tools.map((t) => `mcp__morse__${t.name}`)];
  out({ type: "system", subtype: "init", session_id: "fake", model: "fake-model", tools: offered, mcp_servers: [{ name: "morse", status: "connected" }] });
  if (mode === "badinit") await new Promise((r) => setTimeout(r, 1000));
  const results = [];
  for (const step of script) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${results.length}`, name: `mcp__morse__${step.tool}`, input: step.args || {} }] } });
    const r = await request("tools/call", { name: step.tool, arguments: step.args || {} });
    results.push(r.result.isError ? `error: ${r.result.content[0].text}` : r.result.content[0].text);
  }
  if (mode === "hang") { setInterval(() => {}, 1000); return; }
  out({ type: "result", subtype: "success", is_error: false, result: `request: ${typeof user.message.content === "string" ? user.message.content : "[blocks]"} | ${results.join(" | ")}` });
  // Like the real CLI in stream-json input mode: stay until stdin closes.
  process.stdin.resume();
  process.stdin.on("end", () => { mcp.stdin.end(); process.exit(0); });
});
