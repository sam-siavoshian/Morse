#!/usr/bin/env node
// Pins the Node.js that the Morse app downloads on first launch
// (docs/dev/native-host.md, "Node on first launch"). Writes app/host/runtime.json,
// which the host compiles in (include_str!) and checks every download against.
//
//   node app/scripts/node-pins.mjs [version]     (default: the newest 24.x)
//
// - Reads nodejs.org's SHASUMS256.txt for that version, over HTTPS.
// - Checks SHASUMS256.txt.sig with gpg against the Node.js releasers' keys
//   pinned below (from the "Release keys" list in nodejs/node's README). The
//   keys are fetched by fingerprint and a signature only counts when it was
//   made by one of these fingerprints. Without gpg it says so and stops,
//   unless --no-signature is given (then the pins rest on HTTPS alone).
// - One archive per platform Morse ships: tar.xz on macOS and Linux, zip on
//   Windows (the formats the host unpacks).
// - On macOS the host also checks the running node against its code signature
//   every time it starts it (docs/dev/native-host.md, "Starting Node on a Mac").
//   For each darwin archive this downloads it, checks it against the SHA-256
//   above, takes bin/node out (the system's tar) and pins its cdhash (the hash
//   of its code directory, read from the binary here). runtime.json's `team` is
//   the Node.js Foundation's Developer ID team; where `codesign` is there, both
//   are checked against what it reports.
//
// Run it when Node has a release Morse should move to, then commit the
// regenerated runtime.json. tests/app/node-pins.test.js covers the parser.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const OUT = path.join(APP, "host", "runtime.json");
export const MAJOR = 24;
const DIST = "https://nodejs.org/dist";

// The archive each platform downloads, by the key the host looks up
// (`<os>-<arch>` as Node names them in process.platform / process.arch).
export const PLATFORMS = {
  "darwin-arm64": (v) => `node-v${v}-darwin-arm64.tar.xz`,
  "darwin-x64": (v) => `node-v${v}-darwin-x64.tar.xz`,
  "win32-x64": (v) => `node-v${v}-win-x64.zip`,
  "linux-x64": (v) => `node-v${v}-linux-x64.tar.xz`,
};

// The Developer ID team that signs Node.js's macOS binaries ("Developer ID
// Application: Node.js Foundation (HX7739G8FX)").
export const NODE_TEAM = "HX7739G8FX";
export const MAC_KEYS = Object.keys(PLATFORMS).filter((k) => k.startsWith("darwin-"));

// Primary keys of the people who sign Node.js releases (nodejs/node README,
// "Release keys"). Update this list from there when it changes.
export const RELEASERS = [
  "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356", // Antoine du Hamel
  "DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7", // Juan José Arboleda
  "F97B429D4DB00B9643F6A4C645D265CD0412B8B5", // Marco Ippolito
  "890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4", // Rafael Gonzaga
  "C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C", // Richard Lau
  "108F52B48DB57BB0CC439B2997B01419BD92F80A", // Ruy Adorno
  "655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD", // Stewart X Addison
  "A363A499291CBBC940DD62E41F10027AF002F8B0", // Ulises Gascón
];
// Where each key is fetched from, in order: the Node.js project's key list,
// then keys.openpgp.org. Whatever comes back, only a signature by one of the
// fingerprints above is accepted.
const KEY_URLS = (fpr) => [`https://raw.githubusercontent.com/nodejs/release-keys/HEAD/keys/${fpr}.asc`, `https://keys.openpgp.org/vks/v1/by-fingerprint/${fpr}`];

// SHASUMS256.txt: "<64 hex>  <file name>" a line. Anything else is refused.
export function parseShasums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) {1,2}\*?([A-Za-z0-9._/-]+)$/.exec(line.trim());
    if (!m) throw new Error(`SHASUMS256.txt has a line that isn't "<sha256>  <file>": ${JSON.stringify(line.slice(0, 120))}`);
    if (sums.has(m[2]) && sums.get(m[2]) !== m[1]) throw new Error(`SHASUMS256.txt names ${m[2]} twice with different hashes`);
    sums.set(m[2], m[1]);
  }
  return sums;
}

// runtime.json's content for `version` from its parsed SHASUMS256.txt, and
// (`cdhashes`, { "darwin-arm64": "<40 hex>", ... }) each macOS node's cdhash.
export function runtimePins(version, sums, cdhashes = null) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a Node.js release version`);
  const files = {};
  for (const [key, name] of Object.entries(PLATFORMS)) {
    const file = name(version);
    const sha256 = sums.get(file);
    if (!sha256) throw new Error(`SHASUMS256.txt for v${version} has no ${file}`);
    files[key] = { url: `${DIST}/v${version}/${file}`, sha256 };
    if (cdhashes && key.startsWith("darwin-")) {
      const cdhash = cdhashes[key];
      if (!/^[0-9a-f]{40}$/.test(String(cdhash))) throw new Error(`no cdhash for ${key}`);
      files[key].cdhash = cdhash;
    }
  }
  return cdhashes ? { version, team: NODE_TEAM, files } : { version, files };
}

// The cdhash of a thin 64-bit Mach-O: the hash of its best code directory
// (SHA-384, then SHA-256, then SHA-1), cut to 20 bytes, as hex. What
// `codesign -dvvv` prints as CDHash= and a `cdhash H"..."` requirement names.
const LC_CODE_SIGNATURE = 0x1d;
const CS_SUPERBLOB = 0xfade0cc0, CS_CODEDIRECTORY = 0xfade0c02;
const CD_HASHES = { 1: ["sha1", 1], 3: ["sha256", 2], 2: ["sha256", 3], 4: ["sha384", 4] }; // hashType -> [algorithm, rank]
export function cdhashOf(binary) {
  const b = Buffer.isBuffer(binary) ? binary : Buffer.from(binary);
  const fail = (why) => { throw new Error(`not a signed macOS binary Morse can read: ${why}`); };
  try {
    if (b.length < 32 || b.readUInt32LE(0) !== 0xfeedfacf) fail("not a thin 64-bit Mach-O");
    const ncmds = b.readUInt32LE(16);
    let at = 32, sig = null;
    for (let i = 0; i < ncmds && !sig; i++) {
      const cmd = b.readUInt32LE(at), size = b.readUInt32LE(at + 4);
      if (size < 8) fail("a bad load command");
      if (cmd === LC_CODE_SIGNATURE) sig = b.subarray(b.readUInt32LE(at + 8), b.readUInt32LE(at + 8) + b.readUInt32LE(at + 12));
      at += size;
    }
    if (!sig || sig.length < 12) fail("it has no code signature");
    if (sig.readUInt32BE(0) !== CS_SUPERBLOB) fail("a bad signature blob");
    let best = null;
    for (let i = 0, n = sig.readUInt32BE(8); i < n; i++) {
      const type = sig.readUInt32BE(12 + i * 8), off = sig.readUInt32BE(16 + i * 8);
      if (type !== 0 && !(type >= 0x1000 && type < 0x1005)) continue; // a code directory slot
      if (sig.readUInt32BE(off) !== CS_CODEDIRECTORY) fail("a bad code directory");
      const len = sig.readUInt32BE(off + 4);
      if (len < 44 || off + len > sig.length) fail("a code directory out of bounds");
      const kind = CD_HASHES[sig[off + 37]];
      if (!kind) continue;
      if (!best || kind[1] > best.rank) best = { rank: kind[1], cdhash: createHash(kind[0]).update(sig.subarray(off, off + len)).digest("hex").slice(0, 40) };
    }
    if (!best) fail("no code directory");
    return best.cdhash;
  } catch (e) {
    if (e instanceof RangeError) fail("it ends too soon");
    throw e;
  }
}

// codesign -dvvv's report (it writes it to stderr), or "" where it fails.
function codesignText(file) {
  const r = spawnSync("codesign", ["-dvvv", file], { encoding: "utf8" });
  return `${r.stdout || ""}${r.stderr || ""}`;
}

// The cdhash of bin/node in each macOS archive, each archive checked against
// its pinned SHA-256 first.
async function macCdhashes(version, sums) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-node-sig-"));
  const out = {};
  try {
    for (const key of MAC_KEYS) {
      const file = PLATFORMS[key](version);
      const bytes = await get(`${DIST}/v${version}/${file}`, "bytes");
      if (createHash("sha256").update(bytes).digest("hex") !== sums.get(file)) throw new Error(`${file} doesn't match SHASUMS256.txt`);
      const archive = path.join(dir, file);
      writeFileSync(archive, bytes);
      const inner = `${file.replace(/\.tar\.xz$/, "")}/bin/node`;
      execFileSync("tar", ["-xJf", archive, "-C", dir, inner], { stdio: "ignore" });
      const node = path.join(dir, inner);
      out[key] = cdhashOf(readFileSync(node));
      if (process.platform === "darwin") {
        const text = codesignText(node);
        const team = /^TeamIdentifier=(\S+)$/m.exec(text)?.[1], cd = /^CDHash=([0-9a-f]{40})$/m.exec(text)?.[1];
        if (team !== NODE_TEAM) throw new Error(`${key}: node is signed by team ${team || "none"}, not ${NODE_TEAM}`);
        if (cd !== out[key]) throw new Error(`${key}: codesign says the cdhash is ${cd}, Morse read ${out[key]}`);
      } else console.warn(`node-pins: not on a Mac, so ${key}'s signer wasn't checked with codesign (its cdhash was read from the binary)`);
      console.log(`node-pins: ${key} cdhash ${out[key]}`);
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The newest release of a major line in nodejs.org's index.json.
export function newestOf(index, major = MAJOR) {
  const v = (index || []).map((r) => String(r.version || "").replace(/^v/, "")).filter((v) => new RegExp(`^${major}\\.\\d+\\.\\d+$`).test(v));
  v.sort((a, b) => { const [x, y] = [a, b].map((s) => s.split(".").map(Number)); return y[1] - x[1] || y[2] - x[2]; });
  if (!v.length) throw new Error(`nodejs.org lists no ${major}.x release`);
  return v[0];
}

// The fingerprint gpg reports a good signature was made with: VALIDSIG's
// primary-key fingerprint (the last field), or its signing key when there's no primary.
export function signerOf(status) {
  const m = /^\[GNUPG:\] VALIDSIG ([0-9A-F]{40})\b.*?(?: ([0-9A-F]{40}))?\s*$/m.exec(String(status));
  return m ? (m[2] || m[1]) : null;
}

async function get(url, as = "text") {
  if (!url.startsWith("https://")) throw new Error(`refusing a non-https address: ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.url.startsWith("https://")) throw new Error(`${url} redirected off https`);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return as === "bytes" ? Buffer.from(await res.arrayBuffer()) : res.text();
}

function hasGpg() {
  try { execFileSync("gpg", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

// Checks the detached signature in a throwaway keyring holding only the
// pinned releasers' keys. Returns the signer's fingerprint or throws.
async function verifySignature(shasums, sig) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-node-pins-"));
  try {
    const home = path.join(dir, "gnupg");
    mkdirSync(home, { mode: 0o700 });
    const gpg = (args, input) => execFileSync("gpg", ["--homedir", home, "--batch", "--no-tty", ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    for (const fpr of RELEASERS) {
      let imported = false;
      for (const url of KEY_URLS(fpr)) {
        try { gpg(["--import"], await get(url)); imported = true; break; } catch { /* the next source */ }
      }
      if (!imported) console.warn(`node-pins: couldn't fetch the key ${fpr}`);
    }
    writeFileSync(path.join(dir, "SHASUMS256.txt"), shasums);
    writeFileSync(path.join(dir, "SHASUMS256.txt.sig"), sig);
    let status = "";
    try { status = gpg(["--status-fd", "1", "--verify", path.join(dir, "SHASUMS256.txt.sig"), path.join(dir, "SHASUMS256.txt")]); }
    catch (e) { status = String(e.stdout || ""); }
    const signer = signerOf(status);
    if (!signer || !RELEASERS.includes(signer)) throw new Error(`SHASUMS256.txt isn't signed by a Node.js releaser${signer ? ` (signed by ${signer})` : ""}`);
    return signer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const allowUnsigned = argv.includes("--no-signature");
  const version = argv.find((a) => !a.startsWith("--")) || newestOf(JSON.parse(await get(`${DIST}/index.json`)));
  const base = `${DIST}/v${version}`;
  const shasums = await get(`${base}/SHASUMS256.txt`);
  if (hasGpg()) {
    const signer = await verifySignature(shasums, await get(`${base}/SHASUMS256.txt.sig`, "bytes"));
    console.log(`node-pins: SHASUMS256.txt for v${version} is signed by ${signer}`);
  } else if (allowUnsigned) {
    console.warn("node-pins: gpg isn't installed, so the signature on SHASUMS256.txt was NOT checked (--no-signature). The pins rest on HTTPS alone.");
  } else {
    throw new Error("gpg isn't installed, so the signature on SHASUMS256.txt can't be checked. Install gpg, or pass --no-signature to pin on HTTPS alone.");
  }
  const sums = parseShasums(shasums);
  const pins = runtimePins(version, sums, await macCdhashes(version, sums));
  writeFileSync(OUT, JSON.stringify(pins, null, 2) + "\n");
  console.log(`node-pins: wrote ${path.relative(process.cwd(), OUT) || OUT} for Node.js ${version}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`node-pins: ${e.message}`); process.exit(1); });
}
