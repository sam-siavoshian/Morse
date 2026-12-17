// The update feeds a release publishes, and the names of its files.
//
// - latest.json: what Morse 2.0.9 and later read (the host's updater, Tauri's
//   format). One file for every platform, each entry a package and its
//   minisign signature. publish-release.mjs writes it from the .sig files the
//   builds left, so the three OS builds don't have to meet first.
// - latest-mac.yml, latest.yml, latest-linux.yml: what the Electron builds
//   (2.0.8 and earlier) read through electron-updater. They point those apps
//   at the new packages, once, and electron-updater checks each download
//   against the SHA-512 here: on a Mac the zip of the new Morse.app (the
//   Electron app's own updater also checks it's signed with Morse's
//   certificate), on Windows the new installer, on Linux the new AppImage.

import { createHash, createPublicKey, verify } from "node:crypto";

// The package names the install scripts (site/install.sh, site/install.ps1)
// and both updaters look for. arch is Node's (arm64, x64).
export const names = {
  macZip: (v, arch) => `Morse-${v}-mac-${arch}.zip`,
  macDmg: (v, arch) => `Morse-${v}-mac-${arch}.dmg`,
  macUpdate: (v, arch) => `Morse-${v}-mac-${arch}.app.tar.gz`,
  // Not published: the Mac app as the build left it, not signed yet (release.mjs build → package-mac).
  macApp: (v, arch) => `Morse-${v}-mac-${arch}.app.tar`,
  winExe: (v) => `Morse-${v}-win-x64.exe`,
  linuxAppImage: (v) => `Morse-${v}-linux-x86_64.AppImage`,
};

// The latest.json platform key a host updater package is for, or null.
export function tauriPlatformOf(file) {
  let m;
  if ((m = /^Morse-\d+\.\d+\.\d+-mac-(arm64|x64)\.app\.tar\.gz$/.exec(file))) return m[1] === "arm64" ? "darwin-aarch64" : "darwin-x86_64";
  if (/^Morse-\d+\.\d+\.\d+-win-x64\.exe$/.test(file)) return "windows-x86_64";
  if (/^Morse-\d+\.\d+\.\d+-linux-x86_64\.AppImage$/.test(file)) return "linux-x86_64";
  return null;
}

// electron-updater's hash: SHA-512, base64.
export const sha512 = (bytes) => createHash("sha512").update(bytes).digest("base64");

// An electron-updater feed (latest*.yml). files: [{ name, sha512, size }];
// the first is also the top-level path (what older electron-updaters read).
export function electronFeed({ version, files, releaseDate = new Date().toISOString() }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a release version`);
  if (!files.length) throw new Error("a feed needs at least one file");
  for (const f of files) {
    if (!/^[A-Za-z0-9._-]+$/.test(f.name)) throw new Error(`${f.name} isn't a plain file name`);
    if (!/^[A-Za-z0-9+/]+=*$/.test(f.sha512) || Buffer.from(f.sha512, "base64").length !== 64) throw new Error(`${f.name}: not a SHA-512 in base64`);
    if (!Number.isInteger(f.size) || f.size <= 0) throw new Error(`${f.name}: no size`);
  }
  const lines = [`version: ${version}`, "files:"];
  for (const f of files) lines.push(`  - url: ${f.name}`, `    sha512: ${f.sha512}`, `    size: ${f.size}`);
  lines.push(`path: ${files[0].name}`, `sha512: ${files[0].sha512}`, `releaseDate: '${releaseDate}'`);
  return lines.join("\n") + "\n";
}

// latest.json. entries: { file, signature } per updater package; base: the
// https folder the packages are downloaded from (the release's own, so an app
// never mixes one release's feed with another's files).
export function tauriFeed({ version, notes = "", pubDate = new Date().toISOString(), base, entries }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${version} isn't a release version`);
  if (!/^https:\/\//.test(base)) throw new Error(`the download address must be https://, got ${base}`);
  const platforms = {};
  for (const { file, signature } of entries) {
    const key = tauriPlatformOf(file);
    if (!key) throw new Error(`${file} isn't a package the host's updater installs`);
    if (platforms[key]) throw new Error(`two packages for ${key}`);
    const sig = String(signature).trim();
    if (!/^[A-Za-z0-9+/]+=*$/.test(sig) || !Buffer.from(sig, "base64").toString("utf8").startsWith("untrusted comment:")) throw new Error(`${file}.sig isn't a minisign signature`);
    platforms[key] = { signature: sig, url: `${base.replace(/\/+$/, "")}/${file}` };
  }
  if (!Object.keys(platforms).length) throw new Error("no signed packages for the host's updater (the .sig files)");
  return { version, notes, pub_date: pubDate, platforms };
}

// Checks a package's .sig the way the host's updater does
// (tauri-plugin-updater: minisign, Ed25519 over the file's BLAKE2b-512, and
// over the signature and its trusted comment), against the public key the
// host carries (tauri.conf.json plugins.updater.pubkey). Both are base64 of
// the minisign text, as Tauri writes them. Returns the version the signature
// is bound to (the trusted comment's "version:"), or null when it has none.
// Throws when the signature isn't valid for these bytes and this key.
export function verifyUpdateSignature(bytes, signatureB64, pubkeyB64) {
  const lines = (b64) => Buffer.from(String(b64).trim(), "base64").toString("utf8").split(/\r?\n/);
  const key = Buffer.from(lines(pubkeyB64)[1] || "", "base64");
  if (key.length !== 42 || key.subarray(0, 2).toString() !== "Ed") throw new Error("not a minisign public key");
  const [, sigLine = "", commentLine = "", globalLine = ""] = lines(signatureB64);
  const sig = Buffer.from(sigLine, "base64");
  if (sig.length !== 74) throw new Error("not a minisign signature");
  const alg = sig.subarray(0, 2).toString();
  if (alg !== "ED" && alg !== "Ed") throw new Error("not a minisign signature");
  if (!sig.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error("signed with another key");
  if (!commentLine.startsWith("trusted comment: ")) throw new Error("the signature has no trusted comment");
  const comment = commentLine.slice("trusted comment: ".length);
  // Ed25519 public key as SPKI DER: a fixed 12-byte prefix, then the 32 bytes.
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]), format: "der", type: "spki" });
  const signed = alg === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  if (!verify(null, signed, pub, sig.subarray(10))) throw new Error("the signature doesn't match the file");
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment, "utf8")]), pub, Buffer.from(globalLine, "base64"))) throw new Error("the trusted comment was changed");
  return comment.split("\t").find((f) => f.startsWith("version:"))?.slice("version:".length) ?? null;
}
