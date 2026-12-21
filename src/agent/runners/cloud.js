// Morse's models through Morse's hosted server (cloud/). The person is signed
// in to their Morse account; the app runs the tools on their computer (they
// act on the person's own apps) and sends each step to the server, which adds
// Morse's instructions, calls OpenAI with its own key, charges the step to the
// account and keeps the limits. The app holds no OpenAI key and never sends
// instructions: a changed copy of the app can't drop Morse's rules.
//
//   detect({ url?, account?, token? })  -> { signedIn, reason }
//   runCloud(ctx) -> Promise<{ input, summary, usage }>   (same as runOpenAI)
//     ctx: { handlers, workspace, context: { target, dossier, mods }, request,
//            images?, history?, model?, signal?, emit, maxSteps?,
//            url?, account?, token?, fetch?, retryDelayMs? }
//
// url: MORSE_CLOUD_URL (the Lambda Function URL, see cloud/README.md).
// account: the Morse account (src/account): its
// accessToken() is the Supabase session's access token, which the server
// checks. token / MORSE_CLOUD_TOKEN: a fixed token, for development.
//
// Each step is POST /v1/step { runId, step, model, context, input, kind?, role? }, gzip'd:
// kind "summary" for older turns summarized, role a helper's role (the server
// builds that role's fixed instructions and tools). Step numbers are unique
// across the main agent and its helpers (one counter for the request).
// A step whose answer was lost on the way back is sent again with the same
// runId and step: the server answers it from what it kept, charged once.

import crypto from "node:crypto";
import zlib from "node:zlib";
import { runToolLoop } from "./loop.js";
import { briefingContext } from "../instructions.js";
import { DEFAULT_MODEL, modelById } from "../models.js";

export const name = "cloud";
export const MAX_BODY_BYTES = 5_400_000;   // the server takes 5.5 MB; Lambda 6 MB
export const MAX_IMAGES = 4;

const urlOf = (ctx = {}) => (ctx.url || process.env.MORSE_CLOUD_URL || "").replace(/\/+$/, "");

function tokens({ account, token = process.env.MORSE_CLOUD_TOKEN } = {}) {
  if (account && typeof account.accessToken === "function") {
    return {
      signedIn: async () => (typeof account.signedIn === "function" ? !!(await account.signedIn()) : true),
      get: () => account.accessToken(),
    };
  }
  if (token) return { signedIn: async () => true, get: async () => token };
  return null;
}

export async function detect(opts = {}) {
  if (!urlOf(opts)) return { name, installed: false, signedIn: false, reason: "Morse's server isn't set up in this copy of Morse (MORSE_CLOUD_URL isn't set)." };
  const t = tokens(opts);
  const ok = !!t && (await t.signedIn().catch(() => false));
  return { name, installed: true, signedIn: ok, reason: ok ? null : "Sign in to your Morse account to use Morse's models." };
}

const MODEL_ITEM = (i) => i?.type === "function_call" || i?.type === "reasoning" || i?.role === "assistant";
const LEFT_OUT = { type: "input_text", text: "(A picture from earlier, left out to save space.)" };

// Pictures cost the most to send and to read, and each step sends the whole
// conversation. Only those that arrived since the model last answered go (the
// newest `max` of them); earlier ones become a short note. `input` isn't changed.
export function trimImages(input, max = MAX_IMAGES) {
  let since = -1;
  for (let i = input.length - 1; i >= 0; i--) if (MODEL_ITEM(input[i])) { since = i; break; }
  let keep = max;
  const out = new Array(input.length);
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!Array.isArray(item?.content) || !item.content.some((p) => p?.type === "input_image")) { out[i] = item; continue; }
    const parts = [];
    for (let j = item.content.length - 1; j >= 0; j--) {
      const p = item.content[j];
      if (p?.type !== "input_image") parts.unshift(p);
      else if (i > since && keep > 0) { keep--; parts.unshift(p); }
      else parts.unshift(LEFT_OUT);
    }
    out[i] = { ...item, content: parts };
  }
  return out;
}

class StepError extends Error {
  constructor(message, { status = 0, code = "", retry = false, retryAfter } = {}) {
    super(message);
    this.status = status; this.code = code; this.retry = retry; this.retryAfter = retryAfter;
  }
}

async function post(ctx, base, pathname, payload, token, signal) {
  const f = ctx.fetch || fetch;
  const body = zlib.gzipSync(Buffer.from(JSON.stringify(payload)));
  if (body.length > MAX_BODY_BYTES) throw new StepError("This request has grown too large to send. Start a new request.");
  let res;
  try {
    res = await f(`${base}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}` },
      body, signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new Error("Cancelled.");
    throw new StepError("Can't reach Morse's server. Check your connection and try again.", { retry: true });
  }
  const text = await res.text().catch(() => "");
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (res.ok && data) return data;
  const code = data?.error?.code || "";
  const message = data?.error?.message || `Morse's server answered ${res.status}.`;
  // Worth sending again: the server or the model hiccuped, or this same step is still running.
  const retry = code === "step_running" || code === "model_failed" || code === "model_timeout" || code === "accounts_down" || code === "starting" || res.status === 502 || res.status === 504;
  throw new StepError(message, { status: res.status, code, retry, retryAfter: Number(data?.error?.retryAfter ?? res.headers?.get?.("retry-after")) });
}

// The server lets an account take so many steps a minute. A long request with
// helpers can reach that; it waits for the next minute and goes on, where it
// used to end the whole request.
const RATE_CODES = new Set(["step_rate", "summary_rate"]);
const RATE_WAITS = 5;

export async function runCloud(ctx) {
  const base = urlOf(ctx);
  const model = ctx.model && modelById(ctx.model) ? ctx.model : DEFAULT_MODEL;
  const m = modelById(model);
  if (m.available === false) throw new Error(`${m.label} isn't available yet. Pick another model in Morse's settings.`);
  if (!base) throw new Error("Morse's server isn't set up in this copy of Morse (MORSE_CLOUD_URL isn't set).");
  const t = tokens(ctx);
  if (!t) throw new Error("Sign in to your Morse account to use Morse's models.");
  const runId = crypto.randomUUID();
  const context = briefingContext(ctx.context);
  const delay = ctx.retryDelayMs ?? 2000;
  let ended = false;

  try {
    const result = await runToolLoop({
      // A hiccup (the server or the model, a lost connection) is sent again by
      // the shared loop's retry (loop.js), with the same runId and step, so it
      // is charged once.
      retryDelaysMs: ctx.retryDelaysMs || (ctx.retryDelayMs != null ? [delay, delay * 2] : undefined),
      ...ctx, model,
      async step({ input, index, signal, kind = "step", role = "main" }) {
        // kind and role only when they aren't the plain main step, which an older server takes as it is.
        const payload = { runId, step: index, model, context, input: trimImages(input), ...(kind !== "step" && { kind }), ...(role !== "main" && { role }) };
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await post(ctx, base, "/v1/step", payload, await t.get(), signal);
            // The main agent's last turn: the server freed the run's slot. A helper's or a summary's doesn't.
            // (It takes the slot again if the agent goes on after Morse's delivery check, loop.js.)
            if (kind === "step" && role === "main") ended = !res.output?.some?.((o) => o?.type === "function_call");
            return res;
          } catch (e) {
            // A step that's still running on the server (its answer was lost) is waited for here, longer.
            if (e.code === "step_running" && attempt + 1 < 60 && !signal?.aborted) {
              await new Promise((r) => setTimeout(r, delay * Math.min(attempt + 1, 5)));
              continue;
            }
            if (RATE_CODES.has(e.code) && attempt < RATE_WAITS && !signal?.aborted) {
              const ms = ctx.rateWaitMs ?? Math.min(Number.isFinite(e.retryAfter) && e.retryAfter > 0 ? e.retryAfter : 60, 60) * 1000;
              ctx.emit?.({ type: "progress", line: "Waiting a minute: too many steps at once" });
              await new Promise((r, j) => {
                const t = setTimeout(r, ms);
                signal?.addEventListener("abort", () => { clearTimeout(t); j(new Error("Cancelled.")); }, { once: true });
              });
              continue;
            }
            if (e.retry && e.code !== "step_running") e.retryable = true;
            throw e;
          }
        }
      },
    });
    return result;
  } finally {
    // Stopped, failed or refused: give the run's slot back so the next request can start.
    if (!ended) {
      const token = await t.get().catch(() => null);
      if (token) await post(ctx, base, "/v1/run/end", { runId }, token, AbortSignal.timeout(5000)).catch(() => {});
    }
  }
}

export default { name, detect, runCloud };
