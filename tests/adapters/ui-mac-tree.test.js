// The macOS accessibility tree is read through System Events, and every
// Apple Event is slow (a few ms each). The old script asked ~9 per control
// (position, size, children, role, name, description, value, subrole twice,
// actions); the current one asks each attribute once for all of a control's
// children. This runs both scripts against a mock of the JXA object model
// that counts Apple Events: the same JSON, far fewer events, and a password
// field's value never read. (tests/platform/macos.test.js reads a real
// TextEdit window with it on macOS.)

import { test } from "node:test";
import assert from "node:assert/strict";
import { JXA_PRELUDE, JXA_TREE } from "../../src/adapters/ui/ax.js";

// The script Morse used before (depth 6, 40 children), kept as the reference.
const OLD_TREE = JXA_PRELUDE + `
function node(el, d) {
  var pos = safe(function () { return el.position(); }), size = safe(function () { return el.size(); });
  var kids = d < 6 ? (safe(function () { return el.uiElements(); }) || []).slice(0, 40).map(function (k) { return node(k, d + 1); }) : [];
  var secure = /SecureTextField/.test(String(safe(function () { return el.subrole(); }) || ""));
  var v = secure ? null : safe(function () { return el.value(); });
  return { role: safe(function () { return el.role(); }) || "unknown",
    title: safe(function () { return el.name(); }) || safe(function () { return el.description(); }) || "",
    value: v == null ? null : String(v),
    frame: pos && size ? { x: pos[0], y: pos[1], w: size[0], h: size[1] } : null,
    subrole: safe(function () { return el.subrole(); }) || null,
    actions: safe(function () { return el.actions.name(); }) || [], children: kids };
}
function run(argv) { var w = win(Number(argv[0])); return w ? JSON.stringify(node(w, 0)) : ""; }`;

// ---- a counting mock of System Events ------------------------------------------
let events = 0, secretReads = 0, MODE = "null";
const ATTRS = new Set(["role", "name", "description", "subrole", "value", "position", "size"]);
const deep = (v, f) => Array.isArray(v) ? v.map(x => deep(x, f)) : f(v);
const isEl = o => o && typeof o === "object" && !Array.isArray(o);
function get(o, a) {
  if (o.dead) throw new Error("invalid element");
  if (a === "value" && /SecureTextField/.test(o.subrole || "")) secretReads++;
  if (!(a in o)) throw new Error(`no ${a}`);   // one control without the attribute: the call fails
  return o[a];
}
function spec(resolve) {
  return new Proxy(function () {}, {
    apply() { events++; return deep(resolve(), o => spec(() => o)); },
    get(_, p) {
      if (typeof p === "symbol") return undefined;
      if (/^\d+$/.test(p)) return spec(() => { const v = resolve(); if (!Array.isArray(v) || +p >= v.length) throw new Error("bad index"); return v[+p]; });
      if (p === "uiElements") return spec(() => deep(resolve(), o => { if (o.dead) throw new Error("invalid element"); return o.kids || []; }));
      if (p === "actions") return spec(() => deep(resolve(), o => { if (o.dead) throw new Error("invalid element"); return (o.actions || []).map(name => ({ name })); }));
      if (ATTRS.has(p)) return () => {
        events++;
        const v = resolve();
        if (isEl(v)) return get(v, p);
        // A collection: a control without the attribute answers missing value
        // (null), or, in "throw" mode, the whole call fails.
        return deep(v, o => { try { return get(o, p); } catch (e) { if (MODE === "throw" || o.dead) throw e; return null; } });
      };
      return undefined;
    },
  });
}

// ---- synthetic windows ------------------------------------------------------------
let seed = 1, count = 0, LEAF = 0.35;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const ROLES = ["AXGroup", "AXButton", "AXStaticText", "AXTextField", "AXScrollArea", "AXToolbar", "AXSplitGroup", "AXCheckBox", "AXImage", "AXList", "AXRow", "AXCell"];
function el(d) {
  count++;
  const role = d === 0 ? "AXWindow" : ROLES[Math.floor(rnd() * ROLES.length)];
  const o = { role, subrole: rnd() < 0.3 ? "AXStandardWindow" : null, position: [Math.floor(rnd() * 800), Math.floor(rnd() * 600)], size: [Math.floor(rnd() * 300), 20] };
  if (rnd() < 0.6) o.name = rnd() < 0.15 ? "" : "Name" + count;
  if (rnd() < 0.5) o.description = "desc" + count;
  if (role === "AXTextField" || role === "AXStaticText" || role === "AXCheckBox") o.value = rnd() < 0.2 ? 1 : "val" + count;
  if (role === "AXTextField" && rnd() < 0.25) { o.subrole = "AXSecureTextField"; o.value = "hunter2"; }
  if (rnd() < 0.05) delete o.position;
  o.actions = role === "AXButton" || role === "AXCheckBox" ? ["AXPress", "AXShowMenu"] : role === "AXStaticText" ? [] : ["AXShowMenu"];
  if (rnd() < 0.1) delete o.actions;
  const kidsN = d === 0 ? 5 : d >= 8 ? 0 : rnd() < LEAF ? 0 : rnd() < 0.05 ? 60 : Math.floor(rnd() * 7) + 1;
  o.kids = Array.from({ length: kidsN }, () => el(d + 1));
  return o;
}
function run(src, root) {
  const saved = [globalThis.Application, globalThis.delay];
  globalThis.Application = () => ({ applicationProcesses: { whose: () => [{ windows: () => [spec(() => root)] }] } });
  globalThis.delay = () => {};
  try {
    const f = new Function(src + "\nreturn run;")();
    events = 0; secretReads = 0;
    const out = f(["1"]);
    return { out, events, secretReads };
  } finally { [globalThis.Application, globalThis.delay] = saved; }
}

for (const [label, s, leaf] of [["small", 7, 0.7], ["medium", 3, 0.6], ["large", 11, 0.5]]) {
  test(`macOS tree, ${label} window: the same JSON with far fewer Apple Events, and no password read`, () => {
    for (const mode of ["null", "throw", "dead"]) {
      seed = s; count = 0; LEAF = leaf; MODE = mode === "dead" ? "null" : mode;
      const root = el(0);
      if (mode === "dead") { let i = 0; (function mark(o) { if (++i % 17 === 0) o.dead = true; (o.kids || []).forEach(mark); })(root); }
      const before = run(OLD_TREE, root), now = run(JXA_TREE, root);
      assert.equal(now.out, before.out, `${mode}: the same tree as before`);
      assert.equal(now.secretReads, 0, `${mode}: no password field's value was read`);
      // Missing value per control (what System Events answers): about 4x fewer.
      if (mode === "null") assert.ok(now.events * 3 <= before.events, `${now.events} Apple Events, ${before.events} before`);
      else assert.ok(now.events < before.events, `${mode}: ${now.events} Apple Events, ${before.events} before`);
    }
  });
}
