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
