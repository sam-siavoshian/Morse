#!/usr/bin/env node
// Pins the Frida that Morse downloads the first time the native adapter needs
// it (src/adapters/native/frida.js). Writes app/ondemand/frida/:
//
//   package.json        one dependency: frida, exact version
//   package-lock.json   every package with its integrity hash (npm ci checks them)
//   binding.json        frida's prebuilt native part for each platform Morse
//                       ships, with its SHA-256
//   files.json          the SHA-256 of every file an install holds: each
//                       package's files, from its tarball, and the native part
//                       taken out of each platform's archive
//
// Why binding.json: frida's own install step (prebuild-install) downloads the
// native part from GitHub without checking it against anything, and falls
// back to building from source. Morse installs with --ignore-scripts instead,
// then downloads that file itself and refuses it unless the SHA-256 matches.
// The hashes here come from downloading each file and are checked against the
// digest GitHub reports for the release asset.
//
// Why files.json: the install lives in the person's own folder, where
// anything running as them can change it. Morse checks every file against
// this list (which ships inside the signed app) before each load. Each
// package's tarball is downloaded from the address in the lock and refused
// unless it matches the lock's sha512, so the list follows from the lock.
//
//   node app/scripts/frida-pins.mjs [version]     (default: the version in app/ondemand/frida/package.json)
//   node app/scripts/frida-pins.mjs --files       files.json only, from the lock and binding.json as they are
//
// Keep the root package.json's devDependency on frida at the same version
// (tests/app/packaging.test.js checks it).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { walkTar } from "../../src/adapters/native/frida.js";
import { npmCommand } from "../../src/shared/npm.js";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DIR = path.join(APP, "ondemand", "frida");
export const NAPI = 8;
export const BINDING = "build/frida_binding.node";
// process.platform-process.arch → the name frida's release uses.
export const PLATFORMS = ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"];
export const bindingUrl = (version, key) => `https://github.com/frida/frida/releases/download/${version}/frida-v${version}-napi-v${NAPI}-${key}.tar.gz`;

export function manifest(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a frida release version`);
  return { name: "morse-frida", private: true, description: "The Frida Morse downloads when the native adapter first needs it. Made by app/scripts/frida-pins.mjs.", dependencies: { frida: version } };
}

// Download `url` (https only) to `file`; { sha256, sha512 (base64), size }.
async function download(url, file) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.url.startsWith("https://")) throw new Error(`${url} redirected off https`);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const h256 = createHash("sha256");
  const h512 = createHash("sha512");
  let size = 0;
  await pipeline(Readable.fromWeb(res.body), async function* (src) {
    for await (const chunk of src) { h256.update(chunk); h512.update(chunk); size += chunk.length; yield chunk; }
  }, createWriteStream(file));
  return { sha256: h256.digest("hex"), sha512: h512.digest("base64"), size };
}

// The files npm writes from a package tarball: every regular file, its path
// with the first folder ("package/") taken off, and its SHA-256. npm skips
// links and anything else that isn't a file, and a later entry of the same
// name wins; so does this.
export async function tarballFiles(tgz) {
  const hashes = new Map();
  await walkTar(tgz, (e) => {
    if (e.type !== "0" && e.type !== "7") return null;
    const rel = e.name.split("/").slice(1).join("/");
    if (!rel) return null;
    if (rel.split("/").some((s) => !s || s === "." || s === ".." || /[\\\0:]/.test(s))) throw new Error(`${path.basename(tgz)} has an entry Morse won't install: ${e.name}`);
    const h = createHash("sha256");
    hashes.set(rel, h);
    return (c) => { h.update(c); };
  });
  return Object.fromEntries([...hashes].map(([rel, h]) => [rel, h.digest("hex")]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The SHA-256 and size of `want` in a .tar.gz.
export async function fileInTar(tgz, want) {
  let found = null;
  await walkTar(tgz, (e, stop) => {
    if (found || e.type !== "0" || e.name !== want) return null;
    const h = createHash("sha256");
    found = { h, size: 0 };
    stop();
    return (c) => { h.update(c); found.size += c.length; };
  });
  if (!found) throw new Error(`${path.basename(tgz)} has no ${want}`);
  return { sha256: found.h.digest("hex"), size: found.size };
}

// files.json from a lock (its text) and binding.json (parsed). Downloads
// every package and every platform's native part; refuses any that doesn't
// match its pin.
export async function filesList(lockText, binding, work) {
  const lock = JSON.parse(lockText);
  const packages = {};
  for (const [where, p] of Object.entries(lock.packages || {})) {
    if (!where) continue;
    if (p.link || !/^https:\/\/registry\.npmjs\.org\//.test(p.resolved || "")) throw new Error(`${where} isn't from the npm registry over https`);
    const want = /(?:^|\s)sha512-(\S+)/.exec(p.integrity || "")?.[1];
    if (!want) throw new Error(`${where} has no sha512 integrity`);
    const tgz = path.join(work, "package.tgz");
    const got = await download(p.resolved, tgz);
    if (got.sha512 !== want) throw new Error(`${where}: the tarball's sha512 isn't the lock's`);
    packages[where] = { version: p.version, files: await tarballFiles(tgz) };
    console.log(`frida-pins: ${where} ${p.version}, ${Object.keys(packages[where].files).length} files`);
  }
  const bindings = {};
  for (const [key, pin] of Object.entries(binding.files)) {
    const tgz = path.join(work, "binding.tgz");
    const got = await download(pin.url, tgz);
    if (got.sha256 !== pin.sha256 || got.size !== pin.size) throw new Error(`${path.basename(pin.url)} isn't the one binding.json pins`);
    bindings[key] = await fileInTar(tgz, BINDING);
    console.log(`frida-pins: ${key} native part ${bindings[key].sha256} (${(bindings[key].size / 1e6).toFixed(1)} MB)`);
  }
  return { frida: binding.frida, made: "app/scripts/frida-pins.mjs", packages, bindings };
}

async function main(argv) {
  const work = mkdtempSync(path.join(os.tmpdir(), "morse-frida-pins-"));
  try {
    if (!argv.includes("--files")) {
      const current = JSON.parse(readFileSync(path.join(DIR, "package.json"), "utf8")).dependencies.frida;
      const version = argv.find((a) => !a.startsWith("--")) || current;
      const pkg = manifest(version);

      // The lock, made by npm from the registry: exact versions and integrity.
      writeFileSync(path.join(work, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
      const npm = npmCommand("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"]);
      if (!npm) throw new Error("this Node has no npm beside it");
      execFileSync(npm.command, npm.args, { cwd: work, stdio: "inherit" });
      writeFileSync(path.join(DIR, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
      copyFileSync(path.join(work, "package-lock.json"), path.join(DIR, "package-lock.json"));

      // GitHub's own digest of each release asset, to compare with what we download.
      const rel = await (await fetch(`https://api.github.com/repos/frida/frida/releases/tags/${version}`, { headers: { accept: "application/vnd.github+json" } })).json();
      const digests = new Map((rel.assets || []).map((a) => [a.name, String(a.digest || "").replace(/^sha256:/, "")]));
      const files = {};
      for (const key of PLATFORMS) {
        const url = bindingUrl(version, key);
        const { sha256, size } = await download(url, path.join(work, "binding.tgz"));
        const gh = digests.get(path.basename(url));
        if (gh && gh !== sha256) throw new Error(`${path.basename(url)}: downloaded ${sha256}, GitHub says ${gh}`);
        if (!gh) console.warn(`frida-pins: GitHub reports no digest for ${path.basename(url)}; pinned from the download alone`);
        files[key] = { url, sha256, size };
        console.log(`frida-pins: ${key} ${sha256} (${(size / 1e6).toFixed(1)} MB)`);
      }
      writeFileSync(path.join(DIR, "binding.json"), JSON.stringify({ frida: version, napi: NAPI, file: BINDING, files }, null, 2) + "\n");
    }
    const list = await filesList(readFileSync(path.join(DIR, "package-lock.json"), "utf8"), JSON.parse(readFileSync(path.join(DIR, "binding.json"), "utf8")), work);
    writeFileSync(path.join(DIR, "files.json"), JSON.stringify(list, null, 2) + "\n");
    console.log(`frida-pins: app/ondemand/frida pinned to frida ${list.frida}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`frida-pins: ${e.message}`); process.exit(1); });
}
