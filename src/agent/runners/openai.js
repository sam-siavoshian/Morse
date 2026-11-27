// Morse's own models, on credits: Morse runs the tool loop itself over OpenAI's
// Responses API, in process, with the same `morse` tools and workspace file
// tools as the API runner (runners/api.js). The person brings no agent and no
// key; each model step is charged to their credits (src/billing/credits.js).
//
// runOpenAI(ctx) -> Promise<{ input, summary, usage }>
//   input     the whole conversation in Responses form (for the next turn)
//   usage     { model, inputTokens, cachedTokens, cacheWriteTokens, outputTokens, credits }
//   ctx: { handlers, workspace, briefing, request, images, history?, model?,
//          credits?, apiKey?, baseUrl?, fetch?, signal?, emit, maxSteps? }
//
// Caching: every step resends the tools, Morse's instructions and the whole
// conversation so far, and OpenAI caches the repeated prefix on its own (cache
// reads cost a tenth of input, writes 1.25x). The instructions go first in
// `input` as a developer message, not in the top-level `instructions` field:
// models from GPT-6.2 on put top-level instructions after the input and bill
// them uncached on every step (OpenAI's prompt caching guide; measured on
// gpt-6.2-sol, ~7,700 of ~13,000 tokens per step missed the cache that way).
// The developer message is added per request and never saved in `input`.
//
// Where the key comes from: OPENAI_API_KEY today. When Morse's server holds
// the key and the balance, MORSE_MODELS_URL points this runner at it instead
// (same Responses API shape), and the app never sees a provider key.

import { TOOL_DEFS, resultText } from "../tools.js";
import { ToolError } from "../bridge.js";
import { skillsText } from "../skills/index.js";
import { FILE_TOOLS, fileHandlers } from "./api.js";
import { DEFAULT_MODEL, modelById } from "../models.js";
import { limiter, TOO_MANY_CALLS } from "../limits.js";

export const name = "openai";
export { DEFAULT_MODEL };

const baseUrlOf = (ctx = {}) => (ctx.baseUrl || process.env.MORSE_MODELS_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const keyOf = (ctx = {}) => ctx.apiKey || process.env.MORSE_MODELS_KEY || process.env.OPENAI_API_KEY;

export async function detect(opts = {}) {
  const ok = !!keyOf(opts) || !!process.env.MORSE_MODELS_URL;
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Morse's models aren't set up on this computer yet (no OPENAI_API_KEY)." };
}

function toolList() {
  return [...TOOL_DEFS, ...FILE_TOOLS].map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema }));
}

// One tool result: text for the model, plus an image it should look at.
function resultOf(callId, value, tool) {
  if (value && typeof value === "object" && value.__image) {
    return [
      { type: "function_call_output", call_id: callId, output: "The picture follows." },
      { role: "user", content: [{ type: "input_image", image_url: `data:${value.__image.mimeType};base64,${value.__image.data}` }] },
    ];
  }
  return [{ type: "function_call_output", call_id: callId, output: resultText(tool, value) }];
}

async function call(ctx, body, signal) {
  const f = ctx.fetch || fetch;
  const res = await f(`${baseUrlOf(ctx)}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${keyOf(ctx) || "morse"}` },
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
  const { handlers, workspace, briefing, request, images = [], history = [], signal, emit, credits } = ctx;
  // Steps, tool calls, time and credits for this one request (limits.js).
  const limit = limiter({ steps: ctx.maxSteps, toolCalls: ctx.maxToolCalls, perStep: ctx.maxToolCallsPerStep, ms: ctx.maxMs, credits: ctx.maxCredits, outputTokens: ctx.maxOutputTokens });
  const model = ctx.model && modelById(ctx.model) ? ctx.model : DEFAULT_MODEL;
  const m = modelById(model);
  if (m.available === false) throw new Error(`${m.label} isn't available yet. Pick another model in Morse's settings.`);
  const all = { ...handlers, ...fileHandlers(workspace) };
  const tools = toolList();
  const instructions = { role: "developer", content: [{ type: "input_text", text: `${briefing}\n\n${skillsText()}` }] };
  const usage = { model, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, credits: 0 };

  const input = [...history];
  const first = images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.base64}` }));
  input.push({ role: "user", content: [...first, { type: "input_text", text: request }] });

  for (;;) {
    if (signal?.aborted) throw new Error("Cancelled.");
    limit.check({ credits: usage.credits });
    if (credits && !(await credits.canSpend())) throw new Error("You're out of credits. Add credits in Morse's settings to keep going.");

    const res = await call(ctx, {
      model, input: [instructions, ...input], tools, store: false,
      include: ["reasoning.encrypted_content"], parallel_tool_calls: true,
      max_output_tokens: limit.limits.outputTokens,
    }, signal);

    // Charge for this step as soon as it is known, so a long run can't outspend the balance.
    const u = {
      inputTokens: res.usage?.input_tokens || 0,
      cachedTokens: res.usage?.input_tokens_details?.cached_tokens || 0,
      cacheWriteTokens: res.usage?.input_tokens_details?.cache_write_tokens || 0,
      outputTokens: res.usage?.output_tokens || 0,
    };
    usage.inputTokens += u.inputTokens; usage.cachedTokens += u.cachedTokens; usage.cacheWriteTokens += u.cacheWriteTokens;
    usage.outputTokens += u.outputTokens;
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
    const allowed = limit.take(calls.length);
    const results = await Promise.all(calls.map(async (c, i) => {
      if (i >= allowed) return [{ type: "function_call_output", call_id: c.call_id, output: TOO_MANY_CALLS(limit.limits.perStep) }];
      try {
        const fn = Object.hasOwn(all, c.name) ? all[c.name] : null;
        if (!fn) throw new ToolError(`Unknown tool: ${c.name}`);
        return resultOf(c.call_id, await fn(c._args || {}), c.name);
      } catch (e) {
        return [{ type: "function_call_output", call_id: c.call_id, output: resultText(c.name, `Error: ${e?.message || String(e)}`, { error: true }) }];
      }
    }));
    for (const c of calls) delete c._args;
    // Results first, then any pictures they carried (a user turn can't sit between a call and its result).
    const flat = results.flat();
    input.push(...flat.filter((r) => r.type === "function_call_output"), ...flat.filter((r) => r.role === "user"));
  }
}

export default { name, detect, runOpenAI, DEFAULT_MODEL };
