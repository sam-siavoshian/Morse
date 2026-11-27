// The tool loop shared by the runners that drive OpenAI's Responses API from
// the app: openai.js (the app calls OpenAI itself, development) and cloud.js
// (Morse's hosted server calls OpenAI and charges the account). What differs
// is one model step; running the tools stays here, on the person's computer.
//
//   runToolLoop({ handlers, workspace, request, images?, history?, signal?, emit,
//                 maxSteps?, maxToolCalls?, maxToolCallsPerStep?, maxMs?,
//                 maxCredits?, maxOutputTokens?, model, step })
//     -> Promise<{ input, summary, usage }>
//
// The caps on one request (steps, tool calls, time, credits, output per turn)
// are src/agent/limits.js, checked here so every runner on this loop has them.
//
//   step({ input, index, signal, maxOutputTokens }) -> { output, status, usage, charged?, balance? }
//     input   the conversation so far, in Responses form (no instructions in it)
//     usage   this step's { inputTokens, cachedTokens, cacheWriteTokens, outputTokens }
//     charged credits this step cost, if the step charged them
//
// usage of the whole run: { model, inputTokens, cachedTokens, cacheWriteTokens,
// outputTokens, credits, costUsd, steps, balance? }. costUsd is what the steps
// cost at the provider's prices (models.js), added up step by step, since the
// long-context rate depends on each request's own size. An error thrown after
// the first step carries the usage so far as err.usage: those steps were charged.

import { resultText } from "../tools.js";
import { limiter, TOO_MANY_CALLS } from "../limits.js";
import { ToolError } from "../bridge.js";
import { fileHandlers } from "./api.js";
import { costUsd, modelById } from "../models.js";

// One tool result: text for the model, plus an image it should look at. What
// came from the app is fenced as data (tools.js resultText).
export function resultOf(callId, value, tool) {
  if (value && typeof value === "object" && value.__image) {
    return [
      { type: "function_call_output", call_id: callId, output: "The picture follows." },
      { role: "user", content: [{ type: "input_image", image_url: `data:${value.__image.mimeType};base64,${value.__image.data}` }] },
    ];
  }
  return [{ type: "function_call_output", call_id: callId, output: resultText(tool, value) }];
}

const round = (v) => Math.round(v * 100) / 100;

export async function runToolLoop(ctx) {
  const { handlers, workspace, request, images = [], history = [], signal, emit, model, step } = ctx;
  // Steps, tool calls, time and credits for this one request (limits.js).
  const limit = limiter({ steps: ctx.maxSteps, toolCalls: ctx.maxToolCalls, perStep: ctx.maxToolCallsPerStep, ms: ctx.maxMs, credits: ctx.maxCredits, outputTokens: ctx.maxOutputTokens });
  const all = { ...handlers, ...fileHandlers(workspace) };
  const usage = { model, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, credits: 0, costUsd: 0, steps: 0 };
  const priced = modelById(model)?.price ? modelById(model) : null;
  try {
    return await loop();
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    if (usage.steps && !err.usage) err.usage = { ...usage };
    throw err;
  }

  async function loop() {
    const input = [...history];
    const first = images.map((i) => ({ type: "input_image", image_url: `data:${i.mime};base64,${i.base64}` }));
    input.push({ role: "user", content: [...first, { type: "input_text", text: request }] });

    for (let index = 0; ; index++) {
      if (signal?.aborted) throw new Error("Cancelled.");
      limit.check({ credits: usage.credits });
      const res = await step({ input, index, signal, maxOutputTokens: limit.limits.outputTokens });

      const u = res.usage || {};
      usage.inputTokens += u.inputTokens || 0; usage.cachedTokens += u.cachedTokens || 0;
      usage.cacheWriteTokens += u.cacheWriteTokens || 0; usage.outputTokens += u.outputTokens || 0; usage.steps++;
      if (priced) usage.costUsd = Math.round((usage.costUsd + costUsd(priced, u)) * 1e6) / 1e6;
      if (Number.isFinite(res.charged)) usage.credits = round(usage.credits + res.charged);
      if (Number.isFinite(res.balance)) usage.balance = res.balance;

      const output = Array.isArray(res.output) ? res.output : [];
      input.push(...output);
      const calls = output.filter((o) => o.type === "function_call");
      if (!calls.length) {
        if (res.status === "incomplete") throw new Error("The model ran out of room for its reply.");
        const summary = output.filter((o) => o.type === "message")
          .flatMap((o) => o.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("").trim();
        return { input, summary, usage };
      }

      const parsed = calls.map((c) => {
        let args = {};
        try { args = c.arguments ? JSON.parse(c.arguments) : {}; } catch {}
        emit({ type: "tool", name: c.name, input: args });
        return args;
      });
      const allowed = limit.take(calls.length);
      const results = await Promise.all(calls.map(async (c, i) => {
        if (i >= allowed) return [{ type: "function_call_output", call_id: c.call_id, output: TOO_MANY_CALLS(limit.limits.perStep) }];
        try {
          const fn = Object.hasOwn(all, c.name) ? all[c.name] : null;
          if (!fn) throw new ToolError(`Unknown tool: ${c.name}`);
          return resultOf(c.call_id, await fn(parsed[i] || {}), c.name);
        } catch (e) {
          return [{ type: "function_call_output", call_id: c.call_id, output: resultText(c.name, `Error: ${e?.message || String(e)}`, { error: true }) }];
        }
      }));
      // Results first, then any pictures they carried (a user turn can't sit between a call and its result).
      const flat = results.flat();
      input.push(...flat.filter((r) => r.type === "function_call_output"), ...flat.filter((r) => r.role === "user"));
    }
  }
}

export default runToolLoop;
