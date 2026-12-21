// Notifications from features (ctx.notify in the Morse Backend). The service
// reads the backend's feed with a long-poll and passes each one on:
//   - to the Morse app (the "feature.notify" notification), which shows it as
//     a system notification and opens the app it belongs to on a click;
//   - when no Morse app is listening (the service runs alone), to the system
//     directly (os-notify.js).
// A job can run with the app closed, so this is how it tells the person.

import { osNotify } from "./os-notify.js";

const WAIT_MS = 25_000;
const RETRY_MIN_MS = 1_000, RETRY_MAX_MS = 30_000;

/**
 * backend: { notifications({ since, wait, signal }) -> { next, notes } | null, features() }
 * emit(note): send to the Morse app; returns true when someone was there to get it.
 * show(note): the system's own notification, used when emit returns false.
 */
export function createFeatureNotes({ backend, emit, show = osNotify, log = () => {}, waitMs = WAIT_MS, retryMinMs = RETRY_MIN_MS, retryMaxMs = RETRY_MAX_MS } = {}) {
  let stopped = true, loop = null, ctl = null, since = "latest", retry = retryMinMs, sleeper = null;
  const names = new Map();

  async function nameOf(feature) {
    if (!names.has(feature)) {
      const list = await Promise.resolve(backend.features?.()).catch(() => []);
      for (const f of Array.isArray(list) ? list : []) if (f?.id) names.set(f.id, f.name || f.title || f.id);
    }
    return names.get(feature) || feature;
  }

  async function deliver(n) {
    const note = { feature: n.feature, featureName: await nameOf(n.feature), title: n.title, body: n.body || "", ...(n.tag && { tag: n.tag }), at: n.at };
    let shown = false;
    try { shown = !!emit(note); } catch {}
    if (!shown) {
      try { await show(note); } catch (e) { log(`feature notification not shown: ${e?.message || e}`); }
    }
  }

  let wake = null;
  const pause = (ms) => new Promise((r) => { wake = r; sleeper = setTimeout(r, ms); });

  async function run() {
    while (!stopped) {
      ctl = new AbortController();
      let got = null;
      try { got = await backend.notifications({ since, wait: waitMs, signal: ctl.signal }); }
      catch (e) { if (stopped) break; log(`feature notifications: ${e?.message || e}`); got = undefined; }
      if (stopped) break;
      if (!got) { await pause(retry); retry = Math.min(retry * 2, retryMaxMs); continue; }
      retry = retryMinMs;
      for (const n of got.notes || []) await deliver(n);
      if (got.next != null) since = got.next;
    }
  }

  return {
    start() { if (!stopped) return; stopped = false; loop = run(); },
    async stop() {
      stopped = true;
      ctl?.abort();
      clearTimeout(sleeper);
      wake?.();
      await loop?.catch(() => {});
      loop = null;
    },
    get since() { return since; },
  };
}
