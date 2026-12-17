#!/usr/bin/env node
// Lays out what goes inside the Morse app package, in dist/stage, for
// electron-builder (electron-builder.config.cjs packages that folder).
//
// The shell (app/) imports the service from ../src, and spawns it from there
// (shell.js spawnDaemon), so the package keeps the repository's layout:
//
//   dist/stage/
//     package.json      name, version, "main": "app/main.js", the runtime dependencies
//     app/              main.js, shell.js, parts.js, app-icon.js, preload.cjs, daemon.js, updater.js, mac-updater.js, ui/
//     src/              the service, run by the app's own Electron as Node
//     backend/          the Morse Backend's server
//     design/tokens.css
//     node_modules/     production dependencies only
//
//   node scripts/stage.mjs            (npm run stage; npm run dist runs it first)

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(APP, "..");
const STAGE = path.join(APP, "dist", "stage");

const appPkg = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8"));
const rootPkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const { VERSION } = await import(pathToFileURL(path.join(ROOT, "src", "service", "version.js")).href);
if (appPkg.version !== VERSION) {
  console.error(`stage: app/package.json is ${appPkg.version} but src/service/version.js is ${VERSION}. Set both to the release's version.`);
  process.exit(1);
}
if (!existsSync(path.join(APP, "ui", "settings.html"))) {
  console.error("stage: app/ui has no built pages. Run npm run build:ui first.");
  process.exit(1);
}

rmSync(STAGE, { recursive: true, force: true });
mkdirSync(path.join(STAGE, "app"), { recursive: true });

// The shell: only what runs. Not the renderer's source, the screenshot or demo harnesses, or dev tools.
for (const f of ["main.js", "shell.js", "parts.js", "app-icon.js", "preload.cjs", "daemon.js", "updater.js", "mac-updater.js", "package.json"]) cpSync(path.join(APP, f), path.join(STAGE, "app", f));
cpSync(path.join(APP, "ui"), path.join(STAGE, "app", "ui"), { recursive: true });
cpSync(path.join(ROOT, "src"), path.join(STAGE, "src"), { recursive: true });
cpSync(path.join(ROOT, "backend"), path.join(STAGE, "backend"), { recursive: true, filter: (p) => !p.includes(`${path.sep}node_modules`) });
mkdirSync(path.join(STAGE, "design"), { recursive: true });
cpSync(path.join(ROOT, "design", "tokens.css"), path.join(STAGE, "design", "tokens.css"));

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
  const want = { supabaseUrl: [e.MORSE_SUPABASE_URL, serviceUrl], supabaseAnonKey: [e.MORSE_SUPABASE_ANON_KEY, anonKey], cloudUrl: [e.MORSE_CLOUD_URL, serviceUrl] };
  const out = {};
  for (const [k, [v, check]] of Object.entries(want)) {
    if (!v) continue;
    const ok = check(v);
    if (!ok) { console.error(`stage: ${k} (${k === "supabaseAnonKey" ? "MORSE_SUPABASE_ANON_KEY" : k === "supabaseUrl" ? "MORSE_SUPABASE_URL" : "MORSE_CLOUD_URL"}) isn't usable: an https:// address, or the anon key as one token.`); process.exit(1); }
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

writeFileSync(path.join(STAGE, "package.json"), JSON.stringify({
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
  optionalDependencies: rootPkg.optionalDependencies || {},
}, null, 2) + "\n");

// Production dependencies only. Native ones (frida) are rebuilt for Electron's
// Node by electron-builder, since the service runs on the app's own Electron.
execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"], { cwd: STAGE, stdio: "inherit", shell: process.platform === "win32" });
console.log(`stage: Morse ${appPkg.version} laid out in ${path.relative(process.cwd(), STAGE) || STAGE}`);
