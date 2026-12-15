// Morse's models with OpenAI's Responses API called from this computer, for
// development (OPENAI_API_KEY): Morse runs the tool loop itself (loop.js), in
// process, with the `morse` tools and the workspace file tools. Each model step
// is charged to the person's credits (src/account/credits.js).
//
// runOpenAI(ctx) -> Promise<{ input, summary, usage }>
//   input     the whole conversation in Responses form (for the next turn)
//   usage     { model, inputTokens, cachedTokens, cacheWriteTokens, outputTokens, credits, costUsd, steps }
//             (an error thrown after the first step carries it too, as err.usage,
//             since those steps were charged; running out of credits is
//             err.code "out_of_credits")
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
// Where the key comes from: the model's maker's (models.js PROVIDERS:
// OPENAI_API_KEY for OpenAI, ABLITERATION_API_KEY for Abliteration), or
// MORSE_MODELS_URL/KEY, any server with the Responses API shape, for every
// model. Each step's body is put in the maker's shape by requestFor. This runner is for development: for
// people signed in to a Morse account, runners/cloud.js sends each step to
// Morse's hosted server (cloud/), which holds the key and charges the account,
// and the app never sees a provider key. The tool loop is runners/loop.js.

import { skillsText } from "../skills/index.js";
import { developerMessage, stepTools, roleInstructionsText } from "../instructions.js";
import { DEFAULT_MODEL, MODELS, PROVIDERS, modelById, requestFor } from "../models.js";
import { runToolLoop } from "./loop.js";
import { wrapUpAt, budgetNote } from "../limits.js";

export { wrapUpAt, budgetNote };

export const name = "openai";
export { DEFAULT_MODEL };

// { baseUrl, key, server } for one model. ctx.baseUrl / ctx.apiKey (tests, a
// host) and MORSE_MODELS_URL win over the maker's own address.
export function endpointOf(ctx = {}, m) {
  const p = PROVIDERS[m?.provider] || PROVIDERS.openai;
  const server = ctx.baseUrl || process.env.MORSE_MODELS_URL || "";
  const baseUrl = (server || p.baseUrl).replace(/\/+$/, "");
  const key = ctx.apiKey || process.env.MORSE_MODELS_KEY || (!server && p.keyEnv ? process.env[p.keyEnv] : "") || "";
  return { baseUrl, key, server: !!server };
}

// Usable when any model on the list can run here.
export async function detect(opts = {}) {
  const ok = !!opts.apiKey || !!process.env.MORSE_MODELS_URL || !!process.env.MORSE_MODELS_KEY
    || MODELS.some((m) => m.available !== false && process.env[PROVIDERS[m.provider]?.keyEnv]);
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Morse's models aren't set up on this computer yet (no OPENAI_API_KEY or ABLITERATION_API_KEY)." };
}

// A busy or briefly unreachable model service (429, 5xx, a dropped
// connection) is marked retryable; the shared tool loop (loop.js) waits it out
// a few times before the run gives up: one overloaded moment used to end a run
// that had already built most of the feature.
export const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

async function call(ctx, end, body, signal) {
  const f = ctx.fetch || fetch;
  let res;
  try {
    res = await f(`${end.baseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${end.key || "morse"}` },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw Object.assign(new Error(`The model service couldn't be reached: ${e?.message || e}`), { retryable: true });
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data) {
    const msg = data?.error?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    const ra = Number(res.headers?.get?.("retry-after"));
    throw Object.assign(new Error(`The model service answered ${res.status}: ${msg}`), {
      retryable: RETRY_STATUS.has(res.status), ...(Number.isFinite(ra) && ra > 0 && { retryAfterMs: ra * 1000 }),
    });
  }
  if (data.error) throw new Error(data.error.message || "The model service returned an error.");
  return data;
}

export async function runOpenAI(ctx) {
  const { briefing, credits } = ctx;
  const model = ctx.model && modelById(ctx.model) ? ctx.model : DEFAULT_MODEL;
  const m = modelById(model);
  if (m.available === false) throw new Error(`${m.label} isn't available yet. Pick another model in Morse's settings.`);
  const end = endpointOf(ctx, m);
  if (!end.key && !end.server) throw new Error(`${m.label} isn't set up on this computer yet (no ${PROVIDERS[m.provider]?.keyEnv || "API key"}). Pick another model.`);
  // The main agent's instructions; a helper's come from its role (instructions.js ROLES).
  const systemPrompt = `${briefing}\n\n${skillsText()}`;
  const messages = new Map();
  const instructionsFor = (text) => { if (!messages.has(text)) messages.set(text, developerMessage(text)); return messages.get(text); };

  return runToolLoop({
    ...ctx, model, systemPrompt,
    async step({ input, signal, maxOutputTokens, role = "main", systemPrompt: text }) {
      if (credits && !(await credits.canSpend())) throw Object.assign(new Error("You're out of credits. Add credits in Morse's settings to keep going."), { code: "out_of_credits" });
      const res = await call(ctx, end, requestFor(m, {
        model, input: [instructionsFor(text || (role === "main" ? systemPrompt : roleInstructionsText(role))), ...input], tools: stepTools(role), store: false,
        include: ["reasoning.encrypted_content"], parallel_tool_calls: true,
        max_output_tokens: maxOutputTokens,
      }), signal);
      // Charged as soon as the step is known, so a long run can't outspend the balance.
      const usage = {
        inputTokens: res.usage?.input_tokens || 0,
        cachedTokens: res.usage?.input_tokens_details?.cached_tokens || 0,
        cacheWriteTokens: res.usage?.input_tokens_details?.cache_write_tokens || 0,
        outputTokens: res.usage?.output_tokens || 0,
      };
      const charged = credits ? (await credits.charge({ model, usage })).charged : undefined;
      return { output: res.output, status: res.status, usage, charged };
    },
  });
}

export default { name, detect, runOpenAI, DEFAULT_MODEL };
