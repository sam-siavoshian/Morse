// findRefs scans every byte of a binary's code for instructions that point at
// an address. The scan was rewritten to skip most bytes with one table lookup
// (x86-64) and to read whole words (arm64): about 2x faster for a full scan of
// a 216 MB browser on Linux, 5x for calls and jumps alone. The old scan is
// kept here as the reference: same hits, same order, same cut-off. Timed on compiler-like code: calls and jumps alone must be
// at least twice as fast, and a full scan never slower.

import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { findRefs } from "../../src/rea/quick.js";

// ---- the old scan, as it was ------------------------------------------------------
function oldScanX64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  for (let i = from; i + 5 <= to && out.length < limit; i++) {
    const b = buf[i];
    if (data && (b & 0xf0) === 0x40 && i + 7 <= to) {
      const op = buf[i + 1];
      if ((op === 0x8d || op === 0x8b || op === 0x89) && (buf[i + 2] & 0xc7) === 0x05) {
        const t = i + delta + 7 + buf.readInt32LE(i + 3);
        if (want.has(t)) out.push({ at: i + delta, target: t, kind: "data", insn: op === 0x8d ? "lea" : "mov" });
        continue;
      }
    }
    if ((call && b === 0xe8) || (jump && b === 0xe9)) {
      const t = i + delta + 5 + buf.readInt32LE(i + 1);
      if (want.has(t)) out.push({ at: i + delta, target: t, kind: b === 0xe8 ? "call" : "jump", insn: b === 0xe8 ? "call" : "jmp" });
    }
  }
}
function oldScanArm64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  const start = from + ((4 - ((from + delta) & 3)) & 3);
  for (let i = start; i + 4 <= to && out.length < limit; i += 4) {
    const w = buf.readUInt32LE(i), pc = i + delta;
    const top6 = (w & 0xfc000000) >>> 0;
    if ((call || jump) && (top6 === 0x94000000 || top6 === 0x14000000)) {
      const isCall = top6 === 0x94000000;
      if (isCall ? !call : !jump) continue;
      const t = pc + (((w & 0x3ffffff) << 6) >> 4);
      if (want.has(t)) out.push({ at: pc, target: t, kind: isCall ? "call" : "jump", insn: isCall ? "bl" : "b" });
      continue;
    }
    if (data && ((w & 0x9f000000) >>> 0) === 0x90000000 && i + 8 <= to) {
      const rd = w & 31;
      const imm = (((w >>> 29) & 3) | (((w >>> 5) & 0x7ffff) << 2)) << 11 >> 11;
      const page = Math.floor(pc / 4096) * 4096 + imm * 4096;
      const n = buf.readUInt32LE(i + 4);
      let lo = null;
      if (((n & 0xffc00000) >>> 0) === 0x91000000 && ((n >>> 5) & 31) === rd) lo = (n >>> 10) & 0xfff;
      else if (((n & 0xffc00000) >>> 0) === 0xf9400000 && ((n >>> 5) & 31) === rd) lo = ((n >>> 10) & 0xfff) * 8;
      if (lo != null && want.has(page + lo)) out.push({ at: pc, target: page + lo, kind: "data", insn: "adrp" });
    }
  }
}
function oldFindRefs(img, buf, targets, { kinds = ["data", "call", "jump"], limit = 256 } = {}) {
  const want = new Set((Array.isArray(targets) ? targets : [targets]).map(Number));
  const out = [], allow = new Set(kinds);
  for (const seg of img.segments) {
    if (!seg.exec) continue;
    const from = seg.fileOff, to = Math.min(seg.fileOff + seg.fileSize, buf.length), delta = seg.vaddr - seg.fileOff;
    (img.arch === "arm64" ? oldScanArm64 : oldScanX64)(buf, from, to, delta, want, allow, out, limit);
    if (out.length >= limit) break;
  }
  return out;
}

// ---- synthetic code ---------------------------------------------------------------
let seed = 7;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
// Random bytes with x86-64 lea/mov/call/jmp aimed at a few addresses.
function x64Image(size, hot) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = rnd(256);
  const delta = 0x400000 - 0x1000;
  for (let n = 0; n < size / 300; n++) {
    const i = 0x1000 + rnd(size - 0x1010), t = hot[rnd(hot.length)];
    const kind = rnd(3);
    if (kind === 0) { buf[i] = 0x48; buf[i + 1] = [0x8d, 0x8b, 0x89][rnd(3)]; buf[i + 2] = 0x05 | (rnd(8) << 3); buf.writeInt32LE(t - (i + delta + 7), i + 3); }
    else { buf[i] = kind === 1 ? 0xe8 : 0xe9; buf.writeInt32LE(t - (i + delta + 5), i + 1); }
  }
  return { buf, img: { arch: "x86_64", segments: [{ exec: false, fileOff: 0, fileSize: 0x1000, vaddr: 0x3ff000 }, { exec: true, fileOff: 0x1000, fileSize: size - 0x1003, vaddr: 0x400000 }] } };
}
// Machine code as a compiler writes it: common x86-64 instructions back to
// back (moves through the frame, REX prefixes, short jumps, calls, lea/mov
// rip+disp32), a few aimed at `hot`. Random bytes don't look like this: in
// real code REX bytes and opcodes come much more often.
function x64Code(size, hot) {
  const buf = Buffer.alloc(size, 0x90);
  const delta = 0x400000 - 0x1000;
  const far = (j, len) => (rnd(40) ? 0x400000 + rnd(size) : hot[rnd(hot.length)]) - (j + delta + len);
  const ops = [
    [0x48, 0x89, 0x7d, 0xf8], [0x48, 0x8b, 0x45, 0xf8], [0x55], [0x5d], [0xc3], [0x48, 0x89, 0xe5],
    [0x48, 0x83, 0xec, 0x20], [0x85, 0xc0], [0x74, 0x0c], [0x75, 0xf2], [0x0f, 0xb6, 0x07], [0x41, 0x57],
    [0x4c, 0x89, 0xf7], [0x0f, 0x1f, 0x44, 0x00, 0x00], [0x89, 0xc7], [0x31, 0xc0], [0x48, 0x8b, 0x07],
    [0x4c, 0x8d, 0x64, 0x24, 0x08], [0x49, 0x89, 0xc6], [0x8b, 0x47, 0x10],
  ];
  for (let j = 0x1000; j < size - 16;) {
    const r = rnd(24);
    if (r < 20) { const op = ops[r]; for (let k = 0; k < op.length; k++) buf[j + k] = op[k]; j += op.length; }
    else if (r < 22) { buf[j] = r === 20 ? 0xe8 : 0xe9; buf.writeInt32LE(far(j, 5), j + 1); j += 5; }
    else { buf[j] = 0x48; buf[j + 1] = r === 22 ? 0x8d : 0x8b; buf[j + 2] = 0x05; buf.writeInt32LE(far(j, 7), j + 3); j += 7; }
  }
  return { buf, img: { arch: "x86_64", segments: [{ exec: true, fileOff: 0x1000, fileSize: size - 0x1003, vaddr: 0x400000 }] } };
}
// Random words with arm64 BL/B and ADRP+ADD/LDR pairs aimed at a few addresses.
function armImage(size, hot, offset = 0) {
  const raw = Buffer.alloc(size + offset);
  const buf = raw.subarray(offset);   // offset 1-3: a buffer not 4-byte aligned in memory
  for (let i = 0; i < size; i++) buf[i] = rnd(256);
  const base = 0x100000000, fileOff = 0x4000, delta = base - fileOff;
  for (let n = 0; n < size / 400; n++) {
    const i = fileOff + 4 * rnd((size - fileOff - 8) / 4), pc = i + delta, t = hot[rnd(hot.length)];
    if (rnd(2)) {
      const off = ((t - pc) / 4) & 0x3ffffff;
      buf.writeUInt32LE(((rnd(2) ? 0x94000000 : 0x14000000) | off) >>> 0, i);
    } else {
      const rd = rnd(31), pages = Math.floor(t / 4096) - Math.floor(pc / 4096), lo = t % 4096;
      buf.writeUInt32LE((0x90000000 | ((pages & 3) << 29) | (((pages >> 2) & 0x7ffff) << 5) | rd) >>> 0, i);
      buf.writeUInt32LE((0x91000000 | (lo << 10) | (rd << 5) | rd) >>> 0, i + 4);
    }
  }
  return { buf, img: { arch: "arm64", segments: [{ exec: true, fileOff, fileSize: size - fileOff - 1, vaddr: base }] } };
}

const KINDS = [["data", "call", "jump"], ["call"], ["jump"], ["call", "jump"], ["data"]];

test("findRefs on x86-64: the same hits, in the same order, as the old scan", () => {
  const hot = [0x400500, 0x401234, 0x7fff00, 0x500000];
  const { buf, img } = x64Image(1 << 20, hot);
  for (const kinds of KINDS) {
    for (const targets of [[hot[0]], hot, [0x123], [...hot, ...Array.from({ length: 200 }, (_, i) => 0x600000 + i * 17)]]) {
      for (const limit of [3, 256, 100000]) {
        const want = oldFindRefs(img, buf, targets, { kinds, limit });
        assert.deepEqual(findRefs(img, buf, targets, { kinds, limit }), want, `${kinds} ${targets.length} target(s) limit ${limit}`);
      }
    }
  }
  assert.ok(oldFindRefs(img, buf, hot, { limit: 1e6 }).length > 1000, "(the synthetic code holds plenty of references)");
});

test("findRefs on arm64: the same hits as the old scan, aligned in memory or not", () => {
  const hot = [0x100004000 + 0x2340, 0x100010010, 0x1000ff000];
  for (const offset of [0, 1, 2, 3]) {
    const { buf, img } = armImage(1 << 20, hot, offset);
    for (const kinds of KINDS) {
      for (const targets of [[hot[0]], hot, [0x10]]) {
        for (const limit of [3, 100000]) {
          assert.deepEqual(findRefs(img, buf, targets, { kinds, limit }), oldFindRefs(img, buf, targets, { kinds, limit }), `offset ${offset} ${kinds} ${targets.length} limit ${limit}`);
        }
      }
    }
  }
  const { buf, img } = armImage(1 << 20, hot);
  const all = findRefs(img, buf, hot, { limit: 1e6 });
  assert.ok(all.filter((r) => r.kind === "data").length > 300 && all.filter((r) => r.kind !== "data").length > 300, "(the synthetic code holds plenty of references of each kind)");
});

test("findRefs on compiler-like x86-64: the same hits as the old scan", () => {
  const hot = [0x400500, 0x480000];
  const { buf, img } = x64Code(4 << 20, hot);
  for (const kinds of KINDS) for (const limit of [3, 1e6]) {
    assert.deepEqual(findRefs(img, buf, hot, { kinds, limit }), oldFindRefs(img, buf, hot, { kinds, limit }), `${kinds} limit ${limit}`);
  }
  assert.ok(oldFindRefs(img, buf, hot, { limit: 1e6 }).length > 1000, "(plenty of references)");
});

test("findRefs is clearly faster than the old scan (timed side by side)", () => {
  // 8 MB of code (it was 24): what is compared is the ratio of the two scans over the same bytes.
  const { buf, img } = x64Code(8 << 20, [0x400500]);
  // Old and new take turns, so a busy machine slows both alike; the middle of 7.
  const time = (fn) => { const t = performance.now(); fn(); return performance.now() - t; };
  const side = (kinds) => {
    const before = [], now = [];
    for (let i = 0; i < 7; i++) {
      before.push(time(() => oldFindRefs(img, buf, [0x400500], { kinds, limit: 1e6 })));
      now.push(time(() => findRefs(img, buf, [0x400500], { kinds, limit: 1e6 })));
    }
    return [before, now].map((a) => a.sort((x, y) => x - y)[3]);
  };
  // Calls and jumps alone skip from one E8/E9 to the next: 5x here, on any CPU.
  const [b1, n1] = side(["call", "jump"]);
  assert.ok(n1 < b1 * 0.5, `call,jump: ${n1.toFixed(0)} ms, the old scan ${b1.toFixed(0)} ms`);
  // A full scan still looks at each byte; how much faster depends on the CPU
  // (2x on a Linux desktop, 1.2x on CI's Windows runner), but never slower.
  const [b2, n2] = side(["data", "call", "jump"]);
  assert.ok(n2 < b2, `data,call,jump: ${n2.toFixed(0)} ms, the old scan ${b2.toFixed(0)} ms`);
});
