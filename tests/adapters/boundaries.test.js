import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeTarget, screenPart, probeRestrictions, assess, OUT_OF_SCOPE } from "../../src/adapters/boundaries.js";

test("authorizeTarget: current-user processes only", () => {
  assert.equal(authorizeTarget({ pid: 100, owner: { isCurrentUser: true } }).ok, true);
  assert.equal(authorizeTarget({ pid: 100, owner: { isCurrentUser: false, uid: 501 } }).ok, false);
  assert.equal(authorizeTarget({ pid: 0 }).ok, false, "invalid pid");
  assert.equal(authorizeTarget({ pid: process.pid, owner: { isCurrentUser: true } }).ok, false, "never Morse itself");
  assert.equal(authorizeTarget({ pid: 100 }).ok, false, "unknown owner isn't guessed permissive");
});

test("authorizeTarget: uid fallback when isCurrentUser unset", () => {
  assert.equal(authorizeTarget({ pid: 100, owner: { uid: 1000 } }, { platform: "linux", uid: 1000 }).ok, true);
  assert.equal(authorizeTarget({ pid: 100, owner: { uid: 1000 } }, { platform: "linux", uid: 1001 }).ok, false);
  assert.equal(authorizeTarget({ pid: 100, owner: { uid: 1000 } }, { platform: "linux", uid: 0 }).ok, false, "root into another user's process is refused");
});

test("screenPart: refuses out-of-scope intents", () => {
  for (const c of OUT_OF_SCOPE) assert.equal(screenPart({ intent: c.id }).ok, false, `${c.id} refused`);
  assert.equal(screenPart({ title: "bypass the license check" }).ok, false);
  assert.equal(screenPart({ request: "defeat the anti-cheat" }).ok, false);
  assert.equal(screenPart({ request: "csrutil disable then strip signature" }).ok, false);
  assert.equal(screenPart({ title: "hide the sidebar", js: "document.querySelector('.ad').remove()" }).ok, true, "normal customization passes");
  // code bodies aren't scanned for stray words — only declared intent fields
  assert.equal(screenPart({ title: "add dark mode", js: "// licensecheck variable name" }).ok, true);
});

test("probeRestrictions: linux ptrace scope", () => {
  const reads = { "/proc/sys/kernel/yama/ptrace_scope": "2\n" };
  const r = probeRestrictions({ pid: 5, platform: "linux" }, { platform: "linux", read: p => reads[p] ?? null });
  const ptrace = r.find(x => x.id === "ptrace_scope");
  assert.ok(ptrace && ptrace.blocking, "scope 2 blocks");
});

test("probeRestrictions: macOS hardened runtime from signing info", () => {
  const r = probeRestrictions(
    { platform: "darwin", exe: "/Applications/Foo.app/Contents/MacOS/Foo", signing: { hardened: true, entitlements: {} } },
    { platform: "darwin", run: () => null });
  assert.ok(r.find(x => x.id === "hardened-runtime" && x.blocking));
});

test("probeRestrictions: macOS SIP system path is out of scope", () => {
  const r = probeRestrictions({ platform: "darwin", exe: "/System/Applications/Safari.app/Contents/MacOS/Safari" }, { platform: "darwin" });
  assert.ok(r.find(x => x.id === "sip" && x.blocking));
});

test("assess: combines gate + screen + restrictions", () => {
  const ok = assess({ pid: 10, owner: { isCurrentUser: true }, platform: "linux" }, { platform: "linux", read: () => "0\n" });
  assert.equal(ok.attachable, true);
  const refused = assess({ pid: 10, owner: { isCurrentUser: true } }, { part: { intent: "drm" } });
  assert.equal(refused.attachable, false);
});
