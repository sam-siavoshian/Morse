import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { adapters, adaptersFor, ORDER } from "../../src/adapters/index.js";

test("adaptersFor: one verdict per adapter, in preference order, for a real process of ours", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { stdio: "ignore" });
  try {
    const t = { id: "x", name: "x", pid: child.pid, exe: process.execPath, platform: process.platform, kind: "native", owner: { isCurrentUser: true } };
    const v = await adaptersFor(t);
    assert.deepEqual(v.map(a => a.name), ORDER);
    assert.equal(v[0].ok, false, "not a Chromium app");
    assert.match(v[0].reason, /Chromium/);
    assert.equal(v[2].ok, true, "ui is the fallback for any process you own");
    for (const name of ORDER) assert.equal(adapters[name].name, name);
  } finally { child.kill(); }
});

test("adaptersFor: another user's process is refused by every adapter, whatever the target claims", { skip: process.platform === "win32" }, async () => {
  // As root, start one as "nobody"; otherwise pid 1 is root's, not ours.
  const asRoot = process.getuid() === 0;
  const other = asRoot ? spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { stdio: "ignore", uid: 65534, gid: 65534 }) : null;
  try {
    const pid = other ? other.pid : 1;
    await new Promise(r => setTimeout(r, 100));
    const v = await adaptersFor({ pid, kind: "electron", platform: process.platform, owner: { isCurrentUser: true } });
    assert.ok(v.every(a => !a.ok), JSON.stringify(v));
    assert.match(v[2].reason, /belongs to uid/);
  } finally { other?.kill(); }
});

test("adaptersFor: a process that isn't running is refused by every adapter", async () => {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise(r => child.once("exit", r));
  const v = await adaptersFor({ pid: child.pid, kind: "electron", owner: { isCurrentUser: true } });
  if (process.platform === "win32") return; // no live owner check there
  assert.ok(v.every(a => !a.ok), JSON.stringify(v));
});
