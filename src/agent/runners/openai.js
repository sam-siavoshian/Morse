// Morse's own models, on credits: Morse runs the tool loop itself over the
// Responses API (OpenAI's, and Abliteration's copy of it), in process, with the same `morse` tools and workspace file
// tools as the API runner (runners/api.js). The person brings no agent and no
// key; each model step is charged to their credits (src/billing/credits.js).
//
// runOpenAI(ctx) -> Promise<{ input, summary, usage }>
//   input     the whole conversation in Responses form (for the next turn)
//   usage     { model, inputTokens, cachedTokens, outputTokens, credits }
//   ctx: { handlers, workspace, briefing, request, images, history?, model?,
//          credits?, apiKey?, baseUrl?, fetch?, signal?, emit, maxSteps? }
//
// Where a model runs: its maker's address and key (models.js PROVIDERS:
// OPENAI_API_KEY for OpenAI, ABLITERATION_API_KEY for Abliteration). When
// Morse's server holds the keys and the balance, MORSE_MODELS_URL points every
// model at it instead (same Responses API shape), and the app never sees a
// provider key.

import { TOOL_DEFS, boundText } from "../tools.js";
import { ToolError } from "../bridge.js";
import { skillsText } from "../skills/index.js";
import { FILE_TOOLS, fileHandlers } from "./api.js";
import { DEFAULT_MODEL, MODELS, PROVIDERS, modelById } from "../models.js";

export const name = "openai";
export { DEFAULT_MODEL };

// { baseUrl, key, provider } for one model. ctx.baseUrl / ctx.apiKey (tests,
// a host) and MORSE_MODELS_URL win over the maker's own address.
function endpointOf(ctx = {}, m) {
  const p = PROVIDERS[m?.provider] || PROVIDERS.openai;
  const server = ctx.baseUrl || process.env.MORSE_MODELS_URL;
  const baseUrl = (server || p.baseUrl || PROVIDERS.openai.baseUrl).replace(/\/+$/, "");
  const key = ctx.apiKey || process.env.MORSE_MODELS_KEY || (!server && p.keyEnv ? process.env[p.keyEnv] : "") || "";
  return { baseUrl, key, provider: m?.provider || "openai", server: !!server };
}

// Signed in when any model on the list can run here.
export async function detect(opts = {}) {
  const ok = !!opts.apiKey || !!process.env.MORSE_MODELS_URL || !!process.env.MORSE_MODELS_KEY
    || MODELS.some((m) => m.available !== false && process.env[PROVIDERS[m.provider]?.keyEnv]);
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Morse's models aren't set up on this computer yet (no OPENAI_API_KEY or ABLITERATION_API_KEY)." };
}

// What a model that can't see pictures gets in place of each one.
const NO_PICTURE = { type: "input_text", text: "[A picture was here. This model can't look at pictures, so work from the text.]" };
function withoutPictures(items) {
  return items.map((it) => (Array.isArray(it?.content) && it.content.some((c) => c?.type === "input_image")
    ? { ...it, content: it.content.map((c) => (c?.type === "input_image" ? NO_PICTURE : c)) }
    : it));
}

function toolList() {
  return [...TOOL_DEFS, ...FILE_TOOLS].map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema }));
}

// One tool result: text for the model, plus an image it should look at.
function resultOf(callId, value) {
  if (value && typeof value === "object" && value.__image) {
    return [
      { type: "function_call_output", call_id: callId, output: "The picture follows." },
      { role: "user", content: [{ type: "input_image", image_url: `data:${value.__image.mimeType};base64,${value.__image.data}` }] },
    ];
  }
  return [{ type: "function_call_output", call_id: callId, output: boundText(value === undefined ? null : value) }];
}

async function call(ctx, end, body, signal) {
  const f = ctx.fetch || fetch;
  const res = await f(`${end.baseUrl}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${end.key || "morse"}` },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data) {
    const msg = data?.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    throw new Error(`The model service answered ${res.status}: ${msg}`);
  }
  if (data.error) throw new Error(data.error.message || "The model service returned an error.");
  return data;
}

export async function runOpenAI(ctx) {
  const { handlers, workspace, briefing, request, images = [], history = [], signal, emit, maxSteps = 60, credits } = ctx;
  const model = ctx.model && modelById(ctx.model) ? ctx.model : DEFAULT_MODEL;
  const m = modelById(model);
  if (m.available === false) throw new Error(`${m.label} isn't available yet. Pick another model in Morse's settings.`);
  const end = endpointOf(ctx, m);
  if (!end.key && !end.server) throw new Error(`${m.label} isn't set up on this computer yet (no ${PROVIDERS[m.provider]?.keyEnv || "API key"}). Pick another model.`);
  const sees = m.vision !== false;
  const all = { ...handlers, ...fileHandlers(workspace) };
  const tools = toolList();
  const instructions = `${briefing}\n\n${skillsText()}`;
  const usage = { model, inputTokens: 0, cachedTokens: 0, outputTokens: 0, credits: 0 };

  const input = [...history];
  const first = images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.base64}` }));
  input.push({ role: "user", content: [...first, { type: "input_text", text: request }] });

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw new Error("Cancelled.");
    if (credits && !(await credits.canSpend())) throw new Error("You're out of credits. Add credits in Morse's settings to keep going.");

    // OpenAI: nothing stored on its side, so the reasoning comes back encrypted
    // and goes out again with the next step. Abliteration's Responses API is
    // stateless and documents only model, input, instructions, tools (and a
    // few more), so it gets just those, without earlier reasoning items (they
    // are optional, and one OpenAI encrypted can't be read anywhere else).
    const sent = sees ? input : withoutPictures(input);
    const body = end.provider === "openai" || end.server
      ? { model, instructions, input: sent, tools, store: false, include: ["reasoning.encrypted_content"], parallel_tool_calls: true }
      : { model, instructions, input: sent.filter((it) => it?.type !== "reasoning"), tools };
    const res = await call(ctx, end, body, signal);

    // Charge for this step as soon as it is known, so a long run can't outspend the balance.
    const u = {
      inputTokens: res.usage?.input_tokens || 0,
      cachedTokens: res.usage?.input_tokens_details?.cached_tokens || 0,
      outputTokens: res.usage?.output_tokens || 0,
    };
    usage.inputTokens += u.inputTokens; usage.cachedTokens += u.cachedTokens; usage.outputTokens += u.outputTokens;
    if (credits) {
      const { charged } = await credits.charge({ model, usage: u });
      usage.credits = Math.round((usage.credits + charged) * 100) / 100;
    }

    const output = Array.isArray(res.output) ? res.output : [];
    input.push(...output);
    const calls = output.filter((o) => o.type === "function_call");
    if (!calls.length) {
      if (res.status === "incomplete") throw new Error("The model ran out of room for its reply.");
      const summary = output.filter((o) => o.type === "message")
        .flatMap((o) => o.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("").trim();
      return { input, summary, usage };
    }

    for (const c of calls) {
      let args = {};
      try { args = c.arguments ? JSON.parse(c.arguments) : {}; } catch {}
      c._args = args;
      emit({ type: "tool", name: c.name, input: args });
    }
    const results = await Promise.all(calls.map(async (c) => {
      try {
        const fn = Object.hasOwn(all, c.name) ? all[c.name] : null;
        if (!fn) throw new ToolError(`Unknown tool: ${c.name}`);
        return resultOf(c.call_id, await fn(c._args || {}));
      } catch (e) {
        return [{ type: "function_call_output", call_id: c.call_id, output: `Error: ${e?.message || String(e)}` }];
      }
    }));
    for (const c of calls) delete c._args;
    // Results first, then any pictures they carried (a user turn can't sit between a call and its result).
    const flat = results.flat();
    input.push(...flat.filter((r) => r.type === "function_call_output"), ...flat.filter((r) => r.role === "user"));
  }
  throw new Error(`The agent used all ${maxSteps} steps without finishing.`);
}

export default { name, detect, runOpenAI, DEFAULT_MODEL };
