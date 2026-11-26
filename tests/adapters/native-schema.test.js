import { test } from "node:test";
import assert from "node:assert/strict";
import { validateNativePart } from "../../src/adapters/native/schema.js";
import * as sig from "../../src/adapters/native/sigscan.js";

test("validateNativePart: observe/replace/advanced", () => {
  assert.equal(validateNativePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", target: { kind: "signature", module: "m", pattern: "48 8b" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "return 0;" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", target: { kind: "offset", module: "m", offset: "0x10" }, action: { kind: "advanced", script: "return ()=>{};" } }).ok, true);
});

test("validateNativePart: rejects bad shapes", () => {
  assert.equal(validateNativePart({ kind: "web" }).ok, false);
  assert.equal(validateNativePart({ kind: "native", target: { kind: "export" }, action: { kind: "observe", onEnter: "x" } }).ok, false, "export needs symbol");
  assert.equal(validateNativePart({ kind: "native", target: { kind: "signature", module: "m" }, action: { kind: "observe", onEnter: "x" } }).ok, false, "signature needs pattern");
  assert.equal(validateNativePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace" } }).ok, false, "replace needs body/retType/argTypes");
  assert.equal(validateNativePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "advanced" } }).ok, false, "advanced needs script");
});

test("sigscan: parse, scan, uniqueness, resolve, round-trip", () => {
  const buf = Uint8Array.from([0x00, 0x48, 0x8b, 0x05, 0x11, 0x22, 0xff, 0x48, 0x8b, 0x05, 0x99, 0x88, 0xff]);
  const p = sig.parsePattern("48 8B 05 ?? ?? FF");
  assert.equal(p.length, 6);
  const hits = sig.scan(buf, p);
  assert.deepEqual(hits, [1, 7]);
  assert.equal(sig.uniqueness(buf, p), 2);
  assert.equal(sig.toFridaPattern(p), "48 8b 05 ?? ?? ff");
  assert.throws(() => sig.resolveOffset(buf, p), /ambiguous/);
  assert.equal(sig.resolveOffset(buf, "48 8B 05 99"), 7);
});
