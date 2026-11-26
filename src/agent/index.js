// src/agent — the agent layer. One entry, runAgent, runs the person's coding
// agent (Claude Code, Codex, or the API fallback) inside Morse: it builds the
// briefing, sets up a per-session workspace, stands up the bridge + a generated
// MCP config with exactly two servers (rea + morse), spawns the runner, and
// returns a single async event stream the service drives.
//
// The service provides `deps` (see the report for the exact shape):
//   { target, dossier, sessions:{web,native,ui}, mods, backend, reaMcpConfig, emit }
// runAgent augments it with the session workspace, question plumbing, and
// unsaved-preview tracking, then builds the handler table from it.

import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { paths } from "../shared/paths.js";
import { buildBriefing } from "./briefing.js";
import { createToolHandlers, startBridgeServer } from "./bridge.js";
import { createChannel } from "./runners/channel.js";
import { runCli } from "./runners/cli.js";
import { runApi } from "./runners/api.js";
import claudeCode from "./runners/claude-code.js";
import codex from "./runners/codex.js";
import apiRunner from "./runners/api.js";

const MCP_SERVER_PATH = fileURLToPath(new URL("./mcp-server.js", import.meta.url));

export { buildBriefing } from "./briefing.js";
export { createToolHandlers, startBridgeServer } from "./bridge.js";
export { TOOL_DEFS, TOOL_NAMES } from "./tools.js";

// Which agents are installed and usable. The caller picks, or runAgent auto-
// selects: Claude Code, then Codex, then the API fallback.
export function detectAgents(opts = {}) {
  return {
    claudeCode: claudeCode.detect(opts.claudeCode || {}),
    codex: codex.detect(opts.codex || {}),
    api: apiRunner.detect(opts.api || {}),
  };
}

function chooseRunner(preferred, agents) {
  const usable = (a) => a && a.installed !== false && a.signedIn !== false;
  if (preferred) return preferred;
  if (usable(agents.claudeCode)) return "claude-code";
  if (usable(agents.codex)) return "codex";
  if (usable(agents.api)) return "api";
  return null;
}

async function makeWorkspace(sessionId) {
  const dir = path.join(paths.work, sessionId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// runAgent({ request, attachments, deps, signal, runner?, model? }) -> session.
// The returned object is the async event stream (for await), plus:
//   answer(text, id?)  resolve an ask_user question
//   send(text)         a follow-up turn in the same conversation
//   cancel()           kill the run and revert any unsaved preview
//   workspace, runner  info
export async function runAgent({ request, attachments = [], deps, signal, runner: preferred, model } = {}) {
  if (!deps) throw new Error("runAgent needs deps (the service's capabilities).");
  const agents = detectAgents(deps.detectOpts || {});
  const choice = chooseRunner(preferred, agents);
  if (!choice) {
    const err = new Error("No usable coding agent found. Sign in to Claude Code or Codex, or set ANTHROPIC_API_KEY.");
    err.agents = agents;
    throw err;
  }

  const sessionId = deps.sessionId || crypto.randomBytes(8).toString("hex");
  const workspace = await makeWorkspace(sessionId);
  const briefing = buildBriefing({ target: deps.target, dossier: deps.dossier, mods: typeof deps.mods?.list === "function" ? await safe(deps.mods.list()) : deps.savedMods });
  const images = (attachments || []).filter((a) => a && (a.base64 || a.data) && /^image\//.test(a.mime || a.mimeType || "image/png"))
    .map((a) => ({ mime: a.mime || a.mimeType || "image/png", base64: a.base64 || a.data }));

  // ---- event channel ----
  const channel = createChannel();
  const baseEmit = deps.emit;
  const emit = (e) => {
    channel.push(e);
    try { baseEmit?.(e); } catch {}
    if (e.type === "exit" || (e.type === "error" && e.fatal)) channel.close();
  };

  // ---- question plumbing (ask_user) ----
  const questions = new Map();
  const ask = ({ question, choices }) =>
    new Promise((resolve) => {
      const id = crypto.randomBytes(4).toString("hex");
      questions.set(id, resolve);
      emit({ type: "question", id, question, choices });
    });

  // ---- unsaved-preview tracking (revert on cancel) ----
  const livePreviews = new Set();
  const trackedMods = wrapMods(deps.mods, livePreviews, emit);
  const revertUnsaved = async () => {
    for (const handle of [...livePreviews]) {
      try { await deps.mods?.revert?.(handle); } catch {}
      livePreviews.delete(handle);
    }
  };

  const augmented = { ...deps, workspace, emit, ask, mods: trackedMods };
  const handlers = createToolHandlers(augmented);

  // ---- API fallback: no subprocess, no bridge ----
  if (choice === "api") {
    const api = runApi({ handlers, deps: augmented, emit, signal, request, images, briefing, model, sdk: deps.sdk, apiKey: deps.apiKey });
    signal?.addEventListener("abort", () => api.cancel(), { once: true });
    return makeSession({
      channel, workspace, runner: "api", agents,
      answer: (text, id) => resolveQuestion(questions, id, text),
      send: (text) => api.send(text),
      cancel: () => { api.cancel(); return revertUnsaved(); },
    });
  }

  // ---- CLI runners: bridge + generated MCP config + subprocess ----
  const token = crypto.randomBytes(24).toString("hex");
  const bridge = await startBridgeServer({ handlers, token });
  const reaServer = (await safe(deps.reaMcpConfig?.())) || null;
  const morseServer = {
    command: process.execPath,
    args: [MCP_SERVER_PATH],
    env: { MORSE_BRIDGE_SOCKET: bridge.socketPath, MORSE_BRIDGE_TOKEN: token },
  };

  const runnerMod = choice === "codex" ? codex : claudeCode;
  const binPath = (choice === "codex" ? agents.codex.path : agents.claudeCode.path) || runnerMod.bin;

  // Generated MCP config: EXACTLY rea + morse (claude reads a file; codex gets
  // the servers as -c overrides).
  const mcpConfig = { mcpServers: {} };
  if (reaServer) mcpConfig.mcpServers.rea = reaServer;
  mcpConfig.mcpServers.morse = morseServer;
  const mcpConfigPath = path.join(workspace, ".morse-mcp.json");
  await fs.writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2));

  const cmd = runnerMod.command({ path: binPath, briefing, mcpConfigPath, model, reaServer, morseServer, workspace });
  const driver = runCli(
    { bin: binPath, args: cmd.args, env: cmd.env, encodeTurn: runnerMod.encodeTurn, parseLine: runnerMod.parseLine },
    { emit, cwd: workspace, signal, idleMs: deps.idleMs || 5 * 60_000, revertUnsaved },
  );

  // First turn.
  driver.writeTurn({ text: request, images, first: true, briefing: cmd.briefingMode === "firstMessage" ? briefing : null });
  if (cmd.streamInput === false) driver.endInput();

  driver.done.finally(() => bridge.close());

  return makeSession({
    channel, workspace, runner: choice, agents,
    answer: (text, id) => resolveQuestion(questions, id, text),
    send: (text) => {
      if (cmd.streamInput === false) { emit({ type: "error", message: "This agent doesn't support follow-ups in the same session." }); return; }
      driver.writeTurn({ text, first: false });
    },
    cancel: () => { driver.cancel(); return revertUnsaved(); },
  });
}

// ---- helpers ----
function wrapMods(mods, livePreviews, emit) {
  if (!mods) return mods;
  return {
    ...mods,
    async preview(parts) {
      const res = await mods.preview(parts);
      const handle = res?.handle ?? res;
      if (handle != null) { livePreviews.add(handle); emit({ type: "preview", handle, parts }); }
      return res;
    },
    async revert(handle) { livePreviews.delete(handle); return mods.revert(handle); },
    async save(mod) {
      const res = await mods.save(mod);
      if (mod?.handle != null) livePreviews.delete(mod.handle);
      // Everything previewed is now kept: stop tracking it for revert-on-cancel.
      livePreviews.clear();
      emit({ type: "saved", mod: res });
      return res;
    },
  };
}

function resolveQuestion(questions, id, text) {
  if (id && questions.has(id)) { questions.get(id)(text); questions.delete(id); return true; }
  // No id: answer the oldest outstanding question.
  const next = questions.keys().next();
  if (!next.done) { questions.get(next.value)(text); questions.delete(next.value); return true; }
  return false;
}

function makeSession({ channel, workspace, runner, agents, answer, send, cancel }) {
  return {
    workspace, runner, agents,
    answer, send, cancel,
    [Symbol.asyncIterator]() { return channel.iterator; },
    events: channel.iterator,
  };
}

async function safe(p) { try { return await p; } catch { return null; } }

export default runAgent;
