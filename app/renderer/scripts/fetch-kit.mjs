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
// renderer/bun.lock pins the tarball's sha512, and bun install checks it. bun
// pm pack makes the same bytes from the same files, so the pinned commit packs
// to exactly that hash. This checks it too, before anything is installed: a
// tarball already here is used only if it still has that hash, and a new pack
// that doesn't is refused.
//
// To move to a newer kit: change KIT_COMMIT, run `bun run build:ui` in app/
// (it stops: the new pack isn't the pinned one), run `bun update
// @sam/design-system` in app/renderer to pin it in bun.lock, run `bun run
// build:ui` again and look at the screenshots.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KIT_REPO = "https://github.com/sam-siavoshian/sam-designsystem.git";
export const KIT_COMMIT = "adcc1cf9515be9a8c5cae7add60e9cd86344f7b5";
const KIT_PATH = "packages/design";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.join(HERE, "..", ".kit");
const TARBALL = path.join(KIT, "sam-design-system.tgz");
const STAMP = path.join(KIT, "stamp");
const LOCK = path.join(HERE, "..", "bun.lock");

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString().trim();

// The kit's sha512 in a bun.lock's text (its one line for @sam/design-system).
export function lockedIntegrity(lockText) {
  const line = lockText.split("\n").find((l) => l.trimStart().startsWith('"@sam/design-system": ['));
  const m = line && /"(sha512-[A-Za-z0-9+/]{86}==)"\],?\s*$/.exec(line);
  if (!m) throw new Error("renderer/bun.lock has no sha512 for @sam/design-system");
  return m[1];
}

// A file's sha512, written the way a lockfile writes it.
export const integrityOf = (file) => `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;

function pack(packageDir, stamp) {
  mkdirSync(KIT, { recursive: true });
  rmSync(TARBALL, { force: true });
  rmSync(STAMP, { force: true });
  // No package scripts run: the pack is the kit's files as they are.
  try { run("bun", ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", TARBALL], packageDir); }
  catch (e) { console.error(`kit: couldn't pack ${packageDir} with bun (${e.code === "ENOENT" ? "bun isn't installed: https://bun.sh" : e.message}).`); process.exit(1); }
  writeFileSync(STAMP, stamp + "\n");
  const got = integrityOf(TARBALL), want = lockedIntegrity(readFileSync(LOCK, "utf8"));
  if (got !== want) {
    console.error(`kit: this pack of ${packageDir} (${got}) isn't the one renderer/bun.lock pins (${want}).\n` +
      `     Moving to a newer kit? Run \`bun update @sam/design-system\` in app/renderer to pin it, then build again.\n` +
      `     If not, its files differ from the pinned kit's, or this bun (${run("bun", ["--version"], KIT)}) packs them differently from the one that made the lock.`);
    process.exit(1);
  }
  console.log(`kit: packed ${path.relative(process.cwd(), TARBALL)} (${stamp})`);
}

// The tarball already here is the pinned commit's pack (a stamp alone isn't
// proof: the file could have been changed since).
const fetched = () => {
  if (!existsSync(TARBALL) || !existsSync(STAMP) || readFileSync(STAMP, "utf8").trim() !== KIT_COMMIT) return false;
  try { return integrityOf(TARBALL) === lockedIntegrity(readFileSync(LOCK, "utf8")); } catch { return false; }
};

function main() {
  const local = process.env.SAM_DESIGN_SYSTEM_DIR;
  if (local) {
    const dir = path.resolve(local.replace(/^~(?=\/)/, process.env.HOME || "~"), KIT_PATH);
    if (!existsSync(path.join(dir, "package.json"))) {
      console.error(`kit: ${dir} has no package.json. Point SAM_DESIGN_SYSTEM_DIR at a checkout of ${KIT_REPO}.`);
      process.exit(1);
    }
    pack(dir, `local:${dir}`);
  } else if (fetched()) {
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
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
