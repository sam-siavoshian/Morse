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
// Layout after the 32-byte sentinel: [versionByte, fuseCountByte, fuse0, fuse1, ...]
// Fuse index 1 is EnableNodeCliInspectArguments ('1' = enabled, '0' = disabled).
export const ELECTRON_FUSE_SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
export const FUSE_ENABLE_NODE_CLI_INSPECT = 1;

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

function defaultRun(file, args, opts = {}) {
  return execFileAsync(file, args, { timeout: 60_000, maxBuffer: 8 << 20, ...opts });
}

/**
 * Create an isolated APFS copy-on-write shadow clone of a macOS .app bundle
 * (or standalone binary), patch Electron inspect fuses if present, and ad-hoc
 * re-sign it with get-task-allow so Frida/CDP attach succeeds without ever
 * touching the original app.
 */
export async function prepareShadowClone(target, {
  platform = target?.platform || process.platform,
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

  // On macOS, ad-hoc re-sign the shadow copy with get-task-allow.
  let resigned = false;
  if (platform === "darwin") {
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
  patchElectronFuses,
  isShadowEligible,
  prepareShadowClone,
};
