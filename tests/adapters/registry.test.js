import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptersFor, usableAdapters, attachBest, ORDER } from "../../src/adapters/index.js";

// A native-only Linux target the current user owns: web can't (not chromium),
// native could (frida present) but won't attach without a real process, ui is
// the universal fallback.
const linuxNative = { id: "ticketd", name: "ticketd", pid: 1, exe: "/tmp/x", platform: "linux", kind: "native", owner: { isCurrentUser: true } };

test("adaptersFor: returns a verdict per adapter, in preference order", async () => {
  const v = await adaptersFor(linuxNative);
  assert.deepEqual(v.map(a => a.name), ORDER);
  assert.equal(v.find(a => a.name === "web").ok, false, "not a chromium app");
  assert.equal(v.find(a => a.name === "ui").ok, true, "ui is the universal fallback");
});

test("adaptersFor: a process the user doesn't own is refused across the board", async () => {
  const v = await adaptersFor({ pid: 2, owner: { isCurrentUser: false, uid: 9 } });
  assert.ok(v.every(a => !a.ok));
});

test("attachBest: falls through to ui when it's the only one that attaches", async () => {
  // ui.attach needs only an owned pid; it will attach and emit overlays.
  const { name, session } = await attachBest(linuxNative, { ui: { run: () => null } });
  assert.equal(name, "ui");
  await session.detach();
});

test("usableAdapters filters to ok ones", async () => {
  const u = await usableAdapters(linuxNative);
  assert.ok(u.every(a => a.ok));
  assert.ok(u.some(a => a.name === "ui"));
});
