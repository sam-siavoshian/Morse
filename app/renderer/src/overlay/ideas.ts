// What the composer's placeholder types while it waits: ideas for the app in
// front, written as requests. Morse's server writes them for each app
// (src/agent/ideas.js); the shell hands them over (window.morse.invoke("morse:ideas"))
// and the list in src/shared/ideas.json stands in when the server can't.
//
// placeholderAt says what the placeholder shows at a moment, so the timing is
// a pure function the tests can check; roundEnd says when every idea has had
// its turn, so the composer can ask for new ones; continueWith swaps in better
// ones mid-round without a jump.

// The timing, in ms: a letter typed, a letter deleted, how long a whole idea
// stays, the pause after it, and (reduced motion) how long each shows whole.
// The first idea starts typing at once: no words to read and delete first.
export const TIMING = { type: 38, erase: 16, hold: 2400, gap: 350, swap: 4000 };

/**
 * What the placeholder shows `ms` after the ideas started. Each idea is typed,
 * held, deleted, then a pause, round and round; `first` (the usual "Add a
 * feature to …") shows only while there are no ideas. With reduced motion each
 * idea shows whole for TIMING.swap instead. `idea` is the one on screen
 * (whole), for Tab to use.
 */
export function placeholderAt(first: string, ideas: string[], ms: number, { reduced = false } = {}): { text: string; idea: string | null } {
  const { text, idea } = phaseAt(first, ideas, ms, reduced);
  return { text, idea };
}

// One idea's turn: typed, held, deleted, a pause.
const span = (s: string, reduced: boolean) => (reduced ? TIMING.swap : s.length * TIMING.type + TIMING.hold + s.length * TIMING.erase + TIMING.gap);
const roundOf = (ideas: string[], reduced: boolean) => ideas.reduce((sum, s) => sum + span(s, reduced), 0);

/** The ms (after the ideas started) when the last idea of a round is gone: time for new ones. */
export function roundEnd(ideas: string[], { reduced = false } = {}): number {
  return ideas.length ? roundOf(ideas, reduced) : Number.POSITIVE_INFINITY;
}

/**
 * Better ideas came while these were showing: keep the one on screen (and
 * those before it in this round), then the new ones. Returns the list and
 * where in it `ms` now falls, so the idea on screen goes on without a jump.
 */
export function continueWith(ideas: string[], ms: number, fresh: string[], { reduced = false } = {}): { ideas: string[]; at: number } {
  if (!ideas.length) return { ideas: [...fresh], at: 0 };
  const at = Math.max(0, ms) % roundOf(ideas, reduced);
  let t = at, i = 0;
  for (; i < ideas.length - 1; i++) {
    const turn = span(ideas[i] ?? "", reduced);
    if (t < turn) break;
    t -= turn;
  }
  const kept = ideas.slice(0, i + 1);
  const seen = new Set(kept.map((x) => x.toLowerCase()));
  return { ideas: [...kept, ...fresh.filter((x) => !seen.has(x.toLowerCase()))], at };
}

/**
 * How long after `ms` the placeholder's words change next (at least 1 ms), so
 * the composer wakes only when there is something new to show: once a letter
 * while it types, once while an idea is held, never while nothing moves.
 */
export function nextChangeIn(first: string, ideas: string[], ms: number, { reduced = false } = {}): number {
  return Math.max(1, Math.ceil(phaseAt(first, ideas, ms, reduced).next));
}

// Where the placeholder is at `ms`: its words, the idea on screen, and the ms until the words change.
function phaseAt(first: string, ideas: string[], ms: number, reduced: boolean): { text: string; idea: string | null; next: number } {
  // Every `step` ms within a span: the time until the next step.
  const tick = (t: number, step: number) => step - (t % step);
  if (!ideas.length) return { text: first, idea: null, next: Number.POSITIVE_INFINITY };
  let t = Math.max(0, ms) % roundOf(ideas, reduced);
  if (reduced) {
    const idea = ideas[Math.floor(t / TIMING.swap)] ?? ideas[0] ?? first;
    return { text: idea, idea, next: tick(t, TIMING.swap) };
  }
  for (const idea of ideas) {
    const len = idea.length;
    if (t < len * TIMING.type) return { text: idea.slice(0, Math.floor(t / TIMING.type) + 1), idea, next: tick(t, TIMING.type) };
    t -= len * TIMING.type;
    if (t < TIMING.hold) return { text: idea, idea, next: TIMING.hold - t };
    t -= TIMING.hold;
    if (t < len * TIMING.erase) return { text: idea.slice(0, len - Math.floor(t / TIMING.erase)), idea, next: tick(t, TIMING.erase) };
    t -= len * TIMING.erase;
    if (t < TIMING.gap) return { text: "", idea: null, next: TIMING.gap - t };
    t -= TIMING.gap;
  }
  return { text: "", idea: null, next: 1 };
}
