// The view action's checks, without a running app: what a view may hold, and
// that its code is checked before it reaches the app (code-check.js).

import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateView, viewBodies } from "../../src/adapters/native/view.js";
import { validateNativePart } from "../../src/adapters/native/schema.js";
import { checkParts } from "../../src/agent/code-check.js";

const ok = { kind: "view", anchor: { type: "GtkButton", label: "Archive" }, place: "after", elements: [
  { type: "entry", id: "n", placeholder: "How many", onSubmit: "view.set('s', event.value)" },
  { type: "group", direction: "column", elements: [{ type: "button", id: "go", label: "Go", onClick: "return morse.backend('x').post('/go', {})" }, { type: "toggle", id: "t", label: "On", onChange: "" }] },
  { type: "label", id: "s", text: "" },
] };

test("validateView takes a view and says what's wrong with a bad one", () => {
  assert.deepEqual(validateView(ok), { ok: true, errors: [] });
  assert.equal(validateNativePart({ kind: "native", action: ok }).ok, true, "a view needs no target");
  const errs = (a) => validateView(a).errors.join(" | ");
  assert.match(errs({ elements: [] }), /needs `elements`/);
  assert.match(errs({ ...ok, place: "inside" }), /place must be one of/);
  assert.match(errs({ ...ok, anchor: {} }), /anchor needs type, name or label/);
  assert.match(errs({ ...ok, anchor: { type: "GtkBox", index: -1 } }), /index/);
  assert.match(errs({ elements: [{ type: "slider" }] }), /type must be one of button, label, entry, toggle, group/);
  assert.match(errs({ elements: [{ type: "label", id: "a" }, { type: "label", id: "a" }] }), /used twice/);
  assert.match(errs({ elements: [{ type: "label", onClick: "x" }] }), /onClick is for buttons/);
  assert.match(errs({ elements: [{ type: "button", onSubmit: "x" }] }), /onSubmit is for entries/);
  assert.match(errs({ elements: [{ type: "group", elements: [] }] }), /needs elements/);
  assert.match(errs({ elements: Array.from({ length: 61 }, () => ({ type: "label" })) }), /at most 60/);
  let deep = { type: "label" };
  for (let i = 0; i < 8; i++) deep = { type: "group", elements: [deep] };
  assert.match(errs({ elements: [deep] }), /nest at most 6 deep/);
});

test("a view's bodies are checked like any native code", () => {
  assert.deepEqual(viewBodies(ok).map(([w]) => w), ["elements[0].onSubmit", "elements[1].elements[0].onClick", "elements[1].elements[1].onChange"]);
  assert.equal(checkParts([{ kind: "native", action: ok }]).ok, true);
  const broken = { ...ok, elements: [{ type: "button", id: "b", onClick: "view.set('x', " }] };
  const r = checkParts([{ kind: "native", action: broken }]);
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r.problems), /elements\[0\]\.onClick/);
});
