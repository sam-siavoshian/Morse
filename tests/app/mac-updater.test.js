// Morse's own Mac updates (app/mac-updater.js): which zip a Mac gets, where
// the new copy goes, the swap and its rollback, and a whole update through
// the real electron-updater: latest-mac.yml and the zip served from this
// computer, the SHA-512 checked, the signature checked, the app replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundleOf, checkSigner, createMacUpdater, installDest, installZip, isArm64Mac, pickZip, signerOf, swapInPlace, topApp } from "../../app/mac-updater.js";
import { cannotSign, makeApp, makeCertificate, signApp } from "../helpers/signing.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAC = process.platform === "darwin";
const temp = () => mkdtempSync(path.join(os.tmpdir(), "morse-macupd-"));
const file = (name) => ({ url: new URL(`https://example.com/feed/${name}`), info: { url: name, sha512: "x" } });

// A stand-in Morse.app whose version is written inside it.
function fakeApp(dir, version) {
  const exe = path.join(dir, "Morse.app", "Contents", "MacOS");
  mkdirSync(exe, { recursive: true });
  writeFileSync(path.join(exe, "Morse"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "Morse.app", "Contents", "version.txt"), version);
  // Helper apps live deeper in a real bundle; the top Morse.app is the update.
  mkdirSync(path.join(dir, "Morse.app", "Contents", "Frameworks", "Morse Helper.app"), { recursive: true });
  return path.join(dir, "Morse.app");
}
// Signed apps (tests/helpers/signing.js) keep it in Resources.
const versionIn = (bundle) => {
  const signed = path.join(bundle, "Contents", "Resources", "version.txt");
  return readFileSync(existsSync(signed) ? signed : path.join(bundle, "Contents", "version.txt"), "utf8");
};
const zipOf = (bundle, zip) => execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", bundle, zip]);
const waitFor = async (check, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (check()) return true;
  return check();
};

test("the bundle is the .app that holds the running executable", () => {
  assert.equal(bundleOf("/Applications/Morse.app/Contents/MacOS/Morse"), "/Applications/Morse.app");
  assert.equal(bundleOf("/Users/a/Applications/Morse.app/Contents/MacOS/Morse"), "/Users/a/Applications/Morse.app");
  assert.equal(bundleOf("/usr/local/bin/node"), null);
  assert.equal(bundleOf("/Applications/Morse.app/Contents/Frameworks/x"), null);
  assert.equal(bundleOf(undefined), null);
});

test("Apple silicon is arm64, or x64 under Rosetta", () => {
  assert.equal(isArm64Mac({ arch: "arm64", sysctl: () => "0" }), true);
  assert.equal(isArm64Mac({ arch: "x64", sysctl: () => "1" }), true);
  assert.equal(isArm64Mac({ arch: "x64", sysctl: () => "0" }), false);
  assert.equal(isArm64Mac({ arch: "x64", sysctl: () => "" }), false);
});

test("each Mac gets its own zip; an Intel Mac never gets the arm64 one", () => {
  const both = [file("Morse-2.0.6-mac-x64.zip"), file("Morse-2.0.6-mac-arm64.zip"), file("Morse-2.0.6-mac-arm64.dmg")];
  assert.equal(pickZip(both, true).info.url, "Morse-2.0.6-mac-arm64.zip");
  assert.equal(pickZip(both, false).info.url, "Morse-2.0.6-mac-x64.zip");
  // Apple silicon runs the Intel build under Rosetta when that's all there is.
  assert.equal(pickZip([file("Morse-2.0.6-mac-x64.zip")], true).info.url, "Morse-2.0.6-mac-x64.zip");
  assert.throws(() => pickZip([file("Morse-2.0.6-mac-arm64.zip")], false), /no zip for Intel/);
  assert.throws(() => pickZip([file("Morse-2.0.6-mac-arm64.dmg")], true), /no zip/);
  assert.throws(() => pickZip(undefined, true), /no zip/);
});

test("the new copy replaces the running one, unless that one can't be replaced where it is", () => {
  const home = "/Users/a";
  const ok = () => true;
  assert.equal(installDest("/Applications/Morse.app", home, ok), "/Applications/Morse.app");
  assert.equal(installDest("/Applications/Morse.app", home, () => false), "/Users/a/Applications/Morse.app");
  assert.equal(installDest("/private/var/folders/x/AppTranslocation/y/d/Morse.app", home, ok), "/Users/a/Applications/Morse.app");
  assert.equal(installDest("/Volumes/Morse 2.0.6/Morse.app", home, ok), "/Users/a/Applications/Morse.app");
  assert.equal(installDest(null, home, ok), "/Users/a/Applications/Morse.app");
});

test("the top Morse.app is the update, not a helper app inside it", () => {
  const dir = temp();
  try {
    assert.equal(topApp(dir), null);
    assert.equal(topApp(path.join(dir, "missing")), null);
    mkdirSync(path.join(dir, "Another.app"));
    fakeApp(dir, "2.0.6");
    assert.equal(topApp(dir), path.join(dir, "Morse.app"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the swap moves the running app aside, and puts it back when the new one can't go in", () => {
  const dir = temp();
  try {
    const dest = fakeApp(path.join(dir, "Applications"), "2.0.5");
    const next = path.join(dir, "Applications", "Morse.app.next");
    fakeApp(path.join(dir, "staged"), "2.0.6");
    execFileSync("/bin/mv", [path.join(dir, "staged", "Morse.app"), next]);
    const old = swapInPlace(dest, next);
    assert.equal(versionIn(dest), "2.0.6");
    assert.equal(versionIn(old), "2.0.5");
    assert.ok(!existsSync(next));

    // The staged copy is gone: the rename fails and the running app goes back.
    rmSync(old, { recursive: true, force: true });
    assert.throws(() => swapInPlace(dest, path.join(dir, "nothing-here")));
    assert.equal(versionIn(dest), "2.0.6", "the app is back where it was");
    assert.ok(!existsSync(`${dest}.old`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("installing a zip replaces the app, and the old copy goes once Morse exits", { skip: !MAC && "macOS only (ditto)" }, async () => {
  const dir = temp();
  // Stands in for the running Morse: the helper waits for it to exit.
  const running = spawn("/bin/sleep", ["1"], { stdio: "ignore" });
  try {
    const bundle = fakeApp(path.join(dir, "Applications"), "2.0.5");
    const zip = path.join(dir, "work", "Morse-2.0.6-mac-arm64.zip");
    mkdirSync(path.dirname(zip), { recursive: true });
    zipOf(fakeApp(path.join(dir, "build"), "2.0.6"), zip);
    const logs = [];
    const r = installZip({ zip, workDir: path.dirname(zip), executable: path.join(bundle, "Contents", "MacOS", "Morse"), home: dir, pid: running.pid, relaunch: false, log: (...a) => logs.push(a.join(" ")) });
    assert.equal(r.dest, bundle);
    assert.equal(versionIn(bundle), "2.0.6");
    assert.ok(existsSync(path.join(bundle, "Contents", "Frameworks", "Morse Helper.app")), "the whole bundle came across");
    assert.ok(existsSync(r.old), "the old copy stays while Morse runs");
    assert.ok(!existsSync(`${bundle}.next`) && !existsSync(path.join(dir, "work", "unpacked")));
    assert.ok(await waitFor(() => !existsSync(r.old)), "the helper removes the old copy after Morse exits");
    assert.ok(logs.some((l) => l.includes(`installed into ${bundle}`)), logs.join("\n"));
  } finally {
    running.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a zip without an app installs nothing", { skip: !MAC && "macOS only (ditto)" }, () => {
  const dir = temp();
  try {
    const bundle = fakeApp(path.join(dir, "Applications"), "2.0.5");
    mkdirSync(path.join(dir, "junk"));
    writeFileSync(path.join(dir, "junk", "readme.txt"), "not an app");
    const zip = path.join(dir, "bad.zip");
    execFileSync("/usr/bin/ditto", ["-c", "-k", path.join(dir, "junk"), zip]);
    assert.throws(() => installZip({ zip, workDir: dir, executable: path.join(bundle, "Contents", "MacOS", "Morse"), home: dir, relaunch: false }), /no app in it/);
    assert.equal(versionIn(bundle), "2.0.5");
    assert.throws(() => installZip({ zip, workDir: dir, executable: "/usr/local/bin/node", home: dir }), /app bundle/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// electron-updater from app/node_modules (npm ci --prefix app). The service's
// own install doesn't have it; then the tests below are skipped.
function loadElectronUpdater() {
  try { return createRequire(path.join(ROOT, "app", "package.json"))("electron-updater"); } catch { return null; }
}
const electronUpdater = loadElectronUpdater();

// electron-updater sends its requests through Electron's net module, which
// only exists inside Electron. Here they go through Node's http instead;
// everything else (reading latest-mac.yml, the download, the SHA-512 check)
// is electron-updater's own.
function nodeHttpExecutor() {
  const { ElectronHttpExecutor } = createRequire(path.join(ROOT, "app", "package.json"))("electron-updater/out/electronHttpExecutor");
  return new (class extends ElectronHttpExecutor {
    createRequest(options, callback) {
      const req = httpRequest(options);
      req.on("response", callback);
      return req;
    }
  })();
}

// Serves latest-mac.yml and the zip, the way the GitHub release does.
async function serveFeed(dir, files) {
  const server = createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname.slice(1));
    if (!Object.hasOwn(files, name)) { res.writeHead(404).end(); return; }
    const body = readFileSync(path.join(dir, files[name]));
    res.writeHead(200, { "content-length": body.length }).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

// electron-updater's view of the app, without Electron.
function appAdapter(dir, version) {
  const config = path.join(dir, "app-update.yml");
  writeFileSync(config, "provider: generic\nurl: http://127.0.0.1/\nupdaterCacheDirName: morse-updater\n");
  const quits = [];
  return {
    quits,
    version, name: "Morse", isPackaged: true,
    appUpdateConfigPath: config, userDataPath: path.join(dir, "user"), baseCachePath: path.join(dir, "cache"),
    whenReady: () => Promise.resolve(), quit: () => {}, relaunch: () => {}, onQuit: (h) => quits.push(h),
  };
}

// running / update: the certificate each is signed with (from
// makeCertificate), or undefined for the plain unsigned stand-in.
async function updateTo({ tamper = false, running, update } = {}) {
  const dir = temp();
  const app = async (where, version, cert) => {
    if (cert === undefined) return fakeApp(where, version);
    const a = makeApp(where, version);
    if (cert) await signApp(a, cert);
    return a;
  };
  const bundle = await app(path.join(dir, "Applications"), "2.0.5", running);
  const feedDir = path.join(dir, "feed");
  mkdirSync(feedDir);
  const zipName = "Morse-2.0.6-mac-arm64.zip";
  zipOf(await app(path.join(dir, "build"), "2.0.6", update), path.join(feedDir, zipName));
  const sha512 = createHash("sha512").update(readFileSync(path.join(feedDir, zipName))).digest("base64");
  if (tamper) writeFileSync(path.join(feedDir, zipName), Buffer.concat([readFileSync(path.join(feedDir, zipName)), Buffer.from("extra")]));
  const size = readFileSync(path.join(feedDir, zipName)).length;
  writeFileSync(path.join(feedDir, "latest-mac.yml"), `version: 2.0.6\nfiles:\n  - url: ${zipName}\n    sha512: ${sha512}\n    size: ${size}\npath: ${zipName}\nsha512: ${sha512}\nreleaseDate: '2026-12-15T00:00:00.000Z'\n`);
  const feed = await serveFeed(feedDir, { "latest-mac.yml": "latest-mac.yml", [zipName]: zipName });
  mkdirSync(path.join(dir, "Applications"), { recursive: true });
  const adapter = appAdapter(dir, "2.0.5");
  const logs = [];
  const updater = createMacUpdater(electronUpdater, { executable: path.join(bundle, "Contents", "MacOS", "Morse"), home: dir, arm64: () => true, appAdapter: adapter, log: (...a) => logs.push(a.join(" ")) });
  updater.logger = null;
  updater.httpExecutor = nodeHttpExecutor();
  updater.autoDownload = true;
  updater.setFeedURL({ provider: "generic", url: feed.url });
  const events = [];
  for (const e of ["update-available", "update-downloaded", "error"]) updater.on(e, (x) => events.push([e, x?.version || x?.message || ""]));
  return { dir, bundle, updater, adapter, events, logs, feed };
}

test("a whole update through electron-updater: found, downloaded, checked, installed on quit", { skip: (!MAC && "macOS only") || (!electronUpdater && "electron-updater isn't installed (npm ci --prefix app)") }, async () => {
  const t = await updateTo();
  try {
    const r = await t.updater.checkForUpdates();
    assert.equal(r?.updateInfo?.version, "2.0.6");
    await r.downloadPromise;
    assert.ok(await waitFor(() => t.events.some(([e]) => e === "update-downloaded")), JSON.stringify(t.events));
    assert.equal(versionIn(t.bundle), "2.0.5", "nothing changes until Morse quits");
    assert.equal(t.adapter.quits.length, 1, "it installs when Morse quits");
    t.adapter.quits[0](0); // Morse quits
    assert.equal(versionIn(t.bundle), "2.0.6");
    assert.ok(!t.events.some(([e]) => e === "error"), JSON.stringify(t.events));
  } finally {
    await t.feed.close();
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a download that doesn't match latest-mac.yml's SHA-512 is never installed", { skip: (!MAC && "macOS only") || (!electronUpdater && "electron-updater isn't installed (npm ci --prefix app)") }, async () => {
  const t = await updateTo({ tamper: true });
  try {
    const r = await t.updater.checkForUpdates();
    await assert.rejects(r.downloadPromise, /sha512 checksum mismatch/);
    assert.ok(!t.events.some(([e]) => e === "update-downloaded"));
    assert.equal(t.adapter.quits.length, 0, "nothing waits to install on quit");
    assert.equal(versionIn(t.bundle), "2.0.5");
  } finally {
    await t.feed.close();
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("not running from an app bundle: the updater stays off", { skip: !electronUpdater && "electron-updater isn't installed (npm ci --prefix app)" }, async () => {
  const dir = temp();
  try {
    const updater = createMacUpdater(electronUpdater, { executable: "/usr/local/bin/node", appAdapter: appAdapter(dir, "2.0.5") });
    updater.logger = null;
    assert.equal(await updater.checkForUpdates(), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The signature check: an update must be signed with the running Morse's certificate.

const SIGNED = 'Executable=/A/Morse.app/Contents/MacOS/Morse\ndesignated => identifier "app.morse.desktop" and certificate leaf = H"0f5476ca9956ba30a7c985cc0f733a39e0295870"\n';
const fail = (stderr) => () => { const e = new Error("Command failed"); e.stderr = stderr; throw e; };

test("the running Morse's requirement: its certificate, or none when ad-hoc signed or unsigned", () => {
  assert.equal(signerOf("/A/Morse.app", () => SIGNED), 'identifier "app.morse.desktop" and certificate leaf = H"0f5476ca9956ba30a7c985cc0f733a39e0295870"');
  assert.equal(signerOf("/A/Morse.app", () => '# designated => cdhash H"6e100a9d40162224270b5f996955ae51c74e1572"\n'), null, "ad-hoc: pinned to one build");
  assert.equal(signerOf("/A/Morse.app", fail("/A/Morse.app: code object is not signed at all\n")), null);
  // Anything else stops the update rather than skipping the check.
  assert.throws(() => signerOf("/A/Morse.app", fail("/A/Morse.app: No such file or directory\n")), /couldn't read this copy of Morse's signature: .*No such file/);
  assert.throws(() => signerOf("/A/Morse.app", () => "Executable=/A/Morse.app/Contents/MacOS/Morse\n"), /no designated requirement/);
  const calls = [];
  signerOf("/A/Morse.app", (cmd, args) => { calls.push([cmd, ...args]); return SIGNED; });
  assert.deepEqual(calls, [["/usr/bin/codesign", "-d", "-r-", "/A/Morse.app"]]);
});

test("the check asks codesign for the whole app and the requirement; no requirement, no check", () => {
  const calls = [];
  checkSigner("/B/Morse.app", null, () => calls.push("called"));
  assert.deepEqual(calls, []);
  checkSigner("/B/Morse.app", 'identifier "app.morse.desktop"', (cmd, args) => calls.push([cmd, ...args]));
  assert.deepEqual(calls, [["/usr/bin/codesign", "--verify", "--deep", "--strict", "-R", '=identifier "app.morse.desktop"', "/B/Morse.app"]]);
  assert.throws(() => checkSigner("/B/Morse.app", "x", fail("/B/Morse.app: valid on disk\ntest-requirement: code failed to satisfy specified code requirement(s)\n")),
    /isn't signed with Morse's certificate, so it wasn't installed \(test-requirement: code failed to satisfy/);
});

test("real signatures: the same certificate passes; another one, ad-hoc, unsigned or changed after signing don't", { skip: cannotSign }, async () => {
  const dir = temp();
  try {
    const mine = makeCertificate(path.join(dir, "mine"));
    // Same name and bundle id, different key: what someone without Morse's key could make.
    const theirs = makeCertificate(path.join(dir, "theirs"));
    const running = makeApp(path.join(dir, "running"), "2.0.5");
    await signApp(running, mine);
    const requirement = signerOf(running);
    assert.match(requirement, /^identifier "app\.morse\.desktop" and certificate leaf = H"[0-9a-f]{40}"$/);

    const good = makeApp(path.join(dir, "good"), "2.0.6");
    await signApp(good, mine);
    checkSigner(good, requirement);

    const forged = makeApp(path.join(dir, "forged"), "2.0.6");
    await signApp(forged, theirs);
    assert.throws(() => checkSigner(forged, requirement), /isn't signed with Morse's certificate.*failed to satisfy/);

    const adhoc = makeApp(path.join(dir, "adhoc"), "2.0.6");
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", adhoc], { stdio: "ignore" });
    assert.equal(signerOf(adhoc), null);
    assert.throws(() => checkSigner(adhoc, requirement), /isn't signed with Morse's certificate/);

    assert.equal(signerOf(makeApp(path.join(dir, "plain"), "2.0.6")), null);
    assert.throws(() => checkSigner(path.join(dir, "plain", "Morse.app"), requirement), /isn't signed with Morse's certificate/);

    const changed = makeApp(path.join(dir, "changed"), "2.0.6");
    await signApp(changed, mine);
    writeFileSync(path.join(changed, "Contents", "Resources", "version.txt"), "2.0.7");
    assert.throws(() => checkSigner(changed, requirement), /isn't signed with Morse's certificate/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("installing a zip signed with another certificate changes nothing", { skip: cannotSign }, async () => {
  const dir = temp();
  try {
    const mine = makeCertificate(path.join(dir, "mine"));
    const theirs = makeCertificate(path.join(dir, "theirs"));
    const bundle = makeApp(path.join(dir, "Applications"), "2.0.5");
    await signApp(bundle, mine);
    const forged = makeApp(path.join(dir, "build"), "2.0.6");
    await signApp(forged, theirs);
    const zip = path.join(dir, "work", "Morse-2.0.6-mac-arm64.zip");
    mkdirSync(path.dirname(zip), { recursive: true });
    zipOf(forged, zip);
    assert.throws(() => installZip({ zip, workDir: path.dirname(zip), requirement: signerOf(bundle), executable: path.join(bundle, "Contents", "MacOS", "Morse"), home: dir, relaunch: false }),
      /isn't signed with Morse's certificate/);
    assert.equal(versionIn(bundle), "2.0.5");
    checkSigner(bundle, signerOf(bundle));
    assert.ok(!existsSync(`${bundle}.next`) && !existsSync(`${bundle}.old`), "nothing left beside it");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const canUpdate = (!MAC && "macOS only") || (!electronUpdater && "electron-updater isn't installed (npm ci --prefix app)") || cannotSign;

test("a signed Morse installs an update signed with its certificate", { skip: canUpdate }, async () => {
  const certs = temp();
  const mine = makeCertificate(certs);
  const t = await updateTo({ running: mine, update: mine });
  try {
    const r = await t.updater.checkForUpdates();
    await r.downloadPromise;
    assert.ok(await waitFor(() => t.events.some(([e]) => e === "update-downloaded")), JSON.stringify(t.events));
    t.adapter.quits[0](0);
    assert.equal(versionIn(t.bundle), "2.0.6");
    checkSigner(t.bundle, signerOf(t.bundle));
    assert.ok(t.logs.some((l) => l.includes("updates must meet: identifier \"app.morse.desktop\" and certificate leaf")), t.logs.join("\n"));
  } finally {
    await t.feed.close();
    rmSync(t.dir, { recursive: true, force: true });
    rmSync(certs, { recursive: true, force: true });
  }
});

test("a signed Morse refuses an update signed with another certificate, before offering it", { skip: canUpdate }, async () => {
  const certs = temp();
  const mine = makeCertificate(path.join(certs, "mine"));
  const theirs = makeCertificate(path.join(certs, "theirs"));
  const t = await updateTo({ running: mine, update: theirs });
  try {
    const r = await t.updater.checkForUpdates();
    await assert.rejects(r.downloadPromise, /isn't signed with Morse's certificate/);
    assert.ok(!t.events.some(([e]) => e === "update-downloaded"), "never offered as Restart to update");
    assert.equal(t.adapter.quits.length, 0, "nothing waits to install on quit");
    assert.equal(versionIn(t.bundle), "2.0.5");
    // Not downloaded again on the next check.
    const again = await t.updater.checkForUpdates();
    await assert.rejects(again.downloadPromise, /refused earlier/);
  } finally {
    await t.feed.close();
    rmSync(t.dir, { recursive: true, force: true });
    rmSync(certs, { recursive: true, force: true });
  }
});

test("an unsigned (ad-hoc) Morse moves to the first signed release", { skip: canUpdate }, async () => {
  const certs = temp();
  const t = await updateTo({ running: null, update: makeCertificate(certs) });
  try {
    const r = await t.updater.checkForUpdates();
    await r.downloadPromise;
    assert.ok(await waitFor(() => t.events.some(([e]) => e === "update-downloaded")), JSON.stringify(t.events));
    t.adapter.quits[0](0);
    assert.equal(versionIn(t.bundle), "2.0.6");
    assert.ok(t.logs.some((l) => l.includes("checked by SHA-512 only")), t.logs.join("\n"));
  } finally {
    await t.feed.close();
    rmSync(t.dir, { recursive: true, force: true });
    rmSync(certs, { recursive: true, force: true });
  }
});
