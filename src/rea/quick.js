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
// the size of the code: about half a second for 216 MB of x86-64 text, and a
// quarter of that for calls and jumps alone.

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

// The targets as a range plus a test: most candidates fall outside [lo, hi],
// and one target (the usual case) needs no Set lookup.
function targetTest(want) {
  const list = [...want];
  let lo = Infinity, hi = -Infinity;
  for (const t of list) { if (t < lo) lo = t; if (t > hi) hi = t; }
  return { lo, hi, one: list.length === 1, t0: list[0] };
}

// A 64K table indexed by two adjacent bytes (b[j] | b[j+1] << 8): 1 = call
// (E8) at j, 2 = jmp (E9) at j, 3 = lea/mov reg, [rip+disp32] with its opcode
// at j (8D/8B/89, then a modrm with mod=00 rm=101), so the REX byte is at j-1.
// One lookup per byte rejects about 97% of positions. Cached per kinds.
const PAIRS = new Map();
function pairTable(call, jump, data) {
  const key = (call ? 1 : 0) | (jump ? 2 : 0) | (data ? 4 : 0);
  let t = PAIRS.get(key);
  if (t) return t;
  t = new Uint8Array(65536);
  for (let n = 0; n < 256; n++) { if (call) t[0xe8 | n << 8] = 1; if (jump) t[0xe9 | n << 8] = 2; }
  if (data) for (const op of [0x8d, 0x8b, 0x89]) for (let m = 0; m < 256; m++) if ((m & 0xc7) === 0x05) t[op | m << 8] = 3;
  PAIRS.set(key, t);
  return t;
}

function scanX64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  const { lo, hi, one, t0 } = targetTest(want);
  const hit = t => t >= lo && t <= hi && (one ? t === t0 : want.has(t));
  const last = to - 5;
  if (!data) {
    // Calls and jumps only: skip from one E8/E9 byte to the next with indexOf.
    if (!call && !jump) return;
    const view = buf.subarray(0, Math.max(0, to - 4));
    let pc = call ? view.indexOf(0xe8, from) : -1, pj = jump ? view.indexOf(0xe9, from) : -1;
    while (pc >= 0 || pj >= 0) {
      let j, isCall;
      if (pj < 0 || (pc >= 0 && pc < pj)) { j = pc; isCall = true; pc = view.indexOf(0xe8, pc + 1); }
      else { j = pj; isCall = false; pj = view.indexOf(0xe9, pj + 1); }
      if (j > last) break;
      const t = j + delta + 5 + (buf[j + 1] | (buf[j + 2] << 8) | (buf[j + 3] << 16) | (buf[j + 4] << 24));
      if (hit(t)) {
        out.push({ at: j + delta, target: t, kind: isCall ? "call" : "jump", insn: isCall ? "call" : "jmp" });
        if (out.length >= limit) return;
      }
    }
    return;
  }
  const T = pairTable(call, jump, data);
  for (let j = from; j <= last; j++) {
    const k = T[buf[j] | (buf[j + 1] << 8)];
    if (k === 0) continue;
    if (k === 3) {
      // [REX] 8D/8B/89 modrm(mod=00 rm=101) disp32: lea/mov reg, [rip+disp32]
      const i = j - 1;
      if (i < from || j > to - 6 || (buf[i] & 0xf0) !== 0x40) continue;
      const t = i + delta + 7 + (buf[j + 2] | (buf[j + 3] << 8) | (buf[j + 4] << 16) | (buf[j + 5] << 24));
      if (hit(t)) {
        out.push({ at: i + delta, target: t, kind: "data", insn: buf[j] === 0x8d ? "lea" : "mov" });
        if (out.length >= limit) return;
      }
    } else {
      const t = j + delta + 5 + (buf[j + 1] | (buf[j + 2] << 8) | (buf[j + 3] << 16) | (buf[j + 4] << 24));
      if (hit(t)) {
        out.push({ at: j + delta, target: t, kind: k === 1 ? "call" : "jump", insn: k === 1 ? "call" : "jmp" });
        if (out.length >= limit) return;
      }
    }
  }
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function scanArm64(buf, from, to, delta, want, allow, out, limit) {
  const data = allow.has("data"), call = allow.has("call"), jump = allow.has("jump");
  const { lo, hi, one, t0 } = targetTest(want);
  const start = from + ((4 - ((from + delta) & 3)) & 3);
  const n = to > start ? Math.floor((to - start) / 4) : 0;
  // Whole words through a Uint32Array (copying the range first in the rare
  // case it isn't 4-byte aligned in memory).
  // A Uint32Array reads in the host's byte order: little-endian on every
  // machine Morse runs on; read word by word anywhere else.
  let W;
  if (!LITTLE_ENDIAN) W = Uint32Array.from({ length: n }, (_, k) => buf.readUInt32LE(start + k * 4));
  else {
    const src = (buf.byteOffset + start) % 4 === 0 ? buf : Buffer.from(buf.subarray(start, start + n * 4));
    W = new Uint32Array(src.buffer, src === buf ? buf.byteOffset + start : src.byteOffset, n);
  }
  const base = start + delta;
  for (let k = 0; k < n; k++) {
    const w = W[k];
    const top6 = w >>> 26;
    if (top6 === 0x25 || top6 === 0x05) { // BL / B
      const isCall = top6 === 0x25;
      if (isCall ? !call : !jump) continue;
      const pc = base + k * 4;
      const t = pc + (((w & 0x3ffffff) << 6) >> 4); // sign-extend imm26, ×4
      if (t >= lo && t <= hi && (one ? t === t0 : want.has(t))) {
        out.push({ at: pc, target: t, kind: isCall ? "call" : "jump", insn: isCall ? "bl" : "b" });
        if (out.length >= limit) return;
      }
      continue;
    }
    if (data && ((w & 0x9f000000) >>> 0) === 0x90000000 && k + 1 < n) { // ADRP
      const pc = base + k * 4, rd = w & 31;
      const imm = (((w >>> 29) & 3) | (((w >>> 5) & 0x7ffff) << 2)) << 11 >> 11; // sign-extend 21 bits
      const page = Math.floor(pc / 4096) * 4096 + imm * 4096;
      const nw = W[k + 1];
      let off = -1;
      if (((nw & 0xffc00000) >>> 0) === 0x91000000 && ((nw >>> 5) & 31) === rd) off = (nw >>> 10) & 0xfff;            // ADD Xd, Xn, #imm
      else if (((nw & 0xffc00000) >>> 0) === 0xf9400000 && ((nw >>> 5) & 31) === rd) off = ((nw >>> 10) & 0xfff) * 8; // LDR Xt, [Xn, #imm]
      if (off >= 0) {
        const t = page + off;
        if (t >= lo && t <= hi && (one ? t === t0 : want.has(t))) {
          out.push({ at: pc, target: t, kind: "data", insn: "adrp" });
          if (out.length >= limit) return;
        }
      }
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
