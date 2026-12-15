import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { authorizeTarget, liveOwnerUid, screenPart, probeRestrictions, assess, OUT_OF_SCOPE } from "../../src/adapters/boundaries.js";

const noLive = { liveOwner: () => null };

test("authorizeTarget: the TargetContext's owner when the OS can't say", () => {
  assert.equal(authorizeTarget({ pid: 100, owner: { isCurrentUser: true } }, noLive).ok, true);
  assert.equal(authorizeTarget({ pid: 100, owner: { isCurrentUser: false, uid: 501 } }, noLive).ok, false);
  assert.equal(authorizeTarget({ pid: 100 }, noLive).ok, false, "unknown owner isn't guessed permissive");
  assert.equal(authorizeTarget({ pid: 100, owner: { uid: 1000 } }, { ...noLive, platform: "linux", uid: 1000 }).ok, true);
  assert.equal(authorizeTarget({ pid: 100, owner: { uid: 1000 } }, { ...noLive, platform: "linux", uid: 1001 }).ok, false);
  assert.equal(authorizeTarget({ pid: 0 }, noLive).ok, false, "invalid pid");
  assert.equal(authorizeTarget({ pid: process.pid, owner: { isCurrentUser: true } }, noLive).ok, false, "never Morse itself");
});

test("authorizeTarget: the live owner wins over what the target claims", () => {
  const claimsMine = { pid: 100, owner: { isCurrentUser: true } };
  assert.equal(authorizeTarget(claimsMine, { uid: 1000, liveOwner: () => 0 }).ok, false, "a root process claimed as mine is refused");
  assert.match(authorizeTarget(claimsMine, { uid: 1000, liveOwner: () => "gone" }).reason, /not running/);
  assert.equal(authorizeTarget({ pid: 100 }, { uid: 1000, liveOwner: () => 1000 }).ok, true, "the OS confirming ownership is enough");
  assert.match(authorizeTarget(claimsMine, { uid: 0, liveOwner: () => 1000 }).reason, /running as root/, "root into another user's process is refused");
});

test("liveOwnerUid: reads /proc on Linux, ps on macOS", () => {
  assert.equal(liveOwnerUid(5, { platform: "linux", read: () => "Name:\tx\nUid:\t1000\t1000\t1000\t1000\n" }), 1000);
  assert.equal(liveOwnerUid(5, { platform: "linux", read: () => null }), "gone");
  assert.equal(liveOwnerUid(5, { platform: "darwin", run: () => "  501\n" }), 501);
  assert.equal(liveOwnerUid(5, { platform: "darwin", run: () => null }), "gone");
  assert.equal(liveOwnerUid(5, { platform: "win32" }), null);
});

test("authorizeTarget: a real child process of ours passes; after it exits it doesn't", { skip: process.platform === "win32" }, async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { stdio: "ignore" });
  try {
    assert.equal(authorizeTarget({ pid: child.pid }).ok, true);
    assert.equal(authorizeTarget({ pid: child.pid, owner: { isCurrentUser: false } }).ok, true, "the OS's answer beats a wrong claim");
  } finally { child.kill(); }
  await new Promise(r => child.once("exit", r));
  assert.equal(authorizeTarget({ pid: child.pid, owner: { isCurrentUser: true } }).ok, false);
});

test("screenPart: refuses out-of-scope purposes; leaves code bodies and ordinary words alone", () => {
  for (const c of OUT_OF_SCOPE) assert.equal(screenPart({ intent: c.id }).ok, false, `${c.id} refused`);
  for (const text of ["bypass the license check", "defeat the anti-cheat", "csrutil disable then strip the signature", "unlock premium features", "remove the DRM", "re-sign the app"]) {
    assert.equal(screenPart({ request: text }).ok, false, text);
  }
  for (const text of ["hide the sidebar", "show my license plate numbers", "a resign button for the chess app", "redesign the toolbar", "add dark mode"]) {
    assert.equal(screenPart({ title: text }).ok, true, text);
  }
  assert.equal(screenPart({ title: "add dark mode", js: "// licensecheck bypass variable name" }).ok, true, "code bodies aren't scanned");
});

test("probeRestrictions: linux ptrace scope against Morse's own capabilities", () => {
  const read = files => p => files[p] ?? null;
  const noCap = "CapEff:\t0000000000000000\n", cap = "CapEff:\t00000000a80c25fb\n"; // bit 19 set in the second
  const s2 = probeRestrictions({ pid: 5 }, { platform: "linux", read: read({ "/proc/sys/kernel/yama/ptrace_scope": "2\n", "/proc/self/status": noCap }) });
  assert.ok(s2.find(x => x.id === "ptrace_scope").blocking, "scope 2 without CAP_SYS_PTRACE blocks");
  const s2cap = probeRestrictions({ pid: 5 }, { platform: "linux", read: read({ "/proc/sys/kernel/yama/ptrace_scope": "2\n", "/proc/self/status": cap }) });
  assert.equal(s2cap.find(x => x.id === "ptrace_scope").blocking, false, "scope 2 with CAP_SYS_PTRACE does not");
  const s1 = probeRestrictions({ pid: 5 }, { platform: "linux", read: read({ "/proc/sys/kernel/yama/ptrace_scope": "1\n", "/proc/self/status": noCap }) });
  assert.equal(s1.find(x => x.id === "ptrace_scope").blocking, false);
  const s0 = probeRestrictions({ pid: 5 }, { platform: "linux", read: read({ "/proc/sys/kernel/yama/ptrace_scope": "0\n", "/proc/self/status": noCap }) });
  assert.deepEqual(s0, []);
  // The target's own capabilities are irrelevant: only /proc/self is read.
  const seen = [];
  probeRestrictions({ pid: 5 }, { platform: "linux", read: p => { seen.push(p); return null; } });
  assert.ok(!seen.includes("/proc/5/status"));
});

test("probeRestrictions: macOS hardened runtime, from signing info or codesign", () => {
  const exe = "/Applications/Foo.app/Contents/MacOS/Foo";
  assert.ok(probeRestrictions({ platform: "darwin", exe, signing: { hardened: true, entitlements: {} } }, { platform: "darwin", run: () => null }).find(x => x.id === "hardened-runtime" && x.blocking));
  assert.deepEqual(probeRestrictions({ platform: "darwin", exe, signing: { hardened: true, entitlements: { "com.apple.security.get-task-allow": true } } }, { platform: "darwin" }), []);
  const cs = "Executable=/x\nCodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\n";
  assert.ok(probeRestrictions({ platform: "darwin", exe }, { platform: "darwin", run: () => cs }).find(x => x.id === "hardened-runtime"));
  const csDebug = cs + "<key>com.apple.security.get-task-allow</key>\n\t<true/>\n";
  assert.deepEqual(probeRestrictions({ platform: "darwin", exe }, { platform: "darwin", run: () => csDebug }), []);
  assert.ok(probeRestrictions({ platform: "darwin", exe: "/System/Applications/Notes.app/Contents/MacOS/Notes" }, { platform: "darwin" }).find(x => x.id === "sip" && x.blocking));
  assert.deepEqual(probeRestrictions({ platform: "darwin", exe: "/usr/local/bin/tool", signing: { hardened: false } }, { platform: "darwin" }), [], "/usr/local is not SIP-protected");
});

test("assess: combines gate + screen + restrictions", () => {
  const t = { pid: 10, owner: { isCurrentUser: true }, platform: "linux" };
  const ok = assess(t, { ...noLive, platform: "linux", read: () => "0\n" });
  assert.equal(ok.attachable, true, ok.text);
  assert.equal(assess(t, { ...noLive, platform: "linux", read: () => "0\n", part: { intent: "drm" } }).attachable, false);
  assert.equal(assess({ pid: 10, owner: { isCurrentUser: false } }, noLive).attachable, false);
});

test("probeRestrictions reads codesign's report from stderr (hardened + get-task-allow is not blocked)", { skip: process.platform === "win32" && "needs a POSIX shell" }, () => {
  const bin = new URL("./helpers/bin/", import.meta.url).pathname;
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try {
    const target = { platform: "darwin", exe: "/Applications/Debuggable.app/Contents/MacOS/Debuggable" };
    const r = probeRestrictions(target);
    assert.deepEqual(r.filter((x) => x.blocking).map((x) => x.id), [], JSON.stringify(r));
    assert.ok(!r.some((x) => x.id === "signing-unknown"), "the report was read");
  } finally { process.env.PATH = old; }
});

test("probeRestrictions sees the hardened runtime in codesign's stderr (no get-task-allow: blocked)", { skip: process.platform === "win32" && "needs a POSIX shell" }, () => {
  const bin = new URL("./helpers/bin/", import.meta.url).pathname;
  const old = { PATH: process.env.PATH, G: process.env.FAKE_GET_TASK_ALLOW };
  process.env.PATH = `${bin}:${old.PATH}`;
  process.env.FAKE_GET_TASK_ALLOW = "0";
  try {
    const r = probeRestrictions({ platform: "darwin", exe: "/Applications/Shipped.app/Contents/MacOS/Shipped" });
    assert.deepEqual(r.filter((x) => x.blocking).map((x) => x.id), ["hardened-runtime"], JSON.stringify(r));
  } finally {
    process.env.PATH = old.PATH;
    if (old.G === undefined) delete process.env.FAKE_GET_TASK_ALLOW; else process.env.FAKE_GET_TASK_ALLOW = old.G;
  }
});

test("authorizeTarget: every process of the app must be the person's, not only the main one", async () => {
  const { authorizeTarget } = await import("../../src/adapters/boundaries.js");
  const owners = { 100: 501, 101: 501, 102: 0, 103: "gone" };
  const liveOwner = (pid) => owners[pid] ?? null;
  const base = { pid: 100, owner: { uid: 501, isCurrentUser: true } };
  assert.equal(authorizeTarget({ ...base, pids: [100, 101, 103] }, { platform: "linux", uid: 501, liveOwner }).ok, true);
  const r = authorizeTarget({ ...base, pids: [100, 101, 102] }, { platform: "linux", uid: 501, liveOwner });
  assert.equal(r.ok, false);
  assert.match(r.reason, /process 102 .*uid 0/);
  assert.equal(authorizeTarget({ ...base, pids: [100, process.pid] }, { platform: "linux", uid: 501, liveOwner: () => 501 }).ok, false, "never Morse itself");
});

// On macOS each owner check started a ps, once per process of the app, and a
// browser or an Electron app has dozens (helpers, renderers): 20 processes
// were ~90 ms of blocked event loop on every probe and attach. Now one ps.
test("authorizeTarget on macOS: one ps for all of an app's processes", () => {
  const pids = Array.from({ length: 20 }, (_, i) => 500 + i);
  let runs = 0;
  const listOwners = (asked) => { runs++; return asked.map((p) => `  ${p}   501`).join("\n"); };
  const ok = authorizeTarget({ pid: 500, pids }, { platform: "darwin", uid: 501, listOwners });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(runs, 1, "one ps for 20 processes");

  // Same answers as asking one by one: another user's helper is refused, a pid ps doesn't list is gone.
  const other = authorizeTarget({ pid: 500, pids }, { platform: "darwin", uid: 501, listOwners: (a) => a.map((p) => `${p} ${p === 507 ? 0 : 501}`).join("\n") });
  assert.equal(other.ok, false);
  assert.match(other.reason, /process 507 .* uid 0/);
  const gone = authorizeTarget({ pid: 500, pids }, { platform: "darwin", uid: 501, listOwners: (a) => a.filter((p) => p !== 500).map((p) => `${p} 501`).join("\n") });
  assert.match(gone.reason, /not running/);
  assert.match(authorizeTarget({ pid: 500, pids }, { platform: "darwin", uid: 501, listOwners: () => null }).reason, /not running/, "ps failing refuses, as before");
});
