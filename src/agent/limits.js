// Caps on one request in Morse's tool loop (runners/loop.js, which the local
// and the cloud runner share, and which the main agent's helpers share too), so a model that keeps calling tools, or a page
// that talks it into looping, can't run forever or spend without end.
//
//   steps        model turns in one request
//   toolCalls    tool calls in one request, all steps together
//   perStep      tool calls in one model turn; the rest get an error result
//   ms           wall-clock time for one request
//   credits      credits one request may spend
//   outputTokens the most one model turn may write

export const LIMITS = Object.freeze({ steps: 60, toolCalls: 300, perStep: 32, ms: 30 * 60_000, credits: 300, outputTokens: 32_000 });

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

// The last steps of a request are the main agent's: to preview what works and
// say what is missing. Helpers share the request's steps, and a run once spent
// all 60 on helpers studying an app and ended with nothing shown. (Small caps,
// as tests use, reserve nothing.)
export const reserveOf = (steps) => (steps >= 20 ? 8 : 0);
export const RUN_WRAP = (left) =>
  `(From Morse, not the person.) This request has ${left} steps left, and helpers' steps count. Send no more helpers. ` +
  "If nothing is previewed yet, `mod_preview` what works now: a request that runs out of steps with no preview leaves the person nothing. " +
  "Then end with what is built, what is missing and what you tried.";
export const HELPER_NO_STEPS = "This request is nearly out of steps, and the rest are kept for the preview. This helper stopped before it reported.";

export const TOO_MANY_CALLS = (perStep) => `Not run: at most ${perStep} tool calls run in one step. Call fewer at a time.`;
