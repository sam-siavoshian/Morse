#!/usr/bin/env node
// Load test for Morse's hosted server (cloud/): the handler as Lambda runs it,
// with the store, the Supabase account functions and the model replaced by
// stand-ins that answer after a set delay, like the real services over the
// network. The model answers at once, so what is measured is the server's own
// time around it: its checks, and its round trips to the store and Supabase.
//
//   node tests/perf/cloud-bench.js [--root <checkout>] [--store-ms 8] [--supabase-ms 40] [--n 400] [--c 8] [--json out.json]

import path from "node:path";
import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const ROOT = path.resolve(args.root || fileURLToPath(new URL("../..", import.meta.url)));
const STORE_MS = Number(args["store-ms"] ?? 8);
const SUPABASE_MS = Number(args["supabase-ms"] ?? 40);
const N = Number(args.n || 400);
const C = Number(args.c || 8);

const mod = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const { createHandler } = await mod("cloud/src/handler.js");
const { loadLimits } = await mod("cloud/src/config.js");
const { createMemoryStore } = await mod("cloud/src/store/memory.js");
const { createVerifier } = await mod("cloud/src/jwt.js");
const H = await mod("cloud/test/helpers.js");

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
// Every store call takes one network round trip.
function slowStore(store) {
  const wrap = (fn) => async (...a) => { await sleep(STORE_MS); return fn(...a); };
  return { kind: "memory", get: wrap(store.get), add: wrap(store.add), put: wrap(store.put), del: wrap(store.del) };
}
const fake = H.fakeAccounts({ balance: 1e9 });
const accounts = {
  async state(id) { await sleep(SUPABASE_MS); return fake.state(id); },
  async charge(a) { await sleep(SUPABASE_MS); return fake.charge(a); },
};
const limits = loadLimits({ user: { requestsPerMinute: 1e9, stepsPerMinute: 1e9, concurrentRuns: 4, maxStepsPerRequest: 1e9, maxCreditsPerRequest: 1e9, dailyCredits: { paid: 1e12, freeOnly: 1e12, newAccount: 1e12 } }, ip: { unauthenticatedPerMinute: 1e9 }, global: { dailyUsd: 1e12 } });
const answer = H.toolAnswer();
const handle = createHandler({
  limits, store: slowStore(createMemoryStore()), verify: createVerifier({ secret: H.SECRET }), accounts,
  respond: async () => answer, log: Object.assign(() => {}, { metric: () => {} }),
});

// Each user has its own run, so the concurrency limit never refuses.
const users = Array.from({ length: C }, (_, i) => `11111111-2222-4333-8444-${String(i).padStart(12, "0")}`);
const tokens = users.map((sub) => H.hsToken({ sub }));
const runs = users.map((_, i) => `bench-run-${i}-${Date.now().toString(36)}`);
const steps = users.map(() => 0);
const big = Array.from({ length: 200 }, () => ({ role: "user", content: [{ type: "input_text", text: "Some earlier part of the conversation. ".repeat(20) }] }));

const CASES = [
  { name: "GET /v1/health", run: () => handle(H.event({ path: "/v1/health", method: "GET", token: null })) },
  { name: "POST /v1/step", run: (w) => handle(H.event({ token: tokens[w], body: H.stepBody({ runId: runs[w], step: steps[w]++ }) })) },
  { name: "POST /v1/step (200 items)", run: (w) => handle(H.event({ token: tokens[w], body: H.stepBody({ runId: runs[w], step: steps[w]++, input: big }) })) },
  { name: "POST /v1/step (retry, cached)", run: (w) => handle(H.event({ token: tokens[w], body: H.stepBody({ runId: runs[w], step: 0 }) })) },
  { name: "POST /v1/run/end", run: (w) => handle(H.event({ path: "/v1/run/end", token: tokens[w], body: { runId: runs[w] } })) },
];

async function measure({ run, n = N, c = C }) {
  const lat = [];
  let next = 0;
  await Promise.all(Array.from({ length: c }, async (_, w) => {
    while (next < n) {
      next++;
      const s = process.hrtime.bigint();
      const r = await run(w);
      lat.push(Number(process.hrtime.bigint() - s) / 1e6);
      if (r.statusCode !== 200) throw new Error(`status ${r.statusCode}: ${r.body}`);
    }
  }));
  lat.sort((a, b) => a - b);
  const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
  return { p50: q(0.5), p99: q(0.99), mean: lat.reduce((a, b) => a + b, 0) / lat.length };
}

const results = {};
for (const c of CASES) {
  results[c.name] = await measure(c);
  const r = results[c.name];
  console.log(`${c.name.padEnd(36)} p50 ${r.p50.toFixed(2).padStart(8)} ms   p99 ${r.p99.toFixed(2).padStart(8)} ms   mean ${r.mean.toFixed(2).padStart(8)} ms`);
}
if (args.json) writeFileSync(args.json, JSON.stringify(results, null, 2));
