// The macOS helper that hears one app (native/morse-audio-tap): where it is,
// building it in development, whether this Mac can use it, and running it.
//
//   helperPath()        the helper binary: the one a package ships, else a
//                       development build in ~/.morse/run/audio-tap/ (compiled
//                       with swiftc when its source changes, ad-hoc signed, as a
//                       stable "Morse Audio.app" so macOS keeps one permission
//                       entry for it across rebuilds)
//   availability()      { ok, reason? } without asking macOS for anything
//   spawnTap(pids)      the manager's tap: PCM on onData, onExit(code, message), stop()
//   buildApp(dir, opts) compile + bundle + sign into <dir>/Morse Audio.app (also used
//                       by app/scripts/stage.mjs for packages, universal there)
//
// Only macOS 14.2+ can hear one app's sound (a Core Audio process tap).
// Windows and Linux aren't done yet: availability says so.

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs, existsSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "../shared/paths.js";

const exec = promisify(execFile);
const SOURCE = fileURLToPath(new URL("../../native/morse-audio-tap/", import.meta.url));
const ENTITLEMENTS = fileURLToPath(new URL("../../app/build/entitlements.mac.plist", import.meta.url));
const APP_NAME = "Morse Audio.app";
const BIN = "morse-audio-tap";
const BUNDLE_ID = "dev.morse.audio-tap";
// What macOS shows when a feature first asks to hear an app. A package's own
// Info.plist carries the same words (app/electron-builder.config.cjs).
export const USAGE = "Morse uses this to let a feature you allowed hear the app it adds to, for example to write lyrics for a song.";

const binIn = (dir) => path.join(dir, APP_NAME, "Contents", "MacOS", BIN);
const shipped = () => binIn(path.join(SOURCE, "build"));

function plist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>Morse Audio</string>
<key>CFBundleExecutable</key><string>${BIN}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>LSMinimumSystemVersion</key><string>14.2</string>
<key>NSAudioCaptureUsageDescription</key><string>${USAGE}</string>
</dict></plist>
`;
}

export async function sourceHash() {
  const bytes = await fs.readFile(path.join(SOURCE, "main.swift"));
  const ent = await fs.readFile(ENTITLEMENTS).catch(() => Buffer.alloc(0));
  return crypto.createHash("sha256").update(bytes).update(plist()).update(ent).digest("hex").slice(0, 16);
}

/** Compile, bundle and ad-hoc sign the helper into <dir>/Morse Audio.app. archs: ["arm64","x86_64"] makes it universal. */
export async function buildApp(dir, { archs = [], run = exec } = {}) {
  const contents = path.join(dir, APP_NAME, "Contents");
  const bin = path.join(contents, "MacOS", BIN);
  await fs.mkdir(path.dirname(bin), { recursive: true });
  const src = path.join(SOURCE, "main.swift");
  if (archs.length > 1) {
    const parts = [];
    for (const a of archs) {
      const out = `${bin}.${a}`;
      await run("/usr/bin/xcrun", ["swiftc", "-O", "-target", `${a}-apple-macosx14.2`, src, "-o", out], { timeout: 300000, maxBuffer: 4 << 20 });
      parts.push(out);
    }
    await run("/usr/bin/lipo", ["-create", ...parts, "-output", bin]);
    for (const p of parts) await fs.rm(p, { force: true });
  } else {
    await run("/usr/bin/xcrun", ["swiftc", "-O", ...(archs[0] ? ["-target", `${archs[0]}-apple-macosx14.2`] : []), src, "-o", bin], { timeout: 300000, maxBuffer: 4 << 20 });
  }
  await fs.writeFile(path.join(contents, "Info.plist"), plist());
  await fs.mkdir(path.join(contents, "Resources"), { recursive: true });
  await fs.writeFile(path.join(contents, "Resources", "source-hash"), await sourceHash());
  // Signed like a release is (hardened runtime, Morse's entitlements, audio input among them),
  // ad hoc: a package's signer re-signs it with Morse's identity (app/build afterPack).
  await run("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", "--entitlements", ENTITLEMENTS, "--identifier", BUNDLE_ID, path.join(dir, APP_NAME)], { timeout: 60000 });
  return bin;
}

let preparing = null;
/** The helper binary to run, building the development copy when its source changed. */
export function helperPath({ platform = process.platform, run = exec, cacheDir = path.join(paths.home, "run", "audio-tap") } = {}) {
  if (platform !== "darwin") return Promise.resolve(null);
  if (existsSync(shipped())) return Promise.resolve(shipped());
  return (preparing ??= (async () => {
    const bin = binIn(cacheDir);
    const stamp = path.join(cacheDir, APP_NAME, "Contents", "Resources", "source-hash");
    const want = await sourceHash();
    try {
      if ((await fs.readFile(stamp, "utf8")) === want && existsSync(bin)) {
        await run("/usr/bin/codesign", ["--verify", "--strict", path.join(cacheDir, APP_NAME)], { timeout: 10000 });
        return bin;
      }
    } catch {}
    await fs.rm(path.join(cacheDir, APP_NAME), { recursive: true, force: true });
    return buildApp(cacheDir, { run });
  })().catch((e) => { preparing = null; throw e; }));
}

const WIN_MEDIA_BIN = fileURLToPath(new URL("../../native/morse-media-win/build/morse-media-win.exe", import.meta.url));
const LINUX_MEDIA_BIN = fileURLToPath(new URL("../../native/morse-media-linux/build/morse-media-linux", import.meta.url));

/** Can this machine hear one app? Checks macOS CoreAudio helper, Windows WASAPI helper, or Linux PipeWire helper/pw-record. */
export async function availability({ platform = process.platform, run = exec, winBin = WIN_MEDIA_BIN, linuxBin = LINUX_MEDIA_BIN } = {}) {
  if (platform === "win32") {
    if (winBin && existsSync(winBin)) {
      try {
        const { stdout } = await run(winBin, ["--check"], { timeout: 5000 });
        const r = JSON.parse(String(stdout));
        if (r.wasapiLoopback) return { ok: true, backend: "wasapi-loopback", bin: winBin };
      } catch {}
    }
    return { ok: false, reason: "Hearing one app on Windows needs the compiled morse-media-win WASAPI Process Loopback helper." };
  }
  if (platform === "linux") {
    if (linuxBin && existsSync(linuxBin)) {
      try {
        const { stdout } = await run(linuxBin, ["--check"], { timeout: 3000 });
        const r = JSON.parse(String(stdout));
        if (r.pipewire) return { ok: true, backend: "pipewire-helper", bin: linuxBin };
      } catch {}
    }
    try {
      const { stdout } = await run("/bin/sh", ["-c", "command -v pw-record"], { timeout: 3000 });
      if (String(stdout || "").trim()) return { ok: true, backend: "pipewire" };
    } catch {}
    return { ok: false, reason: "Hearing one app on Linux needs PipeWire's pw-record (pipewire-audio-client-libraries)." };
  }
  if (platform !== "darwin") return { ok: false, reason: "Hearing one app works on macOS 14.2+, Windows WASAPI, and Linux PipeWire." };
  let bin;
  try { bin = await helperPath({ platform, run }); }
  catch (e) { return { ok: false, reason: `Morse's audio helper couldn't be built here (${String(e?.message || e).split("\n")[0]}).` }; }
  try {
    const { stdout } = await run(bin, ["--check"], { timeout: 5000 });
    const r = JSON.parse(String(stdout));
    return r.supported ? { ok: true, backend: "coreaudio" } : { ok: false, reason: `Hearing one app needs macOS 14.2 or later (this Mac has ${r.macos}).` };
  } catch (e) { return { ok: false, reason: `Morse's audio helper didn't answer (${String(e?.message || e).split("\n")[0]}).` }; }
}

const EXIT_WORDS = {
  3: "this Mac's macOS can't hear one app (14.2 or later is needed)",
  4: "the app hasn't played any sound yet",
  5: "macOS didn't allow Morse to hear the app: allow it in System Settings › Privacy & Security › Screen & System Audio Recording",
  6: "an audio device error",
};

/** Start a tap on these pids (the manager's spawnTap). Supports macOS helper and Linux pw-record. */
export function makeSpawnTap({ bin, platform = process.platform, start = spawn } = {}) {
  return (pids) => {
    let onData = () => {}, onExit = () => {}, err = "", ended = false;
    const child = platform === "linux" && !bin
      ? start("pw-record", ["--target", String(pids[0]), "--format", "s16", "--rate", "16000", "--channels", "1", "-"], { stdio: ["pipe", "pipe", "pipe"] })
      : start(bin, pids.flatMap((p) => ["--pid", String(p)]), { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.on("data", (b) => onData(b));
    child.stderr.on("data", (b) => { err = (err + b).slice(-2000); });
    child.on("error", (e) => { if (!ended) { ended = true; onExit(-1, e.message); } });
    child.on("close", (code) => {
      if (ended) return; ended = true;
      onExit(code ?? -1, code === 0 ? "" : EXIT_WORDS[code] || err.trim().split("\n").pop() || `exit ${code}`);
    });
    return {
      onData(fn) { onData = fn; },
      onExit(fn) { onExit = fn; },
      stop() { try { child.stdin.end(); } catch {} try { child.kill("SIGTERM"); } catch {} },
    };
  };
}
