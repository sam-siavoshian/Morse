#!/usr/bin/env node
// Builds a Morse release for this computer's OS. The GitHub workflow
// (.github/workflows/release.yml) builds all three OSes and publishes them
// together; this is for building, or cutting one by hand.
//
//   npm run release                   build into dist/release
//   npm run release -- --publish      build, then publish as the GitHub release v<version>
//
// --publish puts up only this OS's packages: the other OSes' apps find no
// update in that release, and their install script fails. Prefer the workflow.
// Signing settings: electron-builder.config.cjs. docs/dev/releasing.md has the whole of it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const publish = process.argv.includes("--publish");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: APP, stdio: "inherit", shell: process.platform === "win32" });

const version = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8")).version;
const signed = process.platform === "darwin" ? !!process.env.CSC_LINK : process.platform === "win32" ? !!(process.env.WIN_CSC_LINK || process.env.CSC_LINK) : true;
if (!signed) console.warn(`release: no signing certificate is set, so this ${process.platform === "darwin" ? "Mac" : "Windows"} package is unsigned. It installs with the install script and updates itself; a downloaded installer asks for permission first.`);

console.log(`release: Morse ${version} for ${process.platform}`);
run("npm", ["run", "dist"]);
if (publish) run("node", [path.join("scripts", "publish-release.mjs")]);
else console.log("release: built in dist/release, not published");
