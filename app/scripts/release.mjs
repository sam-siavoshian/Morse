#!/usr/bin/env node
// Builds a Morse release for this computer's OS and uploads it to the update
// feed. The GitHub workflow (.github/workflows/release.yml) does the same for
// all three OSes at once; this is for cutting one by hand.
//
//   MORSE_UPDATE_URL=https://… npm run release              build, then upload
//   MORSE_UPDATE_URL=https://… npm run release -- --no-upload   build only
//
// Needs MORSE_UPDATE_URL, the upload settings (scripts/upload-feed.mjs), and,
// for a package people install, the signing settings (electron-builder.config.cjs).
// docs/dev/releasing.md has the whole of it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const upload = !process.argv.includes("--no-upload");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: APP, stdio: "inherit", shell: process.platform === "win32" });

if (!process.env.MORSE_UPDATE_URL) {
  console.error("release: set MORSE_UPDATE_URL to the update feed (an https:// folder). Without it the app can't update itself.");
  process.exit(1);
}
const version = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8")).version;
const signed = process.platform === "darwin" ? !!process.env.CSC_LINK : process.platform === "win32" ? !!(process.env.WIN_CSC_LINK || process.env.CSC_LINK) : true;
if (!signed) console.warn(`release: no signing certificate is set, so this ${process.platform === "darwin" ? "Mac" : "Windows"} package is unsigned.${process.platform === "darwin" ? " A Mac won't install updates into it." : ""}`);

console.log(`release: Morse ${version} for ${process.platform}`);
run("npm", ["run", "dist"]);
if (upload) run("node", [path.join("scripts", "upload-feed.mjs")]);
else console.log("release: built in dist/release, not uploaded");
