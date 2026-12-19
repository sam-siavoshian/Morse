// workspace_search: a model-written pattern over the files in the agent's
// workspace (its feature folders and .reference/). The pattern runs in a
// worker thread of its own that is stopped past its time, never on the
// service's main thread: a regex can backtrack for ever.
//
//   searchWorkspace(root, { pattern, regex?, caseSensitive?, dir?, limit? })
//     -> { matches: [{ file, line, text }], total, files, truncated? }

import path from "node:path";
import { promises as fs } from "node:fs";
import { Worker } from "node:worker_threads";

export const SEARCH_MS = 5000;
const MAX_FILES = 2000;
const MAX_FILE = 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
const MAX_MATCHES = 200;
const MAX_LINE = 300;

// The worker: reads each file, skips binary ones, and reports matching lines.
// CommonJS (an eval worker); it gets only the file list and the pattern.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const { files, pattern, regex, caseSensitive, limit, maxLine } = workerData;
let re = null, bad = null;
try { re = regex ? new RegExp(pattern, caseSensitive ? "" : "i") : null; }
catch (e) { bad = "That isn't a valid regular expression: " + e.message; }
const needle = caseSensitive ? pattern : pattern.toLowerCase();
const matches = []; let total = 0, scanned = 0;
if (bad) parentPort.postMessage({ error: bad });
else {
for (const f of files) {
  let buf;
  try { buf = fs.readFileSync(f.abs); } catch { continue; }
  if (buf.subarray(0, 8192).includes(0)) continue;
  scanned++;
  const lines = buf.toString("utf8").split(/\\r?\\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const hit = re ? re.test(l) : (caseSensitive ? l : l.toLowerCase()).includes(needle);
    if (!hit) continue;
    total++;
    if (matches.length < limit) matches.push({ file: f.rel, line: i + 1, text: l.length > maxLine ? l.slice(0, maxLine) + " …" : l });
  }
}
parentPort.postMessage({ matches, total, files: scanned });
}
`;

// Every regular file under dir (no links followed, no node_modules), relative to root.
async function listFiles(root, dir) {
  const out = [];
  let bytes = 0;
  const walk = async (d) => {
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (out.length >= MAX_FILES || bytes >= MAX_TOTAL) return;
      if (e.name === "node_modules" || e.name === ".git") continue;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile()) {
        const st = await fs.stat(abs).catch(() => null);
        if (!st || st.size > MAX_FILE) continue;
        bytes += st.size;
        out.push({ abs, rel: path.relative(root, abs).split(path.sep).join("/") });
      }
    }
  };
  await walk(dir);
  return out;
}

export async function searchWorkspace(root, { pattern, regex = false, caseSensitive = false, dir, limit = 50, timeoutMs = SEARCH_MS } = {}) {
  const p = String(pattern ?? "");
  if (!p) throw new Error("workspace_search needs a `pattern`.");
  if (p.length > 1000) throw new Error("The pattern is too long (at most 1000 characters).");
  const files = await listFiles(root, dir || root);
  const max = Math.max(1, Math.min(Number(limit) || 50, MAX_MATCHES));
  if (!files.length) return { matches: [], total: 0, files: 0 };
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: { files, pattern: p, regex: !!regex, caseSensitive: !!caseSensitive, limit: max, maxLine: MAX_LINE }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
    let settled = false;
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); w.terminate().catch(() => {}); fn(); };
    const timer = setTimeout(() => finish(() => reject(new Error("That search took too long; make the pattern simpler or search a smaller folder."))), timeoutMs);
    w.on("message", (m) => finish(() => (m?.error ? reject(new Error(m.error)) : resolve({ ...m, ...(m.total > m.matches.length && { truncated: `showing ${m.matches.length} of ${m.total} matching lines` }) }))));
    w.on("error", (e) => finish(() => reject(new Error(`The search failed: ${e?.message || e}`))));
    w.on("exit", () => finish(() => resolve({ matches: [], total: 0, files: 0 })));
  });
}

export default searchWorkspace;
