// Morse Desktop updates itself from the preview release (desktop-app/updater.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assetFor, parseSums, isNewer, versionOf, bundleOf, createUpdater, moduleDir, RELEASE, updateHome, installDest, macInstallTarget, swapInPlace, macRelaunchScript, linuxSwapScript, installUpdate } from "../desktop-app/updater.js";

test("each computer gets its own file; others don't update themselves", () => {
  assert.equal(assetFor("darwin", "arm64"), "Morse-mac-arm64.zip");
  assert.equal(assetFor("darwin", "x64"), "Morse-mac-x64.zip");
  assert.equal(assetFor("win32", "x64"), "Morse-Setup.exe");
  assert.equal(assetFor("win32", "arm64"), "Morse-Setup-arm64.exe");
  assert.equal(assetFor("linux", "x64"), "Morse-linux-x86_64.AppImage");
  assert.equal(assetFor("linux", "arm64"), null);
});

test("SHA256SUMS lines are read as sha256sum writes them", () => {
  const a = "a".repeat(64), b = "B".repeat(64);
  assert.deepEqual(parseSums(`${a}  Morse-Setup.exe\n${b} *morse-cli.tgz\nnot a line\n`), { "Morse-Setup.exe": a, "morse-cli.tgz": b.toLowerCase() });
});

test("a newer build is another commit made later; the same commit or an older one isn't", () => {
  const local = { commit: "abc1234", builtAt: "2026-10-25T00:00:00Z" };
  assert.equal(isNewer({ commit: "def5678", builtAt: "2026-10-25T01:00:00Z" }, local), true);
  assert.equal(isNewer({ commit: "abc1234", builtAt: "2026-10-25T01:00:00Z" }, local), false);
  assert.equal(isNewer({ commit: "def5678", builtAt: "2026-10-24T01:00:00Z" }, local), false, "never back to an older build");
  assert.equal(isNewer({ commit: "not a commit; rm -rf /", builtAt: "2026-10-26T00:00:00Z" }, local), false);
  assert.equal(isNewer({ commit: "def5678" }, {}), true, "a build that doesn't know its commit takes the release's");
});

test("the app bundle is found from the running executable", () => {
  assert.equal(bundleOf("/Applications/Morse.app/Contents/MacOS/Morse"), "/Applications/Morse.app");
  assert.equal(bundleOf("/opt/morse/Morse"), null);
});

function fakeRelease(files) {
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    const name = url.slice(RELEASE.length + 1);
    if (!(name in files)) return { ok: false, status: 404 };
    const body = Buffer.from(files[name]);
    return { ok: true, status: 200, text: async () => body.toString(), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
  };
  return { fetchImpl, asked };
}

function setup(files, { local = { commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.1" }, packaged = true, options = {} } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-updater-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify(local));
  const { fetchImpl, asked } = fakeRelease(files);
  const app = { isPackaged: packaged, getPath: () => path.join(dir, "userData"), exit() { throw new Error("must not install while busy"); } };
  const statuses = [];
  const updater = createUpdater({ app, fetchImpl, here: dir, busy: () => true, onStatus: s => statuses.push(s.phase), ...options });
  return { app, updater, asked, dir, statuses, done: () => { updater.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

const asset = assetFor();

test("a newer build is downloaded, checked against SHA256SUMS and kept for a quiet moment", { skip: !asset }, async () => {
  const data = "new morse";
  const sum = createHash("sha256").update(data).digest("hex");
  const { updater, dir, statuses, done } = setup({
    "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z" }),
    "SHA256SUMS": `${sum}  ${asset}\n`,
    [asset]: data,
  });
  try {
    assert.equal(await updater.check(), "ready");
    assert.equal(updater.ready, true);
    assert.deepEqual([...new Set(statuses)], ["downloading", "ready"], "the window shows the download, then asks (an app is connected)");
    assert.equal(updater.later(), true);
    assert.equal(updater.status.phase, "later", "Later: it installs when Morse quits");
    assert.equal(readFileSync(path.join(dir, "userData", "updates", asset), "utf8"), data);
  } finally { done(); }
});

test("a file that doesn't match SHA256SUMS is never kept; the same build is left alone", { skip: !asset }, async () => {
  const bad = setup({
    "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z" }),
    "SHA256SUMS": `${"0".repeat(64)}  ${asset}\n`,
    [asset]: "tampered",
  });
  try {
    assert.equal(await bad.updater.check(), "mismatch");
    assert.equal(bad.updater.ready, false);
    assert.equal(existsSync(path.join(bad.dir, "userData", "updates", asset)), false);
  } finally { bad.done(); }
  const same = setup({ "build.json": JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z" }) });
  try {
    assert.equal(await same.updater.check(), "current");
    assert.equal(same.asked.length, 1, "only build.json is read when nothing is new");
  } finally { same.done(); }
});

test("a build run from a clone (not packaged) never updates itself", async () => {
  const app = { isPackaged: false, getPath: () => os.tmpdir() };
  const u = createUpdater({ app, fetchImpl: async () => { throw new Error("no network"); } });
  assert.equal(await u.check(), "off");
});

test("a version is shown only when it is a version", () => {
  assert.equal(versionOf({ version: "v0.3.1" }), "0.3.1");
  assert.equal(versionOf({ version: "0.3.1-beta.1" }), "0.3.1-beta.1");
  assert.equal(versionOf({ version: "<script>" }), "");
  assert.equal(versionOf({ version: "0.3.1\nmore" }), "");
  assert.equal(versionOf(null), "");
});

test("a folder with a space still finds this build", () => {
  const dir = path.join(os.tmpdir(), "morse app", "desktop-app");
  const url = pathToFileURL(path.join(dir, "updater.js")).href;
  assert.equal(moduleDir(url), dir);
  assert.notEqual(path.dirname(new URL(url).pathname), dir, "the raw pathname keeps %20, so the build file would be missed");
});

test("a redirect in front of the build is followed, and a blank version is not a failed check", async () => {
  const body = JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "" });
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    if (url === `${RELEASE}/build.json`) return { ok: false, status: 301, headers: { get: h => h === "location" ? "https://files.example/build.json" : null } };
    return { ok: true, status: 200, text: async () => body };
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-redir-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.1" }));
  const updater = createUpdater({ app: { isPackaged: true, getPath: () => path.join(dir, "user") }, fetchImpl, here: dir, busy: () => true });
  try {
    assert.equal(await updater.check({ user: true }), "current");
    assert.equal(updater.status.phase, "current");
    assert.deepEqual(asked, [`${RELEASE}/build.json`, "https://files.example/build.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a download that reuses its buffer is still the file that was published", { skip: !asset }, async () => {
  const data = Buffer.from("new morse".repeat(50));
  const sum = createHash("sha256").update(data).digest("hex");
  const pool = Buffer.alloc(8);
  const fetchImpl = async url => {
    const name = url.slice(RELEASE.length + 1);
    const file = name === "build.json" ? JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z", version: "0.4.0" })
      : name === "SHA256SUMS" ? `${sum}  ${asset}\n` : data;
    const body = Buffer.from(file);
    if (name !== asset) return { ok: true, status: 200, text: async () => body.toString(), headers: { get: () => null } };
    let off = 0;
    return {
      ok: true, status: 200, headers: { get: h => h === "content-length" ? String(body.length) : null },
      body: { getReader: () => ({ async read() {
        if (off >= body.length) return { done: true };
        const n = Math.min(pool.length, body.length - off);
        body.copy(pool, 0, off, off + n);
        off += n;
        return { done: false, value: pool.subarray(0, n) };
      } }) },
    };
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-reuse-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.1" }));
  const updater = createUpdater({ app: { isPackaged: true, getPath: () => path.join(dir, "user") }, fetchImpl, here: dir, busy: () => true });
  try {
    assert.equal(await updater.check({ user: true }), "ready");
    assert.equal(readFileSync(path.join(dir, "user", "updates", asset)).equals(data), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Check for updates says up to date, that an update is published, or that the check failed", async () => {
  const current = setup({ "build.json": JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "v0.3.1" }) });
  try {
    assert.equal(await current.updater.check({ user: true }), "current");
    assert.equal(current.updater.status.phase, "current");
    assert.equal(current.updater.status.version, "0.3.1");
    assert.deepEqual(current.statuses, ["checking", "current"], "the button shows that it is looking, then the result");
    assert.equal(current.asked.length, 1, "a click reads the release");
  } finally { current.done(); }

  const newer = setup({ "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-26T00:00:00Z", version: "0.4.0" }) }, { packaged: false });
  try {
    assert.equal(await newer.updater.check({ user: true }), "available");
    assert.equal(newer.updater.status.phase, "available");
    assert.equal(newer.updater.status.version, "0.4.0");
    assert.equal(newer.updater.status.action, "install", "the download path is install, not a page");
    assert.equal(newer.updater.status.url, undefined);
    assert.doesNotMatch(JSON.stringify(newer.updater.status), /https?:|openLink|releases\//);
    assert.deepEqual(newer.asked, [`${RELEASE}/build.json`], "a clone reports the update and does not download it");
  } finally { newer.done(); }

  const bad = setup({ "build.json": "not json" });
  try {
    assert.equal(await bad.updater.check({ user: true }), "error");
    assert.equal(bad.updater.status.phase, "error");
    assert.equal(bad.updater.status.version, undefined, "a failed check names no version");
  } finally { bad.done(); }

  const askedOff = [];
  const off = createUpdater({
    app: { isPackaged: true, getPath: () => os.tmpdir() },
    env: { MORSE_NO_UPDATE: "1" },
    fetchImpl: async () => { askedOff.push(1); throw new Error("no network"); },
  });
  assert.equal(await off.check({ user: true }), "off");
  assert.equal(off.status.phase, "off");
  assert.equal(askedOff.length, 0, "updates turned off are not looked up");
});

test("a Mac that isn't running inside Morse.app installs into the home Applications folder", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-mac-target-"));
  try {
    const home = path.join(dir, "home");
    const bundle = path.join(dir, "Applications", "Morse.app");
    mkdirSync(path.dirname(bundle));
    assert.equal(macInstallTarget(process.execPath, home), path.join(home, "Applications", "Morse.app"));
    assert.equal(macInstallTarget(`${bundle}/Contents/MacOS/Morse`, home), bundle);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an app opened from a disk image lands in the home Applications folder", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-dest-"));
  try {
    const home = path.join(dir, "home");
    const bundle = path.join(dir, "Applications", "Morse.app");
    mkdirSync(path.dirname(bundle));
    assert.equal(installDest(bundle, home), bundle, "a folder this user can change is replaced in place");
    assert.equal(
      installDest("/private/var/folders/xx/AppTranslocation/yy/d/Morse.app", home),
      path.join(home, "Applications", "Morse.app"),
    );
    assert.equal(installDest("/no/such/place/Morse.app", home), path.join(home, "Applications", "Morse.app"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the new copy takes the old one's place, and a failed swap puts the old one back", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-swap-"));
  try {
    const dest = path.join(dir, "Morse.app");
    const next = path.join(dir, "staged.app");
    mkdirSync(dest); writeFileSync(path.join(dest, "mark"), "old");
    mkdirSync(next); writeFileSync(path.join(next, "mark"), "new");
    const old = swapInPlace(dest, next);
    assert.equal(readFileSync(path.join(dest, "mark"), "utf8"), "new");
    assert.equal(readFileSync(path.join(old, "mark"), "utf8"), "old");
    assert.equal(existsSync(next), false);

    mkdirSync(path.join(dir, "again.app")); writeFileSync(path.join(dir, "again.app", "mark"), "keep");
    assert.throws(() => swapInPlace(path.join(dir, "again.app"), path.join(dir, "missing")));
    assert.equal(readFileSync(path.join(dir, "again.app", "mark"), "utf8"), "keep", "a failed swap leaves the app that was running");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed install of this build is not downloaded again on its own", { skip: !asset }, async () => {
  const data = "new morse";
  const sum = createHash("sha256").update(data).digest("hex");
  const ctx = setup({
    "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z" }),
    "SHA256SUMS": `${sum}  ${asset}\n`,
    [asset]: data,
  });
  try {
    const updates = path.join(ctx.dir, "userData", "updates");
    mkdirSync(updates, { recursive: true });
    writeFileSync(path.join(updates, "attempt.json"), JSON.stringify({ commit: "def5678", at: Date.now() }));
    assert.equal(await ctx.updater.check(), "failed");
    assert.equal(ctx.updater.status.phase, "failed");
    assert.deepEqual(ctx.asked, [`${RELEASE}/build.json`], "the same build is not downloaded again");
    assert.equal(await ctx.updater.check({ user: true }), "ready", "a click can try once more");
  } finally { ctx.done(); }
});

function hasBash() {
  try { execFileSync("bash", ["-c", "exit 0"], { stdio: "ignore" }); return true; } catch { return false; }
}

test("the relaunch script opens the new app only after this one has quit, and only if it is there", { skip: !hasBash() }, () => {
  for (const script of [macRelaunchScript, linuxSwapScript]) {
    execFileSync("bash", ["-n"], { input: script, stdio: ["pipe", "ignore", "pipe"] });
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-relaunch-"));
  try {
    const dest = path.join(dir, "Morse.app");
    const old = path.join(dir, "Morse.app.old");
    mkdirSync(dest); mkdirSync(old);
    const openLog = path.join(dir, "opened");
    const openBin = path.join(dir, "open");
    writeFileSync(openBin, `#!/bin/sh\necho "$@" > "${openLog}"\n`);
    chmodSync(openBin, 0o755);
    const dead = execFileSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).trim();
    const env = {
      PATH: `${dir}:/usr/bin:/bin`,
      HOME: dir,
      MORSE_PID: dead,
      MORSE_DEST: dest,
      MORSE_OLD: old,
      MORSE_RELAUNCH: "1",
      MORSE_LOG: path.join(dir, "install.log"),
      MORSE_UPDATE_INNER: "1",
    };
    execFileSync("bash", ["-c", macRelaunchScript], { env, timeout: 5000 });
    assert.equal(existsSync(old), false, "the old copy is removed once this one has quit");
    assert.match(readFileSync(openLog, "utf8"), /Morse\.app/);

    rmSync(openLog, { force: true });
    execFileSync("bash", ["-c", macRelaunchScript], { env: { ...env, MORSE_DEST: path.join(dir, "missing.app"), MORSE_OLD: "" }, timeout: 5000 });
    assert.equal(existsSync(openLog), false, "a swap that left nothing is not opened");

    const half = path.join(dir, "Half.app");
    const halfNext = path.join(dir, "Half.app.next");
    mkdirSync(half); writeFileSync(path.join(half, "mark"), "old");
    mkdirSync(halfNext); writeFileSync(path.join(halfNext, "mark"), "new");
    const cancel = path.join(dir, "cancel");
    writeFileSync(cancel, "1");
    execFileSync("bash", ["-c", macRelaunchScript], { env: { ...env, MORSE_DEST: half, MORSE_NEXT: halfNext, MORSE_OLD: `${half}.old`, MORSE_CANCEL: cancel }, timeout: 5000 });
    assert.equal(readFileSync(path.join(half, "mark"), "utf8"), "old", "a cancelled try leaves the app that was running");
    assert.equal(existsSync(openLog), false);
    rmSync(cancel);
    execFileSync("bash", ["-c", macRelaunchScript], { env: { ...env, MORSE_DEST: half, MORSE_NEXT: halfNext, MORSE_OLD: `${half}.old`, MORSE_CANCEL: cancel }, timeout: 5000 });
    assert.equal(readFileSync(path.join(half, "mark"), "utf8"), "new", "a swap this process didn't finish is finished after it quits");
    assert.match(readFileSync(openLog, "utf8"), /Half\.app/);
    rmSync(openLog, { force: true });

    const scriptPath = path.join(dir, "install.sh");
    writeFileSync(scriptPath, macRelaunchScript, { mode: 0o755 });
    const started = Date.now();
    try {
      execFileSync("bash", [scriptPath], {
        env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, MORSE_PID: String(process.pid), MORSE_DEST: dest, MORSE_RELAUNCH: "1", MORSE_LOG: path.join(dir, "install.log") },
        timeout: 3000,
      });
      assert.ok(Date.now() - started < 2000, "the shell Morse starts returns without waiting for it to quit");
      assert.equal(existsSync(openLog), false, "that shell does not open the app itself");
    } finally {
      const ps = execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" });
      for (const line of ps.split("\n")) {
        if (!line.includes(scriptPath)) continue;
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (pid && pid !== process.pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const downloadedRelease = () => {
  const body = "verified new app";
  return {
    "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z", version: "0.4.0" }),
    SHA256SUMS: `${createHash("sha256").update(body).digest("hex")}  ${asset}\n`,
    [asset]: body,
  };
};
const flushUpdate = () => new Promise(resolve => setImmediate(resolve));

test("an idle connection updates automatically once, after installer handoff and cleanup", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const ctx = setup(downloadedRelease(), { options: {
    busy: async () => false,
    install: async () => { events.push("installer ready"); },
    beforeExit: async () => { events.push("sessions stopped"); },
  } });
  ctx.app.releaseSingleInstanceLock = () => events.push("lock released");
  ctx.app.exit = code => events.push(`exit ${code}`);
  try {
    await ctx.updater.check();
    for (let i = 0; i < 20; i++) ctx.updater.idle();
    assert.deepEqual(events, [], "download alone does not interrupt cleanup");
    t.mock.timers.tick(1500); await flushUpdate();
    assert.deepEqual(events, ["installer ready", "sessions stopped", "lock released", "exit 0"]);
    assert.equal(ctx.updater.status.phase, "installing");
    t.mock.timers.tick(10000); await flushUpdate();
    assert.equal(events.filter(x => x === "installer ready").length, 1);
  } finally { ctx.done(); }
});

test("work starting during the countdown defers installation until the next idle check", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let active = false, installs = 0;
  const ctx = setup(downloadedRelease(), { options: { busy: () => active, install: async () => { installs++; } } });
  ctx.app.exit = () => {};
  try {
    ctx.updater.start();
    await ctx.updater.check();
    active = true;
    t.mock.timers.tick(1500); await flushUpdate();
    assert.equal(installs, 0);
    active = false;
    t.mock.timers.tick(5000); await flushUpdate();
    t.mock.timers.tick(1500); await flushUpdate();
    assert.equal(installs, 1, "the updater notices idle even without a window state event");
  } finally { ctx.done(); }
});

test("Later cancels automatic installation, but quitting installs without relaunching", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const installs = [];
  const ctx = setup(downloadedRelease(), { options: { busy: () => false, install: async opts => installs.push(opts.relaunch) } });
  ctx.app.exit = () => {};
  try {
    await ctx.updater.check();
    ctx.updater.later(); ctx.updater.idle();
    t.mock.timers.tick(10000); await flushUpdate();
    assert.deepEqual(installs, []);
    assert.equal(ctx.updater.status.phase, "later");
    assert.equal(ctx.updater.onQuit(), true);
    await flushUpdate();
    assert.deepEqual(installs, [false]);
  } finally { ctx.done(); }
});

test("stopping the updater cancels both startup and a pending installation", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let installs = 0;
  const ctx = setup(downloadedRelease(), { options: { busy: () => false, install: async () => { installs++; } } });
  ctx.app.exit = () => {};
  try {
    ctx.updater.start();
    await ctx.updater.check();
    const requests = ctx.asked.length;
    ctx.updater.stop();
    t.mock.timers.tick(4 * 60 * 60 * 1000); await flushUpdate();
    assert.equal(installs, 0);
    assert.equal(ctx.asked.length, requests);
  } finally { ctx.done(); }
});

test("a verified pending download is installed after restart without another download", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = setup(downloadedRelease());
  let resumed, installs = 0;
  try {
    await ctx.updater.check(); ctx.updater.stop();
    ctx.app.exit = () => {};
    resumed = createUpdater({ app: ctx.app, here: ctx.dir, busy: () => false,
      fetchImpl: async () => { throw new Error("offline"); },
      install: async ({ file }) => { assert.equal(readFileSync(file, "utf8"), "verified new app"); installs++; },
    });
    assert.equal(await resumed.check(), "ready");
    t.mock.timers.tick(1500); await flushUpdate();
    assert.equal(installs, 1);
  } finally { resumed?.stop(); ctx.done(); }
});

test("a corrupt cached download is not installed, and a failed installer never exits Morse", { skip: !asset }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = setup(downloadedRelease());
  let resumed, exits = 0;
  ctx.app.exit = () => { exits++; };
  try {
    await ctx.updater.check(); ctx.updater.stop();
    writeFileSync(path.join(ctx.dir, "userData", "updates", asset), "corrupt");
    resumed = createUpdater({ app: ctx.app, here: ctx.dir, busy: () => false,
      fetchImpl: async () => { throw new Error("offline"); },
    });
    assert.equal(await resumed.check({ user: true }), "error");
    assert.equal(resumed.ready, false);
    resumed.stop();
    const { fetchImpl } = fakeRelease(downloadedRelease());
    resumed = createUpdater({ app: ctx.app, here: ctx.dir, fetchImpl, busy: () => false,
      install: async () => { throw new Error("cannot launch installer"); },
    });
    await resumed.check(); t.mock.timers.tick(1500); await flushUpdate();
    assert.equal(resumed.status.phase, "failed");
    assert.equal(exits, 0);
    assert.equal(resumed.ready, true, "verified download remains available for retry");
  } finally { resumed?.stop(); ctx.done(); }
});

test("macOS installs a real ZIP and its detached helper cleans up after the parent exits", { skip: process.platform !== "darwin" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-mac-update-"));
  const dest = path.join(dir, "Applications", "Morse.app");
  const fresh = path.join(dir, "release", "Morse.app");
  const zip = path.join(dir, "Morse.zip");
  try {
    mkdirSync(dest, { recursive: true }); writeFileSync(path.join(dest, "mark"), "old");
    mkdirSync(fresh, { recursive: true }); writeFileSync(path.join(fresh, "mark"), "new");
    execFileSync("ditto", ["-c", "-k", "--keepParent", fresh, zip]);
    const entry = path.join(dir, "install.mjs");
    writeFileSync(entry, `import { installUpdate } from ${JSON.stringify(new URL("../desktop-app/updater.js", import.meta.url).href)};
await installUpdate({ app: { getPath: () => ${JSON.stringify(dir)} }, file: ${JSON.stringify(zip)}, dir: ${JSON.stringify(dir)}, platform: "darwin", executable: ${JSON.stringify(dest + "/Contents/MacOS/Morse")}, relaunch: false });`);
    execFileSync(process.execPath, [entry], { timeout: 15000 });
    assert.equal(readFileSync(path.join(dest, "mark"), "utf8"), "new");
    const end = Date.now() + 8000;
    while (existsSync(`${dest}.old`) && Date.now() < end) await new Promise(r => setTimeout(r, 50));
    assert.equal(existsSync(`${dest}.old`), false, "detached worker survives the installing process");
    assert.equal(existsSync(`${dest}.next`), false);
    // A later update must not retain files from the previous extracted bundle.
    writeFileSync(path.join(dir, "new", "Morse.app", "removed-in-next-build"), "obsolete");
    writeFileSync(path.join(fresh, "mark"), "newer");
    rmSync(zip);
    execFileSync("ditto", ["-c", "-k", "--keepParent", fresh, zip]);
    execFileSync(process.execPath, [entry], { timeout: 15000 });
    assert.equal(readFileSync(path.join(dest, "mark"), "utf8"), "newer");
    assert.equal(existsSync(path.join(dest, "removed-in-next-build")), false);
    const again = Date.now() + 8000;
    while (existsSync(`${dest}.old`) && Date.now() < again) await new Promise(r => setTimeout(r, 50));
    assert.equal(existsSync(`${dest}.old`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Linux helper replaces the AppImage and launches it after the parent exits", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-linux-update-"));
  const dest = path.join(dir, "Morse.AppImage"), fresh = path.join(dir, "new.AppImage"), marker = path.join(dir, "opened");
  try {
    writeFileSync(dest, "old");
    const quoted = `'${marker.replaceAll("'", "'\\''")}'`;
    writeFileSync(fresh, `#!/bin/sh\nprintf '%s' "$1" > ${quoted}\n`);
    const entry = path.join(dir, "install.mjs");
    writeFileSync(entry, `import { installUpdate } from ${JSON.stringify(new URL("../desktop-app/updater.js", import.meta.url).href)};
await installUpdate({ file: ${JSON.stringify(fresh)}, dir: ${JSON.stringify(dir)}, platform: "linux", getAppImage: () => ${JSON.stringify(dest)}, relaunch: true });`);
    execFileSync(process.execPath, [entry], { timeout: 15000 });
    const end = Date.now() + 8000;
    while (!existsSync(marker) && Date.now() < end) await new Promise(r => setTimeout(r, 50));
    assert.equal(readFileSync(marker, "utf8"), "--updated");
    assert.equal(existsSync(`${dest}.old`), false);
    assert.equal(existsSync(`${dest}.next`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Windows installer that cannot be spawned reports failure instead of exiting", async () => {
  await assert.rejects(installUpdate({ file: path.join(os.tmpdir(), "no-such-morse-installer.exe"), platform: "win32" }), /ENOENT/);
});

test("Linux can replace the running AppImage only", async () => {
  await assert.rejects(installUpdate({ file: path.join(os.tmpdir(), "morse-update-unused"), platform: "linux", getAppImage: () => "" }), /AppImage/);
});

function noDownloadPage(status) {
  assert.equal(status.url, undefined);
  assert.equal(status.href, undefined);
  assert.notEqual(status.action, "open");
  assert.doesNotMatch(JSON.stringify(status), /https?:|openLink|releases\//);
}

test("Download update downloads, checks, installs and relaunches", { skip: !asset }, async () => {
  const events = [];
  const ctx = setup(downloadedRelease(), { packaged: false, options: {
    install: async opts => { events.push(["install", opts.relaunch, readFileSync(opts.file, "utf8")]); },
    beforeExit: async () => { events.push(["cleanup"]); },
  } });
  ctx.app.releaseSingleInstanceLock = () => events.push(["unlock"]);
  ctx.app.exit = code => events.push(["exit", code]);
  try {
    assert.equal(await ctx.updater.check({ user: true }), "available");
    assert.equal(ctx.updater.status.action, "install");
    noDownloadPage(ctx.updater.status);
    assert.equal(ctx.asked.some(url => url.endsWith(`/${asset}`)), false);
    assert.equal(await ctx.updater.downloadUpdate(), "installing");
    assert.deepEqual(events, [["install", true, "verified new app"], ["cleanup"], ["unlock"], ["exit", 0]]);
    assert.equal(ctx.updater.status.phase, "installing");
    noDownloadPage(ctx.updater.status);
    assert.equal(ctx.asked.filter(url => url.endsWith(`/${asset}`)).length, 1);
  } finally { ctx.done(); }
});

test("a download that doesn't match, a failed fetch, or a failed install is not a success", { skip: !asset }, async () => {
  const bad = setup({
    "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z", version: "0.4.0" }),
    "SHA256SUMS": `${"0".repeat(64)}  ${asset}\n`,
    [asset]: "tampered",
  }, { packaged: false, options: { install: async () => { throw new Error("installed a bad file"); } } });
  bad.app.exit = () => { throw new Error("exited after a bad file"); };
  try {
    assert.equal(await bad.updater.downloadUpdate(), "mismatch");
    assert.equal(bad.updater.status.phase, "error");
    assert.equal(bad.updater.status.reason, "mismatch");
    assert.equal(bad.updater.ready, false);
    noDownloadPage(bad.updater.status);
  } finally { bad.done(); }

  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-upd-net-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.1" }));
  const offline = createUpdater({
    app: { isPackaged: false, getPath: () => path.join(dir, "user"), exit() { throw new Error("exited offline"); } },
    here: dir,
    fetchImpl: async () => { throw new Error("offline"); },
    install: async () => { throw new Error("installed offline"); },
  });
  try {
    assert.equal(await offline.downloadUpdate(), "error");
    assert.equal(offline.status.phase, "error");
    assert.equal(offline.status.reason, "download");
    assert.equal(offline.ready, false);
    noDownloadPage(offline.status);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const stuck = setup(downloadedRelease(), { packaged: false, options: {
    install: async () => { throw new Error("not running from an AppImage"); },
  } });
  let exits = 0;
  stuck.app.exit = () => { exits++; };
  try {
    assert.equal(await stuck.updater.downloadUpdate(), "failed");
    assert.equal(stuck.updater.status.phase, "failed");
    assert.equal(stuck.updater.status.reason, "notInstalled");
    assert.equal(exits, 0, "a failed install leaves Morse running");
    assert.equal(stuck.updater.ready, true, "the checked download can be tried again");
    noDownloadPage(stuck.updater.status);
  } finally { stuck.done(); }
});

test("a computer with no published file gets a failure, not a download page", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-upd-arch-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.1" }));
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    if (url.endsWith("/build.json")) return { ok: true, status: 200, text: async () => JSON.stringify({ commit: "def5678", builtAt: "2026-10-26T00:00:00Z", version: "0.4.0" }) };
    return { ok: false, status: 404 };
  };
  const app = { isPackaged: true, getPath: () => path.join(dir, "user"), exit() { throw new Error("exited"); } };
  const updater = createUpdater({ app, fetchImpl, here: dir, assetName: null, install: async () => { throw new Error("installed"); } });
  try {
    assert.equal(await updater.check({ user: true }), "unsupported");
    assert.equal(updater.status.phase, "error");
    assert.equal(updater.status.reason, "unsupported");
    assert.equal(updater.status.version, "0.4.0");
    noDownloadPage(updater.status);
    assert.deepEqual(asked, [`${RELEASE}/build.json`]);
    assert.equal(await updater.downloadUpdate(), "unsupported");
    assert.equal(asked.length, 1, "saying there is no file does not download one");
    noDownloadPage(updater.status);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent checks share a download and a successful upgrade clears staged copies", { skip: !asset }, async () => {
  const ctx = setup(downloadedRelease());
  let next;
  try {
    assert.deepEqual(await Promise.all([ctx.updater.check(), ctx.updater.check()]), ["ready", "ready"]);
    assert.equal(ctx.asked.filter(url => url.endsWith(`/${asset}`)).length, 1);
    ctx.updater.stop();
    const updates = path.join(ctx.dir, "userData", "updates");
    mkdirSync(path.join(updates, "new", "Morse.app"), { recursive: true });
    writeFileSync(path.join(ctx.dir, "build-info.json"), JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z", version: "0.4.0" }));
    const { fetchImpl } = fakeRelease(downloadedRelease());
    next = createUpdater({ app: ctx.app, here: ctx.dir, fetchImpl, busy: () => true });
    assert.equal(await next.check(), "current");
    for (const file of [asset, "new", "pending.json", "attempt.json"]) assert.equal(existsSync(path.join(updates, file)), false, file);
    assert.equal(existsSync(path.join(updates, "updater.log")), true, "diagnostics survive the successful upgrade");
  } finally { next?.stop(); ctx.done(); }
});

// ---------------------------------------------------------------- moving the downloads

const NEW_HOME = "https://downloads.example.com/morse";

// Two hosts: the GitHub release and the new download address.
function twoHosts(hosts) {
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    for (const [home, files] of Object.entries(hosts)) {
      if (!url.startsWith(home + "/")) continue;
      const name = url.slice(home.length + 1);
      if (!files || !(name in files)) return { ok: false, status: 404 };
      const body = Buffer.from(files[name]);
      return { ok: true, status: 200, text: async () => body.toString(), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
    }
    throw new Error(`getaddrinfo ENOTFOUND ${new URL(url).host}`);
  };
  return { fetchImpl, asked };
}

function release(commit, data, extra = {}) {
  const sum = createHash("sha256").update(data).digest("hex");
  return { "build.json": JSON.stringify({ commit, builtAt: "2026-11-01T00:00:00Z", ...extra }), "SHA256SUMS": `${sum}  ${asset}\n`, [asset]: data };
}

function movingSetup(hosts) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-updater-move-"));
  writeFileSync(path.join(dir, "build-info.json"), JSON.stringify({ commit: "abc1234", builtAt: "2026-10-25T00:00:00Z", version: "0.3.4" }));
  const net = twoHosts(hosts);
  const app = { isPackaged: true, getPath: () => path.join(dir, "userData"), exit() {} };
  mkdirSync(path.join(dir, "userData"), { recursive: true });
  const make = () => createUpdater({ app, fetchImpl: net.fetchImpl, here: dir, busy: () => true });
  return { dir, net, make, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a download address is https, with no login or query", () => {
  assert.equal(updateHome("https://downloads.example.com/morse/"), NEW_HOME);
  assert.equal(updateHome(NEW_HOME), NEW_HOME);
  for (const bad of ["http://downloads.example.com/morse", "https://user:pw@example.com/x", "https://example.com/x?token=1", "https://example.com/x#a", "file:///etc", "not a url", "", null, 42, "https://example.com/" + "a".repeat(300)]) assert.equal(updateHome(bad), null, String(bad));
});

test("build.json can move the downloads, and the copy keeps the new address", { skip: !asset }, async () => {
  const t = movingSetup({
    [RELEASE]: { "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-11-01T00:00:00Z", updates: NEW_HOME + "/" }) },
    [NEW_HOME]: release("def5678", "morse from the new home"),
  });
  try {
    const first = t.make();
    assert.equal(await first.check(), "ready");
    first.stop();
    assert.ok(t.net.asked.some(u => u === `${NEW_HOME}/${asset}`), "the file comes from the new address");
    assert.ok(!t.net.asked.some(u => u === `${RELEASE}/${asset}`), "not from the old one");
    assert.equal(JSON.parse(readFileSync(path.join(t.dir, "userData", "update-source.json"), "utf8")).url, NEW_HOME);
    // After a restart the old address is never asked again (it may be private by then).
    // Without the checked download from before, so this copy has to ask.
    rmSync(path.join(t.dir, "userData", "updates"), { recursive: true, force: true });
    t.net.asked.length = 0;
    const again = t.make();
    assert.equal(await again.check(), "ready");
    again.stop();
    assert.ok(t.net.asked.length > 0 && t.net.asked.every(u => u.startsWith(NEW_HOME + "/")), t.net.asked.join("\n"));
  } finally { t.done(); }
});

test("a new address that doesn't answer yet strands no one: the copy stays and still updates", { skip: !asset }, async () => {
  const t = movingSetup({
    [RELEASE]: release("def5678", "morse from github", { updates: NEW_HOME }),
    [NEW_HOME]: {},
  });
  try {
    const u = t.make();
    assert.equal(await u.check(), "ready");
    u.stop();
    assert.equal(existsSync(path.join(t.dir, "userData", "update-source.json")), false);
    assert.ok(t.net.asked.includes(`${RELEASE}/${asset}`));
  } finally { t.done(); }
});

test("an address that isn't https, or a broken saved one, is ignored", { skip: !asset }, async () => {
  const t = movingSetup({ [RELEASE]: release("def5678", "morse from github", { updates: "http://downloads.example.com/morse" }) });
  try {
    writeFileSync(path.join(t.dir, "userData", "update-source.json"), "{not json");
    const u = t.make();
    assert.equal(await u.check(), "ready");
    u.stop();
    assert.ok(t.net.asked.every(x => x.startsWith(RELEASE + "/")), t.net.asked.join("\n"));
  } finally { t.done(); }
});

// ---------------------------------------------------------------- same company

test("an update signed by someone else is not installed, and Morse keeps running", async () => {
  const calls = [];
  const signer = args => { calls.push(args); return "The update isn't signed by Morse Labs, Inc., so it isn't installed."; };
  await assert.rejects(installUpdate({ file: path.join(os.tmpdir(), "no-such-morse-installer.exe"), platform: "win32", executable: "C:\\Morse\\Morse.exe", signer }), /isn't signed by Morse Labs, Inc\./);
  assert.deepEqual(calls.map(c => [c.platform, c.current]), [["win32", "C:\\Morse\\Morse.exe"]]);
  // No objection: the installer is started (here it doesn't exist, so that fails instead).
  await assert.rejects(installUpdate({ file: path.join(os.tmpdir(), "no-such-morse-installer.exe"), platform: "win32", signer: () => null }), /ENOENT/);
});

test("a refused update fails the install and leaves this version in place", { skip: !asset }, async () => {
  const data = "foreign morse";
  const sum = createHash("sha256").update(data).digest("hex");
  let exited = false;
  const install = async () => { throw new Error("The update isn't signed by Morse Labs, Inc., so it isn't installed."); };
  const { updater, app, done } = setup({ "build.json": JSON.stringify({ commit: "def5678", builtAt: "2026-10-25T02:00:00Z" }), "SHA256SUMS": `${sum}  ${asset}\n`, [asset]: data }, { options: { busy: () => false, install } });
  app.exit = () => { exited = true; };
  try {
    assert.equal(await updater.downloadUpdate(), "failed");
    assert.equal(exited, false);
    assert.equal(updater.status.phase, "failed");
    assert.match(updater.status.error, /isn't signed by Morse Labs/);
  } finally { done(); }
});
