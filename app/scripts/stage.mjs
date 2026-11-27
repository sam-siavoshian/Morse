#!/usr/bin/env node
// Lays out what goes inside the Morse app package, in dist/stage, for
// electron-builder (electron-builder.config.cjs packages that folder).
//
// The shell (app/) imports the service from ../src, and spawns it from there
// (shell.js spawnDaemon), so the package keeps the repository's layout:
//
//   dist/stage/
//     package.json      name, version, "main": "app/main.js", the runtime dependencies
//     app/              main.js, shell.js, parts.js, preload.cjs, daemon.js, updater.js, ui/
//     src/              the service, run by the app's own Electron as Node
//     backend/          the Morse Backend's server
//     design/tokens.css
//     node_modules/     production dependencies only
//
//   node scripts/stage.mjs            (npm run stage; npm run dist runs it first)

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.join(APP, "..");
const STAGE = path.join(APP, "dist", "stage");

const appPkg = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8"));
const rootPkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const { VERSION } = await import(path.join(ROOT, "src", "service", "version.js"));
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
for (const f of ["main.js", "shell.js", "parts.js", "preload.cjs", "daemon.js", "updater.js", "package.json"]) cpSync(path.join(APP, f), path.join(STAGE, "app", f));
cpSync(path.join(APP, "ui"), path.join(STAGE, "app", "ui"), { recursive: true });
cpSync(path.join(ROOT, "src"), path.join(STAGE, "src"), { recursive: true });
cpSync(path.join(ROOT, "backend"), path.join(STAGE, "backend"), { recursive: true, filter: (p) => !p.includes(`${path.sep}node_modules`) });
mkdirSync(path.join(STAGE, "design"), { recursive: true });
cpSync(path.join(ROOT, "design", "tokens.css"), path.join(STAGE, "design", "tokens.css"));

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
