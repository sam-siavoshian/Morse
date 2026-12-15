// The tool loop shared by the runners: openai.js (the app calls the model's
// maker itself, development) and cloud.js (Morse's hosted server calls the
// model and charges the account). What differs is one model step; running the
// tools stays here, on the person's computer.
//
// The loop itself is the agent framework's (@strands-agents/sdk Agent), with:
//   - Morse's tools and the workspace file tools, results fenced as app data;
//   - the context manager: big tool results are cut to a preview as they arrive,
//     older turns are summarized near the model's context window
//     (models.js contextWindow), and `retrieve_context` brings back an original;
//   - helpers: the `subagent` tool hands a self-contained task to a helper with
//     fixed instructions and fixed tools for its role (instructions.js ROLES),
//     several at once; helpers share this request's limits and credits;
//   - Morse's caps on one request (limits.js), checked on every model call by
//     the main agent and its helpers alike.
//
//   runToolLoop({ handlers, workspace, request, images?, history?, signal?, emit,
//                 maxSteps?, maxToolCalls?, maxToolCallsPerStep?, maxMs?,
//                 maxCredits?, maxOutputTokens?, model, step, systemPrompt?, contextWindow? })
//     contextWindow  overrides the model's (models.js contextWindow): tests, a host
//     -> Promise<{ input, summary, usage }>
//
//   step({ input, index, signal, maxOutputTokens, kind, role, systemPrompt })
//        -> { output, status, usage, charged?, balance? }
//     input   the conversation so far, in Responses form (no instructions in it)
//     index   this request's call number, unique across the main agent and its helpers
//     kind    "step" | "summary"     role  "main" | a helper's role
//     systemPrompt  the role's instructions (the local runner sends them; Morse's
//                   server builds its own from the role and ignores this)
//
// input (returned, and on errors as err.input) is the conversation to carry
// into a follow-up request: { strands: 1, messages }. history may be that, or
// a conversation saved in Responses form by an earlier version (migrated).
// usage: { model, inputTokens, cachedTokens, cacheWriteTokens, outputTokens,
// credits, costUsd, steps, balance? } for the whole request, helpers included.
// An error thrown after the first step carries the usage so far as err.usage.

import path from "node:path";
import { promises as fs } from "node:fs";
import { Agent, BeforeModelCallEvent, BeforeToolCallEvent, Message, TextBlock, tool } from "@strands-agents/sdk";
import { makeSubagent } from "@strands-agents/sdk/vended-tools/subagent";
import { Fixed, Inherit, Preset } from "@strands-agents/sdk/multiagent";
import { resultText, TOOL_DEFS, FILE_TOOLS } from "../tools.js";
import { wrapUpAt, budgetNote, LimitError } from "../limits.js";
import { ToolError, inWorkspace } from "../bridge.js";
import { contextWindowOf } from "../models.js";
import { ROLES, SUBAGENT_TOOL, roleInstructionsText } from "../instructions.js";
import { MorseModel, createRunState, withRetry, RETRY_DELAYS_MS } from "./morse-model.js";
import { imageData, repairMessages, responsesToMessages } from "./convert.js";

export { withRetry, RETRY_DELAYS_MS };

// The workspace file tools (their definitions are FILE_TOOLS in tools.js, which
// the hosted server lists too). They reach only the session's workspace, where
// the agent writes a backend feature's folder.
const MAX_FILE = 1024 * 1024;

export function fileHandlers(workspace) {
  return {
    async workspace_list({ dir = "." } = {}) {
      const root = inWorkspace(workspace, dir);
      const out = [];
      const walk = async (d) => {
        for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) await walk(p);
          else out.push(path.relative(workspace, p));
          if (out.length >= 500) return;
        }
      };
      await walk(root);
      return out;
    },
    async workspace_read({ path: p } = {}) {
      const abs = inWorkspace(workspace, p);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) throw new ToolError(`No file ${p} in your workspace.`);
      if (st.size > MAX_FILE) throw new ToolError(`${p} is larger than 1 MB.`);
      return fs.readFile(abs, "utf8");
    },
    async workspace_write({ path: p, content } = {}) {
      const abs = inWorkspace(workspace, p);
      if (abs === path.resolve(workspace)) throw new ToolError("Give a file path, not the workspace itself.");
      const text = String(content ?? "");
      if (text.length > MAX_FILE) throw new ToolError("Files are limited to 1 MB.");
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, text);
      return { written: p, bytes: Buffer.byteLength(text) };
    },
  };
}

// One tool result in Responses form: text for the model, plus an image it
// should look at. What came from the app is fenced as data (tools.js resultText).
export function resultOf(callId, value, tool_) {
  if (value && typeof value === "object" && value.__image) {
    return [
      { type: "function_call_output", call_id: callId, output: "The picture follows." },
      { role: "user", content: [{ type: "input_image", image_url: `data:${value.__image.mimeType};base64,${value.__image.data}` }] },
    ];
  }
  return [{ type: "function_call_output", call_id: callId, output: resultText(tool_, value) }];
}

// Morse's tools as the agent framework's tools. A result is fenced text (or a
// picture); an error is a fenced "Error: …" the model can read and act on.
function morseTools(handlers) {
  const out = new Map();
  for (const def of [...TOOL_DEFS, ...FILE_TOOLS]) {
    out.set(def.name, tool({
      name: def.name, description: def.description, inputSchema: def.inputSchema,
      callback: async (input) => {
        try {
          const fn = Object.hasOwn(handlers, def.name) ? handlers[def.name] : null;
          if (!fn) throw new ToolError(`Unknown tool: ${def.name}`);
          const value = await fn(input || {});
          if (value && typeof value === "object" && value.__image) {
            const img = imageData(`data:${value.__image.mimeType};base64,${value.__image.data}`);
            return img ? [{ type: "textBlock", text: "The picture follows." }, img].map(asBlock) : resultText(def.name, "Error: the picture couldn't be read.", { error: true });
          }
          return resultText(def.name, value);
        } catch (e) {
          return resultText(def.name, `Error: ${e?.message || String(e)}`, { error: true });
        }
      },
    }));
  }
  return out;
}
const asBlock = (b) => (b.type === "textBlock" ? new TextBlock(b.text) : imageBlock(b));
function imageBlock(data) {
  return Message.fromJSON({ role: "user", content: [data] }).content[0];
}

const LABELS = new Map(TOOL_DEFS.map((t) => [t.name, t.label]));

// Hooks every agent of the request gets: refuse calls over the caps (decided
// when the model asked for them, morse-model.js), and tell the person what's happening.
function wire(agent, run, onTool) {
  agent.addHook(BeforeToolCallEvent, (e) => {
    const id = e.toolUse?.toolUseId;
    if (run.refused.has(id)) { e.cancel = run.refused.get(id); run.refused.delete(id); return; }
    onTool(e.toolUse?.name, e.toolUse?.input);
  });
}

// Each helper's share of the request: enough to look into an app or build and
// test one feature, not enough to use up the request on its own.
export const HELPER_STEPS = 15;
const HELPER_WRAP = "You're nearly out of steps. Stop using tools and reply now with your report: what you found or built, what works, what doesn't, and what you'd do next.";
const HELPER_OUT = "Out of steps: this helper stopped before it reported.";

// The helpers: the framework's subagent tool, with a builder that ignores
// whatever the model might write and builds each helper from its role alone.
function helperTool({ run, tools, emit, modelId, contextWindow }) {
  const presets = Object.fromEntries(Object.entries(ROLES).map(([k, r]) => [k, new Preset({ description: r.description })]));
  const t = makeSubagent({
    presets, defaultPreset: "explore", maxDepth: 1,
    instructions: new Fixed(undefined), tools: new Fixed([]), model: new Inherit(), context: new Fixed("none"),
    description: SUBAGENT_TOOL.description,
    builder: (spec) => {
      const role = Object.hasOwn(ROLES, spec.agentType) ? spec.agentType : "explore";
      const child = new Agent({
        name: `morse-${role}`,
        model: new MorseModel({ run, role, modelId, contextWindowLimit: contextWindow }),
        systemPrompt: roleInstructionsText(role),
        tools: ROLES[role].tools.map((n) => tools.get(n)).filter(Boolean),
        contextManager: "auto", printer: false, retryStrategy: null,
      });
      // A helper has its own step cap inside the request's: two steps before it, a note to
      // report now; past it, its tool calls are refused with the same words; and a few
      // steps later the helper is stopped. (A helper once spent the whole request
      // re-testing one feature, and the run ended with nothing.)
      let used = 0;
      child.addHook(BeforeModelCallEvent, (e) => {
        used++;
        if (used === HELPER_STEPS - 1) child.messages.push(new Message({ role: "user", content: [new TextBlock(HELPER_WRAP)] }));
        if (used > HELPER_STEPS + 2) e.cancel = HELPER_OUT;
      });
      child.addHook(BeforeToolCallEvent, (e) => { if (used >= HELPER_STEPS) e.cancel = HELPER_WRAP; });
      const word = role === "backend" ? "Helper building the server part" : "Helper looking into the app";
      wire(child, run, (name) => { const label = LABELS.get(name); if (label) emit({ type: "progress", line: `${word}: ${label}` }); });
      return child;
    },
  });
  // The same schema Morse's server lists (instructions.js SUBAGENT_TOOL), word for word.
  t.toolSpec = { name: SUBAGENT_TOOL.name, description: SUBAGENT_TOOL.description, inputSchema: SUBAGENT_TOOL.inputSchema };
  return t;
}

// The conversation to carry on from: this format, or Responses form from an earlier version.
function restore(history) {
  if (Array.isArray(history)) return responsesToMessages(history);
  if (history && history.strands === 1 && Array.isArray(history.messages)) return repairMessages(history.messages);
  return [];
}
const saved = (agent) => ({ strands: 1, messages: repairMessages(agent.messages) });

const textOf = (message) => (message?.content || [])
  .filter((b) => b?.type === "textBlock").map((b) => b.text).join("").trim();

export async function runToolLoop(ctx) {
  const { handlers, workspace, request, images = [], history = [], signal, emit = () => {}, model, step } = ctx;
  const run = createRunState({ step, model, limits: ctx, signal, retryDelaysMs: ctx.retryDelaysMs, sleep: ctx.sleep });
  const tools = morseTools({ ...handlers, ...fileHandlers(workspace) });
  const contextWindow = Number.isFinite(ctx.contextWindow) && ctx.contextWindow > 0 ? ctx.contextWindow : contextWindowOf(model);
  const agent = new Agent({
    name: "morse",
    model: new MorseModel({ run, role: "main", modelId: model, contextWindowLimit: contextWindow }),
    messages: restore(history),
    tools: [...tools.values(), helperTool({ run, tools, emit, modelId: model, contextWindow })],
    ...(ctx.systemPrompt && { systemPrompt: ctx.systemPrompt }),
    contextManager: "auto", printer: false, retryStrategy: null,
  });
  wire(agent, run, (name, input) => emit({ type: "tool", name, input }));
  // Near the end of the step budget, say so: a run that spent its last steps
  // on extras ended with an error even though its feature already worked.
  let noted = false;
  agent.addHook(BeforeModelCallEvent, () => {
    const left = run.limit.limits.steps - run.limit.steps;
    if (noted || left !== wrapUpAt(run.limit.limits.steps)) return;
    noted = true;
    agent.messages.push(new Message({ role: "user", content: [new TextBlock(budgetNote(left))] }));
  });

  const prompt = [
    ...images.map((i) => imageData(`data:${i.mime};base64,${i.base64}`)).filter(Boolean).map(imageBlock),
    new TextBlock(String(request ?? "")),
  ];
  try {
    let result;
    const gen = agent.stream(prompt, { ...(signal && { cancelSignal: signal }) });
    for (;;) {
      const next = await gen.next();
      if (next.done) { result = next.value; break; }
    }
    if (signal?.aborted) throw new Error("Cancelled.");
    if (result?.stopReason === "cancelled") throw new Error("Cancelled.");
    return { input: saved(agent), summary: textOf(result?.lastMessage), usage: { ...run.usage } };
  } catch (e) {
    const err = unwrap(e, signal);
    if (run.usage.steps && !err.usage) err.usage = { ...run.usage };
    if (run.usage.steps && !err.input) err.input = saved(agent);
    throw err;
  }
}

// The framework may wrap what a model call threw; the caller wants Morse's own error back.
function unwrap(e, signal) {
  if (signal?.aborted) return Object.assign(new Error("Cancelled."), {});
  let x = e;
  for (let i = 0; i < 5 && x && !(x instanceof LimitError) && !x.code && !x.retryable && x.cause; i++) x = x.cause;
  return x instanceof Error ? x : new Error(String(x ?? e));
}

export default runToolLoop;
