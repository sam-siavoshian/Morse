// Info.plist parsing, without a dependency. XML plists and the binary
// ("bplist00") form many macOS apps ship. Pure functions over text/Buffers, so
// a macOS app's metadata is parsed from a fixture tree on Linux CI.
//
// Salvaged verbatim-in-spirit from v1 daemon/apps.js (parsePlist,
// parseBinaryPlist), kept in one place for the targets area.

const unxml = s => s
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// XML plist → a flat object of the top-level <dict>'s keys.
export function parsePlist(text) {
  const out = {};
  const open = text.indexOf("<dict>"), close = text.lastIndexOf("</dict>");
  const dict = open >= 0 && close > open ? text.slice(open + 6, close) : "";
  const re = /<key>([^<]*)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\s*\/>|<integer>([^<]*)<\/integer>)/g;
  let m, depth = 0, last = 0;
  while ((m = re.exec(dict))) {
    const between = dict.slice(last, m.index);
    depth += (between.match(/<dict>/g) || []).length - (between.match(/<\/dict>/g) || []).length;
    last = m.index + m[0].length;
    if (depth > 0) continue; // only the top-level dict's keys
    out[m[1]] = m[2] != null ? unxml(m[2]) : m[3] ? m[3] === "true" : Number(m[4]);
  }
  return out;
}

// Binary plist ("bplist00"): objects, then an offset table, then a 32-byte
// trailer. Dicts/arrays/strings/numbers/booleans/dates(ISO)/data(Buffer);
// anything malformed returns null rather than throwing.
export function parseBinaryPlist(buf) {
  if (!buf || buf.length < 40 || buf.toString("latin1", 0, 8) !== "bplist00") return null;
  try {
    const t = buf.length - 32;
    const offSize = buf[t + 6], refSize = buf[t + 7];
    const count = Number(buf.readBigUInt64BE(t + 8));
    const top = Number(buf.readBigUInt64BE(t + 16));
    const table = Number(buf.readBigUInt64BE(t + 24));
    if (!offSize || !refSize || offSize > 8 || refSize > 8 || top >= count || table + count * offSize > t) return null;
    const uint = (at, n) => {
      if (at + n > buf.length) throw new RangeError("past the end");
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + buf[at + i];
      return v;
    };
    let visits = 0;
    const obj = (i, depth) => {
      if (i >= count || depth > 32 || ++visits > 50000) throw new RangeError("bad reference");
      const at = uint(table + i * offSize, offSize);
      const marker = uint(at, 1), hi = marker >> 4, lo = marker & 15;
      const sized = () => {
        if (lo !== 15) return [lo, at + 1];
        const n = 1 << (uint(at + 1, 1) & 15);
        return [uint(at + 2, n), at + 2 + n];
      };
      const refs = (start, n) => Array.from({ length: n }, (_, k) => uint(start + k * refSize, refSize));
      switch (hi) {
        case 0x0: return lo === 8 ? false : lo === 9 ? true : null;
        case 0x1: return lo === 3 ? Number(buf.readBigInt64BE(at + 1)) : uint(at + 1, 1 << lo);
        case 0x2: return lo === 2 ? buf.readFloatBE(at + 1) : buf.readDoubleBE(at + 1);
        case 0x3: return new Date((978307200 + buf.readDoubleBE(at + 1)) * 1000).toISOString();
        case 0x4: { const [n, s] = sized(); return Buffer.from(buf.subarray(s, s + n)); }
        case 0x5: { const [n, s] = sized(); return buf.toString("latin1", s, s + n); }
        case 0x6: { const [n, s] = sized(); return Buffer.from(buf.subarray(s, s + 2 * n)).swap16().toString("utf16le"); }
        case 0xA: { const [n, s] = sized(); return refs(s, n).map(r => obj(r, depth + 1)); }
        case 0xD: {
          const [n, s] = sized();
          const keys = refs(s, n), vals = refs(s + n * refSize, n), out = {};
          keys.forEach((k, j) => { out[obj(k, depth + 1)] = obj(vals[j], depth + 1); });
          return out;
        }
        default: return null;
      }
    };
    return obj(top, 0);
  } catch { return null; }
}

// A plist buffer in either form → object, or null.
export function parsePlistBuffer(buf) {
  if (!buf) return null;
  if (buf.subarray(0, 6).toString("latin1") === "bplist") return parseBinaryPlist(buf);
  return parsePlist(buf.toString("utf8"));
}
