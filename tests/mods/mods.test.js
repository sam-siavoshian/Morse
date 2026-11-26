import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  createMod, validateMod, validatePart, createStore, modMatches, matchFor,
  applyMod, revertTransaction, fakeBackend, migrateMod, isV1, migrateAll,
  exportMod, importMod, exportFilename, recordCrash, isSafeToApply, clearSafeStart,
  ModManager, CRASH_LIMIT,
} from "../../src/mods/index.js";

function webMod(over = {}) {
  return createMod({ title: "Hide ads", request: "hide the ads", match: { id: "app-1", name: "Demo" }, parts: [{ kind: "web", css: ".ad{display:none}" }], ...over });
}

test("createMod + validateMod: a valid web mod", () => {
  const m = webMod();
  assert.equal(m.morse, 2);
  assert.equal(validateMod(m).ok, true);
});

test("validateMod: rejects empty parts and bad parts", () => {
  assert.equal(validateMod(createMod({ parts: [] })).ok, false);
  const bad = createMod({ parts: [{ kind: "native", target: { kind: "export" }, action: { kind: "observe", onEnter: "x" } }] });
  const v = validateMod(bad);
  assert.equal(v.ok, false);
  assert.ok(v.partErrors.length === 1);
});

test("validatePart: each kind", () => {
  assert.equal(validatePart({ kind: "web", css: "x" }).ok, true);
  assert.equal(validatePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } }).ok, true);
  assert.equal(validatePart({ kind: "ui", overlay: { elements: [{ type: "button" }] } }).ok, true);
  assert.equal(validatePart({ kind: "backend", feature: "transcribe" }).ok, true);
  assert.equal(validatePart({ kind: "backend" }).ok, false);
});

test("match: id is authoritative; empty match matches nothing", () => {
  const m = webMod();
  assert.equal(modMatches(m, { id: "app-1", name: "Demo", kind: "electron" }), true);
  assert.equal(modMatches(m, { id: "other" }), false);
  assert.equal(modMatches(createMod({ match: {}, parts: [{ kind: "web", css: "x" }] }), { id: "app-1" }), false);
  assert.deepEqual(matchFor({ id: "a", name: "A", kind: "electron", version: "1.2" }, { pinVersion: true }), { id: "a", name: "A", kind: "electron", versions: ["1.2"] });
});

test("store: atomic save/list/get/remove + corrupt-file tolerant", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-mods-"));
  const store = createStore({ dir });
  const m = webMod();
  await store.save(m);
  assert.equal((await store.get(m.id)).id, m.id);
  // plant a corrupt file; it must not break list()
  await fs.writeFile(path.join(dir, "corrupt.json"), "{ not json");
  const { mods, skipped } = await store.list();
  assert.equal(mods.length, 1);
  assert.equal(skipped.length, 1);
  await store.remove(m.id);
  assert.equal(await store.get(m.id), null);
  await fs.rm(dir, { recursive: true, force: true });
});

test("applyMod: transactional across parts, rolls back on failure", async () => {
  // fake sessions record apply/revert; the native one fails on apply.
  const calls = { web: [], native: [] };
  const sessions = {
    web: { async apply(p) { calls.web.push(["apply", p]); return { handle: { id: "w1" } }; }, async revert(h) { calls.web.push(["revert", h]); return true; } },
    native: { async apply() { throw new Error("hook failed"); }, async revert() { return true; } },
  };
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "web", css: ".x{}" },
    { kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } },
  ] });
  const tx = await applyMod(mod, sessions);
  assert.equal(tx.ok, false);
  assert.match(tx.error, /part 1 \(native\) failed/);
  // the web part that succeeded must have been reverted
  assert.ok(calls.web.some(c => c[0] === "revert"), "rolled back the web part");
});

test("applyMod + revert: happy path across web + backend parts", async () => {
  const sessions = { web: { async apply() { return { handle: { id: "w" } }; }, async revert() { return true; } } };
  const backend = fakeBackend({ url: "http://127.0.0.1:1", token: "t" });
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "backend", feature: "transcribe" },
    { kind: "web", js: "morse.backend('transcribe').get('/x')" },
  ] });
  const tx = await applyMod(mod, sessions, { backend });
  assert.equal(tx.ok, true);
  assert.equal(tx.backend[0].feature, "transcribe");
  assert.ok(backend.deployed.has("transcribe"));
  const r = await revertTransaction(tx, sessions);
  assert.equal(r.ok, true);
});

test("applyMod: refuses an out-of-scope mod", async () => {
  const mod = createMod({ title: "bypass the license check", match: { id: "a" }, parts: [{ kind: "web", js: "x" }] });
  const tx = await applyMod(mod, { web: { async apply() { return { handle: {} }; }, async revert() {} } });
  assert.equal(tx.ok, false);
  assert.match(tx.error, /out of scope/);
});

test("migrate: v1 web + native mods to v2", () => {
  const v1web = { morse: 1, id: "a", title: "Dark", prompt: "make it dark", match: { hosts: ["app.slack.com"], app: "Slack" }, css: "body{}", js: "", enabled: true };
  assert.equal(isV1(v1web), true);
  const m = migrateMod(v1web);
  assert.equal(m.morse, 2);
  assert.equal(m.parts[0].kind, "web");
  assert.equal(m.parts[0].css, "body{}");
  assert.equal(m.match.name, "Slack");
  assert.deepEqual(m.match._legacy.hosts, ["app.slack.com"]);

  const v1nat = { morseNative: 1, id: "b", title: "Discount", match: { exe: "/opt/App/app", format: "elf", arch: "x64" }, target: { kind: "signature", module: "app", pattern: "48 8b" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "return 0;" }, active: true };
  const n = migrateMod(v1nat);
  assert.equal(n.parts[0].kind, "native");
  assert.equal(n.match._legacy.exe, "/opt/App/app");
  assert.equal(validateMod(n).ok, true);
});

test("export/import round-trip, strips state, re-ids", () => {
  let m = webMod();
  m = recordCrash(m); // add local state
  const json = exportMod(m);
  assert.ok(!json.includes("_state"), "state stripped on export");
  const back = importMod(json);
  assert.equal(back.ok, true);
  assert.notEqual(back.mod.id, m.id, "re-ids by default");
  assert.equal(validateMod(back.mod).ok, true);
  assert.match(exportFilename(m), /\.morse\.json$/);
});

test("import: migrates a v1 mod file", () => {
  const r = importMod({ morse: 1, id: "x", title: "T", prompt: "p", match: { hosts: ["a.com"], app: "A" }, css: "x", js: "" });
  assert.equal(r.ok, true);
  assert.equal(r.mod.morse, 2);
});

test("safe start: two crashes disable; turning on clears", () => {
  let m = webMod();
  assert.equal(isSafeToApply(m), true);
  for (let i = 0; i < CRASH_LIMIT; i++) m = recordCrash(m);
  assert.equal(isSafeToApply(m), false, "disabled by safe start after limit");
  m = clearSafeStart(m);
  assert.equal(isSafeToApply(m), true);
});

test("ModManager: save/toggle/applyForTarget with safe start", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-mm-"));
  const store = createStore({ dir });
  const mgr = new ModManager({ store, backend: fakeBackend() });
  const sessions = { web: { async apply() { return { handle: { id: "w" } }; }, async revert() { return true; } } };

  const m = webMod();
  await mgr.save(m);
  const target = { id: "app-1", name: "Demo", kind: "electron" };
  const res = await mgr.applyForTarget(target, sessions);
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);

  // mark it crashed twice ⇒ safe start holds it back next time
  await mgr.noteCrash(m.id);
  await mgr.noteCrash(m.id);
  const res2 = await mgr.applyForTarget(target, sessions);
  assert.equal(res2.length, 0, "safe start disables the crashing mod");

  // toggling on clears safe start
  await mgr.toggle(m.id, true);
  const res3 = await mgr.applyForTarget(target, sessions);
  assert.equal(res3.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
