#!/usr/bin/env node
// Runs a benchmark (backend-bench.js or cloud-bench.js) against two
// checkouts in turn, several times, and prints the median of each number side
// by side with the change. Alternating the two keeps a noisy machine fair.
//
//   node tests/perf/compare.js --bench backend --base <old checkout> [--rounds 3] [-- <bench args>]

import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const own = sep < 0 ? argv : argv.slice(0, sep);
const pass = sep < 0 ? [] : argv.slice(sep + 1);
const opt = (k, d) => { const i = own.indexOf(`--${k}`); return i < 0 ? d : own[i + 1]; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const bench = path.join(HERE, `${opt("bench", "backend")}-bench.js`);
const base = path.resolve(opt("base"));
const rounds = Number(opt("rounds", 3));
const tmp = mkdtempSync(path.join(os.tmpdir(), "morse-compare-"));

const runs = { base: [], head: [] };
for (let r = 0; r < rounds; r++) {
  for (const [side, root] of [["base", base], ["head", ROOT]]) {
    const out = path.join(tmp, `${side}-${r}.json`);
    execFileSync(process.execPath, [bench, "--root", root, "--json", out, ...pass], { stdio: ["ignore", "ignore", "ignore"] });
    runs[side].push(JSON.parse(readFileSync(out, "utf8")));
    process.stderr.write(`round ${r + 1}/${rounds} ${side} done\n`);
  }
}
rmSync(tmp, { recursive: true, force: true });

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const pct = (a, b) => `${b <= a ? "-" : "+"}${Math.abs((1 - b / a) * 100).toFixed(0)}%`.padStart(6);
const f = (x) => x.toFixed(3).padStart(8);
console.log(`${"endpoint".padEnd(36)} ${"p50 before".padStart(11)} ${"after".padStart(9)} ${"change".padStart(6)}   ${"p99 before".padStart(11)} ${"after".padStart(9)} ${"change".padStart(6)}`);
for (const name of Object.keys(runs.head[0])) {
  if (!runs.base[0][name]) continue;
  const m = (side, k) => median(runs[side].map((x) => x[name][k]));
  const [b50, h50, b99, h99] = [m("base", "p50"), m("head", "p50"), m("base", "p99"), m("head", "p99")];
  console.log(`${name.padEnd(36)} ${f(b50)} ms ${f(h50)} ${pct(b50, h50)}   ${f(b99)} ms ${f(h99)} ${pct(b99, h99)}`);
}
