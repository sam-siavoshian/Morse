// APFS shadow-copy re-sign & Electron fuse unlocker for hardened third-party
// binaries that refuse live attach or strip --remote-debugging-port.
//
// Core safety invariants:
//   - NEVER modifies the original .app bundle or binary on disk.
//   - Refuses System Integrity Protection (SIP) paths outright.
//   - Uses APFS copy-on-write cloning (`cp -c -R`) on macOS so clones are instant
//     and consume near-zero extra disk space.
//   - Reports Team-ID-bound entitlements (Keychain / iCloud) clearly as warnings
//     because an ad-hoc re-signed shadow copy won't inherit Apple team IDs.

import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { promises as fsPromises } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSipProtected } from "./signing.js";

const execFileAsync = promisify(execFile);

// Electron's official fuse wire sentinel (from @electron/fuses).
// Layout after the 32-byte sentinel: [versionByte, fuseCountByte, fuse0, fuse1, ...],
// each fuse '1' (enabled), '0' (disabled) or 'r' (removed). The order is
// @electron/fuses' FuseV1Options: 0 RunAsNode, 1 EnableCookieEncryption,
// 2 EnableNodeOptionsEnvironmentVariable, 3 EnableNodeCliInspectArguments,
// 4 EnableEmbeddedAsarIntegrityValidation, 5 OnlyLoadAppFromAsar, ...
// (checked against a real app: OpenCode 2.4.3's wire "011000011").
export const ELECTRON_FUSE_SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
export const FUSE_ENABLE_NODE_CLI_INSPECT = 3;
export const FUSE_ASAR_INTEGRITY = 4;

/** The fuse wire in an Electron binary: { version, fuses: "011..." } or null. */
export function readElectronFuses(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const idx = data.indexOf(Buffer.from(ELECTRON_FUSE_SENTINEL, "ascii"));
  if (idx < 0) return null;
  const start = idx + ELECTRON_FUSE_SENTINEL.length;
  const count = data[start + 1];
  if (!Number.isInteger(count) || start + 2 + count > data.length) return null;
  return { version: data[start], fuses: data.subarray(start + 2, start + 2 + count).toString("latin1") };
}

// What an Electron app's own code calls to take a command line switch away.
const REMOVE_SWITCH = Buffer.from(".commandLine.removeSwitch", "latin1");
// The switches that open (or point) the debugging port Morse reaches pages through.
const DEBUG_SWITCHES = ["remote-debugging-port", "remote-debugging-address", "remote-debugging-pipe"];
// How far from a removeSwitch call its switch names may sit (a loop's array
// just before it, or the call's own argument just after).
const NEAR = 240;

/**
 * Some Electron apps take the debugging port away themselves at startup
 * (app.commandLine.removeSwitch("remote-debugging-port") unless it's a dev or
 * beta build), so reopening them with one does nothing. In a shadow copy's
 * app.asar, renames those switch names where they sit next to a removeSwitch
 * call to names no one uses, the same length, so the archive's file offsets
 * stay right and the app keeps the port Morse opened it with. Nothing else in
 * the app changes. Returns { patched: count, buffer }.
 */
export function keepDebugSwitches(buf) {
  const data = Buffer.from(Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []));
  let patched = 0;
  for (let at = data.indexOf(REMOVE_SWITCH); at >= 0; at = data.indexOf(REMOVE_SWITCH, at + 1)) {
    const lo = Math.max(0, at - NEAR), hi = Math.min(data.length, at + REMOVE_SWITCH.length + NEAR);
    for (const name of DEBUG_SWITCHES) {
      const lit = Buffer.from(name, "latin1");
      for (let i = data.indexOf(lit, lo); i >= 0 && i < hi; i = data.indexOf(lit, i + 1)) {
        // Only a whole string literal: the name between quotes or backticks.
        const before = data[i - 1], after = data[i + lit.length];
        const quote = (c) => c === 0x22 || c === 0x27 || c === 0x60;
        if (!quote(before) || after !== before) continue;
        // "remote-debugging-port" -> "remote-debugging-p0rt": a switch no one sets.
        data[i + lit.length - 3] = 0x30; // the third-to-last letter becomes "0"
        patched++;
      }
    }
  }
  return { patched, buffer: data };
}

const TEAM_ENTITLEMENTS = [
  "keychain-access-groups",
  "com.apple.developer.icloud-container-identifiers",
  "com.apple.developer.ubiquity-container-identifiers",
  "com.apple.security.application-groups",
];

const DEBUG_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.get-task-allow</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key>
  <true/>
</dict>
</plist>
`;

/**
 * Locate Electron's fuse sentinel in a binary buffer and enable
 * EnableNodeCliInspectArguments (index 1) so --remote-debugging-port works.
 * Returns { patched: boolean, buffer: Buffer, previous?: string }.
 */
export function patchElectronFuses(buf) {
  const data = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from(buf || []);
  const sentinel = Buffer.from(ELECTRON_FUSE_SENTINEL, "ascii");
  const idx = data.indexOf(sentinel);
  if (idx < 0) return { patched: false, buffer: data };
  const fuseStart = idx + sentinel.length + 2; // skip version + length byte
  const inspectOffset = fuseStart + FUSE_ENABLE_NODE_CLI_INSPECT;
  if (inspectOffset >= data.length) return { patched: false, buffer: data };
  const prev = String.fromCharCode(data[inspectOffset]);
  if (prev === "1") return { patched: false, buffer: data, previous: prev };
  if (prev !== "0") return { patched: false, buffer: data, previous: prev };
  data[inspectOffset] = "1".charCodeAt(0);
  return { patched: true, buffer: data, previous: prev };
}

/**
 * Determine whether `target` can safely be cloned into a shadow copy.
 */
export function isShadowEligible(target) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target", warnings: [] };
  const exe = String(target.exe || "");
  const bundle = String(target.bundle || "");
  if (!exe && !bundle) return { ok: false, reason: "target has no executable or bundle path", warnings: [] };
  if (isSipProtected(exe) || isSipProtected(bundle) || target.signing?.sip) {
    return {
      ok: false,
      reason: "SIP-protected Apple system app cannot be shadow-re-signed; use outside surfaces (overlay, scripting, audio, AX)",
      warnings: [],
    };
  }
  const warnings = [];
  const ents = target.signing?.entitlements || {};
  for (const key of TEAM_ENTITLEMENTS) {
    if (ents[key]) warnings.push(`entitlement ${key} is Team-ID bound and may not sync in an ad-hoc shadow copy`);
  }
  return { ok: true, warnings };
}

// Signing a big app (a browser is about 1.5 GB, with helper apps inside) can take minutes.
function defaultRun(file, args, opts = {}) {
  return execFileAsync(file, args, { timeout: 10 * 60_000, maxBuffer: 8 << 20, ...opts });
}

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

// Earlier copies of this app (same name) that no running process comes from:
// macOS forgets them (else "open -a" or a link can start an old copy instead
// of the app) and they are deleted. Without a list of what runs, none is touched.
async function clearOldCopies(cacheDir, baseName, { platform, run, fs }) {
  let running;
  try { running = String((await run("ps", ["-axo", "comm="]))?.stdout || "").split("\n").map((l) => l.trim().replace(/^\/private(?=\/)/, "")).filter(Boolean); }
  catch { return; }
  const real = (p) => p.replace(/^\/private(?=\/)/, "");
  let dirs = [];
  try { dirs = await fs.readdir(cacheDir); } catch { return; }
  for (const d of dirs) {
    const root = path.join(cacheDir, d);
    const app = path.join(root, baseName);
    try { await fs.access(app); } catch { continue; }
    if (running.some((exe) => exe.startsWith(real(root) + path.sep))) continue;
    if (platform === "darwin") await run(LSREGISTER, ["-u", app]).catch(() => {});
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Create an isolated APFS copy-on-write shadow clone of a macOS .app bundle
 * (or standalone binary), patch Electron inspect fuses if present, and ad-hoc
 * re-sign it with get-task-allow so Frida/CDP attach succeeds without ever
 * touching the original app.
 */
export async function prepareShadowClone(target, {
  platform = target?.platform || process.platform,
  // The app takes the debugging port away itself: keep it in the copy (keepDebugSwitches).
  keepDebugPort = false,
  cacheDir = path.join(os.tmpdir(), "morse-shadow"),
  run = defaultRun,
  fs = fsPromises,
} = {}) {
  const elig = isShadowEligible(target);
  if (!elig.ok) return { ok: false, reason: elig.reason, warnings: elig.warnings };

  const src = target.bundle || target.exe;
  const hash = createHash("sha256").update(`${src}:${target.version || ""}`).digest("hex").slice(0, 12);
  const baseName = path.basename(src);
  // A fresh folder of its own (mkdtemp, 0700) inside a 0700 folder that must be
  // ours: on a shared /tmp another user could otherwise create the folder first
  // and swap the copy before it starts.
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(cacheDir);
  if (!st.isDirectory() || (typeof process.getuid === "function" && st.uid !== process.getuid())) {
    return { ok: false, reason: `${cacheDir} isn't a folder of this user's`, warnings: elig.warnings };
  }
  if (process.platform !== "win32") await fs.chmod(cacheDir, 0o700).catch(() => {});
  await clearOldCopies(cacheDir, baseName, { platform, run, fs });
  const cloneRoot = await fs.mkdtemp(path.join(cacheDir, `${hash}-`));
  const dst = path.join(cloneRoot, baseName);

  if (platform === "darwin") {
    // APFS copy-on-write clone; falls back to regular recursive copy on HFS+/tmpfs.
    try {
      await run("cp", ["-c", "-R", src, dst]);
    } catch {
      await run("cp", ["-R", src, dst]);
    }
  } else {
    await fs.cp(src, dst, { recursive: true });
  }

  // Compute the executable path inside the shadow copy.
  const relExe = target.bundle && target.exe && target.exe.startsWith(target.bundle)
    ? path.relative(target.bundle, target.exe)
    : "";
  const shadowExe = relExe ? path.join(dst, relExe) : dst;

  // Patch Electron fuse if this is an Electron app and the framework/binary has the fuse sentinel.
  let fusePatched = false;
  const fuseCandidates = [shadowExe];
  if (platform === "darwin" && target.bundle) {
    fuseCandidates.push(path.join(dst, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework"));
  }
  for (const cand of fuseCandidates) {
    try {
      const raw = await fs.readFile(cand);
      const res = patchElectronFuses(raw);
      if (res.patched) {
        await fs.writeFile(cand, res.buffer);
        fusePatched = true;
      }
    } catch {}
  }

  // The app's own code took the debugging port away: the copy keeps it.
  // Only where Electron doesn't check app.asar against hashes (the
  // EnableEmbeddedAsarIntegrityValidation fuse is off): changed bytes would
  // stop such an app from starting.
  let debugPortKept = 0;
  if (keepDebugPort) {
    const asar = platform === "darwin" && target.bundle
      ? path.join(dst, "Contents", "Resources", "app.asar")
      : path.join(path.dirname(shadowExe), "resources", "app.asar");
    let wire = null;
    for (const cand of fuseCandidates) { try { wire = readElectronFuses(await fs.readFile(cand)); } catch {} if (wire) break; }
    const checked = wire && wire.fuses[FUSE_ASAR_INTEGRITY] === "1";
    let raw = null;
    try { raw = await fs.readFile(asar); } catch {}
    if (!raw || checked) {
      await fs.rm(cloneRoot, { recursive: true, force: true }).catch(() => {});
      return { ok: false, reason: checked ? `${target.name || "This app"} checks its own files, so even a copy of it can't keep the debugging port.` : `${target.name || "This app"} has no app.asar to change in a copy.`, warnings: elig.warnings };
    }
    const kept = keepDebugSwitches(raw);
    if (!kept.patched) {
      await fs.rm(cloneRoot, { recursive: true, force: true }).catch(() => {});
      return { ok: false, reason: `Morse couldn't find where ${target.name || "this app"} turns the debugging port off.`, warnings: elig.warnings };
    }
    await fs.writeFile(asar, kept.buffer);
    debugPortKept = kept.patched;
  }

  // On macOS, ad-hoc re-sign the shadow copy with get-task-allow.
  let resigned = false;
  if (platform === "darwin") {
    // A copy of a downloaded app keeps its quarantine mark, and Gatekeeper
    // refuses a quarantined app that only Morse has signed. The mark comes off
    // the copy only; the original keeps it.
    await run("xattr", ["-dr", "com.apple.quarantine", dst]).catch(() => {});
    const plistPath = path.join(cloneRoot, "morse-debug.entitlements.plist");
    await fs.writeFile(plistPath, DEBUG_ENTITLEMENTS_PLIST, "utf8");
    await run("codesign", ["--force", "--deep", "--sign", "-", "--entitlements", plistPath, dst]);
    resigned = true;
  }

  return {
    ok: true,
    original: src,
    shadowPath: dst,
    shadowBundle: target.bundle ? dst : null,
    shadowExe,
    fusePatched,
    debugPortKept,
    resigned,
    warnings: elig.warnings,
    async cleanup() {
      await fs.rm(cloneRoot, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export default {
  ELECTRON_FUSE_SENTINEL,
  FUSE_ENABLE_NODE_CLI_INSPECT,
  FUSE_ASAR_INTEGRITY,
  readElectronFuses,
  keepDebugSwitches,
  patchElectronFuses,
  isShadowEligible,
  prepareShadowClone,
};
