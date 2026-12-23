// src/agent: runs Morse's models on one request, with Morse's own tool loop.
//
//   runAgent({ request, attachments?, deps, signal?, model? }) -> AgentRun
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
//   ask({ question, choices })    asks the person; resolves with the answer
//   hasPreview()?                 whether a change is on the app now (build-only.js's delivery check)
//   model?                        the model picked in the overlay's model menu
//   account?, cloudUrl?           the Morse account and Morse's server: with both (or
//                                 MORSE_CLOUD_URL), each step runs through the server (runners/cloud.js)
//   openaiKey?, modelsUrl?        development only: OPENAI_API_KEY on this computer (runners/openai.js)
//
// Events: ready · progress { line } · tool { name, label } · preview { handle, mod, parts }
//         · saved { mod } · done { summary, usage? } · error { message, code?, usage? } · exit { code, reason }
// The stream ends after `exit`.
//
// One run is one request. A follow-up request in the same session is another
// runAgent call with the same workspace, and carries the earlier conversation.
//
// Morse uses only OpenAI's models, as Morse's models: through Morse's server
// when the person is signed in (runners/cloud.js), or, for development, with
// OPENAI_API_KEY on this computer (runners/openai.js). Both share one tool
// loop (runners/loop.js); the tools run here, on the person's own app.

import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { paths } from "../shared/paths.js";
import { buildBriefing } from "./briefing.js";
import { createToolHandlers } from "./bridge.js";
import { TOOL_DEFS, MAX_IMAGE_BASE64_CHARS } from "./tools.js";
import { createChannel } from "./runners/channel.js";
import openai from "./runners/openai.js";
import cloud from "./runners/cloud.js";
import { briefingContext } from "./instructions.js";
import { fitImage } from "../shared/image.js";

export { buildBriefing } from "./briefing.js";
export { createToolHandlers } from "./bridge.js";
export { TOOL_DEFS, TOOL_NAMES } from "./tools.js";

const BACKEND_DIR = fileURLToPath(new URL("../../backend/", import.meta.url));

// Through Morse's server when the person is signed in to their Morse account
// and the server is set up (MORSE_CLOUD_URL): the server holds the OpenAI key
// and charges the account. Without that, an OPENAI_API_KEY on this computer
// runs them locally (development).
async function chooseRunner(opts = {}, deps = {}) {
  const usable = (d) => d.installed && d.signedIn;
  const c = await cloud.detect({ url: deps.cloudUrl, account: deps.account });
  if (usable(c)) return { name: "openai", info: c, cloud: true };
  const o = await openai.detect(opts.openai);
  if (usable(o)) return { name: "openai", info: o };
  // Set up but signed out: the overlay offers to sign in (code signed_out).
  if (c.installed) throw Object.assign(new Error(c.reason), { code: "signed_out" });
  throw new Error(o.reason);
}

// Which cap stopped a request, if one did: Morse's own (limits.js, when the
// caller set one) or one Morse's server answered with.
const SERVER_CAPS = { max_steps: "steps", max_request_credits: "credits", max_summaries: "summaries" };
const limitOf = (e) => (e?.name === "LimitError" ? e.code : SERVER_CAPS[e?.code] || null);

export function runAgent({ request, attachments = [], deps, signal, model } = {}) {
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
      reason = await start({ request: String(request), attachments, deps, model, signal: ac.signal, emit, previews });
    } catch (e) {
      reason = ac.signal.aborted ? "abort" : null;
      emit({ type: "error", message: ac.signal.aborted ? "Cancelled." : e?.message || String(e),
        ...((e?.code === "out_of_credits" || e?.code === "signed_out") && { code: e.code }),
        // A request stopped at a cap, its own (limits.js) or the server's: which one.
        ...(limitOf(e) && { limit: limitOf(e) }), ...(e?.usage && { usage: e.usage }) });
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
async function start({ request, attachments, deps, model, signal, emit, previews }) {
  const workspace = path.resolve(deps.workspace || path.join(paths.work, deps.sessionId || crypto.randomUUID()));
  await fs.mkdir(workspace, { recursive: true });
  await placeReference(workspace);
  const stateFile = `${workspace}.agent.json`; // beside the workspace, out of the agent's reach
  const state = await readJson(stateFile) || { history: [] };

  const chosen = await chooseRunner(deps.detectOpts, deps);
  if (signal.aborted) throw new Error("Cancelled.");
  model ??= deps.model;

  const savedMods = typeof deps.mods?.list === "function" ? await deps.mods.list().catch(() => []) : [];
  const briefing = buildBriefing({ target: deps.target, dossier: deps.dossier, mods: savedMods });
  // A picture the person attached: at most the size the model uses, so a big one
  // doesn't fail the run at Morse's server (src/shared/image.js).
  const images = (await Promise.all((attachments || [])
    .map((a) => ({ mime: a?.mime || a?.mimeType || "image/png", base64: a?.base64 || a?.data }))
    .filter((a) => typeof a.base64 === "string" && /^image\/(png|jpeg|gif|webp)$/.test(a.mime))
    .map((a) => fitImage(a).catch(() => a))))
    .filter((a) => a.base64.length <= MAX_IMAGE_BASE64_CHARS);

  const handlers = createToolHandlers({ ...deps, workspace, emit, mods: previews.mods, signal });
  const toolEvent = (e) => (e.type === "tool" ? toolLabel(e) : e);
  const out = (e) => { const x = toolEvent(e); if (x) emit(x); };
  const saveState = (extra) => writeJson(stateFile, { ...state, ...extra, runner: chosen.name, history: [...state.history, request].slice(-20) });

  if (chosen.cloud) {
    emit({ type: "ready", runner: "openai", model: model || openai.DEFAULT_MODEL, via: "cloud" });
    // The server builds the instructions from these facts; the app sends no instructions.
    let result;
    try {
      result = await cloud.runCloud({
        handlers, workspace, request, images, history: state.input || [],
        context: briefingContext({ target: deps.target, dossier: deps.dossier, mods: savedMods }),
        model, signal, emit: out, account: deps.account, url: deps.cloudUrl, fetch: deps.fetch, hasPreview: deps.hasPreview, ...deps.limits,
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

  emit({ type: "ready", runner: "openai", model: model || openai.DEFAULT_MODEL });
  let result;
  try {
    result = await openai.runOpenAI({
      handlers, workspace, briefing, request, images, history: state.input || [],
      model, signal, emit: out, credits: deps.credits, apiKey: deps.openaiKey, baseUrl: deps.modelsUrl, fetch: deps.fetch, hasPreview: deps.hasPreview, ...deps.limits,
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
      // meta: the mod's scope, other apps (targets) and routes, passed on whole.
      async preview(parts, meta) {
        const res = await mods.preview(parts, meta);
        const handle = res?.handle ?? null;
        if (handle != null) live.add(handle);
        emit({ type: "preview", handle, mod: res?.mod, parts });
        // Whether the change was found on the page (mod.find), and why nobody can see it yet: the model fixes or says so.
        return { handle, applied: true, ...(res?.find && { find: res.find }), ...(res?.unseen && { unseen: res.unseen }) };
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
// Tool names → { name, label } in plain words for the overlay. `report` and
// `plan` show through their own events (a progress line, the steps), so their
// tool events are dropped.
function toolLabel({ name }) {
  const tool = name || "";
  if (tool === "report" || tool === "plan") return null;
  if (LABELS.has(tool)) return { type: "tool", name: tool, label: LABELS.get(tool) || "Working" };
  if (tool === "workspace_write" || tool === "workspace_edit") return { type: "tool", name: tool, label: "Writing the feature's files" };
  if (tool === "workspace_read" || tool === "workspace_list" || tool === "workspace_search") return { type: "tool", name: tool, label: "Reading the feature's files" };
  // The loop's own tools (runners/loop.js): helpers, and reading back older work.
  if (tool === "subagent") return { type: "tool", name: tool, label: "Starting a helper" };
  if (tool === "retrieve_context") return { type: "tool", name: tool, label: "Reading back earlier work" };
  return { type: "tool", name: tool, label: "Working" };
}

// The Morse Backend's feature contract and its full-stack examples, copied into
// the workspace, where workspace_read reaches them: send-later (routes, a
// database, a scheduled job, pushes) and lyrics (the app's audio transcribed
// into timed lines). The skills are in the model's instructions
// (skills/index.js skillsText), not files.
export const REFERENCE_EXAMPLES = ["send-later", "lyrics"];
async function placeReference(workspace) {
  const dir = path.join(workspace, ".reference");
  await fs.mkdir(dir, { recursive: true });
  await fs.cp(path.join(BACKEND_DIR, "README.md"), path.join(dir, "backend-README.md")).catch(() => {});
  for (const ex of REFERENCE_EXAMPLES) {
    await fs.cp(path.join(BACKEND_DIR, "examples", ex), path.join(dir, ex), { recursive: true, force: true }).catch(() => {});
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
