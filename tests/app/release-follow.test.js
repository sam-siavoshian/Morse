// app/scripts/release-follow.mjs: what it does next for each state a release run
// can be in. The states are the ones 2.1.30's run went through (51465855921),
// where a Mac was missing for over an hour, and the ways it could go wrong:
// approving something nobody said yes to, or cancelling work that is going on.
import test from "node:test";
import assert from "node:assert/strict";
import { decide, follow } from "../../app/scripts/release-follow.mjs";

const COMMIT = "a".repeat(40);
const MAC = "Sign and package for macOS", WIN = "Sign for Windows", UPDATES = "Sign the update packages", PUBLISH = "Publish the GitHub release";
const ok = (name) => ({ name, status: "completed", conclusion: "success", runner: "GitHub Actions 1", steps: 16 });
const skipped = (name) => ({ name, status: "completed", conclusion: "skipped", runner: "", steps: 0 });
const queued = (name) => ({ name, status: "queued", conclusion: null, runner: "", steps: 0 });
const waiting = (name) => ({ name, status: "waiting", conclusion: null, runner: "", steps: 0 });
const running = (name) => ({ name, status: "in_progress", conclusion: null, runner: "GitHub Actions 2", steps: 4 });
const noMac = (name) => ({ name, status: "completed", conclusion: "cancelled", runner: "", steps: 0 });
// What is left after a cancel (by this script or a person): the later jobs are cancelled too.
// After GitHub's own giving up they are skipped.
const cut = (name) => ({ name, status: "completed", conclusion: "cancelled", runner: "", steps: 0 });
const BUILT = ["Versions agree", "Build (macos-latest arm64)", "Build (macos-latest x64)", "Build (windows-latest)", "Build (ubuntu-22.04)"].map(ok);
const live = (jobs, more = {}) => decide({ run: { status: "in_progress", conclusion: null, sha: COMMIT }, jobs, commit: COMMIT, ...more });
const ended = (jobs, more = {}) => decide({ run: { status: "completed", conclusion: "failure", sha: COMMIT }, jobs, commit: COMMIT, ...more });

test("a job without a machine is asked for again after a short wait, not after GitHub's 15 minutes", () => {
  const jobs = [...BUILT, ok(WIN), queued(MAC)];
  assert.deepEqual(live(jobs, { waited: 10 }), { do: "wait", stuck: true });
  assert.equal(live(jobs, { waited: 50 }).do, "cancel");
  assert.equal(ended([...BUILT, ok(WIN), noMac(MAC), skipped(UPDATES), skipped(PUBLISH)]).do, "again");
  assert.equal(ended([ok("Versions agree"), noMac("Build (macos-latest arm64)"), skipped(MAC)]).do, "again", "a build too");
});

test("nothing that is going on is ever cancelled", () => {
  for (const other of [running(WIN), running("Build (ubuntu-22.04)"), waiting(WIN)]) {
    assert.notEqual(live([...BUILT, queued(MAC), other], { waited: Infinity, sign: true }).do, "cancel", other.name);
  }
  // It has its machine, only the status is late.
  assert.equal(live([...BUILT, { ...queued(MAC), runner: "GitHub Actions 3" }], { waited: Infinity }).do, "wait");
  assert.equal(live([...BUILT, { ...queued(MAC), steps: 1 }], { waited: Infinity }).do, "wait");
  // From the signing of updates on, a missing machine is waited for.
  for (const late of [UPDATES, PUBLISH]) assert.equal(live([...BUILT, ok(MAC), ok(WIN), queued(late)], { waited: Infinity, publish: true }).do, "wait", late);
  assert.equal(live([], { waited: Infinity }).do, "wait", "between two jobs nothing is open");
});

test("a real failure ends it, and is never started again", () => {
  for (const [conclusion, more] of [["failure", {}], ["timed_out", {}], ["cancelled", { runner: "GitHub Actions 4", steps: 3 }], ["cancelled", { steps: 1 }]]) {
    const r = ended([...BUILT, { ...noMac(MAC), conclusion, ...more }]);
    assert.equal(r.do, "stop", conclusion);
    assert.match(r.why, /^Sign and package for macOS: /);
  }
  assert.equal(ended([...BUILT, noMac(MAC), { ...ok(WIN), conclusion: "failure" }]).do, "stop", "a failure beside a missing machine");
  assert.equal(ended([...BUILT, ok(MAC), ok(WIN), ok(UPDATES), noMac(PUBLISH)]).do, "stop", "publishing isn't restarted by itself");
  assert.equal(ended(BUILT).do, "stop", "no job says why");
  assert.equal(ended([...BUILT, ok(MAC), ok(WIN), cut(UPDATES), cut(PUBLISH)], { ours: true }).do, "stop", "this script never cancels that late");
  assert.equal(ended([...BUILT, noMac(MAC)], { asked: 30 }).do, "stop", "it doesn't ask forever");
  assert.equal(live([...BUILT, queued(MAC)], { waited: Infinity, asked: 30 }).do, "wait", "the last try gets GitHub's whole time");
});

test("approvals: none by itself, --sign never publishes, --publish does", () => {
  const signing = [...BUILT, waiting(MAC), waiting(WIN)];
  assert.equal(live(signing).do, "wait");
  assert.match(live(signing).why, /--sign/);
  assert.equal(live(signing, { sign: true }).do, "approve");
  assert.equal(live([...BUILT, ok(MAC), ok(WIN), waiting(UPDATES)], { sign: true }).do, "approve");
  const ready = [...BUILT, ok(MAC), ok(WIN), ok(UPDATES), waiting(PUBLISH)];
  assert.equal(live(ready).do, "ready");
  assert.equal(live(ready, { sign: true }).do, "ready");
  assert.equal(live(ready, { publish: true }).do, "approve");
  // One approval covers all that waits: with publishing among them, --sign isn't enough.
  assert.equal(live([...BUILT, waiting(MAC), waiting(PUBLISH)], { sign: true }).do, "ready");
  assert.equal(live([...BUILT, waiting("Something new")], { sign: true, publish: true }).do, "stop", "a step it doesn't know");
});

test("another commit under the tag stops it before anything is approved", () => {
  const run = { status: "in_progress", conclusion: null, sha: "b".repeat(40) };
  const r = decide({ run, jobs: [...BUILT, waiting(PUBLISH)], commit: COMMIT, sign: true, publish: true });
  assert.equal(r.do, "stop");
  assert.match(r.why, /bbbbbbbbbbbb, the tag names aaaaaaaaaaaa/);
});

test("a release somebody cancelled stays cancelled, only this script's own cancel is started again", () => {
  const jobs = [...BUILT, ok(WIN), noMac(MAC), cut(UPDATES), cut(PUBLISH)];
  assert.equal(ended(jobs).do, "stop");
  assert.equal(ended(jobs, { ours: true }).do, "again");
  // It got its machine in the second between the last look and the cancel.
  assert.equal(ended([...BUILT, ok(WIN), { ...cut(MAC), runner: "GitHub Actions 5", steps: 3 }, cut(UPDATES), cut(PUBLISH)], { ours: true }).do, "again");
  assert.equal(ended([...BUILT, { ...ok(WIN), conclusion: "failure" }, noMac(MAC), cut(UPDATES), cut(PUBLISH)], { ours: true }).do, "stop", "a real failure beside it");
});

test("it's out only when the publish job itself ended well", () => {
  const end = (jobs) => decide({ run: { status: "completed", conclusion: "success", sha: COMMIT }, jobs, commit: COMMIT });
  assert.equal(end([...BUILT, ok(MAC), ok(WIN), ok(UPDATES), ok(PUBLISH)]).do, "done");
  // Started by hand without "Upload": all went well, nothing was published.
  assert.deepEqual(end([...BUILT, skipped(MAC), skipped(WIN), skipped(UPDATES), skipped(PUBLISH)]), { do: "stop", why: "the run ended without publishing" });
});

// GitHub, as far as the script sees it: signing needs a Mac, which comes at the
// macAt-th request; each approval covers whatever waits when it arrives; a
// cancel also cancels the later jobs; a new try shows up only on the second look.
function fakeGitHub({ macAt = 1, on = {} } = {}) {
  let t = 0, attempt = 1, lag = 0, state = "sign", from = 0, before = null;
  const log = [];
  const LATER = [UPDATES, PUBLISH];
  const jobs = () => {
    if (state === "sign") return [...BUILT, waiting(MAC), waiting(WIN)];
    if (state === "mac") return [...BUILT, ok(WIN), queued(MAC)];
    if (state === "cancelled") return [...BUILT, ok(WIN), noMac(MAC), ...LATER.map(cut)];
    if (state === "updates") return [...BUILT, ok(MAC), ok(WIN), waiting(UPDATES)];
    if (state === "publish") return [...BUILT, ok(MAC), ok(WIN), ok(UPDATES), waiting(PUBLISH)];
    return [...BUILT, ...[MAC, WIN, ...LATER].map(ok)];
  };
  const io = {
    read() {
      t += 1;
      on.read?.(io, log);
      if (state === "mac" && attempt >= macAt && t - from > 8) state = "updates";
      if (lag-- > 0) return before;
      const over = state === "cancelled" || state === "out";
      return { run: { status: over ? "completed" : "in_progress", conclusion: state === "out" ? "success" : over ? "cancelled" : null, sha: COMMIT, attempt }, jobs: jobs() };
    },
    approve(fresh) {
      on.approve?.(io);
      if (!fresh()) return false;
      log.push(`approve ${state}`);
      if (state === "sign") { state = "mac"; from = t; } else if (state === "updates") state = "publish"; else if (state === "publish") state = "out";
      return true;
    },
    cancel() { log.push("cancel"); assert.equal(state, "mac"); state = "cancelled"; },
    rerun() { on.rerun?.(); assert.equal(state, "cancelled", "one new try for each cancel"); log.push("again"); before = io.read(); lag = 1; attempt++; state = "sign"; },
    sleep: async (s) => { t += s; },
    now: () => t,
    say: (text) => { (log.said ||= []).push(text); },
  };
  return Object.assign(io, { log, skip: (s) => { t += s; }, set: (s) => { state = s; } });
}

test("2.1.30's evening, from start to end: seven requests without a Mac, the eighth gets one, and it stops when it's ready", async () => {
  const io = fakeGitHub({ macAt: 8 });
  assert.equal(await follow({ io, commit: COMMIT, sign: true }), "ready");
  assert.equal(io.log.filter((x) => x === "cancel").length, 7);
  assert.equal(io.log.filter((x) => x === "again").length, 7);
  assert.ok(!io.log.includes("approve publish"), "--sign never publishes");
  assert.ok(!io.log.said.some((l) => l.includes("said no")), "the old try, still shown for a moment, isn't started twice");
  assert.ok(io.now() < 8 * 90, `about a minute for each request, not 15: ${io.now()} s`);
  // The yes.
  assert.equal(await follow({ io, commit: COMMIT, publish: true }), "done");
  assert.deepEqual(io.log.slice(-1), ["approve publish"]);
});

test("an approval that comes late never lands on publishing", async () => {
  // Somebody else approves the signing of updates while this computer sleeps, between the last look and the approval.
  let reads = 0;
  const io = fakeGitHub({ on: { read: (gh) => { if (++reads === 2) gh.skip(3600); } } });
  io.set("updates");
  const approve = io.approve;
  io.approve = (fresh) => { assert.ok(io.now() < 3600 || reads > 2, "not on a look from before the sleep"); return approve(fresh); };
  assert.equal(await follow({ io, commit: COMMIT, sign: true, hours: 5 }), "ready");
  assert.ok(!io.log.includes("approve publish"));
  // The sleep comes as the approval is being sent.
  let sent = 0;
  const late = fakeGitHub({ on: { approve: (gh) => { if (++sent === 1) { gh.skip(3600); gh.set("publish"); } } } });
  late.set("updates");
  assert.equal(await follow({ io: late, commit: COMMIT, sign: true, hours: 5 }), "ready");
  assert.deepEqual([...late.log], []);
  // And when the second look shows publishing, there's no approval at all.
  let n = 0;
  const other = fakeGitHub({ on: { read: () => { if (++n === 2) other.set("publish"); } } });
  other.set("updates");
  assert.equal(await follow({ io: other, commit: COMMIT, sign: true }), "ready");
  assert.deepEqual([...other.log], []);
});

test("GitHub saying no is said, tried again a few times, and then ends it", async () => {
  const refused = () => { throw Object.assign(new Error("Command failed"), { stderr: "This workflow run cannot be retried\n" }); };
  const io = fakeGitHub({ macAt: 9, on: { rerun: refused } });
  await assert.rejects(follow({ io, commit: COMMIT, sign: true }), /GitHub said no 8 times in a row: This workflow run cannot be retried/);
  assert.ok(io.log.said.some((l) => l.includes("cannot be retried")));
  assert.ok(io.now() < 300, "not for hours");
  let bad = 3;
  const short = fakeGitHub({ on: { read: () => { if (bad-- > 0) throw new Error("connection reset"); } } });
  assert.equal(await follow({ io: short, commit: COMMIT, sign: true }), "ready", "a short outage is waited out");
});

test("without a flag nothing is approved, and it says what waits", async () => {
  const io = fakeGitHub();
  await assert.rejects(follow({ io, commit: COMMIT, hours: 0.1 }), /hours are over/);
  assert.deepEqual([...io.log], []);
  assert.ok(io.log.said.some((l) => l.includes("--sign")));
});
