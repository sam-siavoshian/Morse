// Codex runner config. Codex is NOT installed on this build box, so this is
// written against v1's daemon/harness.js (the verified `codex exec --json` shape)
// extended for v2's needs (real MCP servers, workspace-write sandbox) — and is
// marked UNVERIFIED until exercised against a real `codex`. Read `codex --help`
// / `codex exec --help` on a machine that has it before relying on these flags.
//
// Differences from Claude Code, by design:
//  - No appended system prompt: the briefing rides in the first message
//    (briefingMode "firstMessage"), as v1 did with its <instructions> wrapper.
//  - Codex exec reads one prompt from stdin; it is not a stream-json input loop,
//    so streamInput is false (the driver ends stdin after the first turn).
//    Follow-ups/ask_user answers are weaker on Codex than on Claude Code — see
//    the report's "known gaps".
//  - Codex is a shell-based agent; "no shell" can't be enforced the way Claude
//    Code's --tools can. The tightest honest mapping is a workspace-write sandbox
//    with networking and web search off.

import { spawnSync } from "node:child_process";
import { which } from "./detect.js";

export const name = "codex";
export const bin = "codex";

export function detect({ path = which("codex") } = {}) {
  if (!path) return { name, installed: false, signedIn: false, reason: "The `codex` CLI isn't on PATH. Install it with `npm i -g @openai/codex`, or choose another model." };
  let version = null;
  try {
    const v = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 8000 });
    version = (v.stdout || "").trim();
  } catch {}
  // Codex sign-in state isn't cheaply queryable here; assume usable and let the
  // first run surface an auth error.
  return { name, installed: true, signedIn: true, path, version, reason: null, unverified: true };
}

export function command({ path = which("codex"), mcpConfigPath, reaServer, morseServer, model, workspace }) {
  // MCP servers are injected as `-c` config overrides. reaServer/morseServer are
  // { command, args, env }. mcpConfigPath is unused by Codex (kept for a uniform
  // runner signature).
  const mcp = (key, srv) => {
    const out = [];
    if (!srv) return out;
    out.push("-c", `mcp_servers.${key}.command=${JSON.stringify(srv.command)}`);
    if (srv.args) out.push("-c", `mcp_servers.${key}.args=${JSON.stringify(srv.args)}`);
    if (srv.env) out.push("-c", `mcp_servers.${key}.env=${JSON.stringify(srv.env)}`);
    return out;
  };
  const args = [
    "exec", "--json", "--skip-git-repo-check",
    "-C", workspace,
    "--sandbox", "workspace-write",
    "-c", "features.web_search_request=false",
    "-c", "sandbox_workspace_write.network_access=false",
    ...mcp("rea", reaServer),
    ...mcp("morse", morseServer),
    ...(model ? ["-m", model] : []),
    "-",
  ];
  return { args, env: process.env, briefingMode: "firstMessage", streamInput: false };
}

export function encodeTurn({ text, briefing, first }) {
  // Codex takes plain text on stdin. On the first turn, prepend the briefing as
  // instructions (v1's pattern).
  const body = String(text ?? "");
  if (first && briefing) return `<instructions>\n${briefing}\n</instructions>\n\n${body}`;
  return body;
}

export function parseLine(line, api) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  const isMsg = (it) => it && (it.type === "agent_message" || it.item_type === "agent_message");
  // Old JSONL shape ({ msg: {...} }).
  const m = ev.msg;
  if (m) {
    if (m.type === "agent_message_delta") { api.text(m.delta || ""); api.event({ type: "progress", text: m.delta || "", source: "assistant", partial: true }); }
    else if (m.type === "agent_message") api.text(m.message || "");
    else if (m.type === "task_complete") api.turnEnded();
    else if (m.type === "error" || m.type === "stream_error") api.failTurn(m.message || "codex error");
    return;
  }
  // New shape ({ type, item }).
  const it = ev.item;
  if ((ev.type === "item.started" || ev.type === "item.updated" || ev.type === "item.completed") && it) {
    if (isMsg(it) && typeof it.text === "string") {
      api.text(it.text);
      if (ev.type !== "item.completed") api.event({ type: "progress", text: it.text, source: "assistant", partial: true });
    } else if (/mcp|command|tool/.test(it.type || it.item_type || "")) {
      api.event({ type: "tool", name: it.name || it.tool || it.type, input: it.arguments || it.input });
    }
    return;
  }
  if (/delta$/.test(ev.type || "") && typeof ev.delta === "string") { api.text(ev.delta); api.event({ type: "progress", text: ev.delta, source: "assistant", partial: true }); return; }
  if (ev.type === "turn.completed") { api.turnEnded(); return; }
  if (ev.type === "turn.failed") { api.failTurn(ev.error?.message || "turn failed"); return; }
  if (ev.type === "error") { api.failTurn(ev.message || ev.error?.message || "error"); return; }
}

export default { name, bin, detect, command, encodeTurn, parseLine };
