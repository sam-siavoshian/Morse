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
