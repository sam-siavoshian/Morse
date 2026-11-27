// src/agent: runs the person's coding agent inside Morse for one request.
//
//   runAgent({ request, attachments?, deps, signal?, runner?, model? }) -> AgentRun
//
// AgentRun is returned synchronously: an async iterable of events (what
// src/service/sessions.js consumes with `for await`) plus cancel(). Setup
// failures arrive as an `error` event, never as a throw from runAgent.
//
// deps (from the service, src/service/sessions.js agentDeps):
//   sessionId, workspace          the session's folder (cwd of the agent; its files only)
//   target, dossier               TargetContext and the REA dossier (or null)
//   sessions { web, native, ui }  per-kind adapter calls (see bridge.js)
//   mods { list, preview, revert, save }
//   backend { deployFeature, call, logs } | null
//   reaMcpConfig({ cwd })         the REA MCP server entry, or absent
//   ask({ question, choices })    asks the person; resolves with the answer
//   model?, runner?               the person's settings ("claude-code" | "codex" | "api" | "openai")
//   account?, cloudUrl?           the Morse account and Morse's server: with both (or
//                                 MORSE_CLOUD_URL), "openai" runs through the server (runners/cloud.js)
//
// Events: ready · progress { line } · tool { name, label } · preview { handle, mod, parts }
//         · saved { mod } · done { summary, usage? } · error { message, code?, usage? } · exit { code, reason }
// The stream ends after `exit`.
//
// One run is one request. A follow-up request in the same session is another
// runAgent call with the same workspace: Claude Code resumes its conversation,
// the API runner reloads its messages, Codex is told the earlier requests.

import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { paths } from "../shared/paths.js";
import { buildBriefing } from "./briefing.js";
import { createToolHandlers, startBridgeServer } from "./bridge.js";
import { TOOL_DEFS } from "./tools.js";
import { skillFiles } from "./skills/index.js";
import { createChannel } from "./runners/channel.js";
import { runCli } from "./runners/cli.js";
import claudeCode from "./runners/claude-code.js";
import codex from "./runners/codex.js";
import api from "./runners/api.js";
import openai from "./runners/openai.js";
import cloud from "./runners/cloud.js";
import { briefingContext } from "./instructions.js";

export { buildBriefing } from "./briefing.js";
export { createToolHandlers, startBridgeServer } from "./bridge.js";
export { TOOL_DEFS, TOOL_NAMES } from "./tools.js";

const MCP_SERVER = fileURLToPath(new URL("./mcp-server.js", import.meta.url));
const BACKEND_DIR = fileURLToPath(new URL("../../backend/", import.meta.url));
const RUNNERS = { "claude-code": claudeCode, codex, api, openai };

export async function detectAgents(opts = {}) {
  const [c, x, a, o] = await Promise.all([claudeCode.detect(opts.claudeCode), codex.detect(opts.codex), api.detect(opts.api), openai.detect(opts.openai)]);
  return { "claude-code": c, codex: x, api: a, openai: o };
}

// The person's choice wins ("openai" is Morse's own models, on credits: the
// app's "Use Morse's models" switch). Otherwise Claude Code, then the API key. Codex is
// never picked on its own: it always has a shell (see runners/codex.js).
//
// Morse's models run through Morse's server when the person is signed in to
// their Morse account and the server is set up (MORSE_CLOUD_URL): the server
// holds the OpenAI key and charges the account. Without that, an
// OPENAI_API_KEY on this computer runs them locally (development).
async function chooseRunner(preferred, opts = {}, deps = {}) {
  const usable = (d) => d.installed && d.signedIn;
  if (preferred === "openai") {
    const c = await cloud.detect({ url: deps.cloudUrl, account: deps.account });
    if (usable(c)) return { name: "openai", info: c, cloud: true };
    const o = await openai.detect(opts.openai);
    if (usable(o)) return { name: "openai", info: o };
    throw new Error(c.installed ? c.reason : o.reason);
  }
  if (preferred) {
    const r = RUNNERS[preferred];
    if (!r) throw new Error(`Unknown agent "${preferred}".`);
    const d = await r.detect(opts[preferred === "claude-code" ? "claudeCode" : preferred]);
    if (!usable(d)) throw new Error(d.reason || `${preferred} is not usable.`);
    return { name: preferred, info: d };
  }
  const c = await claudeCode.detect(opts.claudeCode);
  if (usable(c)) return { name: "claude-code", info: c };
  const a = await api.detect(opts.api);
  if (usable(a)) return { name: "api", info: a };
  throw new Error(`No usable coding agent. ${c.reason} Or set ANTHROPIC_API_KEY.`);
}

export function runAgent({ request, attachments = [], deps, signal, runner, model } = {}) {
  const channel = createChannel();
  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener("abort", onOuterAbort, { once: true });
  const emit = (e) => channel.push(e);

  (async () => {
    const previews = trackPreviews(deps?.mods, emit);
    let reason = null;
    try {
      if (!deps) throw new Error("runAgent needs deps.");
      if (!String(request ?? "").trim()) throw new Error("runAgent needs a request.");
      reason = await start({ request: String(request), attachments, deps, runner, model, signal: ac.signal, emit, previews });
    } catch (e) {
      reason = ac.signal.aborted ? "abort" : null;
      emit({ type: "error", message: ac.signal.aborted ? "Cancelled." : e?.message || String(e),
        ...(e?.code === "out_of_credits" && { code: e.code }), ...(e?.usage && { usage: e.usage }) });
      emit({ type: "exit", code: null, reason: reason || "error" });
    } finally {
      // A run that was stopped (cancel, idle, timeout, isolation guard) leaves
      // the app as it was. A run that finished keeps its preview for Keep/Undo.
      if (reason) await previews.revertAll();
      signal?.removeEventListener("abort", onOuterAbort);
      channel.close();
    }
  })();

  // A consumer that stops iterating (break, throw) stops the run too.
  const iterator = {
    next: () => channel.iterator.next(),
    return: () => { ac.abort(); return channel.iterator.return(); },
    [Symbol.asyncIterator]() { return this; },
  };
  return {
    [Symbol.asyncIterator]: () => iterator,
    cancel: () => ac.abort(),
  };
}

// Runs the request to its end. Returns the stop reason (null when it finished).
async function start({ request, attachments, deps, runner, model, signal, emit, previews }) {
  const workspace = path.resolve(deps.workspace || path.join(paths.work, deps.sessionId || crypto.randomUUID()));
  await fs.mkdir(workspace, { recursive: true });
  await placeReference(workspace);
  const stateFile = `${workspace}.agent.json`; // beside the workspace, out of the agent's reach
  const state = await readJson(stateFile) || { history: [] };

  const chosen = await chooseRunner(runner || deps.runner || state.runner, deps.detectOpts, deps);
  if (signal.aborted) throw new Error("Cancelled.");
  model ??= deps.model;

  const savedMods = typeof deps.mods?.list === "function" ? await deps.mods.list().catch(() => []) : [];
  const briefing = buildBriefing({ target: deps.target, dossier: deps.dossier, mods: savedMods });
  const images = (attachments || [])
    .map((a) => ({ mime: a?.mime || a?.mimeType || "image/png", base64: a?.base64 || a?.data }))
    .filter((a) => typeof a.base64 === "string" && /^image\/(png|jpeg|gif|webp)$/.test(a.mime));

  let inflight = 0;
  const handlers = createToolHandlers({ ...deps, workspace, emit, mods: previews.mods });
  for (const [k, fn] of Object.entries(handlers)) {
    handlers[k] = async (args) => { inflight++; try { return await fn(args); } finally { inflight--; } };
  }
  // A CLI's ready line says which model it runs; which runner it is comes from here.
  const toolEvent = (e) => (e.type === "tool" ? toolLabel(e) : e.type === "ready" ? { ...e, runner: chosen.name } : e);
  const out = (e) => { const x = toolEvent(e); if (x) emit(x); };
  const saveState = (extra) => writeJson(stateFile, { ...state, ...extra, runner: chosen.name, history: [...state.history, request].slice(-20) });

  if (chosen.name === "openai" && chosen.cloud) {
    emit({ type: "ready", runner: "openai", model: model || openai.DEFAULT_MODEL, via: "cloud" });
    // The server builds the instructions from these facts; the app sends no instructions.
    let result;
    try {
      result = await cloud.runCloud({
        handlers, workspace, request, images, history: state.runner === "openai" ? state.input || [] : [],
        context: briefingContext({ target: deps.target, dossier: deps.dossier, mods: savedMods }),
        model, signal, emit: out, account: deps.account, url: deps.cloudUrl, fetch: deps.fetch, ...deps.limits,
      });
    } catch (e) {
      // As below: a run that stopped part way keeps its conversation.
      if (Array.isArray(e?.input)) await saveState({ input: e.input }).catch(() => {});
      throw e;
    }
    const { input, summary, usage } = result;
    await saveState({ input });
    emit({ type: "done", summary, usage });
    emit({ type: "exit", code: 0, reason: null });
    return null;
  }

  if (chosen.name === "openai") {
    emit({ type: "ready", runner: "openai", model: model || openai.DEFAULT_MODEL });
    let result;
    try {
      result = await openai.runOpenAI({
        handlers, workspace, briefing, request, images, history: state.runner === "openai" ? state.input || [] : [],
        model, signal, emit: out, credits: deps.credits, apiKey: deps.openaiKey, baseUrl: deps.modelsUrl, fetch: deps.fetch, ...deps.limits,
      });
    } catch (e) {
      // A run that stopped part way (out of steps) keeps its conversation, so a
      // follow-up ("keep going") resumes it rather than starting over.
      if (Array.isArray(e?.input)) await saveState({ input: e.input }).catch(() => {});
      throw e;
    }
    const { input, summary, usage } = result;
    await saveState({ input });
    emit({ type: "done", summary, usage });
    emit({ type: "exit", code: 0, reason: null });
    return null;
  }

  if (chosen.name === "api") {
    emit({ type: "ready", runner: "api", model: model || api.DEFAULT_MODEL });
    const { messages, summary } = await api.runApi({ handlers, workspace, briefing, request, images, history: state.messages || [], model, signal, emit: out, sdk: deps.sdk, apiKey: deps.apiKey, ...deps.limits });
    await saveState({ messages });
    emit({ type: "done", summary });
    emit({ type: "exit", code: 0, reason: null });
    return null;
  }

  // `done` and `exit` are held until the CLI has exited and the conversation is
  // saved, so a follow-up request that starts on `done` finds it.
  const held = [];
  let reason;

  const token = crypto.randomBytes(24).toString("hex");
  const bridge = await startBridgeServer({ handlers, token });
  // The token reaches the morse MCP server through a 0600 file beside the
  // workspace, never through argv: another account can read a process's
  // command line (ps), and the MCP config is on the agent CLI's.
  const tokenFile = `${workspace}.bridge-token`;
  try {
    await fs.rm(tokenFile, { force: true });
    await fs.writeFile(tokenFile, token, { mode: 0o600, flag: "wx" });
    const mcpConfig = { mcpServers: {} };
    const rea = typeof deps.reaMcpConfig === "function" ? await Promise.resolve(deps.reaMcpConfig({ cwd: workspace })).catch(() => null) : null;
    if (rea?.command) mcpConfig.mcpServers.rea = rea;
    mcpConfig.mcpServers.morse = { command: process.execPath, args: [MCP_SERVER], env: { MORSE_BRIDGE_SOCKET: bridge.socketPath, MORSE_BRIDGE_TOKEN_FILE: tokenFile } };

    const r = RUNNERS[chosen.name];
    const binPath = chosen.info.path || r.bin;
    let conversation = null, input;
    if (chosen.name === "claude-code") {
      const resume = state.runner === "claude-code" && !!state.conversationId;
      conversation = { id: resume ? state.conversationId : crypto.randomUUID(), resume };
      input = r.encodeTurn({ text: request, images });
    } else {
      input = r.encodeTurn({ text: request, briefing, history: state.history });
    }
    const cmd = r.command({ briefing, mcpConfig, model, conversation, workspace });
    if (signal.aborted) throw new Error("Cancelled.");

    const run = runCli(
      { bin: binPath, args: cmd.args, env: cmd.env, cwd: workspace, input, parseLine: r.parseLine },
      { emit: (e) => (e.type === "done" || e.type === "exit" ? held.push(e) : out(e)), signal, idleMs: deps.idleMs, maxMs: deps.maxMs, isBusy: () => inflight > 0 },
    );
    ({ reason } = await run.done);
    if (!reason && held.some((e) => e.type === "done")) await saveState(conversation ? { conversationId: conversation.id } : {});
  } finally {
    await bridge.close();
    await fs.rm(tokenFile, { force: true }).catch(() => {});
  }
  for (const e of held) if (!reason || e.type === "exit") emit(e);
  return reason;
}

// Wrap mods so every live preview is known (to revert it when the run is
// stopped) and preview/save events reach the stream. Whether mod_save really
// saves is the service's call: only a save it reports as done stops tracking.
function trackPreviews(mods, emit) {
  const live = new Set();
  return {
    revertAll: async () => {
      for (const h of [...live]) { live.delete(h); try { await mods.revert(h); } catch {} }
    },
    mods: mods && {
      list: mods.list,
      async preview(parts) {
        const res = await mods.preview(parts);
        const handle = res?.handle ?? null;
        if (handle != null) live.add(handle);
        emit({ type: "preview", handle, mod: res?.mod, parts });
        return { handle, applied: true };
      },
      async revert(handle) { live.delete(handle); return mods.revert(handle); },
      async save({ title }) {
        const res = await mods.save({ title });
        if (res && res.saved !== false) { live.clear(); emit({ type: "saved", mod: res }); }
        return res;
      },
    },
  };
}

const LABELS = new Map(TOOL_DEFS.map((t) => [t.name, t.label]));
// Tool names as the agent sees them (mcp__morse__web_inspect, mcp__rea__…,
// Write) → { name, label } in plain words for the overlay. `report` is shown
// through its own progress line, so its tool event is dropped.
function toolLabel({ name }) {
  const m = /^mcp__(morse|rea)__(.+)$/.exec(name || "");
  const server = m?.[1] || (LABELS.has(name) ? "morse" : null);
  const tool = m?.[2] || name;
  if (server === "morse") {
    if (tool === "report") return null;
    return { type: "tool", name: tool, label: LABELS.get(tool) || "Working" };
  }
  if (server === "rea") return { type: "tool", name: `rea.${tool}`, label: "Studying how the app works" };
  if (/^(Write|Edit|workspace_write)$/.test(tool)) return { type: "tool", name: tool, label: "Writing the feature's files" };
  if (/^(Read|workspace_read|workspace_list)$/.test(tool)) return { type: "tool", name: tool, label: "Reading the feature's files" };
  return { type: "tool", name: tool, label: "Working" };
}

// The Morse Backend's feature contract, its full-stack example, and the Morse
// skills, copied into the workspace: the agent's file tools reach nothing
// outside it. The skills come from src/agent/skills (one source of truth, so
// every file-workspace runner gets the same set); the API runner also appends
// their text to its system prompt.
async function placeReference(workspace) {
  const dir = path.join(workspace, ".reference");
  await fs.mkdir(dir, { recursive: true });
  await fs.cp(path.join(BACKEND_DIR, "README.md"), path.join(dir, "backend-README.md")).catch(() => {});
  await fs.cp(path.join(BACKEND_DIR, "examples", "send-later"), path.join(dir, "send-later"), { recursive: true, force: true }).catch(() => {});
  for (const { src, dest } of skillFiles()) {
    const abs = path.join(workspace, dest);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.cp(src, abs, { force: true }).catch(() => {});
  }
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}
async function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(tmp, file);
}

export default runAgent;
