// Packs the Lambda's code into cloud/.build/ for `sam build` / `sam deploy`
// (template.yaml: CodeUri .build/, Handler cloud/src/lambda.handler).
//
// Starts at cloud/src/lambda.js and follows every relative import, so the
// server ships exactly the app's modules it uses (the briefing, the skills,
// the tool list, the models and their prices) from the same files the app
// uses, at the same relative paths. Plus the skills' Markdown, which
// src/agent/skills/index.js reads at run time. No packages: the AWS SDK comes
// with Lambda's Node.js runtime.
//
//   node cloud/scripts/build.js [outDir]   -> prints the files it packed

import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs, readFileSync, readdirSync } from "node:fs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY = path.join(ROOT, "cloud", "src", "lambda.js");
const SKILLS = path.join(ROOT, "src", "agent", "skills");

export function importsOf(file) {
  const text = readFileSync(file, "utf8");
  const out = new Set();
  for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["'](\.{1,2}\/[^"']+)["']/g)) out.add(m[1]);
  for (const m of text.matchAll(/import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) out.add(m[1]);
  return [...out].map((rel) => path.resolve(path.dirname(file), rel));
}

export function walk(entry = ENTRY) {
  const seen = new Set();
  const todo = [entry];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...importsOf(f));
  }
  for (const f of readdirSync(SKILLS)) if (f.endsWith(".md")) seen.add(path.join(SKILLS, f));
  return [...seen].sort();
}

export async function build(outDir = path.join(ROOT, "cloud", ".build")) {
  await fs.rm(outDir, { recursive: true, force: true });
  const files = walk();
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    if (rel.startsWith("..")) throw new Error(`${f} is outside the repository.`);
    await fs.mkdir(path.join(outDir, path.dirname(rel)), { recursive: true });
    await fs.copyFile(f, path.join(outDir, rel));
  }
  await fs.writeFile(path.join(outDir, "package.json"), JSON.stringify({ name: "morse-cloud-lambda", private: true, type: "module" }, null, 2) + "\n");
  return files.map((f) => path.relative(ROOT, f).split(path.sep).join("/"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = await build(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  console.log(files.join("\n"));
}
