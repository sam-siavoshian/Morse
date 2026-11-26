// Discovery and process grouping against a simulated process table, plus the
// TargetContext assembly from fromPid/list/find.
import { test } from "node:test";
import assert from "node:assert/strict";

import { fromPid, list, find } from "../../src/targets/index.js";
import { groupPids, stableId } from "../../src/targets/discover.js";
import { makeHost, linuxElfApp, macElectronBundle } from "./helpers.js";

test("groupPids groups renderers under the main process", () => {
  const procs = [
    { pid: 100, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" },
    { pid: 101, ppid: 100, exe: "/opt/widget/widget", cmd: "/opt/widget/widget --type=renderer" },
    { pid: 102, ppid: 100, exe: "/opt/widget/widget", cmd: "/opt/widget/widget --type=gpu-process" },
    { pid: 200, ppid: 1, exe: "/usr/bin/other", cmd: "/usr/bin/other" },
  ];
  const host = makeHost({ platform: "linux", files: linuxElfApp(), procs });
  const pids = groupPids(host, { pid: 100, exe: "/opt/widget/widget", bundle: null, procs });
  assert.deepEqual(pids, [100, 101, 102]);
  assert.equal(pids[0], 100, "main process first");
});

test("fromPid assembles a full TargetContext", () => {
  const procs = [{ pid: 55, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" }];
  const host = makeHost({ platform: "linux", files: linuxElfApp(), procs });
  const ctx = fromPid(55, { host });
  assert.equal(ctx.pid, 55);
  assert.equal(ctx.kind, "native");
  assert.equal(ctx.format, "elf");
  assert.equal(ctx.platform, "linux");
  assert.ok(ctx.id);
  assert.ok(ctx.capabilities.ui.ok);
  assert.equal(ctx.owner.isCurrentUser, true);
});

test("fromPid rejects a bad pid", () => {
  const host = makeHost({ platform: "linux" });
  assert.ok(fromPid(0, { host }).error);
  assert.ok(fromPid(99999, { host }).error);
});

test("list enumerates distinct running apps, skipping helpers", () => {
  const procs = [
    { pid: 10, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" },
    { pid: 11, ppid: 10, exe: "/opt/widget/widget", cmd: "/opt/widget/widget --type=renderer" },
  ];
  const host = makeHost({ platform: "linux", files: linuxElfApp(), procs });
  const apps = list({ host });
  assert.equal(apps.length, 1);
  assert.equal(apps[0].name, "widget");
  assert.deepEqual(apps[0].pids, [10, 11]);
});

test("find by name matches a running app; ambiguity reported", () => {
  const procs = [{ pid: 10, ppid: 1, exe: "/opt/widget/widget", cmd: "/opt/widget/widget" }];
  const host = makeHost({ platform: "linux", files: linuxElfApp(), procs });
  const hit = find("widget", { host });
  assert.equal(hit.name, "widget");
  assert.ok(find("nonesuch", { host }).error);
});

test("find by path classifies a macOS bundle even when not running", () => {
  const host = makeHost({ platform: "darwin", files: macElectronBundle(), procs: [] });
  const c = find("/Applications/Tunes.app", { host });
  assert.equal(c.kind, "electron");
  assert.equal(c.pid, null);
});

test("stableId prefers bundle id, else hashes the path", () => {
  assert.equal(stableId({ bundleId: "com.x.y" }), "com.x.y");
  assert.match(stableId({ exe: "/opt/a/b" }), /^exe:[0-9a-f]{16}$/);
});
