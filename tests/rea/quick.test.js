// The quick code index and image reader, on a compiled binary (when there is a
// C compiler) and on hand-built instruction words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readImage, findStrings, findRefs, containingFunction } from "../../src/rea/quick.js";

const SRC = fileURLToPath(new URL("../adapters/fixtures/tally.c", import.meta.url));
const haveCC = (() => { try { execFileSync("cc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("ELF: strings → references → the function, from the binary alone", { skip: (process.platform !== "linux" && "builds an ELF program (Linux)") || (!haveCC && "no C compiler") }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-quick-"));
  try {
    const exe = path.join(dir, "tally");
    execFileSync("cc", ["-O2", "-o", exe, SRC]);
    execFileSync("strip", ["-s", exe]);
    const buf = await fs.readFile(exe);
    const img = readImage(buf);
    assert.equal(img.format, "elf");
    assert.equal(img.imageBase, 0, "a PIE's image base");
    assert.ok(img.functionStarts().length > 3, "function starts from .eh_frame_hdr");
    const strs = findStrings(img, buf, "price: ");
    assert.equal(strs.length, 1);
    assert.equal(strs[0].string, "price: %d\n");
    const refs = findRefs(img, buf, strs.map(s => s.address), { kinds: ["data"] });
    assert.equal(refs.length, 1, "one instruction loads the string");
    const fn = containingFunction(img, buf, refs[0].at);
    assert.equal(fn.source, "unwind-table");
    assert.ok(fn.start <= refs[0].at && refs[0].at < fn.end);
    const callers = findRefs(img, buf, [fn.start], { kinds: ["call", "jump"] });
    assert.ok(Array.isArray(callers));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("strings: a linker-merged tail is found as its own string", () => {
  const data = Buffer.from("\0Tab.NewTab\0other\0", "latin1");
  const img = { segments: [{ exec: false, fileOff: 0, vaddr: 0x1000, fileSize: data.length }] };
  const s = findStrings(img, data, "NewTab");
  assert.deepEqual(s.map(x => [x.address, x.string, x.exact]), [[0x1005, "NewTab", true], [0x1001, "Tab.NewTab", false]]);
});

test("x86-64: RIP-relative lea and rel32 call are found", () => {
  // at 0x2000: lea rsi,[rip+0x10] → 0x2017 ; at 0x2007: call rel32 → 0x2100
  const code = Buffer.from([0x48, 0x8d, 0x35, 0x10, 0, 0, 0, 0xe8, 0xf4, 0x00, 0, 0, 0xc3]);
  const img = { arch: "x86_64", segments: [{ exec: true, fileOff: 0, vaddr: 0x2000, fileSize: code.length }] };
  assert.deepEqual(findRefs(img, code, [0x2017]).map(r => [r.at, r.insn]), [[0x2000, "lea"]]);
  assert.deepEqual(findRefs(img, code, [0x2100]).map(r => [r.at, r.kind]), [[0x2007, "call"]]);
});

test("arm64: ADRP+ADD pairs and BL are found", () => {
  // 0x10000: adrp x0, #0x2000 (page 0x12000); 0x10004: add x0, x0, #0x34 → 0x12034; 0x10008: bl +0x100 → 0x10108
  const adrp = (0x90000000 | (2 << 29)) >>> 0;              // immlo=2, immhi=0 → +2 pages, x0
  const add = 0x91000000 | (0x34 << 10) | (0 << 5) | 0;
  const bl = 0x94000000 | (0x100 >> 2);
  const code = Buffer.alloc(12);
  code.writeUInt32LE(adrp >>> 0, 0); code.writeUInt32LE(add >>> 0, 4); code.writeUInt32LE(bl >>> 0, 8);
  const img = { arch: "arm64", segments: [{ exec: true, fileOff: 0, vaddr: 0x10000, fileSize: 12 }] };
  assert.deepEqual(findRefs(img, code, [0x12034]).map(r => [r.at, r.insn]), [[0x10000, "adrp"]]);
  assert.deepEqual(findRefs(img, code, [0x10108]).map(r => [r.at, r.insn]), [[0x10008, "bl"]]);
});

test("readImage refuses what it doesn't read", () => {
  assert.equal(readImage(Buffer.alloc(10)), null);
  assert.equal(readImage(Buffer.from("not an executable at all, just some text that is long enough to read".repeat(2))), null);
});
