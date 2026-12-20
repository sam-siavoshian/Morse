// A hermetic service (its own MORSE_HOME, socket, settings and mod store)
// wired to tests/service/fakes.js, plus a connected, subscribed client.
import { home, tempDir } from "../helpers/home.js";
import path from "node:path";
import { createService } from "../../src/service/service.js";
import { createSettings } from "../../src/service/settings.js";
import { createClient } from "../../src/service/client.js";
import { fakeComposition } from "./fakes.js";

export { home };

export async function startTestService(opts = {}) {
  const dir = tempDir("morse-svc-");
  const sock = path.join(dir, "s.sock");
  const settings = createSettings({ file: path.join(dir, "settings.json") });
  // "ask" brings back the person's cards and questions; Morse's default is
  // "auto" (autopilot), tested in autopilot.test.js and with { autonomy: "auto" }.
  if (opts.autonomy) await settings.set({ autonomy: opts.autonomy });
  const composition = opts.composition || fakeComposition({ dir, ...(opts.fakes || {}) });
  const service = await createService({
    composition, socketPath: sock, workRoot: path.join(dir, "work"), settings,
    watchInterval: opts.watchInterval || 60_000, sessionIdleMs: opts.sessionIdleMs, log: opts.log, account: opts.account,
    ...(opts.telemetry && { telemetry: opts.telemetry }),
    ...(opts.credits && { credits: opts.credits }),
    ...(opts.ideas && { ideas: opts.ideas }),
  });
  await service.start();
  const client = createClient({ socketPath: sock });
  await client.open();
  await client.call("subscribe");
  const stop = async () => { try { client.close(); } catch {} try { await service.stop(); } catch {} };
  return { service, client, dir, sock, composition, settings, stop };
}

// Collect session.event notifications for one session.
export function collect(client, sessionId) {
  const events = [];
  const waiters = [];
  client.on((method, params) => {
    if (method !== "session.event" || (sessionId && params.sessionId !== sessionId)) return;
    events.push(params.event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (events.length > w.from && w.match(params.event)) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(params.event); }
    }
  });
  return {
    events,
    byType: (t) => events.filter((e) => e.type === t),
    types: () => events.map((e) => e.type),
    mark: () => events.length,
    // The next event of `type` after `from` (default: any so far).
    waitFor(type, { from = 0, timeout = 4000, where = () => true } = {}) {
      const match = (e) => e.type === type && where(e);
      const hit = events.slice(from).find(match);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { match, resolve, from };
        w.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`timed out waiting for ${type}; got ${events.map((e) => e.type).join(",")}`));
        }, timeout);
        waiters.push(w);
      });
    },
  };
}

export async function waitUntil(fn, timeout = 3000, what = "condition") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`waitUntil timed out: ${what}`);
}
