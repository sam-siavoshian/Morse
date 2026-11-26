// Codex as Morse's agent. UNVERIFIED: no `codex` is installed where this was
// written, so these flags follow `codex exec --json` as Morse v1 used it. Check
// `codex exec --help` before relying on them.
//
// Codex cannot be held to Morse's tool contract: it always has a shell. The
// closest mapping is a workspace-write sandbox with network and web search off.
// For that reason runAgent never picks Codex on its own; it runs only when the
// person chose it. Each request is its own `codex exec`; earlier requests of the
// session are restated in the prompt instead of resuming a conversation.

import { execFile } from "node:child_process";
import { spawnable } from "./cli.js";
import { which } from "./detect.js";

export const name = "codex";
export const bin = "codex";

export function detect({ path = which("codex") } = {}) {
  if (!path) return Promise.resolve({ name, installed: false, signedIn: false, reason: "The `codex` CLI isn't on PATH." });
  return new Promise((resolve) => {
    const r = spawnable(path, ["--version"]);
    execFile(r.file, r.args, { encoding: "utf8", timeout: 8000, windowsHide: true }, (_e, stdout) => {
      // Sign-in is not cheaply queryable; the first run reports it.
      resolve({ name, installed: true, signedIn: true, path, version: (stdout || "").trim() || null, reason: null, unverified: true });
    });
  });
}

// A TOML value for `-c key=value`. JSON strings and string arrays are valid
// TOML; objects are not, so env becomes an inline table.
const toml = (v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}=${JSON.stringify(String(x))}`).join(",")}}`
    : JSON.stringify(v);

export function command({ mcpConfig, model, workspace, env = process.env }) {
  const servers = [];
  for (const [key, srv] of Object.entries(mcpConfig.mcpServers)) {
    servers.push("-c", `mcp_servers.${key}.command=${toml(srv.command)}`);
    if (srv.args) servers.push("-c", `mcp_servers.${key}.args=${toml(srv.args)}`);
    if (srv.env) servers.push("-c", `mcp_servers.${key}.env=${toml(srv.env)}`);
  }
  const args = [
    "exec", "--json", "--skip-git-repo-check",
    "-C", workspace,
    "--sandbox", "workspace-write",
    "-c", "sandbox_workspace_write.network_access=false",
    "-c", "features.web_search_request=false",
    ...servers,
    ...(model ? ["-m", model] : []),
    "-",
  ];
  return { args, env };
}

// Codex has no appended system prompt: the briefing leads the one message.
export function encodeTurn({ text, briefing, history = [] }) {
  const earlier = history.length
    ? `Earlier requests in this session, oldest first:\n${history.map((h, i) => `${i + 1}. ${h}`).join("\n")}\n\n`
    : "";
  return `<instructions>\n${briefing}\n</instructions>\n\n${earlier}${String(text ?? "")}`;
}

export function parseLine(line, api) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  const m = ev.msg; // older JSONL shape
  if (m) {
    if (m.type === "agent_message") api.lastText = m.message || "";
    else if (m.type === "mcp_tool_call_begin") api.tool(m.invocation?.tool || "tool", m.invocation?.arguments);
    else if (m.type === "task_complete") api.result({ ok: true, text: m.last_agent_message || api.lastText || "" });
    else if (m.type === "error" || m.type === "stream_error") api.result({ ok: false, text: m.message || "Codex reported an error." });
    return;
  }
  const it = ev.item;
  if (ev.type === "item.completed" && it) {
    if (it.type === "agent_message" || it.item_type === "agent_message") api.lastText = it.text || "";
    else if (/mcp/.test(it.type || it.item_type || "")) api.tool(it.tool || it.name || "tool", it.arguments);
    return;
  }
  if (ev.type === "turn.completed") return api.result({ ok: true, text: api.lastText || "" });
  if (ev.type === "turn.failed" || ev.type === "error") api.result({ ok: false, text: ev.error?.message || ev.message || "Codex reported an error." });
}

export default { name, bin, detect, command, encodeTurn, parseLine };
