#!/usr/bin/env node
// Lays out the JavaScript the Morse app runs, in app/dist/stage. The host
// (app/host, Tauri) carries this folder as its resources, at
// <resources>/app, and runs app/main.js there with the Node.js it downloads
// on first launch (docs/dev/native-host.md).
//
// The shell (app/) imports the service from ../src and spawns it from there
// (shell.js spawnDaemon), so the stage keeps the repository's layout:
//
//   dist/stage/
//     package.json      name, version, "main": "app/main.js", the runtime dependencies
//     app/              the shell: main.js and every file it imports, ui/,
//                       host/electron.js and host/inject.js, ondemand/ (Frida's pins)
//     src/              the service
//     backend/          the Morse Backend's server
//     design/tokens.css
//     config/telemetry.json  the PostHog project key (from config/posthog.json)
//     config/services.json   where this package signs in (from the environment)
//     native/morse-audio-tap  the audio helper (macOS, universal)
//     node_modules/     production dependencies, one bundle each (bun build)
//     THIRD_PARTY_LICENSES.txt   their licences
//
// Not in it: Electron, electron-updater, Frida and rea-agents (downloaded
// when needed: src/adapters/native/frida.js, src/rea/provision.js).
//
// Dependencies come from the repository's bun.lock with `bun install
// --frozen-lockfile --production --ignore-scripts`: the same versions the
// tests ran against, each checked against its integrity hash, and no
// package's install script runs on the build machine. The install gets a
// cache of its own, made empty for it: bun trusts a package already in its
// shared cache without checking it against the lockfile. Then bun bundles
// them: see bundleDependencies.
//
//   node scripts/stage.mjs            (bun run stage; bun run release runs it first)

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(APP, "..");
export const STAGE = path.join(APP, "dist", "stage");

// Shell files that are development tools, never shipped even if something imports them.
const DEV_ONLY = new Set(["shots.js", "parts-demo.mjs"]);
// Files the host reads itself (not imported by any JS), shipped as they are.
export const HOST_FILES = ["host/electron.js", "host/inject.js"];

// Every file under app/ that app/main.js reaches through relative imports
// (static, dynamic with a literal, require, new URL(…, import.meta.url)).
// Imports into ../src are covered by copying src/ whole.
export function shellFiles(appDir = APP, entry = "main.js", read = (f) => readFileSync(f, "utf8")) {
  const seen = new Set();
  const queue = [entry];
  const spec = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|new\s+URL\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    const abs = path.join(appDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`app/${rel} is imported but isn't there`);
    seen.add(rel);
    if (!/\.(m?js|cjs)$/.test(rel)) continue;
    for (const m of read(abs).matchAll(spec)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (target.startsWith("../")) continue; // ../src, ../design: copied whole
      if (DEV_ONLY.has(target)) throw new Error(`app/${rel} imports app/${target}, a development tool`);
      queue.push(target);
    }
  }
  return [...seen].sort();
}

// The bare specifiers of each dependency the shipped code names: the package
// itself and any subpath ("@strands-agents/sdk/multiagent"). files: paths of
// the stage's .js files.
export function usedSpecifiers(files, deps, read = (f) => readFileSync(f, "utf8")) {
  const out = new Map(deps.map((d) => [d, new Set([d])]));
  const esc = (d) => d.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const patterns = deps.map((d) => [d, new RegExp(`["'](${esc(d)}(?:/[A-Za-z0-9._/-]+)?)["']`, "g")]);
  for (const f of files) {
    const text = read(f);
    for (const [d, re] of patterns) for (const m of text.matchAll(re)) out.get(d).add(m[1]);
  }
  return new Map([...out].map(([d, set]) => [d, [...set].sort()]));
}

// The file a specifier is bundled to: "index" for the package, the subpath with dashes otherwise.
export const entryName = (dep, spec) => (spec === dep ? "index" : spec.slice(dep.length + 1).replace(/[^A-Za-z0-9]+/g, "-"));

// The package.json of a bundled dependency: each specifier the code uses, mapped to its file.
export function bundleManifest(dep, version, specs) {
  return {
    name: dep,
    version,
    private: true,
    type: "module",
    description: "Bundled for the Morse app by app/scripts/stage.mjs. Licences: THIRD_PARTY_LICENSES.txt at the top of the app.",
    exports: Object.fromEntries(specs.map((s) => [s === dep ? "." : `./${s.slice(dep.length + 1)}`, `./${entryName(dep, s)}.js`])),
  };
}

// The entry module that re-exports one specifier, the same names as the real one.
export const entrySource = (spec, names) => `export * from ${JSON.stringify(spec)};\n${names.includes("default") ? `export { default } from ${JSON.stringify(spec)};\n` : ""}`;

// Every .js file under dir.
function jsFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") out.push(...jsFiles(abs)); }
    else if (/\.(m?js|cjs)$/.test(e.name)) out.push(abs);
  }
  return out;
}

// Every package bun installed (nested ones too): { name, version, dir }.
function installed(nm) {
  const out = [];
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const abs = path.join(dir, name);
      if (name.startsWith("@")) { for (const sub of readdirSync(abs)) pkgAt(path.join(abs, sub)); continue; }
      pkgAt(abs);
    }
  };
  const pkgAt = (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      out.push({ name: pkg.name, version: pkg.version, license: pkg.license, dir });
    } catch { return; }
    visit(path.join(dir, "node_modules"));
  };
  visit(nm);
  return out.sort((a, b) => a.name.localeCompare(b.name) || String(a.version).localeCompare(String(b.version)));
}

// The licence texts of every package in node_modules, one after the other.
export function licenses(nm) {
  const parts = [];
  for (const p of installed(nm)) {
    const files = readdirSync(p.dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).sort();
    const texts = files.map((f) => readFileSync(path.join(p.dir, f), "utf8").trim());
    parts.push(`${p.name}@${p.version} (${p.license || "see below"})\n${"-".repeat(72)}\n${texts.join("\n\n") || `No licence file in the package; its package.json says ${p.license || "nothing"}.`}\n`);
  }
  return `The Morse app bundles these packages (app/scripts/stage.mjs).\n\n${parts.join("\n\n")}`;
}

function run(cmd, args, opts) {
  return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts });
}

// Each dependency's exported names per specifier, read by loading it from `cwd`.
function exportNames(cwd, specs) {
  const out = run(process.execPath, ["--input-type=module", "-e", `const o = {}; for (const s of ${JSON.stringify(specs)}) o[s] = Object.keys(await import(new URL(import.meta.resolve(s)))).sort(); console.log(JSON.stringify(o));`], { cwd });
  return JSON.parse(out.trim().split("\n").pop());
}

// Replace the stage's node_modules with one bundle per dependency, made by
// bun from the packages bun installed (code split, so a class shared by two
// subpaths stays one class). It makes the package about a tenth the size in
// a zip, where each small file costs. Only the dependencies are bundled: the
// service's own files stay as they are (it spawns some by path and loads
// others by URL). Checked afterwards: each specifier exports the same names
// as before, and posthog-node also loads with require().
function bundleDependencies(stage, deps) {
  const nm = path.join(stage, "node_modules");
  const specs = usedSpecifiers(["app", "src", "backend"].flatMap((d) => jsFiles(path.join(stage, d))), deps);
  const all = [...specs.values()].flat();
  const before = exportNames(stage, all);
  const work = path.join(stage, ".bundle");
  const bundles = path.join(work, "out");
  for (const [dep, list] of specs) {
    const entries = path.join(work, "entries", dep);
    mkdirSync(entries, { recursive: true });
    for (const spec of list) writeFileSync(path.join(entries, `${entryName(dep, spec)}.js`), entrySource(spec, before[spec]));
    run("bun", ["build", ...list.map((spec) => path.join(entries, `${entryName(dep, spec)}.js`)), "--target=node", "--format=esm", "--splitting", "--minify-whitespace", "--minify-syntax", "--root", entries, "--outdir", path.join(bundles, dep)], { cwd: stage, stdio: ["ignore", "ignore", "inherit"] });
    const version = JSON.parse(readFileSync(path.join(nm, dep, "package.json"), "utf8")).version;
    writeFileSync(path.join(bundles, dep, "package.json"), JSON.stringify(bundleManifest(dep, version, list), null, 2) + "\n");
  }
  writeFileSync(path.join(stage, "THIRD_PARTY_LICENSES.txt"), licenses(nm));
  rmSync(nm, { recursive: true, force: true });
  cpSync(bundles, nm, { recursive: true });
  rmSync(work, { recursive: true, force: true });

  const after = exportNames(stage, all);
  for (const spec of all) {
    if (JSON.stringify(before[spec]) !== JSON.stringify(after[spec])) throw new Error(`the bundled ${spec} doesn't export what the package does`);
  }
  run(process.execPath, ["-e", `const m = require("posthog-node"); if (typeof m.PostHog !== "function") throw new Error("posthog-node has no PostHog under require()")`], { cwd: stage });
  return specs;
}

// The arguments of the stage's install: the lockfile's production
// dependencies, nothing resolved anew, no package's script run, laid out
// the way npm lays them out (one folder per package, hoisted).
export const INSTALL_ARGS = ["install", "--frozen-lockfile", "--production", "--ignore-scripts", "--linker=hoisted", "--no-progress", "--no-summary"];

// Installs `dir`'s dependencies with bun from its bun.lock, through a cache
// made for this install alone and removed after it.
function installDependencies(dir) {
  try { run("bun", ["--version"]); } catch { throw new Error("bun isn't installed; the stage installs and bundles its dependencies with it (https://bun.sh)"); }
  const cache = mkdtempSync(path.join(os.tmpdir(), "morse-stage-cache-"));
  try {
    execFileSync("bun", INSTALL_ARGS, { cwd: dir, stdio: "inherit", env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache } });
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

// Bytes under p.
export function du(p) {
  const st = lstatSync(p);
  return st.isDirectory() ? readdirSync(p).reduce((n, f) => n + du(path.join(p, f)), 0) : st.size;
}

// The stage's package.json: what Morse is and what it needs at run time.
export function stageManifest(appPkg, rootPkg) {
  return {
    name: "morse",
    productName: appPkg.productName,
    version: appPkg.version,
    description: "Add the features your apps are missing.",
    author: "Morse",
    license: appPkg.license,
    private: true,
    type: "module",
    main: "app/main.js",
    dependencies: { ...rootPkg.dependencies, ...appPkg.dependencies },
  };
}

async function main() {
  const appPkg = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8"));
  const rootPkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const { VERSION } = await import(pathToFileURL(path.join(ROOT, "src", "service", "version.js")).href);
  if (appPkg.version !== VERSION) throw new Error(`app/package.json is ${appPkg.version} but src/service/version.js is ${VERSION}. Set both to the release's version.`);
  if (!existsSync(path.join(APP, "ui", "settings.html"))) throw new Error("app/ui has no built pages. Run bun run build:ui first.");
  if (appPkg.dependencies && Object.keys(appPkg.dependencies).length) throw new Error("app/package.json has dependencies; the shell's runtime dependencies belong in the root package.json");

  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(path.join(STAGE, "app"), { recursive: true });

  // The shell: only what runs. Not the renderer's source, the screenshot or demo harnesses, or dev tools.
  const shell = shellFiles();
  for (const f of [...shell, ...HOST_FILES, "package.json"]) {
    if (!existsSync(path.join(APP, f))) throw new Error(`app/${f} is missing`);
    mkdirSync(path.dirname(path.join(STAGE, "app", f)), { recursive: true });
    cpSync(path.join(APP, f), path.join(STAGE, "app", f));
  }
  cpSync(path.join(APP, "ui"), path.join(STAGE, "app", "ui"), { recursive: true });
  cpSync(path.join(APP, "ondemand"), path.join(STAGE, "app", "ondemand"), { recursive: true });
  cpSync(path.join(ROOT, "src"), path.join(STAGE, "src"), { recursive: true });
  cpSync(path.join(ROOT, "backend"), path.join(STAGE, "backend"), { recursive: true, filter: (p) => !p.split(path.sep).includes("node_modules") });
  mkdirSync(path.join(STAGE, "design"), { recursive: true });
  cpSync(path.join(ROOT, "design", "tokens.css"), path.join(STAGE, "design", "tokens.css"));
  console.log(`stage: the shell (${shell.length} files), src/, backend/, design/tokens.css`);

  // The helper that hears one app for features allowed to (src/audio/tap.js):
  // universal (Apple silicon and Intel), where the service looks for it. macOS
  // only: elsewhere hearing an app isn't available yet.
  if (process.platform === "darwin") {
    const { buildApp } = await import(pathToFileURL(path.join(ROOT, "src", "audio", "tap.js")).href);
    await buildApp(path.join(STAGE, "native", "morse-audio-tap", "build"), { archs: ["arm64", "x86_64"] });
    console.log("stage: native/morse-audio-tap (universal)");
  }

  // Where this package finds the account service and Morse's server
  // (src/shared/services.js reads it). From MORSE_SUPABASE_URL,
  // MORSE_SUPABASE_ANON_KEY and MORSE_CLOUD_URL; checked the same way the
  // service checks it, so a bad value fails the build instead of shipping.
  {
    const { serviceUrl, anonKey } = await import(pathToFileURL(path.join(ROOT, "src", "shared", "services.js")).href);
    const e = process.env;
    const want = { supabaseUrl: ["MORSE_SUPABASE_URL", serviceUrl], supabaseAnonKey: ["MORSE_SUPABASE_ANON_KEY", anonKey], cloudUrl: ["MORSE_CLOUD_URL", serviceUrl] };
    const out = {};
    for (const [k, [name, check]] of Object.entries(want)) {
      if (!e[name]) continue;
      const ok = check(e[name]);
      if (!ok) throw new Error(`${k} (${name}) isn't usable: an https:// address, or the anon key as one token.`);
      out[k] = ok;
    }
    if (Object.keys(out).length) {
      mkdirSync(path.join(STAGE, "config"), { recursive: true });
      writeFileSync(path.join(STAGE, "config", "services.json"), JSON.stringify(out, null, 2) + "\n");
      console.log(`stage: services: ${Object.keys(out).join(", ")}`);
    } else {
      console.warn("stage: no MORSE_SUPABASE_URL / MORSE_SUPABASE_ANON_KEY / MORSE_CLOUD_URL: this package can't sign in or reach Morse's server.");
    }
  }

  // Where usage and crash reports go (src/telemetry). Only a package sends
  // them: from the source tree there is no config/telemetry.json, so
  // development and the tests stay silent. A PostHog project key is public.
  {
    const { posthogKey, posthogHost } = JSON.parse(readFileSync(path.join(ROOT, "config", "posthog.json"), "utf8"));
    if (!/^phc_[A-Za-z0-9]{20,}$/.test(posthogKey || "") || !/^https:\/\//.test(posthogHost || "")) throw new Error("config/posthog.json needs posthogKey (phc_…) and posthogHost (https://…)");
    mkdirSync(path.join(STAGE, "config"), { recursive: true });
    writeFileSync(path.join(STAGE, "config", "telemetry.json"), JSON.stringify({ posthogKey, posthogHost }, null, 2) + "\n");
    console.log("stage: config/telemetry.json");
  }

  // Production dependencies, exactly as the repository's lockfile has them.
  // bun install needs the manifest the lock was made from; the stage keeps
  // only the runtime one afterwards.
  writeFileSync(path.join(STAGE, "package.json"), JSON.stringify(rootPkg, null, 2) + "\n");
  cpSync(path.join(ROOT, "bun.lock"), path.join(STAGE, "bun.lock"));
  installDependencies(STAGE);
  rmSync(path.join(STAGE, "bun.lock"), { force: true });
  const manifest = stageManifest(appPkg, rootPkg);
  writeFileSync(path.join(STAGE, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  const specs = bundleDependencies(STAGE, Object.keys(manifest.dependencies));
  console.log(`stage: bundled ${[...specs.values()].flat().join(", ")}`);
  for (const banned of ["electron", "electron-updater", "frida", "rea-agents"]) {
    if (existsSync(path.join(STAGE, "node_modules", banned))) throw new Error(`node_modules/${banned} must not ship (it's downloaded when needed, or not used)`);
  }
  console.log(`stage: Morse ${appPkg.version} laid out in ${path.relative(process.cwd(), STAGE) || STAGE} (${(du(STAGE) / 1e6).toFixed(1)} MB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`stage: ${e.message}`); process.exit(1); });
}
