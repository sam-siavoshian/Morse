import { test } from "node:test";
import assert from "node:assert/strict";
import { validateNativePart } from "../../src/adapters/native/schema.js";
import * as sig from "../../src/adapters/native/sigscan.js";

test("validateNativePart: observe/replace/advanced", () => {
  assert.equal(validateNativePart({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "observe", onEnter: "log(1)" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", target: { kind: "signature", module: "m", pattern: "48 8b ? ??" }, action: { kind: "replace", retType: "int", argTypes: ["int"], body: "return 0;" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", target: { kind: "offset", module: "m", offset: "0x10" }, action: { kind: "advanced", script: "return ()=>{};" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", action: { kind: "advanced", script: "return ()=>{};" } }).ok, true, "advanced needs no target");
});

test("validateNativePart: rejects bad shapes", () => {
  const no = (part, why) => assert.equal(validateNativePart(part).ok, false, why);
  no({ kind: "web" }, "wrong kind");
  no({ kind: "native", target: { kind: "export" }, action: { kind: "observe", onEnter: "x" } }, "export needs symbol");
  no({ kind: "native", target: { kind: "signature", module: "m" }, action: { kind: "observe", onEnter: "x" } }, "signature needs pattern");
  no({ kind: "native", target: { kind: "signature", module: "m", pattern: "48 zz" }, action: { kind: "observe", onEnter: "x" } }, "pattern must parse");
  no({ kind: "native", target: { kind: "offset", module: "m", offset: "16" }, action: { kind: "observe", onEnter: "x" } }, "offset string must be 0x-hex");
  no({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace" } }, "replace needs body/retType/argTypes");
  no({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace", body: "return 0", retType: "integer", argTypes: [] } }, "retType must be a Frida type");
  no({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "replace", body: "return 0", retType: "int", argTypes: ["void"] } }, "void is not an argument type");
  no({ kind: "native", target: { kind: "export", symbol: "f" }, action: { kind: "advanced" } }, "advanced needs script");
  no({ kind: "native", action: { kind: "observe", onEnter: "x" } }, "observe needs a target");
});

test("sigscan: parse, scan, and Frida's syntax for IDA-style wildcards", () => {
  const buf = Uint8Array.from([0x00, 0x48, 0x8b, 0x05, 0x11, 0x22, 0xff, 0x48, 0x8b, 0x05, 0x99, 0x88, 0xff]);
  const p = sig.parsePattern("48 8B 05 ? ?? FF");
  assert.equal(p.length, 6);
  assert.deepEqual(sig.scan(buf, p), [1, 7]);
  assert.deepEqual(sig.scan(buf, p, { limit: 1 }), [1]);
  assert.deepEqual(sig.scan(buf, "48 8B 05 99"), [7]);
  assert.equal(sig.toFridaPattern("48 8B 05 ? ?? FF"), "48 8b 05 ?? ?? ff");
  assert.throws(() => sig.parsePattern("?? ??"), /all wildcards/);
  assert.throws(() => sig.parsePattern("4"), /bad pattern token/);
});
