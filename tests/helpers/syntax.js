// `npm run check`: every JavaScript file in src, backend and app parses.
// This was CI's "Syntax check" job; there is no CI now, so it runs here, on
// any OS (no find or xargs). Dependencies and build output are skipped.

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKIP = new Set(["node_modules", "dist", "build", "out", ".vite"]);
const EXT = /\.(c|m)?js$/;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && EXT.test(entry.name)) yield full;
  }
}

const failed = [];
let count = 0;
for (const top of ["src", "backend", "app"]) {
  for (const file of walk(path.join(ROOT, top))) {
    count++;
    const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (r.status !== 0) failed.push(`${path.relative(ROOT, file)}\n${(r.stderr || r.error?.message || "").trim()}`);
  }
}

if (failed.length) {
  console.error(`Syntax errors in ${failed.length} of ${count} files:\n\n${failed.join("\n\n")}`);
  process.exit(1);
}
console.log(`Syntax check: ${count} files parse.`);
