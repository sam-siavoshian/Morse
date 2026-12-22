// Real REA, end to end, when rea-agents is installed (it is an optional
// dependency). Every REA call the dossier makes is checked against the input
// schema the live server advertises, so a renamed tool or argument fails here
// instead of turning silently into a `limits` line.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { reaCommand, localReaScript } from "../../src/rea/provision.js";
import { ReaClient } from "../../src/rea/client.js";
import { buildDossier } from "../../src/rea/dossier.js";
import { createHost, classify } from "../../src/targets/index.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const skip = !localReaScript() && "rea-agents (a devDependency: bun install) is not installed";

let client, schema;
const calls = [];
before(async () => {
  if (skip) return;
  const cmd = reaCommand(["mcp"]);
  const real = new ReaClient({ command: cmd.command, args: cmd.args });
  await real.start();
  schema = new Map((await real.listTools()).map(t => [t.name, t.inputSchema]));
  client = {
    get serverInfo() { return real.serverInfo; },
    call: (name, args, opts) => { calls.push({ name, args }); return real.call(name, args, opts); },
    stop: () => real.stop(),
  };
});
after(() => client?.stop());

function assertCallsMatchSchema() {
  for (const { name, args } of calls) {
    const s = schema.get(name);
    assert.ok(s, `REA has no tool ${name}`);
    const known = Object.keys(s.properties || {});
    for (const k of Object.keys(args)) assert.ok(known.includes(k), `${name} has no argument ${k}`);
    for (const k of s.required || []) assert.ok(k in args, `${name} needs ${k}`);
  }
}

test("real REA: the demo Electron app's IPC, bridge and entry", { skip }, async () => {
  const appDir = path.join(repo, "demo", "electron-app");
  assert.ok(existsSync(appDir), "demo/electron-app is part of the repo");
  calls.length = 0;
  const target = {
    id: "demo.tunes", name: "Tunes", kind: "electron", version: "1.4.2",
    exe: path.join(appDir, "main.js"), bundle: null, format: null, arch: null, platform: process.platform, runtimes: [],
  };
  const d = await buildDossier(target, { client, cache: false });
  assertCallsMatchSchema();
  assert.equal(d.js.inputPath, appDir);
  assert.equal(d.js.entry, "main.js");
  const channels = d.js.ipc.map(i => i.channel).sort();
  assert.deepEqual(channels, ["tunes:command", "tunes:info", "tunes:like", "tunes:mini", "tunes:queue"]);
  assert.ok(d.js.ipc.every(i => i.where.length > 0), "each channel says where it is");
  assert.equal(d.js.bridges[0].api, "tunes");
  assert.ok(d.js.bridges[0].members.includes("queue"));
  assert.ok(d.js.modules.includes("preload.js"));
  assert.ok(d.evidence.length >= 2);
  assert.match(d.summary, /tunes:queue/);
  assert.ok(JSON.stringify(d).length < 64 * 1024, "the quick pass stays small");
});

test("real REA: this Node binary (ELF/Mach-O/PE, larger than REA's default cap)", { skip }, async () => {
  calls.length = 0;
  const c = classify(process.execPath);
  const target = { ...c, id: "node", platform: process.platform };
  const d = await buildDossier(target, { client, cache: false, host: createHost() });
  assertCallsMatchSchema();
  assert.ok(d.native.hardening, `hardening read: ${JSON.stringify(d.limits)}`);
  if (c.format === "elf") {
    assert.ok(d.native.libraries.some(l => /^libc\.so/.test(l)), `libraries: ${d.native.libraries}`);
    assert.ok(d.native.exports.count > 1000, "node exports V8/libuv symbols");
  }
  assert.equal(d.native.rust, undefined, "node is not a Rust binary");
  // With no decompiler: the symbols Morse reads itself, or it says it has none.
  assert.ok(d.native.procedures || d.native.localSymbols?.count > 0 || d.limits.some(l => /no decompiler is bound/.test(l)));
});

test("real REA: Electron fuses from the Electron binary the desktop shell ships", { skip: skip || (!existsSync(path.join(repo, "app/node_modules/electron/dist")) && "app/ dependencies not installed") }, async () => {
  const dist = path.join(repo, "app/node_modules/electron/dist");
  const exe = ["electron", "electron.exe", "Electron.app"].map(f => path.join(dist, f)).find(existsSync);
  calls.length = 0;
  const c = classify(exe);
  const d = await buildDossier({ ...c, id: "electron", kind: "electron", platform: process.platform }, { client, cache: false });
  assertCallsMatchSchema();
  const fuses = d.components.find(x => x.type === "electron-fuses");
  assert.ok(fuses, JSON.stringify(d.limits));
  assert.ok(["enabled", "disabled", "removed"].includes(fuses.fuses.EnableNodeCliInspectArguments));
});
