#!/usr/bin/env node
// Fetches the design system Morse's renderer is built from (@sam/design-system,
// the owner's kit: private, not on npm) at one pinned commit, and packs it into
// .kit/sam-design-system.tgz, which renderer/package.json depends on as a file.
// .kit/ is gitignored: nothing of the kit is committed here.
//
//   node scripts/fetch-kit.mjs            fetch the pinned commit (skipped when already there)
//   SAM_DESIGN_SYSTEM_DIR=~/sam-designsystem node scripts/fetch-kit.mjs
//                                          pack a local checkout instead (offline, or trying a kit change)
//
// To move to a newer kit: change KIT_COMMIT, run `npm run build:ui` in app/, look at the screenshots.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KIT_REPO = "https://github.com/sam-siavoshian/sam-designsystem.git";
export const KIT_COMMIT = "adcc1cf9515be9a8c5cae7add60e9cd86344f7b5";
const KIT_PATH = "packages/design";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.join(HERE, "..", ".kit");
const TARBALL = path.join(KIT, "sam-design-system.tgz");
const STAMP = path.join(KIT, "stamp");

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();

function pack(packageDir, stamp) {
  mkdirSync(KIT, { recursive: true });
  const out = JSON.parse(run("npm", ["pack", packageDir, "--pack-destination", KIT, "--json", "--silent"], KIT));
  // npm up to 11 prints a list of packs; npm 12 prints an object keyed by package name.
  const packed = Array.isArray(out) ? out[0] : Object.values(out)[0];
  const file = path.join(KIT, packed.filename);
  if (file !== TARBALL) renameSync(file, TARBALL);
  writeFileSync(STAMP, stamp + "\n");
  console.log(`kit: packed ${path.relative(process.cwd(), TARBALL)} (${stamp})`);
}

const local = process.env.SAM_DESIGN_SYSTEM_DIR;
if (local) {
  const dir = path.resolve(local.replace(/^~(?=\/)/, process.env.HOME || "~"), KIT_PATH);
  if (!existsSync(path.join(dir, "package.json"))) {
    console.error(`kit: ${dir} has no package.json. Point SAM_DESIGN_SYSTEM_DIR at a checkout of ${KIT_REPO}.`);
    process.exit(1);
  }
  pack(dir, `local:${dir}`);
} else if (existsSync(TARBALL) && existsSync(STAMP) && readFileSync(STAMP, "utf8").trim() === KIT_COMMIT) {
  console.log(`kit: ${KIT_COMMIT.slice(0, 7)} already fetched`);
} else {
  const repo = path.join(KIT, "repo");
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  console.log(`kit: fetching ${KIT_REPO} at ${KIT_COMMIT.slice(0, 7)}`);
  try {
    run("git", ["init", "-q"], repo);
    run("git", ["remote", "add", "origin", KIT_REPO], repo);
    run("git", ["sparse-checkout", "set", "--no-cone", `/${KIT_PATH}/`], repo);
    run("git", ["fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", KIT_COMMIT], repo);
    run("git", ["checkout", "-q", "FETCH_HEAD"], repo);
  } catch {
    console.error(`kit: couldn't fetch ${KIT_REPO}. It's private: you need read access to it.\n` +
      `     Or set SAM_DESIGN_SYSTEM_DIR to a local checkout of it.`);
    process.exit(1);
  }
  const head = run("git", ["rev-parse", "HEAD"], repo);
  if (head !== KIT_COMMIT) { console.error(`kit: got ${head}, wanted ${KIT_COMMIT}`); process.exit(1); }
  pack(path.join(repo, KIT_PATH), KIT_COMMIT);
  // Keep only the tarball: the checkout is not needed once packed.
  for (const f of readdirSync(KIT)) if (f === "repo") rmSync(path.join(KIT, f), { recursive: true, force: true });
}
