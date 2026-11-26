// Claude Code runner config, for the shared CLI driver (runners/cli.js). Flags
// are the ones the installed `claude` actually takes — read `claude --help`
// before changing them; they move between versions (this version, 2.1.x, dropped
// --system-prompt-file, so the briefing goes in with --append-system-prompt).

import { spawnSync } from "node:child_process";
import { which } from "./detect.js";
import { allowedMorseTools } from "../tools.js";

export const name = "claude-code";
export const bin = "claude";

// Detect installation and sign-in. `claude auth status` prints JSON with
// loggedIn; it is cheap and does not start a turn.
export function detect({ path = which("claude") } = {}) {
  if (!path) return { name, installed: false, signedIn: false, reason: "The `claude` CLI isn't on PATH. Install it from claude.com/claude-code." };
  let version = null, signedIn = false, reason = null;
  try {
    const v = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 8000 });
    version = (v.stdout || "").trim().split(/\s+/)[0] || null;
  } catch {}
  try {
    const s = spawnSync(path, ["auth", "status"], { encoding: "utf8", timeout: 12000 });
    const j = JSON.parse(s.stdout || "{}");
    signedIn = !!j.loggedIn;
    if (!signedIn) reason = "Claude Code is installed but not signed in. Run `claude` once and log in, or choose another model.";
  } catch {
    // Older CLIs may lack `auth status --json`; treat installed-but-unknown as
    // usable and let the first run surface an auth error.
    signedIn = true;
  }
  return { name, installed: true, signedIn, path, version, reason };
}

// Build argv + env. The briefing is appended to the system prompt (briefingMode
// "append"), so it is NOT sent in-band; the first turn carries only the request.
export function command({ path = which("claude"), briefing, mcpConfigPath, model }) {
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--append-system-prompt", briefing,
    "--mcp-config", mcpConfigPath,
    "--strict-mcp-config",           // only rea + morse; the user's own MCP servers don't leak in
    "--disable-slash-commands",
    "--setting-sources", "",         // ignore user/project/local settings (and their MCP/hooks/CLAUDE.md)
    "--tools", "Read", "Write", "Edit",   // built-in file tools only: no Bash, no WebFetch
    "--allowedTools", ["Read", "Write", "Edit", "mcp__rea", "mcp__morse", ...allowedMorseTools()].join(" "),
    "--permission-mode", "acceptEdits",   // file writes in the workspace don't prompt
    "--permission-prompts", "none",       // and nothing else can prompt a human mid-run
    ...(model ? ["--model", model] : []),
  ];
  // Quiet the CLI's non-essential background traffic during a run.
  const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? "1" };
  return { args, env, briefingMode: "append" };
}

// One turn on stdin, as a stream-json user message. Images (screenshots the
// person attached) ride in the same message as content blocks.
export function encodeTurn({ text, images = [] }) {
  const blocks = [];
  for (const img of images) {
    blocks.push({ type: "image", source: { type: "base64", media_type: img.mime || "image/png", data: img.base64 || img.data } });
  }
  const content = blocks.length ? [...blocks, { type: "text", text: String(text ?? "") }] : String(text ?? "");
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

// Map one stdout JSON line to events on the driver api. Unknown line types are
// ignored (the stream carries many kinds).
export function parseLine(line, api) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "system" && ev.subtype === "init") {
    api.ready({ model: ev.model, tools: ev.tools, mcpServers: (ev.mcp_servers || []).map((s) => s.name || s) });
    return;
  }
  if (ev.type === "stream_event") {
    const e = ev.event;
    if (e?.type === "content_block_start" && e.content_block?.type === "tool_use") {
      if (api.firstSeen(e.content_block.id)) api.event({ type: "tool", name: e.content_block.name, id: e.content_block.id });
    } else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
      const t = e.delta.text || "";
      if (t) { api.text(t); api.event({ type: "progress", text: t, source: "assistant", partial: true }); }
    }
    return;
  }
  if (ev.type === "assistant") {
    for (const b of ev.message?.content || []) {
      if (b.type === "tool_use" && api.firstSeen(b.id)) api.event({ type: "tool", name: b.name, id: b.id, input: b.input });
    }
    return;
  }
  if (ev.type === "result") {
    if (ev.is_error) api.failTurn(typeof ev.result === "string" ? ev.result : ev.subtype || "the agent reported an error");
    else api.turnEnded(typeof ev.result === "string" ? ev.result : undefined);
    return;
  }
}

export default { name, bin, detect, command, encodeTurn, parseLine };
