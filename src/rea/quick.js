// The quick code index: what Morse can learn about a binary in seconds by
// reading it directly, for the binaries REA's decompiler can't take whole (a
// browser's 300 MB executable runs Ghidra out of memory here) or when no
// decompiler is set up. It answers the questions that lead from a behaviour to
// code — "which code uses this string?", "what calls this address?", "which
// function is this address in?" — and leaves reading the code to REA (one
// function at a time, see code.js).
//
//   findStrings(img, buf, text, {limit})        → [{ address, string, exact }]
//   findRefs(img, buf, targets, {kinds, limit}) → [{ at, target, kind }]
//   containingFunction(img, buf, address)       → { start, end?, source } | null
//
// References are found by decoding, at every byte (x86-64) or word (arm64) of
// the executable segments, the instruction forms that encode an absolute
// target: RIP-relative LEA/MOV and rel32 CALL/JMP on x86-64; ADRP+ADD/LDR pairs
// and BL/B on arm64. A hit is a candidate (scanning ignores instruction
// boundaries), so callers confirm it at runtime or with REA. It is linear in
// the size of the code: about a second for 240 MB of x86-64 text.

import { readImage } from "./image.js";

export { readImage };

// The C strings in non-executable segments that contain `text`, each at the
// address code would point at: the string's start, and also the text's own
// position when it ends the string (linkers merge "Tab.NewTab" and "NewTab").
// `exact` marks a string equal to the text; exact ones come first, then the
// shortest.
export function findStrings(img, buf, text, { limit = 64, scanLimit = 8192 } = {}) {
  const needle = Buffer.from(String(text), "utf8");
  if (!needle.length) return [];
  const out = [], seen = new Set();
  const add = (seg, at, end) => {
    const address = at - seg.fileOff + seg.vaddr;
    if (seen.has(address) || out.length >= scanLimit) return;
    seen.add(address);
    const string = buf.subarray(at, end).toString("utf8");
    out.push({ address, string, exact: string === String(text) });
  };
  for (const seg of img.segments) {
    if (seg.exec || out.length >= scanLimit) continue;
    const segEnd = Math.min(seg.fileOff + seg.fileSize, buf.length);
    let p = seg.fileOff;
    while (out.length < scanLimit && (p = buf.indexOf(needle, p)) >= 0 && p < segEnd) {
      let s = p, e = p + needle.length;
      while (s > seg.fileOff && buf[s - 1] !== 0 && p - s < 4096) s--;
      while (e < segEnd && buf[e] !== 0 && e - p < 4096) e++;
      if (e < segEnd && buf[e] === 0) {
        add(seg, s, e);                                  // the C string the text is in
        if (s !== p && p + needle.length === e) add(seg, p, e); // linkers share tails: "Tab.NewTab" holds "NewTab"
      }
      p += 1;
    }
  }
  // Exact strings first, then the shortest: the likeliest to be what was meant.
  return out.sort((a, b) => (b.exact - a.exact) || (a.string.length - b.string.length)).slice(0, limit);
}

// Code that refers to any of `targets` (addresses). kinds: data (lea/mov/adr),
// call, jump; default all. Bounded by `limit`.
export function findRefs(img, buf, targets, { kinds = ["data", "call", "jump"], limit = 256 } = {}) {
  const want = new Set((Array.isArray(targets) ? targets : [targets]).map(Number));
  const out = [];
  const allow = new Set(kinds);
  for (const seg of img.segments) {
    if (!seg.exec) continue;
    const from = seg.fileOff, to = Math.min(seg.fileOff + seg.fileSize, buf.length), delta = seg.vaddr - seg.fileOff;
    if (img.arch === "arm64") scanArm64(buf, from, to, delta, want, allow, out, limit);
    else scanX64(buf, from, to, delta, want, allow, out, limit);
    if (out.length >= limit) break;
  }
  return out;
}

function scanX64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  for (let i = from; i + 5 <= to && out.length < limit; i++) {
    const b = buf[i];
    if (data && (b & 0xf0) === 0x40 && i + 7 <= to) {
      // [REX] 8D/8B/89 modrm(mod=00 rm=101) disp32: lea/mov reg, [rip+disp32]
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

function scanArm64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  const start = from + ((4 - ((from + delta) & 3)) & 3);
  for (let i = start; i + 4 <= to && out.length < limit; i += 4) {
    const w = buf.readUInt32LE(i), pc = i + delta;
    const top6 = (w & 0xfc000000) >>> 0;
    if ((call || jump) && (top6 === 0x94000000 || top6 === 0x14000000)) {
      const isCall = top6 === 0x94000000;
      if (isCall ? !call : !jump) continue;
      const t = pc + (((w & 0x3ffffff) << 6) >> 4); // sign-extend imm26, ×4
      if (want.has(t)) out.push({ at: pc, target: t, kind: isCall ? "call" : "jump", insn: isCall ? "bl" : "b" });
      continue;
    }
    if (data && ((w & 0x9f000000) >>> 0) === 0x90000000 && i + 8 <= to) { // ADRP
      const rd = w & 31;
      const imm = (((w >>> 29) & 3) | (((w >>> 5) & 0x7ffff) << 2)) << 11 >> 11; // sign-extend 21 bits
      const page = Math.floor(pc / 4096) * 4096 + imm * 4096;
      const n = buf.readUInt32LE(i + 4);
      let lo = null;
      if (((n & 0xffc00000) >>> 0) === 0x91000000 && ((n >>> 5) & 31) === rd) lo = (n >>> 10) & 0xfff;              // ADD Xd, Xn, #imm
      else if (((n & 0xffc00000) >>> 0) === 0xf9400000 && ((n >>> 5) & 31) === rd) lo = ((n >>> 10) & 0xfff) * 8;   // LDR Xt, [Xn, #imm]
      if (lo != null && want.has(page + lo)) out.push({ at: pc, target: page + lo, kind: "data", insn: "adrp" });
    }
  }
}

// The function an address is in. The image's own function-start table first
// (exact when it covers the address); otherwise a guess from the code's shape:
// the nearest preceding aligned address after inter-function padding that
// starts like a function. A guess says so (`source: "guess"`), and should be
// confirmed (REA disassembly of that range, or a runtime observe).
export function containingFunction(img, buf, address, { maxBack = 1 << 16 } = {}) {
  const starts = img.functionStarts();
  let lo = 0, hi = starts.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (starts[mid].start <= address) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  if (best >= 0) {
    const f = starts[best];
    const end = f.end ?? starts[best + 1]?.start;
    if (f.end != null ? address < f.end : end != null && address < end && address - f.start < maxBack) {
      return { start: f.start, ...(end != null && { end }), source: "unwind-table" };
    }
  }
  if (img.arch !== "x86_64") return null;
  const off = img.toFile(address);
  if (off == null) return null;
  for (let a = off & ~15; a > off - maxBack && a > 0; a -= 16) {
    const before = buf[a - 1];
    // Compilers pad between functions (int3 for clang, nop or zero for others):
    // an aligned address after two padding bytes, or after one plus a usual
    // prologue, starts a function.
    const padded = before === 0xcc && buf[a - 2] === 0xcc;
    if (padded || ((before === 0xcc || before === 0xc3 || before === 0x90 || before === 0x00) && looksLikeEntry(buf, a))) {
      return { start: img.toVaddr(a), source: "guess" };
    }
  }
  return null;
}

function looksLikeEntry(buf, a) {
  const b0 = buf[a], b1 = buf[a + 1], b2 = buf[a + 2];
  if (b0 === 0xf3 && b1 === 0x0f && b2 === 0x1e && buf[a + 3] === 0xfa) return true;      // endbr64
  if (b0 === 0x55) return true;                                                          // push rbp
  if (b0 === 0x41 && b1 >= 0x54 && b1 <= 0x57) return true;                              // push r12-r15
  if (b0 >= 0x53 && b0 <= 0x57) return true;                                             // push rbx/rsi/rdi…
  if (b0 === 0x48 && (b1 === 0x83 || b1 === 0x81) && b2 === 0xec) return true;           // sub rsp, imm
  if (b0 === 0x48 && b1 === 0x89 && (b2 & 0xc7) === 0x44 && buf[a + 3] === 0x24) return true; // mov [rsp+x], reg
  return false;
}
