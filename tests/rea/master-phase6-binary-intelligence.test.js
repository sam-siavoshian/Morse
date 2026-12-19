import test from "node:test";
import assert from "node:assert/strict";
import { synthesizeSignature, scan, parsePattern, toFridaPattern } from "../../src/adapters/native/sigscan.js";
import { parseStringsOutput } from "../../src/rea/disasm.js";
import { AGENT_SOURCE } from "../../src/adapters/native/agent.js";

test("Phase 6: synthesizeSignature generates update-resilient ARM64 wildcarded AOB signatures", () => {
  // ARM64 sequence:
  // 0x00: STP x29, x30, [sp, #-0x10]! -> fd 7b bf a9 (stable prologue)
  // 0x04: ADRP x0, #0x4000           -> 20 00 00 b0 (PC-relative page — must wildcard!)
  // 0x08: BL #0x1234                 -> 8d 04 00 94 (PC-relative branch — must wildcard low 3 bytes!)
  // 0x0c: RET                        -> c0 03 5f d6 (stable epilogue)
  const v1 = new Uint8Array([
    0xfd, 0x7b, 0xbf, 0xa9,
    0x20, 0x00, 0x00, 0xb0,
    0x8d, 0x04, 0x00, 0x94,
    0xc0, 0x03, 0x5f, 0xd6,
  ]);
  const sig = synthesizeSignature(v1, { arch: "arm64" });
  assert.equal(sig.pattern, "fd 7b bf a9 ?? ?? ?? ?? ?? ?? ?? 94 c0 03 5f d6");
  assert.equal(sig.fixedBytes, 9);
  assert.equal(sig.wildcardBytes, 7);

  // Simulate an app update where ADRP target moved to another page and BL offset shifted:
  const v2 = new Uint8Array([
    0x00, 0x00, // leading padding
    0xfd, 0x7b, 0xbf, 0xa9,
    0x60, 0x12, 0x00, 0xd0, // moved ADRP page + immlo changed
    0x11, 0x22, 0x01, 0x94, // moved BL target
    0xc0, 0x03, 0x5f, 0xd6,
  ]);
  assert.deepEqual(scan(v2, sig.pattern), [2]);
  assert.equal(toFridaPattern(parsePattern(sig.pattern)), sig.pattern);
});

test("Phase 6: synthesizeSignature generates update-resilient x86_64 wildcarded AOB signatures", () => {
  // x86_64:
  // push rbp (55); mov rbp, rsp (48 89 e5); lea rdi, [rip+0x1234] (48 8d 3d 34 12 00 00); call +0x5678 (e8 78 56 00 00); pop rbp (5d); ret (c3)
  const v1 = new Uint8Array([
    0x55,
    0x48, 0x89, 0xe5,
    0x48, 0x8d, 0x3d, 0x34, 0x12, 0x00, 0x00,
    0xe8, 0x78, 0x56, 0x00, 0x00,
    0x5d, 0xc3,
  ]);
  const sig = synthesizeSignature(v1, { arch: "x64" });
  assert.equal(sig.pattern, "55 48 89 e5 48 8d 3d ?? ?? ?? ?? e8 ?? ?? ?? ?? 5d c3");

  // Simulate binary update where RIP-relative string & CALL target shifted:
  const v2 = new Uint8Array([
    0x90, 0x90,
    0x55,
    0x48, 0x89, 0xe5,
    0x48, 0x8d, 0x3d, 0xaa, 0xbb, 0x01, 0x00,
    0xe8, 0xef, 0xbe, 0x02, 0x00,
    0x5d, 0xc3,
  ]);
  assert.deepEqual(scan(v2, sig.pattern), [2]);
});

test("Phase 6: high-signal string extraction from a stripped binary", () => {
  const strings = parseStringsOutput(`
  10004a10 https://api.example.com/v2/export
  10004a40 noise
  10004b00 setPlaybackRate:
  `);
  assert.equal(strings.length, 2);
  assert.equal(strings[0].offset, "0x10004a10");
  assert.equal(strings[1].value, "setPlaybackRate:");
});

test("Phase 6: the native agent answers the scan-value request bridge.js sends", () => {
  // The one name another part reads: bridge.js sends "scan-value".
  assert.ok(AGENT_SOURCE.includes('what === "scan-value"'));
});
