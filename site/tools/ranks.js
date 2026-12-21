// Where Morse ranks on Google for the keywords in site/keywords.js, from
// Google's own numbers.
//
//   Search Console > Performance > Search results > Export > Download CSV,
//   unzip it, then:
//   node site/tools/ranks.js <Queries.csv>
//
// A position is the average over the export's dates. A keyword that isn't in
// the export wasn't shown to anyone in that time: it says "not seen", never a
// guess.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KEYWORDS } from "../keywords.js";

// One line of CSV, with "quoted, fields" and "" for a quote.
export function csvLine(line) {
  const out = [];
  for (const m of line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^",]*))/g)) out.push(m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]);
  return out;
}

const norm = q => q.toLowerCase().replace(/\s+/g, " ").trim();

export function parseQueries(csv) {
  const [head, ...lines] = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  const cols = csvLine(head ?? "").map(norm);
  const at = name => cols.findIndex(c => c === name);
  const [clicks, impressions, position] = ["clicks", "impressions", "position"].map(at);
  if (cols.length < 5 || clicks < 0 || impressions < 0 || position < 0) throw new Error("this isn't Search Console's Queries.csv: it needs Clicks, Impressions and Position columns");
  return new Map(lines.map(csvLine).map(r => [norm(r[0]), { clicks: Number(r[clicks]), impressions: Number(r[impressions]), position: Number(r[position]) }]));
}

export function rankReport(queries, keywords = KEYWORDS) {
  const rows = keywords.map(k => ({ ...k, ...(queries.get(norm(k.q)) ?? { clicks: 0, impressions: 0, position: null }) }));
  const within = n => rows.filter(r => r.position !== null && r.position < n + 0.5).length;
  return { rows, total: rows.length, first: within(1), top3: within(3), top10: within(10), seen: rows.filter(r => r.position !== null).length };
}

async function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: node site/tools/ranks.js <Queries.csv>"); process.exitCode = 2; return; }
  const r = rankReport(parseQueries(await fs.readFile(file, "utf8")));
  for (const k of [...r.rows].sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))) {
    console.log(`${(k.position === null ? "not seen" : k.position.toFixed(1)).padStart(8)}  ${String(k.impressions).padStart(6)} shown  ${String(k.clicks).padStart(5)} clicks  ${k.q}  ${k.page}`);
  }
  console.log(`\n${r.total} keywords: ${r.first} at #1, ${r.top3} in the top 3, ${r.top10} in the top 10, ${r.seen} seen at all`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
