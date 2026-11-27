#!/usr/bin/env node
// Uploads a release (what electron-builder wrote in dist/release) to the
// update feed: the folder MORSE_UPDATE_URL points at. Any storage with an S3
// API works: S3, Cloudflare R2, Supabase Storage (its S3 endpoint), Backblaze
// B2, MinIO. It uses the AWS CLI.
//
// The installers go up first and the latest*.yml files last, so an app never
// reads a latest*.yml that names a file not there yet. latest*.yml is sent
// with Cache-Control: no-cache, so a CDN in front doesn't hide a new release.
//
//   node scripts/upload-feed.mjs [dir] [--dry-run]       (dir: dist/release)
//
// Set in the environment (in CI, from GitHub secrets and variables):
//   FEED_S3_BUCKET         the bucket
//   FEED_S3_PREFIX         the folder in it, if any ("morse" → s3://bucket/morse/)
//   FEED_S3_ENDPOINT       the S3 endpoint, for anything but AWS itself
//                          (R2: https://<account>.r2.cloudflarestorage.com,
//                           Supabase: https://<project>.supabase.co/storage/v1/s3)
//   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION   the storage's keys (write access)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const dir = path.resolve(args.find((a) => !a.startsWith("--")) || path.join(APP, "dist", "release"));

// What an update or a first install downloads. Not builder-debug.yml, not the unpacked folders.
const RELEASE_FILE = /\.(dmg|zip|exe|AppImage|blockmap)$/;
const FEED_FILE = /^latest(-mac|-linux)?(-arm64)?\.yml$/;

export function plan(files, read) {
  const assets = files.filter((f) => RELEASE_FILE.test(f)).sort();
  const feeds = files.filter((f) => FEED_FILE.test(f)).sort();
  if (!feeds.length) throw new Error("no latest*.yml here: was the package built with MORSE_UPDATE_URL set?");
  // Every file a latest*.yml names must be going up too.
  for (const f of feeds) {
    const named = [...read(f).matchAll(/^\s*(?:-\s*)?(?:url|path):\s*(.+)$/gm)].map((m) => m[1].trim().replace(/^['"]|['"]$/g, ""));
    for (const n of named) if (!assets.includes(n)) throw new Error(`${f} names ${n}, which isn't in this release`);
  }
  return { assets, feeds };
}

function main() {
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist. Build first: npm run dist`);
  const files = readdirSync(dir).filter((f) => statSync(path.join(dir, f)).isFile());
  const { assets, feeds } = plan(files, (f) => readFileSync(path.join(dir, f), "utf8"));
  const bucket = process.env.FEED_S3_BUCKET;
  if (!bucket && !dry) throw new Error("FEED_S3_BUCKET isn't set");
  const prefix = (process.env.FEED_S3_PREFIX || "").replace(/^\/+|\/+$/g, "");
  const dest = (f) => `s3://${bucket || "<bucket>"}/${prefix ? `${prefix}/` : ""}${f}`;
  const endpoint = process.env.FEED_S3_ENDPOINT ? ["--endpoint-url", process.env.FEED_S3_ENDPOINT] : [];
  const put = (f, extra = []) => {
    const cmd = ["s3", "cp", path.join(dir, f), dest(f), "--only-show-errors", ...endpoint, ...extra];
    console.log(`${dry ? "would upload" : "upload"} ${f} → ${dest(f)}`);
    if (!dry) execFileSync("aws", cmd, { stdio: "inherit", shell: process.platform === "win32" });
  };
  for (const f of assets) put(f, ["--cache-control", "public, max-age=31536000, immutable"]);
  for (const f of feeds) put(f, ["--cache-control", "no-cache", "--content-type", "text/yaml"]);
  console.log(`${dry ? "Would upload" : "Uploaded"} ${assets.length} files and ${feeds.join(", ")}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(`upload-feed: ${e.message}`); process.exit(1); }
}
