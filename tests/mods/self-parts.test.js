// Changes to Morse itself in a mod (src/mods/schema.js): self parts only in a
// change made for Morse, alone, with their keys and tray panels in order; and
// they survive export and import as any part does.
import test from "node:test";
import assert from "node:assert/strict";
import { adapterForPart, PART_KINDS, validateMod, validatePart } from "../../src/mods/schema.js";
import { exportMod, importMod } from "../../src/mods/io.js";
import { matchFor, modMatches } from "../../src/mods/match.js";
import { selfTarget } from "../../src/targets/self.js";

const MORSE = { id: "morse", name: "Morse", kind: "morse" };
const mod = (over = {}) => ({
  morse: 2, id: "m1", title: "Rounder bar", request: "round the bar", createdAt: "2026-01-01T00:00:00Z", active: true,
  match: MORSE, parts: [{ kind: "self", surface: "style", css: "x{}" }], ...over,
});
const errors = (m) => { const v = validateMod(m); return [...v.errors, ...v.partErrors.map((e) => (typeof e === "string" ? e : JSON.stringify(e)))].join("; "); };

test("self is a part kind, applied through the self adapter", () => {
  assert.ok(PART_KINDS.includes("self"));
  assert.equal(adapterForPart({ kind: "self", surface: "style", css: "x{}" }), "self");
  assert.equal(validatePart({ kind: "self", surface: "style", css: "x{}" }).adapter, "self");
  assert.equal(validatePart({ kind: "self", surface: "nope" }).ok, false);
});

test("a change made for Morse may carry self parts, with any other part kind Morse allows", () => {
  assert.equal(validateMod(mod()).ok, true, errors(mod()));
  const withBackend = mod({ parts: [{ kind: "self", surface: "panel", key: "p", title: "P", html: "<b>x</b>" }, { kind: "backend", feature: "notes" }] });
  assert.equal(validateMod(withBackend).ok, true, errors(withBackend));
  // matchFor(Morse) is exactly what a session on Morse gives its mod.
  assert.deepEqual(matchFor(selfTarget()), MORSE);
  assert.ok(modMatches(mod(), selfTarget()));
});

test("self parts anywhere else are refused: another app, a system-wide mod, a multi-app mod", () => {
  assert.match(errors(mod({ match: { id: "app:slack", name: "Slack" } })), /only a change made for Morse/);
  assert.match(errors(mod({ match: { name: "Morse" } })), /only a change made for Morse/);
  assert.match(errors(mod({ scope: "system" })), /isn't a system-wide mod|system-wide mod can only/);
  assert.match(errors(mod({ targets: [{ key: "a", match: MORSE }] })), /Morse alone/);
  // And a mod for Morse never matches another app, even one named Morse.
  assert.equal(modMatches(mod(), { id: "app:morse", name: "Morse", kind: "electron" }), false);
});

test("keys are unique per surface, and a tray item opens a panel of the same mod", () => {
  const dup = mod({ parts: [{ kind: "self", surface: "command", key: "a", label: "A", request: "a" }, { kind: "self", surface: "command", key: "a", label: "B", request: "b" }] });
  assert.match(errors(dup), /two command self parts have the key "a"/);
  const orphan = mod({ parts: [{ kind: "self", surface: "tray", key: "t", label: "Open", panel: "missing" }] });
  assert.match(errors(orphan), /doesn't have/);
});

test("export and import keep a change to Morse as it was, and it arrives off", () => {
  const m = mod({ parts: [{ kind: "self", surface: "panel", key: "notes", title: "Notes", html: "<ul></ul>", js: "1" }, { kind: "self", surface: "tray", key: "t", label: "Notes", panel: "notes" }] });
  const back = importMod(exportMod(m));
  assert.equal(back.ok, true, back.error);
  assert.deepEqual(back.mod.parts, m.parts);
  assert.deepEqual(back.mod.match, MORSE);
  // Someone else's change to Morse arrives off, like any shared feature.
  assert.equal(back.mod.active, false);
});
