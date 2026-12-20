// ctx.vectors: search by meaning in a feature's own database. Nearest first
// by cosine similarity, a filter on the metadata, text in and out through an
// embed function, kept across restarts, and fast enough at a real size.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { vectorStore, vectorsFrom } from "../../backend/src/vectors.js";
import { startServer } from "./helpers.js";

// A plain database here; the feature test below runs on the guarded one a worker gets.
const db = () => new DatabaseSync(":memory:");

test("nearest first, filter, update, delete, and the checks", () => {
  const v = vectorStore(db(), "notes");
  v.put("rent", [1, 0, 0], { kind: "money" });
  v.put("invoice", [0.9, 0.1, 0], { kind: "money" });
  v.put("cat", [0, 0, 1], { kind: "pets" });
  v.put("dog", [0, 0.2, 0.9], { kind: "pets" });
  assert.equal(v.count(), 4);
  const hits = v.search([1, 0.05, 0], { limit: 2 });
  assert.deepEqual(hits.map((h) => h.id), ["rent", "invoice"]);
  assert.ok(hits[0].score > 0.99 && hits[0].score <= 1);
  assert.deepEqual(hits[0].meta, { kind: "money" });
  assert.deepEqual(v.search([0, 1, 0.1], { filter: (m) => m.kind === "pets" }).map((h) => h.id), ["dog", "cat"]);
  assert.deepEqual(v.search([1, 0, 0], { minScore: 0.5 }).map((h) => h.id), ["rent", "invoice"]);
  // Same length only: a vector of another size isn't compared.
  v.put("other", [1, 0], null);
  assert.ok(!v.search([1, 0, 0]).some((h) => h.id === "other"));
  // Update and delete.
  v.put("cat", [1, 0, 0], { kind: "pets" });
  assert.equal(v.search([1, 0, 0], { limit: 1, filter: (m) => m?.kind === "pets" })[0].id, "cat");
  assert.equal(v.delete("cat"), true);
  assert.equal(v.delete("cat"), false);
  assert.deepEqual(v.get("rent").meta, { kind: "money" });
  assert.equal(v.get("rent").vector.length, 3);
  // Collections are apart.
  const other = vectorStore(db(), "x");
  assert.equal(other.count(), 0);
  // Checks.
  assert.throws(() => v.put("z", [0, 0, 0]), /zeros/);
  assert.throws(() => v.put("z", [1, NaN]), /finite/);
  assert.throws(() => v.put("", [1]), /id/);
  assert.throws(() => vectorStore(db(), "bad name"), /collection's name/);
  assert.throws(() => vectorStore(null, "n"), /database/);
  // putMany is all or nothing.
  assert.throws(() => v.putMany([{ id: "a1", vector: [1, 1, 1] }, { id: "a2", vector: [0, 0, 0] }]), /zeros/);
  assert.equal(v.get("a1"), null);
  assert.equal(v.putMany([{ id: "a1", vector: [1, 1, 1] }, { id: "a2", vector: [1, 1, 0] }]), 2);
});

test("embedding answers in the shapes servers give", () => {
  assert.deepEqual(vectorsFrom([[1, 2]]), [[1, 2]]);
  assert.deepEqual(vectorsFrom({ data: [{ embedding: [1, 2] }] }), [[1, 2]]);
  assert.deepEqual(vectorsFrom({ embeddings: [[3]] }), [[3]]);
  assert.throws(() => vectorsFrom({ text: "no" }), /no vectors/);
});

test("fast enough: 20,000 vectors of 384 numbers searched in well under a second", () => {
  const v = vectorStore(db(), "big");
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5;
  const items = [];
  for (let i = 0; i < 20_000; i++) items.push({ id: `n${i}`, vector: Array.from({ length: 384 }, rnd) });
  v.putMany(items);
  const target = items[12345].vector;
  const t = performance.now();
  const hits = v.search(target, { limit: 5 });
  const ms = performance.now() - t;
  assert.equal(hits[0].id, "n12345");
  assert.ok(ms < 900, `search took ${ms.toFixed(0)} ms`);
});

// A feature that embeds text itself (a word-count stand-in for a model): put
// notes by text, search by text, through real routes.
const HANDLER = `
const WORDS = ["money", "rent", "invoice", "owed", "pay", "cat", "dog", "vet", "walk", "food"];
const embed = async (texts) => texts.map((t) => WORDS.map((w) => (t.toLowerCase().match(new RegExp(w, "g")) || []).length + 0.01));
export async function add(q, r, ctx) { const b = q.json(); await ctx.vectors("notes", { embed }).putText(b.id, b.text, { text: b.text }); r.json({ n: ctx.vectors("notes").count() }); }
export async function find(q, r, ctx) { r.json(await ctx.vectors("notes", { embed }).searchText(q.query.q, { limit: 2 })); }
export async function local(q, r, ctx) { try { await ctx.vectors("notes").searchText("x"); r.json({ ok: true }); } catch (e) { r.json({ error: e.message }); } }`;

test("in a feature: putText and searchText with the feature's own embeddings, kept across a restart", async () => {
  const S = await startServer();
  try {
    const bundle = { files: {
      "feature.json": JSON.stringify({ id: "memo", database: true, routes: [{ method: "POST", path: "/add", handler: "add" }, { method: "GET", path: "/find", handler: "find" }, { method: "GET", path: "/local", handler: "local" }] }),
      "handler.js": HANDLER,
    } };
    assert.equal((await S.deploy("memo", bundle)).ok, true);
    const add = (id, text) => S.json("/f/memo/add", { method: "POST", body: JSON.stringify({ id, text }) });
    await add("a", "Sam owed me money for the rent");
    await add("b", "Take the dog for a walk, then the vet");
    assert.equal((await add("c", "Pay the invoice")).n, 3);
    const hits = await S.json("/f/memo/find?q=" + encodeURIComponent("who owes money"));
    assert.equal(hits[0].id, "a");
    assert.equal(hits[0].meta.text, "Sam owed me money for the rent");
    // Without its own embed function and without "local_ai": it says what to do.
    assert.match((await S.json("/f/memo/local")).error, /local_ai/);
    // A new version: the vectors are in its database, still there.
    assert.equal((await S.deploy("memo", bundle)).ok, true);
    assert.equal((await S.json("/f/memo/find?q=dog")).at(0).id, "b");
  } finally { await S.app.close(); }
});
