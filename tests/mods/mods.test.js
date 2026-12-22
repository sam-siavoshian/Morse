import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  createMod, validateMod, validatePart, PROGRAM_ACTIONS, createStore, modMatches, modsForTarget, matchFor,
  applyMod, revertTransaction, fakeBackend, migrateMod, isV1,
  exportMod, importMod, exportFilename, recordCrash, recordClean, isSafeToApply, clearSafeStart, CRASH_LIMIT,
} from "../../src/mods/index.js";

function webMod(over = {}) {
  return createMod({ title: "Hide ads", request: "hide the ads", match: { id: "app-1", name: "Demo" }, parts: [{ kind: "web", css: ".ad{display:none}" }], ...over });
}

// An adapter-session double that records what it was asked to do.
function recorder(name, { failApply = false, failRevert = 0 } = {}) {
  const log = [];
  let n = 0, revertFailures = failRevert, pt = 0;
  return {
    log,
    grants: [],
    applied: [],
    programTokens: [],
    async apply(part) { if (failApply) throw new Error(`${name} hook failed`); this.applied.push(part); const handle = { adapter: name, id: `${name}${++n}` }; log.push(["apply", handle.id]); return { handle }; },
    async revert(h) { if (revertFailures-- > 0) return false; log.push(["revert", h.id]); return true; },
    grantBackend(feature, endpoint) { this.grants.push(feature); log.push(["grant", feature, endpoint.url]); return () => log.push(["release", feature]); },
    grantProgram(actions) { const token = `prog-token-${++pt}`; this.programTokens.push(token); log.push(["grantProgram", actions.join(","), token]); return { token, release: () => log.push(["releaseProgram", token]) }; },
  };
}

test("createMod + validateMod: a valid web mod; ids are safe file names", () => {
  const m = webMod();
  assert.equal(m.morse, 2);
  assert.match(m.id, /^mod_[0-9a-f]{12}$/);
  assert.equal(validateMod(m).ok, true);
  assert.equal(validateMod({ ...m, id: "../../etc/x" }).ok, false, "an id that isn't a safe file name is refused");
});

test("validateMod / validatePart: each kind, and the shapes adapters can't act on", () => {
  assert.equal(validateMod(createMod({ parts: [] })).ok, false);
  const v = validateMod(createMod({ parts: [{ kind: "native", target: { kind: "export" }, action: { kind: "observe", onEnter: "x" } }] }));
  assert.equal(v.ok, false);
  assert.equal(v.partErrors.length, 1);
  assert.equal(validatePart({ kind: "web", css: "x" }).ok, true);
  assert.equal(validatePart({ kind: "web" }).ok, false);
  assert.equal(validatePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } }).ok, true);
  assert.equal(validatePart({ kind: "ui", overlay: { elements: [{ type: "button" }] } }).ok, true);
  assert.equal(validatePart({ kind: "ui", automation: { kind: "press", path: [0, 1] } }).ok, true);
  assert.equal(validatePart({ kind: "ui", automation: { kind: "explode", path: [0] } }).ok, false, "unknown action");
  assert.equal(validatePart({ kind: "ui", automation: { kind: "press" } }).ok, false, "no element");
  assert.equal(validatePart({ kind: "backend", feature: "transcribe" }).ok, true);
  assert.equal(validatePart({ kind: "backend", feature: "../x" }).ok, false);
  assert.equal(validatePart({ kind: "backend" }).ok, false);
  assert.equal(validatePart({ kind: "bogus" }).ok, false);
});

test("match: id is authoritative; a name-only mod needs the target's name; pinned versions need a known version", () => {
  const m = webMod();
  assert.equal(modMatches(m, { id: "app-1", name: "Demo", kind: "electron" }), true);
  assert.equal(modMatches(m, { id: "other", name: "Demo" }), false);
  assert.equal(modMatches(createMod({ match: {}, parts: [{ kind: "web", css: "x" }] }), { id: "app-1" }), false, "empty match matches nothing");
  const byName = createMod({ match: { name: "Slack" }, parts: [{ kind: "web", css: "x" }] });
  assert.equal(modMatches(byName, { id: "x", name: "slack" }), true);
  assert.equal(modMatches(byName, { id: "x" }), false, "a target with no name doesn't match every name-only mod");
  const pinned = createMod({ match: { id: "a", versions: ["1.2"] }, parts: [{ kind: "web", css: "x" }] });
  assert.equal(modMatches(pinned, { id: "a", version: "1.2" }), true);
  assert.equal(modMatches(pinned, { id: "a", version: "1.3" }), false);
  assert.equal(modMatches(pinned, { id: "a" }), false, "unknown version doesn't match a pinned mod");
  assert.deepEqual(modsForTarget([m, byName], { id: "app-1", name: "Demo" }).map(x => x.id), [m.id]);
  assert.deepEqual(matchFor({ id: "a", name: "A", kind: "electron", version: "1.2" }, { pinVersion: true }), { id: "a", name: "A", kind: "electron", versions: ["1.2"] });
});

test("store: atomic save/list/get/remove, corrupt-file tolerant, ids with dots", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-mods-"));
  try {
    const store = createStore({ dir });
    const m = webMod();
    const dotted = webMod({ id: "my.tmp.mod" });
    await store.save(m);
    await store.save(dotted);
    assert.equal((await store.get(m.id)).id, m.id);
    await fs.writeFile(path.join(dir, "corrupt.json"), "{ not json");
    await fs.writeFile(path.join(dir, "x.json.123-1.tmp"), "{}");
    const { mods, skipped } = await store.list();
    assert.deepEqual(mods.map(x => x.id).sort(), [m.id, "my.tmp.mod"].sort(), "a '.tmp' inside an id isn't mistaken for a temp file");
    assert.equal(skipped.length, 1);
    assert.deepEqual((await fs.readdir(dir)).filter(f => f.endsWith(".tmp") && !f.startsWith("x.json")), [], "no temp files left");
    await store.remove(m.id);
    assert.equal(await store.get(m.id), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("applyMod: all or nothing; a failing part rolls back what applied, in reverse", async () => {
  const web = recorder("web"), native = recorder("native", { failApply: true });
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "web", css: ".x{}" },
    { kind: "web", js: "1" },
    { kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } },
  ] });
  const tx = await applyMod(mod, { web, native });
  assert.equal(tx.ok, false);
  assert.match(tx.error, /part 2 \(native\) failed: native hook failed/);
  assert.deepEqual(web.log, [["apply", "web1"], ["apply", "web2"], ["revert", "web2"], ["revert", "web1"]]);
  const missing = await applyMod(mod, { web });
  assert.match(missing.error, /no native adapter is attached/);
});

test("applyMod: backend parts go first, are granted to the web session, and revert takes the grant back", async () => {
  const web = recorder("web");
  const backend = fakeBackend({ url: "http://127.0.0.1:1", token: "t" });
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "web", js: "morse.backend('transcribe').get('/x')" },
    { kind: "backend", feature: "transcribe" },
  ] });
  const tx = await applyMod(mod, { web }, { backend });
  assert.equal(tx.ok, true, tx.error);
  assert.deepEqual(web.log.slice(0, 2), [["grant", "transcribe", "http://127.0.0.1:1"], ["apply", "web1"]], "the feature is reachable before the web code runs");
  assert.deepEqual(tx.backend, [{ index: 1, feature: "transcribe" }]);
  assert.deepEqual(tx.parts.map(p => p.index), [0]);
  const r = await revertTransaction(tx);
  assert.equal(r.ok, true);
  assert.deepEqual(web.log.slice(2), [["revert", "web1"], ["release", "transcribe"]]);
});

test("applyMod: a web part is told its mod and that mod's features, also when a route puts it on; other kinds aren't", async () => {
  const told = [], events = {};
  const session = (name) => ({ apply: async (part, opts) => { told.push([name, part.js ?? null, opts?.mod]); return { handle: { id: `${name}1` } }; }, revert: async () => true, grantBackend: () => () => {}, on: (ev, fn) => { events[ev] = fn; return () => {}; } });
  const web = session("web"), native = session("native");
  const mod = createMod({ title: "Notes", match: { id: "a" }, routes: [{ from: "native:hit", to: "web:apply", part: { kind: "web", js: "routed" } }], parts: [
    { kind: "web", js: "first" },
    { kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } },
    { kind: "backend", feature: "notes" },
  ] });
  const tx = await applyMod(mod, { web, native }, { backend: fakeBackend() });
  assert.equal(tx.ok, true, tx.error);
  events.hit({});
  const me = { id: mod.id, title: "Notes", features: ["notes"], code: "first\nrouted" };
  assert.deepEqual(told, [["web", "first", me], ["native", null, undefined], ["web", "routed", me]]);
});

test("validatePart: a web part may declare the program capability; bad declarations are refused", () => {
  assert.equal(validatePart({ kind: "web", js: "morse.program.tabs.list()", program: ["tabs.list", "tabs.open"] }).ok, true);
  assert.equal(validatePart({ kind: "web", js: "x", program: [] }).ok, false, "an empty program is refused");
  assert.equal(validatePart({ kind: "web", js: "x", program: ["tabs.list", "tabs.spy"] }).ok, false, "an unknown action is refused");
  assert.equal(validatePart({ kind: "web", css: ".x{}", program: ["tabs.list"] }).ok, false, "program needs js to use it");
  assert.deepEqual(PROGRAM_ACTIONS, ["tabs.list", "tabs.open", "tabs.close", "tabs.focus"]);
});

test("applyMod: a web part's program capability is granted to the web session and its token injected; revert revokes it", async () => {
  const web = recorder("web");
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "web", js: "morse.program.tabs.list()", program: ["tabs.list", "tabs.open"] },
  ] });
  const tx = await applyMod(mod, { web });
  assert.equal(tx.ok, true, tx.error);
  assert.deepEqual(tx.program, [{ index: 0, actions: ["tabs.list", "tabs.open"] }], "the transaction records the granted capability");
  assert.deepEqual(web.log.slice(0, 2), [["grantProgram", "tabs.list,tabs.open", "prog-token-1"], ["apply", "web1"]], "granted before the part is applied");
  assert.equal(web.applied[0].programToken, "prog-token-1", "the capability token is injected into that part only");
  const r = await revertTransaction(tx);
  assert.equal(r.ok, true);
  assert.deepEqual(web.log.slice(2), [["revert", "web1"], ["releaseProgram", "prog-token-1"]], "revert reverts the part, then revokes the program grant");
});

test("applyMod: a backend feature that isn't there fails the mod (and no backend at all is a clear error)", async () => {
  const web = recorder("web");
  const mod = createMod({ match: { id: "a" }, parts: [{ kind: "web", css: "x" }, { kind: "backend", feature: "nope" }] });
  const tx = await applyMod(mod, { web }, { backend: fakeBackend({ features: ["other"] }) });
  assert.equal(tx.ok, false);
  assert.match(tx.error, /nope.*isn't available/);
  assert.deepEqual(web.log, [], "nothing applied");
  assert.match((await applyMod(mod, { web })).error, /needs the Morse Backend/);
});

test("revertTransaction: retries only what failed; refuses a mod in place of a transaction", async () => {
  const web = recorder("web", { failRevert: 1 });
  const tx = await applyMod(createMod({ match: { id: "a" }, parts: [{ kind: "web", css: "a" }, { kind: "web", css: "b" }] }), { web });
  const first = await revertTransaction(tx);
  assert.equal(first.ok, false);
  assert.equal(first.failures.length, 1);
  const second = await revertTransaction(tx);
  assert.equal(second.ok, true);
  assert.deepEqual(web.log.filter(l => l[0] === "revert").map(l => l[1]), ["web1", "web2"], "each part reverted exactly once");
  const mod = webMod();
  const wrong = await revertTransaction(mod, { web });
  assert.equal(wrong.ok, false, "passing the mod is an error, not a silent success");
});

test("migrate: v1 web + native mods to v2; unsafe v1 ids are replaced", () => {
  const v1web = { morse: 1, id: "a", title: "Dark", prompt: "make it dark", match: { hosts: ["app.slack.com"], app: "Slack" }, css: "body{}", js: "", enabled: true, target: { selector: ".x" } };
  assert.equal(isV1(v1web), true);
  const m = migrateMod(v1web);
  assert.equal(m.morse, 2);
  assert.deepEqual(m.parts, [{ kind: "web", css: "body{}" }]);
  assert.equal(m.match.name, "Slack");
  assert.deepEqual(m.match._legacy.hosts, ["app.slack.com"]);
  assert.equal(validateMod(m).ok, true);

  const v1nat = { morseNative: 1, id: "b/../c", title: "Discount", match: { exe: "/opt/App/app", format: "elf", arch: "x64" }, target: { kind: "signature", module: "app", pattern: "48 8b" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "return 0;" }, active: true };
  const n = migrateMod(v1nat);
  assert.equal(n.parts[0].kind, "native");
  assert.equal(n.match.name, "app");
  assert.notEqual(n.id, "b/../c");
  assert.equal(validateMod(n).ok, true);
});

test("export/import round-trip strips run state and re-ids; v1 files migrate on import", () => {
  const m = recordCrash(webMod());
  const json = exportMod(m);
  assert.ok(!json.includes("_state"), "state stripped on export");
  const back = importMod(json);
  assert.equal(back.ok, true);
  assert.notEqual(back.mod.id, m.id, "re-ids by default");
  assert.equal(validateMod(back.mod).ok, true);
  assert.match(exportFilename(m), /^hide-ads\.morse\.json$/);
  assert.equal(importMod("{nope").ok, false);
  assert.equal(importMod({ _format: "morse.mod", mod: { morse: 3, id: "x" } }).ok, false);
  const v1 = importMod({ morse: 1, id: "x", title: "T", prompt: "p", match: { hosts: ["a.com"], app: "A" }, css: "x", js: "" });
  assert.equal(v1.ok, true);
  assert.equal(v1.mod.morse, 2);
});

test("safe start: two crashes hold a mod back; turning it on, or a clean run, clears it", () => {
  let m = webMod();
  assert.equal(isSafeToApply(m), true);
  for (let i = 0; i < CRASH_LIMIT; i++) m = recordCrash(m);
  assert.equal(isSafeToApply(m), false);
  assert.equal(isSafeToApply(clearSafeStart(m)), true);
  assert.equal(isSafeToApply(recordClean(recordCrash(webMod()))), true);
  assert.equal(isSafeToApply({ ...webMod(), active: false }), false);
});

// A mod saved with its backend part pointing at the session workspace it was
// built in (seen for real): once that folder is gone, the deployed feature is
// used by its id instead of failing the whole mod.
test("backend part: a dir that is gone falls back to the deployed feature id", async () => {
  const { applyBackendPart } = await import("../../src/mods/backend.js");
  const deployed = new Set(["archive"]);
  const backend = {
    ensureRunning: async () => ({ url: "http://127.0.0.1:1", token: "t" }),
    deployFeature: async (idOrDir) => { if (idOrDir.startsWith("/")) throw new Error("no such folder"); if (!deployed.has(idOrDir)) throw new Error("not deployed"); return { id: idOrDir }; },
  };
  const r = await applyBackendPart({ kind: "backend", feature: "archive", dir: "/gone/work/s1/archive" }, backend);
  assert.equal(r.feature, "archive");
  await assert.rejects(applyBackendPart({ kind: "backend", feature: "other", dir: "/gone/x" }, backend), /not deployed/);
});

test("an imported feature arrives turned off: its code runs only after the person turns it on", () => {
  const json = exportMod({ ...webMod(), active: true });
  const back = importMod(json);
  assert.equal(back.ok, true);
  assert.equal(back.mod.active, false);
  assert.equal(importMod({ ...webMod(), active: true, reopen: true }).mod.reopen, undefined, "a shared file can't ask to reopen the app");
});

// A native feature needs a front end that doesn't mean building widgets inside
// the app (real agents did that from Frida's thread and crashed it): its
// injected code shows live text in the mod's own ui overlay with
// morse.overlay.set(id, text). Only this mod's overlays get it, only while applied.
test("applyMod: a native part's overlay text goes to this mod's ui overlay, until revert", async () => {
  const { EventEmitter } = await import("node:events");
  const native = recorder("native"), ui = recorder("ui");
  const bus = new EventEmitter();
  native.on = (ev, fn) => { bus.on(ev, fn); return () => bus.off(ev, fn); };
  const shown = [];
  ui.setText = (key, text, opts) => { shown.push([key, text, opts.ids]); return 1; };
  const mod = createMod({ match: { id: "a" }, parts: [
    { kind: "native", target: { kind: "export", symbol: "on_equals" }, action: { kind: "observe", onLeave: "morse.overlay.set('total', 'Total: 42')" } },
    { kind: "ui", overlay: { anchor: "top", elements: [{ type: "text", id: "total", text: "Total: 0" }] } },
  ] });
  const tx = await applyMod(mod, { native, ui });
  assert.equal(tx.ok, true, tx.error);
  bus.emit("ui", { id: "native1", key: "total", text: "Total: 42" });
  bus.emit("ui", { id: "someone-else", key: "total", text: "Total: 999" });
  assert.deepEqual(shown, [["total", "Total: 42", ["ui1"]]], "only this mod's native parts, only to this mod's overlays");
  await revertTransaction(tx);
  bus.emit("ui", { id: "native1", key: "total", text: "Total: 50" });
  assert.equal(shown.length, 1, "nothing after revert");
});

// list() runs on every shortcut press (the app's saved mods). It read each
// file only after the one before: 500 mods took ~80 ms. They are read together.
test("store.list reads the saved mods together, not one after another", async () => {
  const { promises: fsp } = await import("node:fs");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "morse-mods-par-"));
  const store = createStore({ dir });
  for (let i = 0; i < 20; i++) await store.save(createMod({ request: `r${i}`, title: `M${i}`, parts: [{ kind: "web", css: "b{}" }], match: { id: "app:x" } }));
  await fsp.writeFile(path.join(dir, "broken.json"), "{ not json");
  const readFile = fsp.readFile;
  let inFlight = 0, most = 0;
  fsp.readFile = async (...a) => { inFlight++; most = Math.max(most, inFlight); try { await new Promise((r) => setTimeout(r, 5)); return await readFile(...a); } finally { inFlight--; } };
  try {
    const { mods, skipped } = await store.list();
    assert.equal(mods.length, 20);
    assert.deepEqual(skipped.map((s) => s.file), ["broken.json"], "a broken file is still reported, not dropped");
    assert.ok(most > 1, `at most ${most} file read at a time`);
  } finally { fsp.readFile = readFile; await fsp.rm(dir, { recursive: true, force: true }); }
});
