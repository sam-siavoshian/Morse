// One of Morse's models as the agent framework (@strands-agents/sdk) sees it.
// Every call is one step through the runner's transport: Morse's server
// (runners/cloud.js) or, for development, the model's maker (runners/openai.js).
// The main agent and its helpers each get a MorseModel, all on one RunState, so
// the request's limits, credits and step numbers are shared by all of them.
//
//   createRunState({ step, model, limits, signal, retryDelaysMs?, sleep? }) → run
//     step({ input, index, signal, maxOutputTokens, kind, role, systemPrompt })
//          → { output, status, usage, charged?, balance? }   (the transport)
//   new MorseModel({ run, role = "main", modelId, contextWindowLimit })
//
// kind: "step" (a turn of the agent: counts toward the step limit) or
// "summary" (older turns summarized by the context manager: costs credits,
// isn't a step). role: "main", or a helper's role (instructions.js ROLES).

import { Model } from "@strands-agents/sdk";
import { limiter, TOO_MANY_CALLS } from "../limits.js";
import { costUsd, modelById } from "../models.js";
import { messagesToResponses, outputToEvents, REASONING_PROVIDER } from "./convert.js";

export const RETRY_DELAYS_MS = [2000, 6000, 15000, 30000];

// Run fn, and again after each delay while it fails with err.retryable. A
// retryAfterMs on the error (the service's Retry-After) wins, up to a minute.
export async function withRetry(fn, { signal, delays = RETRY_DELAYS_MS, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((r, j) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); j(new Error("Cancelled.")); }, { once: true });
  }));
  for (let attempt = 0; ; attempt++) {
    try { return await fn(attempt); }
    catch (e) {
      if (signal?.aborted || !e?.retryable || attempt >= delays.length) throw e;
      await wait(Number.isFinite(e.retryAfterMs) ? Math.min(e.retryAfterMs, 60_000) : delays[attempt]);
    }
  }
}

const round = (v) => Math.round(v * 100) / 100;

/** What one request shares across the main agent and its helpers. */
export function createRunState({ step, model, limits = {}, signal, retryDelaysMs, sleep } = {}) {
  const limit = limiter({ steps: limits.maxSteps, toolCalls: limits.maxToolCalls, perStep: limits.maxToolCallsPerStep, ms: limits.maxMs, credits: limits.maxCredits, outputTokens: limits.maxOutputTokens });
  const priced = modelById(model)?.price ? modelById(model) : null;
  const usage = { model, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, credits: 0, costUsd: 0, steps: 0 };
  let index = 0;
  return {
    step, model, limit, signal, usage, retryDelaysMs, sleep,
    refused: new Map(),     // toolUseId → why it isn't run (over the per-step or per-request cap)
    nextIndex: () => index++,
    account(res, kind) {
      const u = res?.usage || {};
      usage.inputTokens += u.inputTokens || 0; usage.cachedTokens += u.cachedTokens || 0;
      usage.cacheWriteTokens += u.cacheWriteTokens || 0; usage.outputTokens += u.outputTokens || 0;
      if (kind === "step") usage.steps++;
      if (priced) usage.costUsd = Math.round((usage.costUsd + costUsd(priced, u)) * 1e6) / 1e6;
      if (Number.isFinite(res?.charged)) usage.credits = round(usage.credits + res.charged);
      if (Number.isFinite(res?.balance)) usage.balance = res.balance;
    },
  };
}

const promptText = (p) => (typeof p === "string" ? p
  : Array.isArray(p) ? p.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "");

export class MorseModel extends Model {
  constructor({ run, role = "main", modelId, contextWindowLimit, maxTokens } = {}) {
    super();
    if (!run) throw new Error("MorseModel needs the run's state.");
    this.run = run;
    this.role = role;
    this.config = {
      modelId: modelId || run.model, ...(contextWindowLimit && { contextWindowLimit }), ...(maxTokens && { maxTokens }),
      // Reasoning tagged "morse" (convert.js) reaches this model; the framework drops tagged reasoning a model doesn't claim.
      // Morse's server and the local runner put the instructions first themselves; the framework doesn't summarize server-side.
      modelInfo: { capabilities: { reasoningProvider: REASONING_PROVIDER, serverSideSummary: false, stateful: false } },
    };
    this._summarizing = 0;
  }

  updateConfig(c) { this.config = { ...this.config, ...c }; }
  getConfig() { return { ...this.config }; }

  // The context manager summarizes older turns through stream(): those calls are "summary" steps.
  async summarize(messages, options) {
    this._summarizing++;
    try { return await super.summarize(messages, options); }
    finally { this._summarizing--; }
  }

  async *stream(messages, options = {}) {
    const run = this.run;
    const kind = this._summarizing ? "summary" : "step";
    const signal = options.cancelSignal || run.signal;
    if (signal?.aborted || run.signal?.aborted) throw new Error("Cancelled.");
    // The request's caps: a step uses one of its steps; a summary only spends.
    if (kind === "step") run.limit.check({ credits: run.usage.credits });
    else run.limit.checkBudget({ credits: run.usage.credits });
    const index = run.nextIndex();
    const input = messagesToResponses(messages, { modelId: this.config.modelId });
    const res = await withRetry(() => run.step({
      input, index, signal, kind, role: this.role,
      maxOutputTokens: run.limit.limits.outputTokens, systemPrompt: promptText(options.systemPrompt),
    }), { signal, delays: run.retryDelaysMs, sleep: run.sleep });
    run.account(res, kind);

    const output = Array.isArray(res?.output) ? res.output : [];
    const calls = output.filter((o) => o?.type === "function_call");
    if (kind === "step" && !calls.length && res?.status === "incomplete") throw new Error("The model ran out of room for its reply.");
    if (calls.length) {
      // At most perStep calls run from one turn, and the request has its own cap: the rest get a short refusal.
      const allowed = run.limit.take(calls.length);
      for (const c of calls.slice(allowed)) run.refused.set(c.call_id, TOO_MANY_CALLS(run.limit.limits.perStep));
    }
    for (const e of outputToEvents(output, { status: res?.status, usage: res?.usage, modelId: this.config.modelId })) yield e;
  }
}

export default MorseModel;
