#!/usr/bin/env node
// The download a person gets stays under 10 MB on macOS and Windows
// (docs/dev/native-host.md). release.mjs runs this after every build and the
// release fails when a Mac zip or dmg, or the Windows installer, is
// 10,000,000 bytes or more. Linux's AppImage carries its own libraries and
// has no cap.
//
//   node app/scripts/size-budget.mjs [dir]       (dir: app/dist/release)

import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUDGET = 10_000_000;
const CAPPED = /^Morse-.+-(mac-(arm64|x64)\.(zip|dmg)|win-x64\.exe)$/;

// { checked: [{ name, size }], over: [{ name, size }] } for the files in dir.
export function checkBudget(files, budget = BUDGET) {
  const checked = files.filter((f) => CAPPED.test(f.name));
  return { checked, over: checked.filter((f) => f.size >= budget) };
}

export function filesIn(dir) {
  return readdirSync(dir).filter((n) => statSync(path.join(dir, n)).isFile()).map((name) => ({ name, size: statSync(path.join(dir, name)).size }));
}

// Throws (and so fails the release) when a package is over; returns what was checked.
export function enforce(dir, budget = BUDGET, log = console.log) {
  const { checked, over } = checkBudget(filesIn(dir), budget);
  for (const f of checked) log(`size: ${f.name} ${(f.size / 1e6).toFixed(2)} MB${f.size >= budget ? " (over)" : ""}`);
  if (over.length) throw new Error(`over the ${budget.toLocaleString("en-US")}-byte budget: ${over.map((f) => `${f.name} (${f.size.toLocaleString("en-US")} bytes)`).join(", ")}`);
  return checked;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "release"));
  try {
    if (!enforce(dir).length) throw new Error(`no Mac or Windows package in ${dir}`);
  } catch (e) { console.error(`size-budget: ${e.message}`); process.exit(1); }
}
