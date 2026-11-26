// Spin up a hermetic service (its own temp home, socket, bridge, settings) wired
// to the fakes, plus a connected client. Returns { service, client, dir, stop }.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createService } from "../../src/service/service.js";
import { createSettings } from "../../src/service/settings.js";
import { createClient } from "../../src/service/client.js";
import { fakeComposition } from "./fakes.js";

let n = 0;
export async function startTestService(opts = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-svc-"));
  const sock = path.join(dir, `s${n}.sock`);
  const bridge = path.join(dir, `b${n++}.sock`);
  const settings = createSettings({ file: path.join(dir, "settings.json") });
  const composition = opts.composition || fakeComposition(opts.fakes || {});
  const service = await createService({
    composition, socketPath: sock, bridgeSocketPath: bridge,
    workRoot: path.join(dir, "work"), settings,
    watchInterval: opts.watchInterval || 50,
  });
  await service.start();
  const client = createClient({ socketPath: sock });
  await client.open();
  const stop = async () => { try { client.close(); } catch {} try { await service.stop(); } catch {} await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); };
  return { service, client, dir, sock, bridge, composition, stop };
}

// Collect session.event notifications for one session.
export function collect(client, sessionId) {
  const events = [];
  const waiters = [];  // { type, resolve }
  client.on((method, params) => {
    if (method !== "session.event" || (sessionId && params.sessionId !== sessionId)) return;
    const e = params.event;
    events.push(e);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].type === e.type) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(e); }
    }
  });
  return {
    events,
    all: () => events,
    byType: (t) => events.filter((e) => e.type === t),
    last: () => events[events.length - 1],
    waitFor(type, timeout = 2000) {
      const existing = events.find((e) => e.type === type);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const w = { type, resolve };
        w.timer = setTimeout(() => {
          const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`timed out waiting for ${type}; got ${events.map((e) => e.type).join(",")}`));
        }, timeout);
        waiters.push(w);
      });
    },
  };
}
