// Morse's bar is a panel: it holds the keyboard while the app under it stays in
// front, and it can lie over the app's controls. So before Morse types or clicks
// in an app the bar steps aside (app/aside.js), or the keys and the click would
// land in the bar: a Return there presses Keep.

import { randomUUID } from "node:crypto";

/**
 * emit(method, params): to the Morse app; returns true when it is there to get it.
 * during(what, fn): run fn with the bar out of the way of "keys" or a "click".
 * Rejects, with fn not run, when the bar doesn't answer in time.
 */
export function createAside({ emit, waitMs = 3000 }) {
  const waiting = new Map(); // id -> resolve
  return {
    ready(id) { const go = waiting.get(id); waiting.delete(id); go?.(true); return !!go; },
    async during(what, fn) {
      const id = randomUUID();
      let timer;
      const answer = new Promise((r) => { waiting.set(id, r); timer = setTimeout(() => r(false), waitMs); });
      try {
        // With no Morse app connected (the command line) there is no bar.
        if (emit("bar.aside", { id, on: true, what }) && !(await answer)) throw new Error("Morse's bar didn't get out of the way, so nothing was typed or clicked. Try again");
        return await fn();
      } finally {
        clearTimeout(timer);
        waiting.delete(id);
        emit("bar.aside", { id, on: false });
      }
    },
  };
}
