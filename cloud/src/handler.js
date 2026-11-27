// Morse's hosted server: the model side of the agent's loop. The app runs the
// tools on the person's computer and sends each step here; the server builds
// Morse's instructions itself, calls the model's maker (OpenAI or
// Abliteration) with its own key, charges the step to the person's account,
// and keeps the limits (src/config.js).
//
//   const handle = createHandler({ limits, store, verify, accounts, respond, responders?, now?, log? })
//     respond      OpenAI's responder (src/openai.js createResponder)
//     responders   { [provider]: responder } for the other makers in
//                  src/agent/models.js PROVIDERS (abliteration). A model whose
//                  maker has none here is refused before anything is charged.
//   await handle(event) -> { statusCode, headers, body }
//
// event is a Lambda Function URL event (payload 2.0); src/local.js makes the
// same from a plain HTTP request.
//
// Routes:
//   POST /v1/step     one model step                 (sign-in required)
//   POST /v1/run/end  { runId }: the request is over; give back its slot
//   GET  /v1/health   { ok: true }                   (no sign-in; per-IP limited)
//
// A step's answer: { runId, step, output, status, usage, charged, balance }
//   output   the model's output items (tool calls, messages, reasoning), for the app
//            to add to its conversation
//   usage    { inputTokens, cachedTokens, cacheWriteTokens, outputTokens } of this step
//   charged  credits this step cost; balance what's left after it
// A refusal: { error: { code, message } } with a 4xx/5xx status, and
// Retry-After when trying later helps. The app shows `message` as it is.
//
// The same step (runId + step) sent again gets the same answer and is charged
// once: the answer is kept for a day (store), and the ledger takes one charge
// per step id (charge_credits in Supabase).

import crypto from "node:crypto";
import zlib from "node:zlib";
import { Refusal, refuse } from "./errors.js";
import { readBody, checkStep } from "./validate.js";
import { createGuard } from "./guard.js";
import { silent } from "./log.js";
import { instructionsText, developerMessage, modelTools, briefingContext } from "../../src/agent/instructions.js";
import { creditsFor, costUsd, modelById, requestFor } from "../../src/agent/models.js";

const json = (statusCode, value, headers = {}) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  body: JSON.stringify(value),
});

function refusal(e) {
  return json(e.status, { error: { code: e.code, message: e.message } }, e.retryAfter ? { "retry-after": String(e.retryAfter) } : {});
}

const bearer = (headers = {}) => {
  const h = headers.authorization || headers.Authorization || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
};

// OpenAI's per-user abuse signal: a stable, one-way id, never the account id itself.
const safetyId = (userId) => crypto.createHash("sha256").update(`morse:${userId}`).digest("hex").slice(0, 32);

export function createHandler({ limits, store, verify, accounts, respond, responders = {}, now = () => Date.now(), log = silent }) {
  const guard = createGuard({ store, limits, now });
  const tools = modelTools();

  async function signedIn(event, ip) {
    const token = bearer(event.headers);
    try {
      if (!token) throw refuse.signIn();
      return await verify(token);
    } catch (e) {
      await guard.ip(ip);          // throws ipRate past the limit
      throw e instanceof Refusal ? e : refuse.signIn();
    }
  }

  async function step(event, ip) {
    const t0 = now();
    const user = await signedIn(event, ip);
    const s = checkStep(readBody(event, limits), limits);
    const { userId } = user;
    const key = `step#${userId}#${s.runId}#${s.step}`;
    const base = { userId, runId: s.runId, step: s.step, model: s.model };
    const m = modelById(s.model);
    const send = responders[m.provider] || (m.provider === "openai" ? respond : null);
    if (!send) throw refuse.model(m.label);

    // A retry of a step that already ran: its answer, no second charge.
    const seen = await guard.peek(key);
    if (seen?.state === "done") {
      if (!seen.body) throw refuse.stepGone();
      log({ event: "step", ...base, status: 200, cached: true });
      return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: zlib.gunzipSync(seen.body).toString("utf8") };
    }
    if (seen?.state === "running" && seen.claimUntil > now()) throw refuse.stepRunning();

    await guard.rate(userId, { newRun: s.step === 0 });
    const account = await accounts.state(userId);
    if (!account.exists) throw refuse.noAccount();
    if (account.suspended) throw refuse.suspended();
    if (!(account.balance > 0)) throw refuse.outOfCredits();
    await guard.spend({ userId, runId: s.runId, account });
    await guard.slot(userId, s.runId);
    if (!(await guard.claim(key))) throw refuse.stepRunning();

    let res;
    try {
      const instructions = developerMessage(instructionsText(briefingContext(s.context)));
      res = await send(requestFor(m, {
        model: s.model, input: [instructions, ...s.input], tools, store: false,
        include: ["reasoning.encrypted_content"], parallel_tool_calls: true,
        max_output_tokens: limits.model.maxOutputTokens, safety_identifier: safetyId(userId),
      }), { timeoutMs: limits.model.timeoutSeconds * 1000 });
    } catch (e) {
      await guard.abandon(key).catch(() => {});
      log({ event: "model_error", ...base, code: e?.code, cause: e?.cause ? JSON.stringify(e.cause) : undefined });
      throw e instanceof Refusal ? e : refuse.modelFailed();
    }

    const usage = {
      inputTokens: res.usage?.input_tokens || 0,
      cachedTokens: res.usage?.input_tokens_details?.cached_tokens || 0,
      cacheWriteTokens: res.usage?.input_tokens_details?.cache_write_tokens || 0,
      outputTokens: res.usage?.output_tokens || 0,
    };
    const credits = creditsFor(s.model, usage);
    const usd = costUsd(s.model, usage);
    let balance = null, charged = credits;
    if (credits > 0) {
      try {
        const c = await accounts.charge({ userId, amount: credits, model: s.model, usage, requestId: `step:${userId}:${s.runId}:${s.step}` });
        balance = c.balance;
        charged = c.charged;
      } catch (e) {
        // The step ran and cost Morse money. Keep the answer and say so loudly.
        log({ event: "charge_failed", ...base, credits, error: e?.message });
        log.metric({ ChargeFailures: 1 });
      }
    } else balance = account.balance;
    await guard.record({ userId, runId: s.runId, credits, usd });

    const output = Array.isArray(res.output) ? res.output : [];
    const final = !output.some((o) => o?.type === "function_call");
    const answer = JSON.stringify({ runId: s.runId, step: s.step, output, status: res.status || "completed", usage, charged, balance });
    const packed = zlib.gzipSync(answer);
    await guard.finish(key, packed.length <= limits.steps.maxStoredBytes ? packed : null);
    if (final) await guard.release(userId, s.runId);

    log({ event: "step", ...base, status: 200, ms: now() - t0, ...usage, credits, usd: Math.round(usd * 1e6) / 1e6, items: s.input.length, images: s.images, final });
    log.metric({ Steps: 1, CostUsd: usd });
    return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: answer };
  }

  async function endRun(event, ip) {
    const { userId } = await signedIn(event, ip);
    const body = readBody(event, limits);
    if (typeof body?.runId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.runId)) throw refuse.badRequest("the request id is missing.");
    await guard.release(userId, body.runId);
    log({ event: "run_end", userId, runId: body.runId });
    return json(200, { ok: true });
  }

  return async function handle(event = {}) {
    const method = event.requestContext?.http?.method || "GET";
    const path = event.rawPath || "/";
    const ip = event.requestContext?.http?.sourceIp || "unknown";
    try {
      if (path === "/v1/health") {
        if (method !== "GET") throw refuse.method();
        await guard.ip(ip);
        return json(200, { ok: true });
      }
      if (path === "/v1/step") { if (method !== "POST") throw refuse.method(); return await step(event, ip); }
      if (path === "/v1/run/end") { if (method !== "POST") throw refuse.method(); return await endRun(event, ip); }
      await guard.ip(ip);
      throw refuse.notFound();
    } catch (e) {
      if (e instanceof Refusal) {
        log({ event: "refused", status: e.status, code: e.code });
        if (e.status >= 500) log.metric({ ServerErrors: 1 }); else log.metric({ Refusals: 1 });
        return refusal(e);
      }
      log({ event: "error", error: `${e?.name || "Error"}: ${String(e?.message || e).slice(0, 160)}` });
      log.metric({ ServerErrors: 1 });
      return json(500, { error: { code: "server", message: "Something went wrong on Morse's server. Try again." } });
    }
  };
}

export default createHandler;
