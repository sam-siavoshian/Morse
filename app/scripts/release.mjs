#!/usr/bin/env node
// Builds a Morse release for this computer's OS into app/dist/release. The
// GitHub workflow (.github/workflows/release.yml) builds all three OSes and
// publishes them together; this is for building, or cutting one by hand.
//
//   node scripts/release.mjs                   all of it for this OS (bun run release)
//   node scripts/release.mjs --publish         all of it, then publish as the GitHub release v<version>
//   node scripts/release.mjs --arch arm64      macOS: only this Mac's kind (arm64 or x64)
//
// Or one step at a time, as the workflow runs them, each on its own machine:
//
//   build          stage, check the stage, build the host. No secret is used.
//                  Mac: Morse-<v>-mac-<arch>.app.tar (the app, not signed yet);
//                  Windows: the installer, not signed yet; Linux: the AppImage
//                  and latest-linux.yml.
//   package-mac    signs each Morse.app (sign-mac.cjs), then makes the zip, the
//                  dmg, the update archive and latest-mac.yml. Runs Apple's
//                  tools only (codesign, security, xcrun, ditto, tar, hdiutil).
//   sign-windows   signs the installer (signtool) when WIN_CSC_LINK is set, and
//                  writes latest.yml. Runs signtool and PowerShell only.
//   sign-updates   a .sig beside each update package, with the Tauri CLI pinned
//                  in app/bun.lock (TAURI_SIGNING_PRIVATE_KEY).
//   --dir <dir>    where package-mac, sign-windows and sign-updates find the
//                  packages (default dist/release)
//
// Why the split: a build runs other people's code (every crate's build.rs
// and proc-macro, the Tauri CLI, bun, npm packages, the stage's tests). None of
// it gets a signing secret: every program release.mjs starts gets an
// environment without them (buildEnv), and in the workflow the build job
// never has them at all. Signing happens after, on a fresh machine, with only
// the signing tools running.
//
// What it makes (docs/dev/releasing.md has the whole of it):
//   macOS    Morse-<v>-mac-<arm64|x64>.zip       first install (install.sh) and the Electron builds' update
//            Morse-<v>-mac-<arch>.dmg
//            Morse-<v>-mac-<arch>.app.tar.gz(.sig)  the host's own updates
//            latest-mac.yml
//   Windows  Morse-<v>-win-x64.exe(.sig)         NSIS: first install, both kinds of update
//            latest.yml
//   Linux    Morse-<v>-linux-x86_64.AppImage(.sig), latest-linux.yml
//
// Every step that makes a package fails when a Mac or Windows package is
// 10 MB or more (size-budget.mjs).
//
// --publish puts up only this OS's packages: the other OSes' apps find no
// update in that release, and their install script fails. Prefer the workflow.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { electronFeed, names, sha512, tauriPlatformOf } from "./feeds.mjs";
import { enforce } from "./size-budget.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, "..");
const ROOT = path.join(APP, "..");
const HOST = path.join(APP, "host");
const OUT = path.join(APP, "dist", "release");

export const MAC_TARGETS = { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" };

// The Tauri CLI's arguments for one build. The host's own config
// (tauri.conf.json) plus tauri.bundle.json (the stage as resources), and
// Morse's updater packages are made here, not by the CLI: the Mac app is
// signed after Tauri builds it, so its archive has to be made after that.
export function tauriBuildArgs({ bundles, target = null }) {
  const args = ["build", "--ci", "--bundles", bundles];
  if (target) args.push("--target", target);
  args.push("--config", path.join(HOST, "tauri.bundle.json"));
  args.push("--config", JSON.stringify({ bundle: { createUpdaterArtifacts: false } }));
  return args;
}

// Where the Tauri CLI leaves a build's bundle.
export function bundleDir(target = null) {
  return path.join(HOST, "target", ...(target ? [target] : []), "release", "bundle");
}

// ---------------------------------------------------------------------------
// Who gets which secret

// An environment variable that holds (or may hold) a secret: the release's
// signing keys and passwords by name, and anything named like a key, a
// password or a token.
export function isSecretName(name) {
  return /^(TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)?|MORSE_MAC_SIGN_(P12|PASSWORD)|(MAC_|WIN_)?CSC_(LINK|KEY_PASSWORD)|APPLE_(ID|PASSWORD|APP_SPECIFIC_PASSWORD|TEAM_ID|API_KEY.*|CERTIFICATE.*)|GH_TOKEN|GITHUB_TOKEN|ACTIONS_(RUNTIME|ID_TOKEN_REQUEST)_\w+)$/i.test(name)
    || /PASSWORD|PRIVATE_KEY|SECRET|TOKEN|_P12$|_PFX$/i.test(name);
}

// The environment for everything a build runs (stage, its tests, bun,
// the Tauri CLI, cargo and every build script): this one without a secret.
export function buildEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !isSecretName(k)));
}

// The environment for the Tauri CLI's signer: where programs and the home
// folder are, and the update key. Nothing else.
export function signerEnv(env = process.env) {
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"];
  const out = Object.fromEntries(keep.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
  out.TAURI_SIGNING_PRIVATE_KEY = env.TAURI_SIGNING_PRIVATE_KEY;
  out.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "";
  return out;
}

// ---------------------------------------------------------------------------
// Running things

// The Tauri CLI: the pinned one in app/node_modules (bun install), else cargo's.
function cliFor(args) {
  let cli = null;
  try { cli = createRequire(path.join(APP, "package.json")).resolve("@tauri-apps/cli/tauri.js"); } catch {}
  return cli ? [process.execPath, [cli, ...args]] : ["cargo", ["tauri", ...args]];
}

// env is always given: no caller hands the CLI this process's own environment.
function tauri(args, env) {
  const [cmd, argv] = cliFor(args);
  execFileSync(cmd, argv, { cwd: HOST, stdio: "inherit", env });
}

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

// ---------------------------------------------------------------------------
// The update signatures

// Signs `file` for the host's updater: writes <file>.sig, bound to `version`
// (the updater's requireSignedVersion refuses a feed that pairs this package
// with another version). The key and its password come from the environment
// only (never an argument, never a file), and reach the signer alone.
export function signUpdate(file, version, env = process.env) {
  if (!env.TAURI_SIGNING_PRIVATE_KEY) throw new Error("TAURI_SIGNING_PRIVATE_KEY isn't set");
  tauri(["signer", "sign", "--app-version", version, file], signerEnv(env));
  if (!existsSync(`${file}.sig`)) throw new Error(`signing ${path.basename(file)} left no .sig`);
}

// Every update package in `dir`, signed.
export function signUpdates(dir, version, env = process.env, sign = signUpdate) {
  const files = readdirSync(dir).filter((f) => tauriPlatformOf(f)).sort();
  if (!files.length) throw new Error(`no update packages in ${dir}`);
  for (const f of files) {
    if (!f.startsWith(`Morse-${version}-`)) throw new Error(`${f} isn't from ${version}`);
    sign(path.join(dir, f), version, env);
    console.log(`release: signed ${f}`);
  }
  return files;
}

// ---------------------------------------------------------------------------
// Windows signing

const runPowerShell = (env) => (script, extraEnv) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env: { ...env, ...extraEnv } });

// Windows: with WIN_CSC_LINK (a .pfx, base64) and WIN_CSC_KEY_PASSWORD, the
// certificate goes into this user's certificate store, its key marked not
// exportable. The password reaches PowerShell through the environment, never
// a command line, and the .pfx file is deleted at once. Returns its
// thumbprint, or null to leave the installer unsigned.
export function windowsCertificate(env = process.env, runPs = runPowerShell(env)) {
  if (!(env.WIN_CSC_LINK || "").trim()) return null;
  if (!env.WIN_CSC_KEY_PASSWORD) throw new Error("WIN_CSC_LINK is set but WIN_CSC_KEY_PASSWORD isn't");
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-winsign-"));
  try {
    const pfx = path.join(dir, "cert.pfx");
    writeFileSync(pfx, Buffer.from(env.WIN_CSC_LINK.trim(), "base64"), { mode: 0o600 });
    const out = runPs("$p = ConvertTo-SecureString -String $env:MORSE_PFX_PASSWORD -AsPlainText -Force; (Import-PfxCertificate -FilePath $env:MORSE_PFX_PATH -CertStoreLocation Cert:\\CurrentUser\\My -Password $p).Thumbprint", { MORSE_PFX_PATH: pfx, MORSE_PFX_PASSWORD: env.WIN_CSC_KEY_PASSWORD });
    const thumbprint = String(out).trim().split(/\r?\n/).pop();
    if (!/^[0-9A-F]{40}$/i.test(thumbprint)) throw new Error("couldn't import WIN_CSC_LINK (is WIN_CSC_KEY_PASSWORD right?)");
    return thumbprint;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// signtool's arguments: SHA-256, timestamped (the signature outlives the certificate).
export function signtoolArgs(thumbprint, file) {
  return ["sign", "/sha1", thumbprint, "/fd", "sha256", "/tr", "http://timestamp.digicert.com", "/td", "sha256", file];
}

// The newest signtool.exe in the Windows SDK (on GitHub's Windows machines).
export function findSigntool(env = process.env, { exists = existsSync, list = readdirSync } = {}) {
  const bin = path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  let versions = [];
  try { versions = list(bin).filter((v) => /^10\.\d+\.\d+\.\d+$/.test(v)); } catch {}
  const num = (v) => v.split(".").map(Number);
  versions.sort((a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; });
  for (const v of versions) {
    const tool = path.join(bin, v, "x64", "signtool.exe");
    if (exists(tool)) return tool;
  }
  throw new Error(`no signtool.exe in ${bin} (install the Windows SDK)`);
}

// Signs the installer in `dir` (when WIN_CSC_LINK is set) and writes latest.yml
// from its final bytes. The certificate is taken out of the store after.
//
// Only the installer is signed here: the Morse.exe inside it was packed by
// the build, on a machine that never had the certificate. Windows checks the
// signature of what was downloaded (the installer); the installed Morse.exe
// isn't marked as downloaded, so it opens without a prompt either way.
export function signWindows(dir, version, env = process.env, { runPs = runPowerShell(env), sign = (tool, args) => run(tool, args), signtool = () => findSigntool(env) } = {}) {
  const name = names.winExe(version);
  const exe = path.join(dir, name);
  if (!existsSync(exe)) throw new Error(`no ${name} in ${dir}: build first`);
  const thumbprint = windowsCertificate(env, runPs);
  if (thumbprint) {
    try {
      const tool = signtool();
      sign(tool, signtoolArgs(thumbprint, exe));
      sign(tool, ["verify", "/pa", exe]);
    } finally {
      try { runPs("Remove-Item -Path (Join-Path 'Cert:\\CurrentUser\\My' $env:MORSE_THUMBPRINT) -DeleteKey", { MORSE_THUMBPRINT: thumbprint }); }
      catch (e) { console.warn(`release: couldn't take the certificate out of the store: ${e.message}`); }
    }
    console.log(`release: signed ${name}`);
  } else console.warn("release: no WIN_CSC_LINK: the installer is unsigned. It installs with the install script and updates itself; a downloaded installer asks for permission first.");
  writeElectronFeed(dir, "latest.yml", version, [name]);
  enforce(dir);
}

// ---------------------------------------------------------------------------
// Building

// The Electron feed for packages already in `dir`.
function writeElectronFeed(dir, feed, version, files) {
  const entries = files.map((name) => { const bytes = readFileSync(path.join(dir, name)); return { name, sha512: sha512(bytes), size: bytes.length }; });
  writeFileSync(path.join(dir, feed), electronFeed({ version, files: entries }));
  console.log(`release: ${feed} (${files.join(", ")})`);
}

// Each Mac app as Tauri built it, in a tar (an artifact upload would lose
// its links and permissions). package-mac signs and packages it.
function buildMac(version, archs) {
  for (const arch of archs) {
    const target = MAC_TARGETS[arch];
    console.log(`release: building the Mac app (${arch})`);
    tauri(tauriBuildArgs({ bundles: "app", target }), buildEnv());
    const built = path.join(bundleDir(target), "macos", "Morse.app");
    if (!existsSync(built)) throw new Error(`the build left no ${built}`);
    run("/usr/bin/tar", ["-cf", path.join(OUT, names.macApp(version, arch)), "-C", path.dirname(built), "Morse.app"], { env: { ...buildEnv(), COPYFILE_DISABLE: "1" } });
  }
}

// Runs `fn`, and again after a pause when it throws; the last failure is thrown
// as it is. For hdiutil, which failed once and ended 2.1.19's release. Why isn't
// known: it ran with -quiet, which hid its message, so it no longer does.
export async function retry(what, fn, { tries = 4, wait = 5000, log = console.log } = {}) {
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (e) {
      if (n >= tries) throw e;
      log(`release: ${what} failed (try ${n} of ${tries}), trying again: ${e?.message || e}`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Signs and packages each Morse-<v>-mac-<arch>.app.tar in `dir`.
export async function packageMac(dir, version, env = process.env) {
  const { signMac } = createRequire(import.meta.url)("./sign-mac.cjs");
  const zips = [];
  for (const arch of Object.keys(MAC_TARGETS)) {
    const appTar = path.join(dir, names.macApp(version, arch));
    if (!existsSync(appTar)) continue;
    const work = mkdtempSync(path.join(os.tmpdir(), `morse-mac-${arch}-`));
    try {
      run("/usr/bin/tar", ["-xf", appTar, "-C", work]);
      const app = path.join(work, "Morse.app");
      if (!existsSync(app)) throw new Error(`${path.basename(appTar)} holds no Morse.app`);
      await signMac(app, env);
      // The zip: what install.sh and the Electron builds' updater unpack (ditto -x -k).
      const zip = names.macZip(version, arch);
      run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, path.join(dir, zip)]);
      zips.push(zip);
      // The update archive the host's updater unpacks: Morse.app at the top.
      // COPYFILE_DISABLE keeps macOS's ._ files out of it.
      run("/usr/bin/tar", ["-czf", path.join(dir, names.macUpdate(version, arch)), "-C", work, "Morse.app"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
      // The disk image, with an Applications link to drag Morse into. LZMA-compressed (macOS 10.15 and later).
      const dmgRoot = path.join(work, "dmg");
      mkdirSync(dmgRoot);
      run("/usr/bin/ditto", [app, path.join(dmgRoot, "Morse.app")]);
      symlinkSync("/Applications", path.join(dmgRoot, "Applications"));
      await retry("the disk image", () => run("/usr/bin/hdiutil", ["create", "-volname", "Morse", "-srcfolder", dmgRoot, "-ov", "-format", "ULMO", path.join(dir, names.macDmg(version, arch))]));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  if (!zips.length) throw new Error(`no ${names.macApp(version, "<arch>")} in ${dir}: build first`);
  writeElectronFeed(dir, "latest-mac.yml", version, zips);
  enforce(dir);
}

function buildWindows(version) {
  console.log("release: building the Windows installer");
  tauri(tauriBuildArgs({ bundles: "nsis" }), buildEnv());
  const dir = path.join(bundleDir(), "nsis");
  const exe = readdirSync(dir).find((f) => /^Morse_.+_x64-setup\.exe$/.test(f));
  if (!exe) throw new Error(`the build left no installer in ${dir}`);
  cpSync(path.join(dir, exe), path.join(OUT, names.winExe(version)));
}

function buildLinux(version) {
  console.log("release: building the AppImage");
  tauri(tauriBuildArgs({ bundles: "appimage" }), buildEnv());
  const dir = path.join(bundleDir(), "appimage");
  const image = readdirSync(dir).find((f) => /^Morse_.+_amd64\.AppImage$/.test(f));
  if (!image) throw new Error(`the build left no AppImage in ${dir}`);
  const name = names.linuxAppImage(version);
  cpSync(path.join(dir, image), path.join(OUT, name));
  writeElectronFeed(OUT, "latest-linux.yml", version, [name]);
}

// The bundled dependencies still do what the source tree's do: the tests
// that use them (the agent's loop, telemetry) run against a copy of the stage.
function verifyStage() {
  const work = mkdtempSync(path.join(os.tmpdir(), "morse-stage-check-"));
  try {
    cpSync(path.join(APP, "dist", "stage"), work, { recursive: true });
    for (const d of ["tests", "cloud"]) cpSync(path.join(ROOT, d), path.join(work, d), { recursive: true, filter: (p) => !p.split(path.sep).includes("node_modules") });
    // The pages' source: a briefing test checks every landmark it names is on them.
    cpSync(path.join(ROOT, "app", "renderer", "src"), path.join(work, "app", "renderer", "src"), { recursive: true });
    const files = ["agent", "telemetry"].flatMap((d) => readdirSync(path.join(work, "tests", d)).filter((f) => f.endsWith(".test.js")).map((f) => path.join("tests", d, f)));
    console.log(`release: checking the bundled dependencies with ${files.length} test files`);
    run(process.execPath, ["--test", "--test-reporter=dot", ...files], { cwd: work, env: { ...buildEnv(), MORSE_HOME: path.join(work, "home"), MORSE_TELEMETRY: "off" } });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function build(version, archs) {
  console.log(`release: Morse ${version} for ${process.platform}`);
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  run(process.execPath, [path.join(HERE, "stage.mjs")], { cwd: APP, env: buildEnv() });
  verifyStage();
  if (process.platform === "darwin") buildMac(version, archs);
  else if (process.platform === "win32") buildWindows(version);
  else if (process.platform === "linux") buildLinux(version);
  else throw new Error(`Morse isn't built for ${process.platform}`);
  enforce(OUT);
}

const STEPS = ["build", "package-mac", "sign-windows", "sign-updates"];

async function main(argv) {
  const step = STEPS.find((s) => argv[0] === s) || null;
  if (argv[0] && !argv[0].startsWith("--") && !step) throw new Error(`no step "${argv[0]}": ${STEPS.join(", ")}`);
  const publish = argv.includes("--publish");
  const archAt = argv.indexOf("--arch");
  // MORSE_BUILD_ARCH: the release workflow builds each Mac chip on its own
  // machine, at the same time (arm64 or x64); --arch says the same by hand.
  const archs = archAt >= 0 ? [argv[archAt + 1]] : process.env.MORSE_BUILD_ARCH ? [process.env.MORSE_BUILD_ARCH] : ["arm64", "x64"];
  if (archs.some((a) => !MAC_TARGETS[a])) throw new Error(`--arch is arm64 or x64, got ${archs.join(", ")}`);
  const dirAt = argv.indexOf("--dir");
  const dir = dirAt >= 0 ? path.resolve(argv[dirAt + 1]) : OUT;
  const version = JSON.parse(readFileSync(path.join(APP, "package.json"), "utf8")).version;

  if (step === "build") return build(version, archs);
  if (step === "package-mac") return packageMac(dir, version);
  if (step === "sign-windows") return signWindows(dir, version);
  if (step === "sign-updates") return signUpdates(dir, version);

  // All of it, on this computer. The host's updater refuses a package without
  // its signature, so a release that will be published must have the key. A
  // local build without it still works.
  const sign = !!process.env.TAURI_SIGNING_PRIVATE_KEY;
  if (!sign && (publish || process.env.CI)) throw new Error("TAURI_SIGNING_PRIVATE_KEY isn't set: the host's updater would refuse these packages");
  if (!sign) console.warn("release: TAURI_SIGNING_PRIVATE_KEY isn't set: the update packages aren't signed, so this build can't be published");
  await build(version, archs);
  if (process.platform === "darwin") await packageMac(OUT, version);
  else if (process.platform === "win32") signWindows(OUT, version);
  if (sign) signUpdates(OUT, version);
  for (const f of readdirSync(OUT)) console.log(`  ${f}  ${(statSync(path.join(OUT, f)).size / 1e6).toFixed(2)} MB`);
  if (publish) run(process.execPath, [path.join(HERE, "publish-release.mjs")], { cwd: APP, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k === "GH_TOKEN" || k === "GITHUB_TOKEN" || !isSecretName(k))) });
  else console.log("release: built in dist/release, not published");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(`release: ${e.message}`); process.exit(1); });
}
