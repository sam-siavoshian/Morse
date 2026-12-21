// One package: an exported change carries its Morse Backend feature's files
// (code, migrations, settings; never its data), and an import keeps them
// aside, turned off, to deploy when the person turns the change on.

import { tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import * as mods from "../../src/mods/index.js";
import { exportMod, importMod, checkFeatures } from "../../src/mods/io.js";
import { applyBackendPart } from "../../src/mods/backend.js";
import { wrapMods, featureStore, sameFeature } from "../../src/service/compose.js";
import { stageFeature, featureFiles } from "../../src/backend/index.js";
import { paths } from "../../src/shared/paths.js";

const FEATURE = {
  "feature.json": JSON.stringify({ id: "notes", title: "Notes", handler: "handler.js", routes: [{ method: "GET", path: "/", handler: "list" }], database: { migrations: "migrations" }, permissions: { hosts: [], secrets: [], capabilities: [] } }),
  "handler.js": "export function list(req, res, ctx) { res.json({ notes: ctx.db.prepare('SELECT * FROM notes').all() }); }",
  "migrations/001_init.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);",
  "icon.png": { base64: Buffer.from([137, 80, 78, 71]).toString("base64") },
};
const MOD = () => mods.createMod({
  request: "notes for each song", title: "Song notes",
  match: { id: "spotify", name: "Spotify", kind: "electron" },
  parts: [{ kind: "web", js: "morse.backend('notes').get('/')" }, { kind: "backend", feature: "notes", dir: "/Users/someone/.morse/work/s1/notes" }],
  active: true,
});

test("export carries the feature's files and drops where it was built", () => {
  const out = JSON.parse(exportMod(MOD(), { features: { notes: FEATURE, other: { "feature.json": "{}" } } }));
  assert.equal(out._v, 2);
  assert.deepEqual(Object.keys(out.features), ["notes"], "only features the change uses");
  assert.deepEqual(out.features.notes, FEATURE);
  assert.ok(!JSON.stringify(out.mod).includes("/Users/someone"), "no local path travels");
  // Without features it is the old format.
  assert.equal(JSON.parse(exportMod(MOD())).features, undefined);
  assert.equal(JSON.parse(exportMod(MOD()))._v, 1);
});

test("import checks the carried features: ids, paths, size, and what they may do here", () => {
  const file = (features) => JSON.stringify({ _format: "morse.mod", _v: 2, mod: MOD(), features });
  const ok = importMod(file({ notes: FEATURE }));
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(ok.features.notes, FEATURE);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.mod.active, false, "arrives off");
  assert.ok(!ok.mod.parts.some((p) => "dir" in p));

  const old = importMod(JSON.stringify({ _format: "morse.mod", _v: 1, mod: MOD() }));
  assert.equal(old.ok, true);
  assert.deepEqual(old.missing, ["notes"], "an old file says which server part it lacks");

  const bad = (features, re) => { const r = importMod(file(features)); assert.equal(r.ok, false); assert.match(r.error, re); };
  bad({ notes: { ...FEATURE, "../evil.js": "x" } }, /path that isn't allowed/);
  bad({ notes: { ...FEATURE, "/etc/x": "x" } }, /path that isn't allowed/);
  bad({ notes: { ...FEATURE, "node_modules/x.js": "x" } }, /path that isn't allowed/);
  bad({ notes: { ...FEATURE, ".env": "x" } }, /path that isn't allowed/);
  bad({ notes: { ...FEATURE, "package-lock.json": "{}" } }, /path that isn't allowed/);
  bad({ other: FEATURE }, /no part of the change uses/);
  bad({ notes: { ...FEATURE, "feature.json": JSON.stringify({ id: "else" }) } }, /names another id/);
  bad({ notes: { "handler.js": "x" } }, /no readable feature.json/);
  bad({ notes: { ...FEATURE, "big.txt": "x".repeat(31 * 1024 * 1024) } }, /larger than 30 MiB/);
  const asks = (perm) => ({ ...FEATURE, "feature.json": JSON.stringify({ ...JSON.parse(FEATURE["feature.json"]), permissions: perm }) });
  bad({ notes: asks({ capabilities: ["host_exec"] }) }, /host_exec.*can't be imported/);
  bad({ notes: asks({ capabilities: ["fs_local"], paths: ["~/Documents"] }) }, /fs_local, folders/);
  bad({ notes: asks({ capabilities: ["daemon"] }) }, /daemon/);
  assert.equal(checkFeatures(MOD(), { notes: asks({ hosts: ["api.example.com"], secrets: ["openai_api_key"], capabilities: ["transcribe"] }) }).ok, true, "a server part that calls a service is fine: the person allows its keys");
});

test("sameFeature: what a file carries matches what's here, whatever the Backend added", () => {
  assert.ok(sameFeature({ ...FEATURE, "package-lock.json": "{}" }, FEATURE));
  assert.ok(!sameFeature({ ...FEATURE, "handler.js": "changed" }, FEATURE));
  assert.ok(!sameFeature({ "feature.json": FEATURE["feature.json"] }, FEATURE));
});

test("the service's mods: export to import to turning it on deploys the server part from where import kept it", async () => {
  const home = tempDir("morse-onepkg-");
  const deployedHere = { notes: null };
  const fakeManager = {
    // As featureFiles does: what the Backend made while installing stays here.
    featureFiles: async (id) => deployedHere[id] && Object.fromEntries(Object.entries(deployedHere[id]).filter(([rel]) => rel !== "package-lock.json")),
    stageFeature,
  };
  const features = featureStore(fakeManager, { root: path.join(home, "imports") });
  const wrapped = wrapMods(mods, { store: mods.createStore({ dir: path.join(home, "mods") }), features });

  // Someone's computer: the feature is deployed; export carries it.
  deployedHere.notes = { ...FEATURE, "package-lock.json": "{}" };
  const saved = await wrapped.save(MOD());
  const file = await wrapped.export(saved.id);
  assert.ok(JSON.parse(file).features.notes["handler.js"]);

  // Another computer: nothing is deployed.
  deployedHere.notes = null;
  const imported = await wrapped.import(file);
  assert.equal(imported.active, false);
  const part = imported.parts.find((p) => p.kind === "backend");
  assert.equal(part.dir, path.join(home, "imports", imported.id, "notes"));
  assert.equal(await fs.readFile(path.join(part.dir, "migrations", "001_init.sql"), "utf8"), FEATURE["migrations/001_init.sql"]);
  assert.deepEqual([...await fs.readFile(path.join(part.dir, "icon.png"))], [137, 80, 78, 71], "binary files come back as bytes");
  assert.ok(!(await fs.readdir(part.dir)).includes("package-lock.json"));

  // Turning it on: the backend part deploys that folder.
  const calls = [];
  const backend = { ensureRunning: async () => ({ url: "http://127.0.0.1:1", token: "t" }), deployFeature: async (x) => { calls.push(x); return { ok: true, id: "notes" }; } };
  await applyBackendPart(part, backend);
  assert.deepEqual(calls, [part.dir]);

  // A different feature with that name already here: refused, nothing kept.
  deployedHere.notes = { ...FEATURE, "handler.js": "export function list(req, res) { res.json({}) }" };
  await assert.rejects(wrapped.import(file), /a different one with that name is already here/);
  // The same one: fine.
  deployedHere.notes = FEATURE;
  const again = await wrapped.import(file);
  assert.ok(again.id !== imported.id);

  // Removing the change removes what import kept.
  await wrapped.remove(imported.id);
  await assert.rejects(fs.access(path.join(home, "imports", imported.id)));
});

test("featureFiles reads a deployed feature as a deploy takes it: no lockfile, no packages", async () => {
  const dir = path.join(paths.backendFeatures, "notes");
  await stageFeature(dir, { ...FEATURE, "package.json": "{}" });
  await fs.writeFile(path.join(dir, "package-lock.json"), "{}");
  await fs.mkdir(path.join(dir, "node_modules", "x"), { recursive: true });
  await fs.writeFile(path.join(dir, "node_modules", "x", "index.js"), "");
  const files = await featureFiles("notes");
  assert.deepEqual(Object.keys(files).sort(), ["feature.json", "handler.js", "icon.png", "migrations/001_init.sql", "package.json"]);
  assert.deepEqual(files["icon.png"], FEATURE["icon.png"]);
  assert.equal(await featureFiles("nope"), null);
  assert.equal(await featureFiles("../etc"), null);
});
