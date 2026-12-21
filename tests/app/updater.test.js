// Morse's own updates (app/updater.js) over a fake autoUpdater: what the
// Settings row is told, the one notice when an update is ready, the restart
// Morse does by itself once it's free, no restart while Morse is working, and
// errors kept out of sight.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createUpdater } from "../../app/updater.js";

// The autoUpdater (electron-updater's interface, app/host/electron.js), as far as the updater uses it. A check plays
// the events a real one would, from `outcome`.
function fakeAutoUpdater() {
  const u = new EventEmitter();
  u.outcome = "none";            // "none" | "update" | "offline" | "throws"
  u.checks = 0;
  u.installs = [];
  u.checkForUpdates = async () => {
    u.checks++;
    u.emit("checking-for-update");
    if (u.outcome === "throws") throw new Error("net::ERR_INTERNET_DISCONNECTED");
    if (u.outcome === "offline") { u.emit("error", new Error("net::ERR_NAME_NOT_RESOLVED")); return null; }
    if (u.outcome === "none") { u.emit("update-not-available", { version: "2.0.0" }); return { updateInfo: { version: "2.0.0" } }; }
    u.emit("update-available", { version: "2.0.1" });
    u.emit("download-progress", { percent: 42.7 });
    return { updateInfo: { version: "2.0.1" } };
  };
  u.finishDownload = () => u.emit("update-downloaded", { version: "2.0.1" });
  u.quitAndInstall = (silent, runAfter, opts) => u.installs.push(opts === undefined ? [silent, runAfter] : [silent, runAfter, opts]);
  return u;
}

// Timers the test fires by hand.
function fakeTimers() {
  const t = { pending: [], intervals: [] };
  t.setTimeout = (fn, ms) => { const h = { fn, ms }; t.pending.push(h); return h; };
  t.clearTimeout = (h) => { t.pending = t.pending.filter((x) => x !== h); };
  t.setInterval = (fn, ms) => { const h = { fn, ms }; t.intervals.push(h); return h; };
  t.clearInterval = (h) => { t.intervals = t.intervals.filter((x) => x !== h); };
  t.fire = async () => { const due = t.pending; t.pending = []; for (const h of due) await h.fn(); await new Promise((r) => setImmediate(r)); };
  return t;
}

function setup(opts = {}) {
  const au = fakeAutoUpdater();
  const timers = fakeTimers();
  const seen = [], ready = [], logs = [];
  let busy = false, prepareOk = true;
  const prepared = [];
  const u = createUpdater({
    autoUpdater: au, version: "2.0.0", timers,
    isBusy: async () => busy,
    prepareInstall: async (o) => { prepared.push(o); return prepareOk; },
    onChange: (v) => seen.push(v.state),
    onReady: (v) => ready.push(v),
    log: (...a) => logs.push(a.join(" ")),
    ...opts,
  });
  return { u, au, timers, seen, ready, logs, prepared, setBusy: (b) => (busy = b), setPrepare: (ok) => (prepareOk = ok) };
}

test("checks a little after start and every 10 minutes, downloading in the background", async () => {
  const { u, au, timers } = setup();
  au.autoDownload = false; au.autoInstallOnAppQuit = false;
  const fresh = createUpdater({ autoUpdater: au, version: "2.0.0", timers });
  assert.equal(au.autoDownload, true, "an update downloads by itself");
  assert.equal(au.autoInstallOnAppQuit, true, "and installs when Morse quits");
  fresh.start();
  assert.equal(timers.pending.length, 1);
  assert.ok(timers.pending[0].ms >= 10_000, "not in the middle of starting up");
  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, 10 * 60 * 1000, "every 10 minutes: a new version reaches a running Morse within about that");
  fresh.stop();
  assert.equal(timers.pending.length + timers.intervals.length, 0);
  u.stop();
});

test("states: idle, checking, up to date; then an update downloads and is ready", async () => {
  const { u, au, seen, ready } = setup();
  assert.deepEqual(u.view(), { version: "2.0.0", state: "idle", next: null, percent: null, restartPending: false });
  await u.check();
  assert.deepEqual(seen, ["checking", "up-to-date"]);
  assert.equal(u.view().state, "up-to-date");

  au.outcome = "update";
  await u.check();
  assert.equal(u.view().state, "downloading");
  assert.equal(u.view().next, "2.0.1");
  assert.equal(u.view().percent, 42);
  await u.check();
  assert.equal(au.checks, 2, "no second check while one downloads");

  au.finishDownload();
  assert.deepEqual(u.view(), { version: "2.0.0", state: "ready", next: "2.0.1", percent: null, restartPending: false });
  assert.equal(ready.length, 1, "told once");
  au.finishDownload(); // electron-updater can say it again (a later check finds the same file)
  assert.equal(ready.length, 1, "and only once for that version");
  await u.check();
  assert.equal(au.checks, 2, "nothing to check once an update is ready");
});

test("offline and other errors are logged, never shown: the row goes back to what it said", async () => {
  const { u, au, logs, seen } = setup();
  await u.check();
  assert.equal(u.view().state, "up-to-date");
  au.outcome = "offline";
  await u.check();
  assert.equal(u.view().state, "up-to-date");
  au.outcome = "throws";
  await u.check();
  assert.equal(u.view().state, "up-to-date");
  assert.ok(!seen.includes("error"), "there is no error state");
  assert.ok(logs.some((l) => /ERR_NAME_NOT_RESOLVED/.test(l)) && logs.some((l) => /ERR_INTERNET_DISCONNECTED/.test(l)), logs.join("\n"));

  // Never checked before: back to idle. A download that fails: the same.
  const b = setup();
  b.au.outcome = "throws";
  await b.u.check();
  assert.equal(b.u.view().state, "idle");
  b.au.outcome = "update";
  await b.u.check();
  b.au.emit("error", new Error("sha512 checksum mismatch"));
  assert.equal(b.u.view().state, "idle");
  assert.equal(b.u.view().next, null);

  // An error after the update is ready leaves it ready.
  const c = setup();
  c.au.outcome = "update";
  await c.u.check();
  c.au.finishDownload();
  c.au.emit("error", new Error("feed down"));
  assert.equal(c.u.view().state, "ready");
  assert.equal(c.u.view().next, "2.0.1");
});

test("Restart to update installs at once when Morse isn't working", async () => {
  const { u, au, prepared } = setup();
  assert.equal(await u.restart(), false, "nothing to install yet");
  au.outcome = "update";
  await u.check();
  au.finishDownload();
  assert.equal(await u.restart(), true);
  assert.deepEqual(prepared, [{ restart: true }], "the service is stopped first");
  assert.deepEqual(au.installs, [[true, true]], "silent install, then Morse opens again");
  assert.equal(await u.restart(), false, "once");
  assert.equal(au.installs.length, 1);
});

test("the person's Restart to update restarts at once, even while Morse is working: nothing else to answer or wait for", async () => {
  const asked = [];
  const { u, au, timers, prepared } = setup({ isBusy: async (o) => { asked.push(o); return true; } });
  au.outcome = "update";
  await u.check();
  au.finishDownload();
  assert.equal(await u.restart(), true);
  assert.deepEqual(asked, [], "not even asked whether Morse is busy");
  assert.deepEqual(prepared, [{ restart: true }], "the service is stopped first");
  assert.deepEqual(au.installs, [[true, true]], "installed, and Morse opens again in front");
  assert.equal(u.view().restartPending, false);
  assert.equal(timers.pending.length, 0, "no wait");
});

test("the service can still refuse at the last moment; a failed install puts things back", async () => {
  const { u, au, timers, setPrepare } = setup();
  au.outcome = "update";
  await u.check();
  au.finishDownload();
  setPrepare(false); // a request started between the check and stopping the service
  assert.equal(await u.restart(), false);
  assert.equal(u.view().restartPending, true);
  assert.deepEqual(au.installs, []);
  setPrepare(true);
  await timers.fire();
  assert.equal(au.installs.length, 1);

  let aborted = 0;
  const b = setup({ abortInstall: () => { aborted++; } });
  b.au.outcome = "update";
  await b.u.check();
  b.au.finishDownload();
  b.au.quitAndInstall = () => { throw new Error("installer missing"); };
  assert.equal(await b.u.restart(), false);
  assert.equal(aborted, 1, "the shell reconnects to its service");
  assert.equal(b.u.view().state, "ready");
  assert.ok(b.logs.some((l) => /installer missing/.test(l)));

  // The host's install answers later (app/host/electron.js): its refusal is the same failure, and it can be tried again.
  let aborts = 0;
  const d = setup({ abortInstall: () => { aborts++; } });
  d.au.outcome = "update";
  await d.u.check();
  d.au.finishDownload();
  d.au.quitAndInstall = async () => { throw new Error("can't write /Applications"); };
  assert.equal(await d.u.restart(), false);
  assert.equal(aborts, 1);
  assert.equal(d.u.view().restartPending, false);
  assert.ok(d.logs.some((l) => /can't write/.test(l)));
  d.au.quitAndInstall = async (silent, runAfter) => { d.au.installs.push([silent, runAfter]); };
  assert.equal(await d.u.restart(), true, "not stuck installing");
  assert.deepEqual(d.au.installs, [[true, true]]);

  // isBusy itself failing counts as busy: the automatic restart never goes on a guess.
  const c = setup({ autoRestart: true, isBusy: async () => { throw new Error("socket closed"); } });
  c.au.outcome = "update";
  await c.u.check();
  c.au.finishDownload();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.au.installs, []);
  assert.equal(c.u.view().restartPending, true);
});

test("quitting installs a ready update only if the service could stop", async () => {
  const { u, au, prepared, setPrepare } = setup();
  assert.equal(await u.beforeQuit(), false, "nothing ready: nothing to do");
  assert.deepEqual(prepared, []);
  au.outcome = "update";
  await u.check();
  au.finishDownload();
  setPrepare(false);
  assert.equal(await u.beforeQuit(), false);
  assert.equal(au.autoInstallOnAppQuit, false, "working: it installs next time instead");
  setPrepare(true);
  assert.equal(await u.beforeQuit(), true);
  assert.equal(au.autoInstallOnAppQuit, true);
  assert.deepEqual(prepared.at(-1), { restart: false });
});

test("without an update feed (development, a package built without one) it is off and does nothing", async () => {
  const timers = fakeTimers();
  const logs = [];
  const u = createUpdater({ autoUpdater: null, version: "2.0.0", timers, log: (...a) => logs.push(a.join(" ")) });
  u.start();
  assert.equal(timers.pending.length + timers.intervals.length, 0);
  assert.equal((await u.check()).state, "off");
  assert.equal(await u.restart(), false);
  assert.equal(await u.beforeQuit(), false);
  assert.ok(logs.some((l) => /no update feed/.test(l)));
  const au = fakeAutoUpdater();
  assert.equal(createUpdater({ autoUpdater: au, version: "2.0.0", enabled: false, timers }).view().state, "off");
  assert.equal(au.listenerCount("update-downloaded"), 0);
});

// ---- the restart Morse does by itself (autoRestart) ------------------------------------

// An updater that restarts by itself, recording what isBusy was asked.
function autoSetup(opts = {}) {
  const asked = [];
  let busy = false;
  const t = setup({ autoRestart: true, isBusy: async (o) => { asked.push(o); return busy; }, ...opts });
  return { ...t, asked, setBusy: (b) => (busy = b) };
}
const downloaded = async (t) => { t.au.outcome = "update"; await t.u.check(); t.au.finishDownload(); await new Promise((r) => setImmediate(r)); };

test("autoRestart: once downloaded, Morse restarts into the update by itself, opening again behind the app in front", async () => {
  const t = autoSetup();
  await downloaded(t);
  assert.deepEqual(t.asked, [{ auto: true }], "asked whether the person is using Morse, the Morse window included");
  assert.deepEqual(t.prepared, [{ restart: true, auto: true }]);
  assert.deepEqual(t.au.installs, [[true, true, { background: true }]], "silent install, then Morse opens again without taking the keyboard");
  assert.equal(t.ready.length, 0, "no 'ready' notice: it installs now");
  assert.ok(t.logs.some((l) => /restarting into 2\.0\.1/.test(l)));
  // A second "downloaded" for the same version doesn't start a second install.
  t.au.finishDownload();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.au.installs.length, 1);
});

test("autoRestart with the Morse window in front: no waiting, and Morse opens again in front", async () => {
  const t = autoSetup({ inFront: () => true });
  await downloaded(t);
  assert.deepEqual(t.prepared, [{ restart: true, auto: true }], "the Morse window in front doesn't hold the update back");
  assert.deepEqual(t.au.installs, [[true, true]], "the person was looking at Morse: it comes back in front");
  // inFront failing is the background restart, never a stuck one.
  const b = autoSetup({ inFront: () => { throw new Error("window gone"); } });
  await downloaded(b);
  assert.deepEqual(b.au.installs, [[true, true, { background: true }]]);
});

test("autoRestart waits while Morse is working, then restarts when it's free; it stays the background restart", async () => {
  const t = autoSetup();
  t.setBusy(true);
  await downloaded(t);
  assert.deepEqual(t.au.installs, []);
  assert.equal(t.u.view().restartPending, true, "the row says it's waiting");
  assert.deepEqual(t.prepared, [], "the service isn't touched while it's in use");
  await t.timers.fire();
  assert.deepEqual(t.au.installs, [], "still busy: still waiting");
  assert.deepEqual(t.asked, [{ auto: true }, { auto: true }], "each try asks as the automatic one");
  t.setBusy(false);
  await t.timers.fire();
  assert.deepEqual(t.au.installs, [[true, true, { background: true }]]);
  assert.deepEqual(t.prepared, [{ restart: true, auto: true }]);
});

test("autoRestart waiting: the person's own Restart now takes over at once, in front, busy or not", async () => {
  const t = autoSetup();
  t.setBusy(true);
  await downloaded(t);
  const asks = t.asked.length;
  assert.equal(await t.u.restart(), true, "still busy, and it restarts: the person asked");
  assert.equal(t.asked.length, asks, "not asked whether Morse is busy");
  assert.deepEqual(t.au.installs, [[true, true]], "opens in front");
  assert.deepEqual(t.prepared, [{ restart: true }]);
  await t.timers.fire(); // the old wait fires: nothing more
  assert.equal(t.au.installs.length, 1);

  // The person's restart refused at the last moment (the service couldn't stop): the retry stays theirs.
  const m = autoSetup();
  m.setBusy(true);
  await downloaded(m);
  m.setPrepare(false);
  assert.equal(await m.u.restart(), false);
  m.setPrepare(true);
  await m.timers.fire();
  assert.deepEqual(m.au.installs, [[true, true]], "in front, as the person's");
});

test("autoRestart: the service refusing at the last moment waits and tries again, still in the background", async () => {
  const t = autoSetup();
  t.setPrepare(false);
  await downloaded(t);
  assert.deepEqual(t.au.installs, []);
  assert.equal(t.u.view().restartPending, true);
  t.setPrepare(true);
  await t.timers.fire();
  assert.deepEqual(t.au.installs, [[true, true, { background: true }]]);
});

test("autoRestart: a failed install isn't tried again by itself; the person is told and can still install", async () => {
  let aborts = 0;
  const t = autoSetup({ abortInstall: () => { aborts++; } });
  t.au.quitAndInstall = async () => { throw new Error("can't write /Applications"); };
  await downloaded(t);
  assert.equal(aborts, 1, "the shell reconnects to its service");
  assert.equal(t.u.view().state, "ready");
  assert.equal(t.u.view().restartPending, false);
  assert.equal(t.ready.length, 1, "the 'ready' notice: install on quit or by hand");
  assert.equal(t.timers.pending.length, 0, "no retry loop");
  t.au.finishDownload();
  await new Promise((r) => setImmediate(r));
  assert.equal(t.asked.length, 1, "not again for this version");
  assert.equal(t.ready.length, 1, "and told once");
  t.au.quitAndInstall = async (silent, runAfter) => { t.au.installs.push([silent, runAfter]); };
  assert.equal(await t.u.restart(), true, "Restart to update still works");
  assert.deepEqual(t.au.installs, [[true, true]]);
});

test("autoRestart: a version whose restart already failed (the host started the shell again) is left for quit or the person", async () => {
  const t = autoSetup({ autoSkip: (v) => v === "2.0.1" });
  await downloaded(t);
  assert.deepEqual(t.au.installs, []);
  assert.deepEqual(t.asked, []);
  assert.equal(t.ready.length, 1, "told it's ready instead");
  assert.ok(t.logs.some((l) => /failed before/.test(l)));
  assert.equal(await t.u.beforeQuit(), true, "still installs on quit");

  // Another version is tried by itself.
  const n = autoSetup({ autoSkip: (v) => v === "2.0.0" });
  await downloaded(n);
  assert.deepEqual(n.au.installs, [[true, true, { background: true }]]);
});

test("without autoRestart nothing restarts by itself", async () => {
  const t = setup();
  await downloaded(t);
  assert.deepEqual(t.au.installs, []);
  assert.deepEqual(t.prepared, []);
  assert.equal(t.ready.length, 1);
});
