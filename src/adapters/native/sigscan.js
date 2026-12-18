// Byte-pattern (signature) scanning.
//
// Stripped native apps have no symbol for the function a mod wants, and the
// offset moves on every point release. A signature — a run of opcode bytes
// with the volatile bytes (embedded addresses, relocated offsets) wildcarded
// — pins the same function across minor revisions by what its code *is*.
//
// This module is pure: it parses patterns, normalises them to the syntax
// Frida's Memory.scanSync takes (the native adapter sends every signature
// through toFridaPattern(), so IDA-style single "?" wildcards work), and can
// search a buffer (a file read from disk) with the same semantics.

// Pattern syntax (IDA / x64dbg style): space-separated bytes, each a two-hex-
// digit byte or a wildcard ("??" or "?"). Case-insensitive. Examples:
//   "48 8B ?? ?? ?? ?? E8"      "55 48 89 E5"      "FF 15 ? ? ? ?"
export function parsePattern(text) {
  if (typeof text !== "string") throw new TypeError("pattern must be a string");
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error("empty pattern");
  const bytes = new Uint8Array(tokens.length);
  const mask = new Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "??" || tok === "?") { bytes[i] = 0; mask[i] = false; continue; }
    if (!/^[0-9a-fA-F]{2}$/.test(tok)) throw new Error(`bad pattern token "${tok}" at position ${i}`);
    bytes[i] = parseInt(tok, 16);
    mask[i] = true;
  }
  if (!mask.some(Boolean)) throw new Error("pattern is all wildcards");
  return { bytes, mask, length: tokens.length };
}

// Normalise any input (string or already-parsed) to a pattern object.
export function asPattern(p) {
  return p && p.bytes instanceof Uint8Array && Array.isArray(p.mask) ? p : parsePattern(p);
}

// All match offsets of `pattern` in `buf`. `limit` caps how many to return
// (default: all). `from`/`to` bound the search window within the buffer.
export function scan(buf, pattern, { limit = Infinity, from = 0, to = buf.length } = {}) {
  const { bytes, mask, length } = asPattern(pattern);
  const out = [];
  const end = Math.min(to, buf.length) - length;
  // First fixed (non-wildcard) byte: lets us skip positions cheaply instead of
  // comparing from index 0 every time. Common case — patterns start with a
  // fixed opcode — so this turns a section scan from slow to fine.
  const firstFixed = mask.indexOf(true);
  const anchor = bytes[firstFixed];

  for (let i = Math.max(0, from); i <= end; i++) {
    if (buf[i + firstFixed] !== anchor) continue;
    let ok = true;
    for (let j = 0; j < length; j++) {
      if (mask[j] && buf[i + j] !== bytes[j]) { ok = false; break; }
    }
    if (ok) {
      out.push(i);
      if (out.length >= limit) break;
    }
  }
  return out;
}

// The string Frida's Memory.scan / Module.scan take: lowercase hex bytes,
// wildcards as "??". Round-trips with parsePattern.
export function toFridaPattern(pattern) {
  const { bytes, mask, length } = asPattern(pattern);
  const parts = new Array(length);
  for (let i = 0; i < length; i++) parts[i] = mask[i] ? bytes[i].toString(16).padStart(2, "0") : "??";
  return parts.join(" ");
}

/**
 * Synthesize an update-resilient AOB signature from raw machine code bytes by
 * wildcarding PC-relative displacements and relocated immediates while keeping
 * stable opcode & register encoding bytes intact.
 *
 * Supports:
 * - "arm64" / "aarch64": 32-bit LE instructions (masks B/BL, ADRP/ADR, CBZ/CBNZ, B.cond, LDR literal)
 * - "x64" / "x86_64": variable-length instructions (masks CALL/JMP rel32, Jcc rel32, RIP-relative LEA/MOV/CALL/JMP)
 */
export function synthesizeSignature(input, { arch = "arm64", maxBytes = 32 } = {}) {
  const buf = input instanceof Uint8Array
    ? input
    : Buffer.isBuffer(input)
      ? new Uint8Array(input)
      : parsePattern(String(input)).bytes;
  const len = Math.min(buf.length, maxBytes);
  if (len === 0) throw new Error("empty bytes for signature synthesis");
  const mask = new Array(len).fill(true);
  const normArch = String(arch || "arm64").toLowerCase();

  if (normArch === "arm64" || normArch === "aarch64") {
    const alignedLen = len - (len % 4);
    for (let i = 0; i < alignedLen; i += 4) {
      const insn = (buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24)) >>> 0;
      const isBranch = (insn & 0x7c000000) === 0x14000000;       // B / BL imm26
      const isAdrpOrAdr = (insn & 0x1f000000) === 0x10000000;    // ADR / ADRP (immlo in byte 3, immhi in bytes 0..2)
      const isCondBranch = (insn & 0xfe000000) === 0x54000000 || (insn & 0x7e000000) === 0x34000000; // B.cond / CBZ / CBNZ
      const isLdrLit = (insn & 0x3b000000) === 0x18000000;       // LDR (literal) PC-relative
      if (isAdrpOrAdr) {
        mask[i] = false; mask[i + 1] = false; mask[i + 2] = false; mask[i + 3] = false;
      } else if (isBranch || isCondBranch || isLdrLit) {
        mask[i] = false; mask[i + 1] = false; mask[i + 2] = false;
      }
    }
  } else if (normArch === "x64" || normArch === "x86_64" || normArch === "amd64") {
    let i = 0;
    while (i < len) {
      const b = buf[i];
      // CALL rel32 (E8) / JMP rel32 (E9)
      if ((b === 0xe8 || b === 0xe9) && i + 5 <= len) {
        mask[i + 1] = false; mask[i + 2] = false; mask[i + 3] = false; mask[i + 4] = false;
        i += 5;
        continue;
      }
      // Jcc rel32 (0F 80..8F)
      if (b === 0x0f && i + 6 <= len && buf[i + 1] >= 0x80 && buf[i + 1] <= 0x8f) {
        mask[i + 2] = false; mask[i + 3] = false; mask[i + 4] = false; mask[i + 5] = false;
        i += 6;
        continue;
      }
      // FF 15 / FF 25 disp32 (CALL/JMP [RIP + disp32])
      if (b === 0xff && i + 6 <= len && (buf[i + 1] === 0x15 || buf[i + 1] === 0x25)) {
        mask[i + 2] = false; mask[i + 3] = false; mask[i + 4] = false; mask[i + 5] = false;
        i += 6;
        continue;
      }
      // REX (40..4F) + LEA/MOV/CMP (8D/8B/89/3B/39/85) + ModRM with mod=00, rm=101 (RIP-relative)
      if (b >= 0x40 && b <= 0x4f && i + 7 <= len &&
          (buf[i + 1] === 0x8d || buf[i + 1] === 0x8b || buf[i + 1] === 0x89 || buf[i + 1] === 0x3b || buf[i + 1] === 0x39) &&
          (buf[i + 2] & 0xc7) === 0x05) {
        mask[i + 3] = false; mask[i + 4] = false; mask[i + 5] = false; mask[i + 6] = false;
        i += 7;
        continue;
      }
      i += 1;
    }
  }

  const parts = new Array(len);
  let fixedBytes = 0;
  let wildcardBytes = 0;
  for (let k = 0; k < len; k++) {
    if (mask[k]) {
      parts[k] = buf[k].toString(16).padStart(2, "0");
      fixedBytes++;
    } else {
      parts[k] = "??";
      wildcardBytes++;
    }
  }
  return {
    pattern: parts.join(" "),
    arch: normArch,
    length: len,
    fixedBytes,
    wildcardBytes,
  };
}
