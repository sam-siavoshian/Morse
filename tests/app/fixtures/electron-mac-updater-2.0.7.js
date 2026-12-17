// FROZEN: app/mac-updater.js as Morse 2.0.5, 2.0.6 and 2.0.7 shipped it (the
// same file at tags v2.0.5 and v2.0.6 and in 2.0.7), the Electron builds' Mac
// update step. Those apps install their next update with this code, so
// tests/app/migration.test.js checks the host's packages against it. Never edit.

// Morse's own updates on macOS, without an Apple Developer ID.
//
// electron-updater's MacUpdater hands the download to Apple's updater
// (Squirrel.Mac), which installs a new version only if it is signed with the
// same Developer ID as the running one. Morse's Mac builds are signed with
// Morse's own certificate (app/scripts/sign-mac.cjs) or ad-hoc, so that never
// works. This updater is electron-updater's own BaseUpdater (the same one the
// Windows and Linux updaters use) with the Mac install step written here:
//
// - Check and download are electron-updater's: it reads latest-mac.yml from
//   the feed, downloads the zip for this Mac, and checks its SHA-512 against
//   latest-mac.yml before anything is installed.
// - The signature: a Morse signed with a certificate installs only an update
//   that macOS says meets its own designated requirement ("identifier
//   app.morse.desktop and certificate leaf = H…"): the same app, signed with
//   the same certificate. Checked once the zip is downloaded (so a bad one is
//   never offered as Restart to update) and again just before the swap. The
//   SHA-512 only proves the zip is the one latest-mac.yml names, and both come
//   from the same place; this proves Morse's signing key made it. An ad-hoc
//   signed Morse has no requirement an update can meet (it names one exact
//   build), so it installs any update that passes the SHA-512.
// - Install (when Morse quits, or on Restart to update): unzip the new app,
//   copy it beside the running one, and swap the two folders. A helper waits
//   for Morse to exit, removes the old copy and, for a restart, opens the new
//   one. If the swap fails, the running copy is put back.
// - The download never gets the quarantine flag (only browsers set it), so
//   Gatekeeper doesn't ask about the new version.
//
// createUpdater (app/updater.js) drives it exactly like electron-updater's
// autoUpdater: same events, same checkForUpdates and quitAndInstall.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

// The .app folder that holds this executable (…/Morse.app/Contents/MacOS/Morse).
export function bundleOf(executable) {
  const m = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable || "");
  return m ? m[1] : null;
}

// Apple silicon, also when this copy runs as x64 under Rosetta: then the
// update moves it to the native build.
export function isArm64Mac({ arch = process.arch, sysctl = readSysctl } = {}) {
  if (arch === "arm64") return true;
  return sysctl("sysctl.proc_translated") === "1";
}

function readSysctl(key) {
  try { return execFileSync("/usr/sbin/sysctl", ["-in", key], { encoding: "utf8", timeout: 2000 }).trim(); } catch { return ""; }
}

// The zip for this Mac among the files latest-mac.yml names.
// files: electron-updater's resolved files, { url: URL, info: { url, sha512 } }.
export function pickZip(files, arm64) {
  const zips = (files || []).filter((f) => f?.url?.pathname?.endsWith(".zip"));
  const isArm = (f) => /arm64/.test(f.url.pathname);
  const pick = arm64 ? zips.find(isArm) || zips.find((f) => !isArm(f)) : zips.find((f) => !isArm(f));
  if (!pick) throw new Error(`this release has no zip for ${arm64 ? "Apple silicon" : "Intel"} Macs`);
  return pick;
}

// A copy opened from a disk image or a translocated folder, or one in a folder
// this user can't change, can't be replaced where it is. Then the new one goes
// in ~/Applications.
export function installDest(bundle, home, writable = canWrite) {
  if (!bundle || bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/") || !writable(path.dirname(bundle))) {
    return path.join(home, "Applications", "Morse.app");
  }
  return bundle;
}

function canWrite(dir) {
  try { accessSync(dir, constants.W_OK); return true; } catch { return false; }
}

// The top Morse.app in an unpacked zip (it also holds helper apps, deeper down).
export function topApp(dir) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".app")); } catch {}
  names.sort((a, b) => (a === "Morse.app" ? -1 : b === "Morse.app" ? 1 : a.localeCompare(b)));
  return names.length ? path.join(dir, names[0]) : null;
}

// The designated requirement of the app at `bundle` when it's signed with a
// certificate; null when it's ad-hoc signed (the requirement is then its own
// cdhash, which no other build meets) or not signed at all. Any other failure
// throws: an update then isn't installed rather than installed unchecked.
export function signerOf(bundle, run = execFileSync) {
  let out;
  try {
    out = run("/usr/bin/codesign", ["-d", "-r-", bundle], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  } catch (e) {
    if (/code object is not signed at all/.test(String(e?.stderr || ""))) return null;
    throw new Error(`couldn't read this copy of Morse's signature: ${lastLine(e)}`);
  }
  const m = /^(?:#\s*)?designated => (.+)$/m.exec(String(out));
  if (!m) throw new Error("couldn't read this copy of Morse's signature: it has no designated requirement");
  const requirement = m[1].trim();
  return /^cdhash\b/.test(requirement) ? null : requirement;
}

// codesign's check that the app at `app` is intact and meets `requirement`.
const verifyArgs = (app, requirement) => ["--verify", "--deep", "--strict", "-R", `=${requirement}`, app];
const lastLine = (e) => String(e?.stderr || e?.message || e).trim().split("\n").filter(Boolean).pop() || "codesign failed";
const notSigned = (e) => new Error(`the update isn't signed with Morse's certificate, so it wasn't installed (${lastLine(e)})`);

export function checkSigner(app, requirement, run = execFileSync) {
  if (!requirement) return;
  try { run("/usr/bin/codesign", verifyArgs(app, requirement), { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 }); }
  catch (e) { throw notSigned(e); }
}

// The same check on a downloaded zip, without blocking Morse while it unpacks.
const execFileAsync = promisify(execFile);
export async function checkZipSigner(zip, requirement, workDir, run = execFileAsync) {
  if (!requirement) return;
  const dir = path.join(workDir, `check-${randomUUID()}`);
  try {
    await run("/usr/bin/ditto", ["-x", "-k", zip, dir]);
    const app = topApp(dir);
    if (!app) throw new Error("the update has no app in it");
    try { await run("/usr/bin/codesign", verifyArgs(app, requirement), { timeout: 120_000 }); }
    catch (e) { throw notSigned(e); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Move the running app aside and the new one into its place. If the second
// move fails, the running app goes back where it was.
export function swapInPlace(dest, next) {
  const old = `${dest}.old`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dest)) renameSync(dest, old);
  try { renameSync(next, dest); }
  catch (e) {
    if (!existsSync(dest) && existsSync(old)) { try { renameSync(old, dest); } catch {} }
    throw e;
  }
  return old;
}

// Runs after Morse exits. Quitting Morse ends its child processes, so the
// first run starts a detached copy of itself (nohup) and waits until that copy
// says it started; the copy does the work.
export const HELPER = `#!/bin/bash
if [ "\${MORSE_UPDATE_INNER}" != 1 ]; then
  export MORSE_UPDATE_INNER=1
  nohup /bin/bash "$0" >>"$MORSE_LOG" 2>&1 &
  for ((i=0; i<100; i++)); do
    [ -f "$MORSE_STARTED" ] && exit 0
    sleep 0.05
  done
  exit 1
fi
: > "$MORSE_STARTED"
while kill -0 "$MORSE_PID" 2>/dev/null; do sleep 0.2; done
sleep 0.3
rm -rf "$MORSE_OLD"
if [ "$MORSE_RELAUNCH" = 1 ] && [ -d "$MORSE_DEST" ]; then
  /usr/bin/open "$MORSE_DEST"
fi
`;

// Install the downloaded zip. Synchronous: electron-updater calls it from
// Electron's quit event, which doesn't wait for a promise.
export function installZip({ zip, workDir, requirement = null, executable = process.execPath, home = os.homedir(), pid = process.pid, relaunch, run = execFileSync, runHelper = spawnSync, log = () => {} }) {
  const bundle = bundleOf(executable);
  if (!bundle) throw new Error("Morse isn't running from an app bundle");
  const unpacked = path.join(workDir, "unpacked");
  rmSync(unpacked, { recursive: true, force: true });
  run("/usr/bin/ditto", ["-x", "-k", zip, unpacked]);
  const fresh = topApp(unpacked);
  if (!fresh) throw new Error("the update has no app in it");

  const dest = installDest(bundle, home);
  mkdirSync(path.dirname(dest), { recursive: true });
  // A full copy beside where it lands, so the swap is a rename on one disk.
  // ditto keeps the signature and the symlinks inside the frameworks.
  const next = `${dest}.next`;
  rmSync(next, { recursive: true, force: true });
  run("/usr/bin/ditto", [fresh, next]);
  try { run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", next]); } catch {}
  rmSync(unpacked, { recursive: true, force: true });
  // Checked again on the copy that is swapped in: the zip sat on disk since
  // it was checked.
  try { checkSigner(next, requirement, run); }
  catch (e) { rmSync(next, { recursive: true, force: true }); throw e; }

  const old = swapInPlace(dest, next);
  log("update", `installed into ${dest}${dest !== bundle ? ` (the running copy is in ${bundle})` : ""}`);

  const helper = path.join(workDir, `install-${randomUUID()}.sh`);
  const started = `${helper}.started`;
  writeFileSync(helper, HELPER, { mode: 0o700 });
  const r = runHelper("/bin/bash", [helper], {
    stdio: "ignore",
    timeout: 10_000,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: home,
      TMPDIR: process.env.TMPDIR || "/tmp",
      MORSE_LOG: path.join(workDir, "install.log"),
      MORSE_STARTED: started,
      MORSE_PID: String(pid),
      MORSE_OLD: old,
      MORSE_DEST: dest,
      MORSE_RELAUNCH: relaunch ? "1" : "0",
    },
  });
  // The new app is in place either way; without the helper the old copy stays
  // beside it as Morse.app.old and Morse isn't reopened.
  if (r?.status !== 0) log("update", "the helper that reopens Morse didn't start");
  return { dest, old };
}

// The updater object: electron-updater's BaseUpdater with the Mac install
// above. `updater` is the electron-updater module. executable, home, arm64,
// requirement (what an update's signature must meet) and appAdapter
// (electron-updater's view of the app) are this Mac's; tests change them.
export function createMacUpdater(updater, { log = () => {}, executable = process.execPath, home = os.homedir(), arm64 = isArm64Mac, requirement = () => signerOf(bundleOf(executable)), appAdapter } = {}) {
  const { BaseUpdater } = updater.BaseUpdater ? updater : updater.default;
  let pinned; // read once: the running app doesn't change under Morse
  const pin = () => {
    if (pinned === undefined) {
      pinned = requirement();
      log("update", pinned ? `updates must meet: ${pinned}` : "this copy is ad-hoc signed: updates are checked by SHA-512 only");
    }
    return pinned;
  };
  // Zips (by SHA-512) whose signature failed: not downloaded again until Morse restarts.
  const rejected = new Set();

  class MacZipUpdater extends BaseUpdater {
    isUpdaterActive() {
      if (!bundleOf(executable) && !this.forceDevUpdateConfig) return false;
      return super.isUpdaterActive();
    }

    doDownloadUpdate(options) {
      const { provider, info } = options.updateInfoAndProvider;
      const fileInfo = pickZip(provider.resolveFiles(info), arm64());
      const sha512 = fileInfo.info?.sha512;
      if (sha512 && rejected.has(sha512)) return Promise.reject(new Error(`version ${info.version} isn't signed with Morse's certificate; it was refused earlier`));
      let requirement;
      try { requirement = pin(); } catch (e) { return Promise.reject(e); }
      return this.executeDownload({
        fileExtension: "zip",
        fileInfo,
        downloadUpdateOptions: options,
        // downloadOptions carries the SHA-512 from latest-mac.yml; the download
        // fails if it differs. Then the signature, before it's ready to install.
        task: async (file, downloadOptions) => {
          await this.httpExecutor.download(fileInfo.url, file, downloadOptions);
          try { await checkZipSigner(file, requirement, path.dirname(file)); }
          catch (e) { if (sha512) rejected.add(sha512); throw e; }
        },
      });
    }

    doInstall({ isForceRunAfter }) {
      const zip = this.installerPath;
      if (!zip) throw new Error("no downloaded update to install");
      installZip({ zip, workDir: path.dirname(zip), requirement: pin(), executable, home, relaunch: isForceRunAfter, log });
      return true;
    }
  }

  return new MacZipUpdater(undefined, appAdapter);
}
