#!/usr/bin/env node
// Publishes a release (what electron-builder wrote in dist/release) as a GitHub
// release of this repository, tagged v<version>. That release is the update
// feed (https://github.com/sam-siavoshian/Morse/releases/latest/download) and
// what the install scripts (site/install.sh, site/install.ps1) download.
//
// - Every file a latest*.yml names must be there, or nothing is published.
// - SHA256SUMS lists every package. The install scripts check against it.
// - The release is made as a draft, every file is uploaded, then it's published
//   and marked latest in one step: an app or an install never sees a release
//   with files missing.
// - The tag must already be on GitHub (`git push origin v2.0.6`).
// - Running it again for a release that's still a draft uploads the files
//   again; for one already published it stops, so files people may be
//   downloading are never swapped.
//
//   node scripts/publish-release.mjs [dir] [--dry-run]       (dir: dist/release)
//
// Uses the GitHub CLI (gh), signed in with write access to the repository. In
// the release workflow that's GH_TOKEN, the workflow's own token.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, "..");
const ROOT = path.join(APP, "..");

// What an update or a first install downloads. Not builder-debug.yml, not the unpacked folders.
const RELEASE_FILE = /\.(dmg|zip|exe|AppImage|blockmap)$/;
const FEED_FILE = /^latest(-mac|-linux)?(-arm64)?\.yml$/;

export function plan(files, read) {
  const assets = files.filter((f) => RELEASE_FILE.test(f)).sort();
  const feeds = files.filter((f) => FEED_FILE.test(f)).sort();
  if (!feeds.length) throw new Error("no latest*.yml here: build first (npm run dist)");
  const versions = new Set();
  // Every file a latest*.yml names must be going up too.
  for (const f of feeds) {
    const text = read(f);
    const named = [...text.matchAll(/^\s*(?:-\s*)?(?:url|path):\s*(.+)$/gm)].map((m) => unquote(m[1]));
    for (const n of named) if (!assets.includes(n)) throw new Error(`${f} names ${n}, which isn't in this release`);
    const v = /^version:\s*(.+)$/m.exec(text);
    if (!v) throw new Error(`${f} has no version`);
    versions.add(unquote(v[1]));
  }
  if (versions.size !== 1) throw new Error(`the latest*.yml files name different versions: ${[...versions].join(", ")}`);
  const [version] = versions;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a release version (like 2.0.6)`);
  return { assets, feeds, version, tag: `v${version}` };
}

const unquote = (s) => s.trim().replace(/^['"]|['"]$/g, "");

// "<sha256>  <file>" per package, the format `shasum -a 256 -c` reads.
export function sha256sums(files, read) {
  return files.filter((f) => !f.endsWith(".blockmap")).map((f) => `${createHash("sha256").update(read(f)).digest("hex")}  ${f}`).join("\n") + "\n";
}

// The release notes: this version's section of CHANGELOG.md, or a plain line.
export function notesFor(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^## ${version.replace(/\./g, "\\.")}(\\s|$)`).test(l));
  if (start < 0) return `Morse ${version}.`;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim() || `Morse ${version}.`;
}

function gh(args, { capture = false } = {}) {
  const repo = process.env.GITHUB_REPOSITORY ? ["--repo", process.env.GITHUB_REPOSITORY] : [];
  return execFileSync("gh", [...args, ...repo], { cwd: ROOT, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", shell: process.platform === "win32" });
}

function existing(tag) {
  try { return JSON.parse(gh(["release", "view", tag, "--json", "isDraft,url"], { capture: true })); }
  catch (e) {
    if (/release not found/i.test(String(e.stderr || e.message))) return null;
    throw e;
  }
}

function main(argv) {
  const dry = argv.includes("--dry-run");
  const dir = path.resolve(argv.find((a) => !a.startsWith("--")) || path.join(APP, "dist", "release"));
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist. Build first: npm run dist`);
  const files = readdirSync(dir).filter((f) => statSync(path.join(dir, f)).isFile());
  const read = (f) => readFileSync(path.join(dir, f));
  const { assets, feeds, version, tag } = plan(files, (f) => read(f).toString("utf8"));

  const sums = sha256sums(assets, read);
  writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  const upload = [...assets, ...feeds, "SHA256SUMS"].map((f) => path.join(dir, f));
  console.log(`${tag}: ${assets.length} packages, ${feeds.join(", ")}, SHA256SUMS`);
  if (dry) { for (const f of upload) console.log(`  would upload ${path.basename(f)}`); return; }

  const work = mkdtempSync(path.join(os.tmpdir(), "morse-release-"));
  try {
    const notes = path.join(work, "notes.md");
    const changelog = existsSync(path.join(ROOT, "CHANGELOG.md")) ? readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8") : "";
    writeFileSync(notes, notesFor(changelog, version));
    const was = existing(tag);
    if (was && !was.isDraft) throw new Error(`${tag} is already published (${was.url}). Cut a new version instead.`);
    if (was) gh(["release", "upload", tag, ...upload, "--clobber"]);
    else gh(["release", "create", tag, ...upload, "--draft", "--verify-tag", "--title", `Morse ${version}`, "--notes-file", notes]);
    gh(["release", "edit", tag, "--draft=false", "--latest"]);
    console.log(`Published ${tag}.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`publish-release: ${e.message}`); process.exit(1); }
}
