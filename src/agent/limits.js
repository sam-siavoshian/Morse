// What one request in Morse's tool loop (runners/loop.js, which the local and
// the cloud runner share, and which the main agent's helpers share too) may
// use. A request has no cap on its steps, its actions or its minutes: like any
// coding harness it runs until the work is done, the person stops it, or the
// credits run out (every step is charged as it happens). A caller can still
// set a cap for one request (maxSteps and the rest, loop.js), and tests do.
//
//   steps        model turns in one request               (no cap)
//   toolCalls    tool calls in one request, all steps     (no cap)
//   ms           wall-clock time for one request          (no cap)
//   credits      credits one request may spend            (no cap: the balance is the limit)
//   perStep      tool calls in one model turn; the rest get an error result
//   outputTokens the most one model turn may write

export const LIMITS = Object.freeze({ steps: Infinity, toolCalls: Infinity, perStep: 32, ms: Infinity, credits: Infinity, outputTokens: 32_000 });

export class LimitError extends Error {
  constructor(code, message) { super(message); this.name = "LimitError"; this.code = code; }
}

const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));

// A tracker for one request. check() before each model turn; take(n) for the
// tool calls a turn asked for, which says how many may run.
export function limiter(over = {}) {
  const lim = { ...LIMITS, ...Object.fromEntries(Object.entries(over).filter(([, v]) => Number.isFinite(v) && v > 0)) };
  const started = Date.now();
  let steps = 0, calls = 0;
  return {
    limits: lim,
    check({ credits = 0 } = {}) {
      if (steps >= lim.steps) throw new LimitError("steps", `Morse stopped this request after ${lim.steps} steps without finishing.`);
      if (Date.now() - started >= lim.ms) throw new LimitError("time", `Morse stopped this request after ${minutes(lim.ms)} minutes without finishing.`);
      if (credits >= lim.credits) throw new LimitError("credits", `Morse stopped this request at its limit of ${lim.credits} credits.`);
      steps++;
    },
    // Time and credits only, for a model call that isn't a step: a summary of
    // older turns (runners/loop.js) costs credits but doesn't use up a step.
    checkBudget({ credits = 0 } = {}) {
      if (Date.now() - started >= lim.ms) throw new LimitError("time", `Morse stopped this request after ${minutes(lim.ms)} minutes without finishing. Ask again with a smaller change.`);
      if (credits >= lim.credits) throw new LimitError("credits", `Morse stopped this request at its limit of ${lim.credits} credits. What it built so far is still there; ask again to keep going.`);
    },
    take(n) {
      const room = Math.max(0, Math.min(lim.perStep, lim.toolCalls - calls));
      const ok = Math.min(n, room);
      calls += ok;
      if (ok === 0 && n > 0 && calls >= lim.toolCalls) throw new LimitError("tools", `Morse stopped this request after ${lim.toolCalls} actions without finishing.`);
      return ok;
    },
    get steps() { return steps; },
    get stepsLeft() { return Math.max(0, lim.steps - steps); },
    get toolCalls() { return calls; },
  };
}

// When a request does have a step cap, its last steps are the main agent's: to
// preview what works and say what is missing. Helpers share the request's
// steps, and a run once spent all 60 it then had on helpers studying an app
// and ended with nothing shown. (No cap, or a small one as tests use, reserves
// nothing.)
export const reserveOf = (steps) => (Number.isFinite(steps) && steps >= 20 ? 8 : 0);
export const RUN_WRAP = (left) =>
  `(From Morse, not the person.) This request has ${left} steps left, and helpers' steps count. Send no more helpers. ` +
  "If nothing is previewed yet, `mod_preview` what works now: a request that runs out of steps with no preview leaves the person nothing. " +
  "Then end with what is built, what is missing and what you tried.";

// The other way a request ends early is the money: the balance runs out. When
// what is left would pay for only a few more steps at this request's own rate,
// the main agent is told once and helpers stop, for the same reason as above.
const FEW_STEPS = 8, LEAST_CREDITS = 5;
export function creditsLow(usage = {}) {
  if (!Number.isFinite(usage.balance) || !(usage.steps > 0)) return false;
  return usage.balance <= Math.max(LEAST_CREDITS, ((usage.credits || 0) / usage.steps) * FEW_STEPS);
}
export const CREDITS_WRAP = (left) =>
  `(From Morse, not the person.) The account has about ${Math.max(0, Math.floor(left))} credits left: enough for a few more steps. Send no more helpers. ` +
  "If nothing is previewed yet, `mod_preview` what works now: a request that runs out of credits with no preview leaves the person nothing. " +
  "Then end with what is built, what is missing and what you tried.";
export const HELPER_NO_CREDITS = "The account is nearly out of credits, and what is left is kept for the preview. This helper stopped before it reported.";
export const HELPER_NO_STEPS = "This request is nearly out of steps, and the rest are kept for the preview. This helper stopped before it reported.";

export const TOO_MANY_CALLS = (perStep) => `Not run: at most ${perStep} tool calls run in one step. Call fewer at a time.`;
