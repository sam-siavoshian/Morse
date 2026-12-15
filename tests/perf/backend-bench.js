#!/usr/bin/env node
// Load test for the Morse Backend's endpoints. Starts the real server
// (backend/server.js) as a child process on a temp folder, deploys a feature
// that uses kv, push and jobs, and measures each endpoint: p50, p99, mean and
// requests a second, at a fixed concurrency over keep-alive connections.
//
//   node tests/perf/backend-bench.js [--root <checkout>] [--n 4000] [--c 16] [--json out.json]
//
// --root points at another checkout (for example the last release) so two
// versions can be compared on the same machine.

import { spawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith("--") ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const ROOT = path.resolve(args.root || fileURLToPath(new URL("../..", import.meta.url)));
const N = Number(args.n || 4000);
const C = Number(args.c || 16);
const KV_KEYS = Number(args.kv || 2000);
const EVENTS = Number(args.events || 1000);

const home = mkdtempSync(path.join(os.tmpdir(), "morse-bench-"));
const token = crypto.randomBytes(16).toString("hex");
const nodeFlags = args.prof ? ["--cpu-prof", `--cpu-prof-dir=${path.resolve(args.prof)}`] : [];
const child = spawn(process.execPath, [...nodeFlags, path.join(ROOT, "backend", "server.js")], {
  env: { ...process.env, MORSE_HOME: home, MORSE_BACKEND_TOKEN: token, MORSE_TRANSCRIBE_PROVIDER: "auto" },
  stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise((resolve, reject) => {
  let buf = "";
  child.stdout.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) resolve(JSON.parse(buf.slice(0, i)).port); });
  child.on("exit", (c) => reject(new Error(`server exited ${c}`)));
});
const stop = () => { try { child.kill(args.prof ? "SIGTERM" : "SIGKILL"); } catch {} if (!args.prof) rmSync(home, { recursive: true, force: true }); };
process.on("exit", stop);

const agent = new http.Agent({ keepAlive: true, maxSockets: C });
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = http.request({ host: "127.0.0.1", port, method, path: p, agent, headers: { authorization: `Bearer ${token}`, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    r.on("error", reject);
    r.end(data || undefined);
  });
}

const BENCH = {
  "feature.json": JSON.stringify({
    id: "bench", handler: "handler.js",
    routes: [
      { method: "GET", path: "/ping", handler: "ping" },
      { method: "POST", path: "/echo", handler: "echo" },
      { method: "GET", path: "/kv", handler: "kv" },
      { method: "GET", path: "/kvlist", handler: "kvlist" },
      { method: "POST", path: "/push", handler: "push" },
      { method: "GET", path: "/jobs", handler: "jobs" },
      { method: "POST", path: "/seed", handler: "seed" },
    ],
    jobs: ["later"],
    limits: { bodyBytes: 1048576, timeoutMs: 30000, memoryMb: 128 },
  }),
  "handler.js": `
    export const ping = (q, r) => r.json({ ok: true });
    export const echo = (q, r) => r.json({ n: q.length });
    let i = 0;
    export const kv = async (q, r, ctx) => { const k = "hot:" + (i++ % 64); await ctx.kv.set(k, { i, pad: "x".repeat(200) }); r.json(await ctx.kv.get(k)); };
    export const kvlist = async (q, r, ctx) => r.json({ n: (await ctx.kv.list("p:1")).length });
    export const push = async (q, r, ctx) => r.json({ seq: await ctx.push("c", { i: i++ }) });
    export const jobs = async (q, r, ctx) => r.json({ n: (await ctx.jobs.list({ limit: 50 })).length });
    export const later = () => {};
    export const seed = async (q, r, ctx) => {
      const { kv, events, jobs } = q.json();
      for (let n = 0; n < kv; n++) await ctx.kv.set("p:" + n, { n, pad: "y".repeat(500) });
      for (let n = 0; n < events; n++) await ctx.push("seed", { n });
      for (let n = 0; n < jobs; n++) await ctx.jobs.schedule("later", { n }, { delayMs: 3_600_000 });
      r.json({ ok: true });
    };`,
};
const deployed = await req("PUT", "/features/bench", { files: BENCH });
if (deployed.status !== 200) throw new Error(`deploy failed: ${deployed.body}`);
const seeded = await req("POST", "/f/bench/seed", { kv: KV_KEYS, events: EVENTS, jobs: 200 });
if (seeded.status !== 200) throw new Error(`seed failed: ${seeded.body}`);

const HELLO = (n) => ({ files: {
  "feature.json": JSON.stringify({ id: "dep", routes: [{ method: "GET", path: "/v", handler: "v" }] }),
  "handler.js": `export const v = (q, r) => r.json({ v: ${n} });`,
} });

const echoBody = Buffer.from(JSON.stringify({ text: "z".repeat(16 * 1024) }));
const CASES = [
  { name: "GET /health", run: () => req("GET", "/health") },
  { name: "GET /features", run: () => req("GET", "/features") },
  { name: "GET /features/:id/logs", run: () => req("GET", "/features/bench/logs?limit=100") },
  { name: "GET /features/:id/jobs", run: () => req("GET", "/features/bench/jobs?limit=100") },
  { name: "GET /f/:id/ping", run: () => req("GET", "/f/bench/ping") },
  { name: "POST /f/:id/echo 16KB", run: () => req("POST", "/f/bench/echo", echoBody) },
  { name: "GET /f/:id/kv (set+get)", run: () => req("GET", "/f/bench/kv") },
  { name: "GET /f/:id/kvlist", run: () => req("GET", "/f/bench/kvlist") },
  { name: "POST /f/:id/push", run: () => req("POST", "/f/bench/push", "{}") },
  { name: "GET /f/:id/jobs (ctx.jobs.list)", run: () => req("GET", "/f/bench/jobs") },
  { name: "GET events since=latest", run: () => req("GET", "/f/bench/_morse/events?since=latest") },
  { name: "GET events since=0 (500)", run: () => req("GET", "/f/bench/_morse/events?since=0") },
  { name: "PUT /features/:id?dryRun=1", run: () => req("PUT", "/features/dep?dryRun=1", HELLO(1)) },
  { name: "PUT /features/:id (deploy)", n: 60, c: 1, run: (i) => req("PUT", "/features/dep", HELLO(i)) },
  // Deploys as an agent makes them: code is written between two deploys.
  { name: "PUT /features/:id (deploy, spaced)", n: 30, c: 1, gapMs: 150, run: (i) => req("PUT", "/features/dep", HELLO(i)) },
  { name: "GET /f/:id after deploy", run: () => req("GET", "/f/dep/v") },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function measure({ run, n = N, c = C, gapMs = 0 }) {
  for (let i = 0; i < Math.min(200, n / 4); i++) { const r = await run(i); if (r.status >= 300) throw new Error(`status ${r.status}: ${r.body}`); }
  const lat = [];
  let next = 0;
  const t0 = process.hrtime.bigint();
  await Promise.all(Array.from({ length: c }, async () => {
    while (next < n) {
      const i = next++;
      if (gapMs) await sleep(gapMs);
      const s = process.hrtime.bigint();
      const r = await run(i);
      lat.push(Number(process.hrtime.bigint() - s) / 1e6);
      if (r.status >= 300) throw new Error(`status ${r.status}: ${r.body}`);
    }
  }));
  const total = Number(process.hrtime.bigint() - t0) / 1e9;
  lat.sort((a, b) => a - b);
  const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
  return { p50: q(0.5), p99: q(0.99), mean: lat.reduce((a, b) => a + b, 0) / lat.length, rps: gapMs ? null : n / total };
}

const only = args.only ? new RegExp(args.only) : null;
const results = {};
for (const c of CASES) {
  if (only && !only.test(c.name)) continue;
  results[c.name] = await measure(c);
  const r = results[c.name];
  console.log(`${c.name.padEnd(36)} p50 ${r.p50.toFixed(3).padStart(8)} ms   p99 ${r.p99.toFixed(3).padStart(8)} ms   mean ${r.mean.toFixed(3).padStart(8)} ms   ${r.rps == null ? "      -" : Math.round(r.rps).toString().padStart(7)} req/s`);
}
if (args.json) writeFileSync(args.json, JSON.stringify(results, null, 2));
agent.destroy();
if (args.prof) { child.kill("SIGTERM"); await new Promise((r) => child.once("exit", r)); rmSync(home, { recursive: true, force: true }); }
process.exit(0);
