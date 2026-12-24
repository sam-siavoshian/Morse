#!/usr/bin/env node
// Publishes a release (what release.mjs wrote in dist/release, from one or
// all three OS builds) as a GitHub release of this repository, tagged
// v<version>. That release is the update feed
// (https://github.com/sam-siavoshian/Morse/releases/latest/download) and what
// the install scripts (site/install.sh, site/install.ps1) download.
//
// - Every file a latest*.yml names must be there, or nothing is published.
// - Every package the host's updater installs must have its signature
//   (<file>.sig, from release.mjs), and every signature its package.
// - latest.json, the host's feed, is written here from those signatures, so
//   it covers every OS whose build is in the folder (feeds.mjs).
// - SHA256SUMS lists every package. The install scripts check against it.
// - The release is made as a draft, every file is uploaded, then it's published
//   and marked latest in one step: an app or an install never sees a release
//   with files missing.
// - The tag must already be on GitHub (`git push origin v2.0.6`), and point at
//   the commit that was built (GITHUB_SHA in the workflow, HEAD by hand).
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
import { tauriFeed, tauriPlatformOf, verifyUpdateSignature } from "./feeds.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, "..");
const ROOT = path.join(APP, "..");

// What an update or a first install downloads, and the updater signatures.
const RELEASE_FILE = /\.(dmg|zip|exe|AppImage|app\.tar\.gz|sig)$/;
const FEED_FILE = /^latest(-mac|-linux)?(-arm64)?\.yml$/;
export const REPO = process.env.GITHUB_REPOSITORY || "sam-siavoshian/Morse";

export function plan(files, read) {
  const assets = files.filter((f) => RELEASE_FILE.test(f)).sort();
  const feeds = files.filter((f) => FEED_FILE.test(f)).sort();
  if (!feeds.length) throw new Error("no latest*.yml here: build first (bun run release)");
  // The host's updater installs only a signed package: each has its .sig, each .sig its package.
  for (const f of assets) {
    if (f.endsWith(".sig") && !assets.includes(f.slice(0, -4))) throw new Error(`${f} is here without ${f.slice(0, -4)}`);
    if (tauriPlatformOf(f) && !assets.includes(`${f}.sig`)) throw new Error(`${f} has no ${f}.sig: build with TAURI_SIGNING_PRIVATE_KEY set`);
  }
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
  for (const f of assets) {
    const named = /^Morse-(\d+\.\d+\.\d+)-/.exec(f);
    if (named && named[1] !== version) throw new Error(`${f} is from ${named[1]}, the feeds say ${version}`);
  }
  return { assets, feeds, version, tag: `v${version}` };
}

const unquote = (s) => s.trim().replace(/^['"]|['"]$/g, "");

// The public key the host checks updates with (tauri.conf.json).
export const PUBKEY = () => JSON.parse(readFileSync(path.join(APP, "host", "tauri.conf.json"), "utf8")).plugins.updater.pubkey;

// latest.json for the host's updater, from the signed packages in `assets`.
// Each signature is checked first, as the host will check it: made with the
// key whose public half the host carries, over these exact bytes, and bound
// to this version. A release the host would refuse is never published. The
// packages are downloaded from this release's own folder.
export function hostFeed({ assets, version, notes, readText, readBytes, pubkey = PUBKEY(), repo = REPO, pubDate }) {
  const entries = assets.filter((f) => tauriPlatformOf(f)).map((file) => {
    const signature = readText(`${file}.sig`);
    let signed;
    try { signed = verifyUpdateSignature(readBytes(file), signature, pubkey); }
    catch (e) { throw new Error(`${file}.sig: ${e.message} (is TAURI_SIGNING_PRIVATE_KEY the key for tauri.conf.json's pubkey?)`); }
    if (signed !== version) throw new Error(`${file}.sig is bound to version ${signed ?? "none"}, not ${version}`);
    return { file, signature };
  });
  return tauriFeed({ version, notes, pubDate, base: `https://github.com/${repo}/releases/download/v${version}`, entries });
}

// "<sha256>  <file>" per package, the format `shasum -a 256 -c` reads. Not
// the signatures: they aren't downloaded on their own.
export function sha256sums(files, read) {
  return files.filter((f) => !f.endsWith(".sig") && !f.endsWith(".blockmap")).map((f) => `${createHash("sha256").update(read(f)).digest("hex")}  ${f}`).join("\n") + "\n";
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

// The GitHub CLI, run without a shell (on Windows, gh.exe: a shell would read
// the arguments, file names included, a second time).
function gh(args, { capture = false, repo = true } = {}) {
  const r = repo && process.env.GITHUB_REPOSITORY ? ["--repo", process.env.GITHUB_REPOSITORY] : [];
  return execFileSync(process.platform === "win32" ? "gh.exe" : "gh", [...args, ...r], { cwd: ROOT, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" });
}

const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// A release is published only from the commit its tag names: the one this
// run built (GITHUB_SHA in the workflow, HEAD by hand). A tag that's missing,
// or that was moved after the build started, stops it.
export function checkTagCommit(tag, tagCommit, built) {
  if (!/^[0-9a-f]{40}$/.test(tagCommit || "")) throw new Error(`${tag} isn't on GitHub: push it first (git push origin ${tag})`);
  if (tagCommit !== built) throw new Error(`${tag} points at ${tagCommit.slice(0, 12)}, but this release was built from ${built.slice(0, 12)}. Publish only a build of the tagged commit.`);
}

// An older version never becomes "latest": a build that was turned down stays
// publishable for a while, and new installs would get it.
export function checkNewer(version, latest) {
  if (!latest) return;
  const parts = (v) => String(v).replace(/^v/, "").split(".").map(Number);
  const a = parts(version), b = parts(latest);
  if (a.length !== 3 || b.length !== 3 || [...a, ...b].some((n) => !Number.isInteger(n))) throw new Error(`can't compare ${version} with the latest release ${latest}`);
  const i = [0, 1, 2].find((n) => a[n] !== b[n]);
  if (i === undefined || a[i] < b[i]) throw new Error(`${version} isn't newer than the latest release ${latest}. Cut a new version instead.`);
}

function latestOnGitHub() {
  try { return gh(["api", `repos/${REPO}/releases/latest`, "--jq", ".tag_name"], { capture: true, repo: false }).trim(); }
  catch (e) { if (/Not Found/i.test(String(e.stderr || e.message))) return ""; throw e; }
}

function tagCommitOnGitHub(tag) {
  try { return gh(["api", `repos/${REPO}/commits/${encodeURIComponent(tag)}`, "--jq", ".sha"], { capture: true, repo: false }).trim(); }
  catch (e) { if (/No commit found|Not Found|422/i.test(String(e.stderr || e.message))) return ""; throw e; }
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
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist. Build first: bun run release`);
  const files = readdirSync(dir).filter((f) => statSync(path.join(dir, f)).isFile());
  const read = (f) => readFileSync(path.join(dir, f));
  const { assets, feeds, version, tag } = plan(files, (f) => read(f).toString("utf8"));
  const changelog = existsSync(path.join(ROOT, "CHANGELOG.md")) ? readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8") : "";
  const notes = notesFor(changelog, version);

  const sums = sha256sums(assets, read);
  writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  const host = hostFeed({ assets, version, notes, readText: (f) => read(f).toString("utf8"), readBytes: read });
  writeFileSync(path.join(dir, "latest.json"), JSON.stringify(host, null, 2) + "\n");
  const upload = [...assets, ...feeds, "latest.json", "SHA256SUMS"].map((f) => path.join(dir, f));
  console.log(`${tag}: ${assets.length} files, ${feeds.join(", ")}, latest.json (${Object.keys(host.platforms).join(", ")}), SHA256SUMS`);
  if (dry) { for (const f of upload) console.log(`  would upload ${path.basename(f)}`); return; }

  const work = mkdtempSync(path.join(os.tmpdir(), "morse-release-"));
  try {
    const notesFile = path.join(work, "notes.md");
    writeFileSync(notesFile, notes);
    checkTagCommit(tag, tagCommitOnGitHub(tag), git(["rev-parse", `${process.env.GITHUB_SHA || "HEAD"}^{commit}`]));
    const was = existing(tag);
    if (was && !was.isDraft) throw new Error(`${tag} is already published (${was.url}). Cut a new version instead.`);
    checkNewer(version, latestOnGitHub());
    if (was) gh(["release", "upload", tag, ...upload, "--clobber"]);
    else gh(["release", "create", tag, ...upload, "--draft", "--verify-tag", "--title", `Morse ${version}`, "--notes-file", notesFile]);
    // Once more: a newer version may have come out during the upload.
    checkNewer(version, latestOnGitHub());
    gh(["release", "edit", tag, "--draft=false", "--latest"]);
    console.log(`Published ${tag}.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`publish-release: ${e.message}`); process.exit(1); }
}
