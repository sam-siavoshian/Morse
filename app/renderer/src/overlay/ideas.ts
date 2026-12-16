// What the composer's placeholder types while it waits: ideas for the app in
// front, big ones people could not do before, written as requests. They stay
// inside Morse's limits (README "Limits"): nothing that gets around paid
// features, copy protection, licence checks or an app's safety.
//
// ideasFor picks the list for an app; placeholderAt says what the placeholder
// shows at a moment, so the timing is a pure function the tests can check.

import IDEAS from "../../../../src/shared/ideas.json" with { type: "json" };

type Group = { match: RegExp; ideas: string[] };

// The ideas live in src/shared/ideas.json, so the website shows the same ones.
const GROUPS: Group[] = IDEAS.groups.map((g) => ({ match: new RegExp(g.match, "i"), ideas: g.ideas }));

/** Ideas for any app. */
const ANY_APP: string[] = IDEAS.anyApp;

/** The ideas for this app (its own first, then some for any app), shuffled by `random`. */
export function ideasFor(appName: string | undefined, random: () => number = Math.random): string[] {
  const name = appName || "";
  const own = GROUPS.filter((g) => g.match.test(name)).flatMap((g) => g.ideas);
  const shuffle = (list: string[]) => {
    const a = [...new Set(list)];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const keep = a[i] as string;
      a[i] = a[j] as string;
      a[j] = keep;
    }
    return a;
  };
  return [...shuffle(own), ...shuffle(ANY_APP)];
}

// The timing, in ms: a letter typed, a letter deleted, how long a whole idea
// stays, and the pause before the next one starts.
export const TIMING = { type: 38, erase: 16, hold: 2400, gap: 350, first: 1500, swap: 4000 };

/**
 * What the placeholder shows `ms` after the composer opened.
 * `first` (the usual "Add a feature to …") shows whole, then is deleted; then
 * each idea is typed, held, and deleted in turn, round and round. With reduced
 * motion each idea shows whole for TIMING.swap instead. `idea` is the one on
 * screen (whole), for Tab to use.
 */
export function placeholderAt(first: string, ideas: string[], ms: number, { reduced = false } = {}): { text: string; idea: string | null } {
  if (!ideas.length) return { text: first, idea: null };
  if (reduced) {
    if (ms < TIMING.first) return { text: first, idea: null };
    const idea = ideas[Math.floor((ms - TIMING.first) / TIMING.swap) % ideas.length] ?? first;
    return { text: idea, idea };
  }
  let t = Math.max(0, ms);
  if (t < TIMING.first) return { text: first, idea: null };
  t -= TIMING.first;
  const eraseFirst = first.length * TIMING.erase;
  if (t < eraseFirst) return { text: first.slice(0, first.length - Math.floor(t / TIMING.erase)), idea: null };
  t -= eraseFirst;
  const span = (s: string) => TIMING.gap + s.length * TIMING.type + TIMING.hold + s.length * TIMING.erase;
  const round = ideas.reduce((sum, s) => sum + span(s), 0);
  t %= round;
  for (const idea of ideas) {
    const len = idea.length;
    if (t < TIMING.gap) return { text: "", idea: null };
    t -= TIMING.gap;
    if (t < len * TIMING.type) return { text: idea.slice(0, Math.floor(t / TIMING.type) + 1), idea };
    t -= len * TIMING.type;
    if (t < TIMING.hold) return { text: idea, idea };
    t -= TIMING.hold;
    if (t < len * TIMING.erase) return { text: idea.slice(0, len - Math.floor(t / TIMING.erase)), idea };
    t -= len * TIMING.erase;
  }
  return { text: "", idea: null };
}
