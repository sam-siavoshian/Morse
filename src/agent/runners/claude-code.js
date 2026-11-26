// Claude Code as Morse's agent. Flags checked against `claude --help` of
// Claude Code 2.1.332; they move between versions, so re-read the help before
// changing them.
//
// Isolation, and how each part is enforced:
//   --tools Read,Write,Edit      the only built-in tools: no Bash, no web, no subagents
//   --restricted                 file tools confined to the cwd (the workspace);
//                                user/project/local settings files ignored
//   --setting-sources ""         the same, explicitly: no user hooks, env, permissions,
//                                plugins, output style, and no user or project CLAUDE.md
//   --strict-mcp-config          only the servers in --mcp-config (rea, morse)
//   --disable-slash-commands     no user skills or commands
//   --allowedTools mcp__morse,mcp__rea  the two servers run without prompts; reads and
//                                edits inside the workspace are allowed by acceptEdits;
//                                anything else would prompt, and --permission-prompts
//                                none denies it
//   CLAUDE_CODE_DISABLE_AUTO_MEMORY=1   no auto-memory read or written
//   env scrub                    variables that add context or directories are dropped
// and checkInit() verifies the result at run time: if the CLI reports any tool
// or MCP server beyond these, the run is stopped before the model acts.
//
// The user's own config directory is kept on purpose: it is where their sign-in
// lives (on macOS the keychain entry is keyed by it), and a scrubbed copy would
// sign them out or fork their OAuth refresh token. What the directory holds is
// kept out by the flags above; tests/agent/claude-isolation.test.js proves it
// against the installed CLI.

import { execFile } from "node:child_process";
import { spawnable } from "./cli.js";
import { which } from "./detect.js";

export const name = "claude-code";
export const bin = "claude";

const BUILTIN_TOOLS = ["Read", "Write", "Edit"];
// Tools the CLI may add on its own that cannot reach outside Morse's servers.
const HARMLESS_EXTRA = new Set(["ToolSearch"]);
const SERVERS = new Set(["rea", "morse"]);
// Environment variables that would widen what the agent reads or can do.
const DROP_ENV = [/^CLAUDECODE$/, /^CLAUDE_CODE_ADDITIONAL_DIRECTORIES/, /^CLAUDE_ADDITIONAL_DIRECTORIES$/, /^MORSE_BRIDGE_/];

const run = (file, args, timeout) => new Promise((resolve) => {
  const r = spawnable(file, args);
  execFile(r.file, r.args, { encoding: "utf8", timeout, windowsHide: true }, (error, stdout) => resolve({ error, stdout: stdout || "" }));
});

export async function detect({ path = which("claude") } = {}) {
  if (!path) return { name, installed: false, signedIn: false, reason: "The `claude` CLI isn't on PATH. Install it from claude.com/claude-code." };
  const [v, s] = await Promise.all([run(path, ["--version"], 8000), run(path, ["auth", "status"], 12000)]);
  const version = v.stdout.trim().split(/\s+/)[0] || null;
  let signedIn = false;
  try { signedIn = !!JSON.parse(s.stdout).loggedIn; } catch {}
  return {
    name, installed: true, signedIn, path, version,
    reason: signedIn ? null : "Claude Code is installed but not signed in. Run `claude` once and log in.",
  };
}

// conversation: { id, resume } — a fresh conversation gets --session-id so a
// follow-up request can --resume it.
export function command({ briefing, mcpConfig, model, conversation, env = process.env }) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--append-system-prompt", briefing,
    "--mcp-config", JSON.stringify(mcpConfig),
    "--strict-mcp-config",
    "--restricted",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--tools", BUILTIN_TOOLS.join(","),
    "--allowedTools", "mcp__morse,mcp__rea",
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    ...(conversation?.resume ? ["--resume", conversation.id] : conversation?.id ? ["--session-id", conversation.id] : []),
    ...(model ? ["--model", model] : []),
  ];
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !DROP_ENV.some((re) => re.test(k))));
  return {
    args,
    env: {
      ...clean,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      MCP_TOOL_TIMEOUT: String(60 * 60_000), // ask_user may wait for the person
    },
  };
}

// One user message on stdin, stream-json; attached images ride as blocks.
export function encodeTurn({ text, images = [] }) {
  const blocks = images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.base64 } }));
  const content = blocks.length ? [...blocks, { type: "text", text: String(text ?? "") }] : String(text ?? "");
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

// The init line, checked against what Morse allows. Returns null or a problem.
export function checkInit(ev) {
  const extra = (ev.tools || []).filter((t) => !BUILTIN_TOOLS.includes(t) && !HARMLESS_EXTRA.has(t) && !/^mcp__(rea|morse)__/.test(t));
  if (extra.length) return `the agent was offered tools Morse did not give it (${extra.join(", ")})`;
  const servers = (ev.mcp_servers || []).map((s) => (typeof s === "string" ? { name: s } : s));
  const foreign = servers.filter((s) => !SERVERS.has(s.name)).map((s) => s.name);
  if (foreign.length) return `the agent loaded MCP servers Morse did not give it (${foreign.join(", ")})`;
  const morse = servers.find((s) => s.name === "morse");
  if (!morse || morse.status === "failed") return "Morse's own tool server did not start";
  return null;
}

export function parseLine(line, api) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "system" && ev.subtype === "init") {
    const problem = checkInit(ev);
    if (problem) return api.fail(`Stopped before starting: ${problem}.`);
    api.ready({ model: ev.model, tools: ev.tools, mcpServers: (ev.mcp_servers || []).map((s) => s.name || s), conversationId: ev.session_id });
    return;
  }
  if (ev.type === "assistant") {
    for (const b of ev.message?.content || []) if (b.type === "tool_use") api.tool(b.name, b.input);
    return;
  }
  if (ev.type === "result") {
    const text = typeof ev.result === "string" ? ev.result : "";
    api.result({ ok: !ev.is_error && ev.subtype === "success", text: text || (ev.is_error ? `The agent stopped (${ev.subtype}).` : ""), usage: usageOf(ev) });
  }
}

// What the turn cost, as the CLI reports it on its result line, or null.
export function usageOf(ev) {
  const u = ev?.usage;
  if (!u && ev?.total_cost_usd == null) return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    inputTokens: n(u?.input_tokens), outputTokens: n(u?.output_tokens),
    cacheReadTokens: n(u?.cache_read_input_tokens), cacheWriteTokens: n(u?.cache_creation_input_tokens),
    ...(Number.isFinite(ev.total_cost_usd) && { costUsd: ev.total_cost_usd }),
    ...(Number.isFinite(ev.num_turns) && { turns: ev.num_turns }),
    ...(Number.isFinite(ev.duration_ms) && { durationMs: ev.duration_ms }),
  };
}

export default { name, bin, detect, command, encodeTurn, parseLine, checkInit, usageOf };
