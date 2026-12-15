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
      if (steps >= lim.steps) throw new LimitError("steps", `Morse stopped this request after ${lim.steps} steps without finishing. Ask again with a smaller change, or say what to do next.`);
      if (Date.now() - started >= lim.ms) throw new LimitError("time", `Morse stopped this request after ${minutes(lim.ms)} minutes without finishing. Ask again with a smaller change.`);
      if (credits >= lim.credits) throw new LimitError("credits", `Morse stopped this request at its limit of ${lim.credits} credits. What it built so far is still there; ask again to keep going.`);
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
      if (ok === 0 && n > 0 && calls >= lim.toolCalls) throw new LimitError("tools", `Morse stopped this request after ${lim.toolCalls} actions without finishing. Ask again with a smaller change.`);
      return ok;
    },
    get steps() { return steps; },
    get toolCalls() { return calls; },
  };
}

export const TOO_MANY_CALLS = (perStep) => `Not run: at most ${perStep} tool calls run in one step. Call fewer at a time.`;

// When, and what, to tell the agent about its remaining steps. Seen for real: a
// run spent its last steps on extras and ended with "used all 60 steps" although
// its feature already worked.
export const wrapUpAt = (maxSteps) => Math.max(2, Math.min(10, Math.floor(maxSteps / 6)));
export const budgetNote = (left) =>
  `[Morse] ${left} steps are left in this run. Stop exploring and adding extras now: make sure the preview you want the person to keep is applied (mod_preview with all its parts) and works, then end with your short summary. If it doesn't work yet, say plainly what is missing.`;
