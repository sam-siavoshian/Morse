// Windows .lnk parsing, enough to learn what an app a shortcut starts. Pure
// (operates on a Buffer), so Windows discovery is testable on Linux CI.
//
// Salvaged from v1 daemon/apps.js (parseLnk/idListPath) and trimmed to the
// target-discovery need: the target path and the Squirrel --processStart args.

const LNK_CLSID = "0114020000000000c000000000000046";

function idListPath(buf, at, end) {
  const parts = [];
  while (at + 2 <= end) {
    const size = buf.readUInt16LE(at);
    if (size < 2 || at + size > end) break;
    const type = buf[at + 2];
    if ((type & 0x70) === 0x20) {
      parts.splice(0, parts.length, buf.toString("latin1", at + 3, at + 6).replace(/\0.*$/, "").replace(/\\$/, ""));
    } else if ((type & 0x70) === 0x30) {
      const uni = !!(type & 0x04);
      let e = at + 14;
      while (e + (uni ? 1 : 0) < at + size && (buf[e] || (uni && buf[e + 1]))) e += uni ? 2 : 1;
      let name = uni ? buf.toString("utf16le", at + 14, e) : buf.toString("latin1", at + 14, e);
      const inItem = at + 14 < at + size ? buf.subarray(at + 14, at + size).indexOf(Buffer.from([0x04, 0x00, 0xef, 0xbe])) : -1;
      const ext = inItem < 0 ? -1 : at + 14 + inItem;
      if (ext > 0 && ext - 4 >= at && ext < at + size) {
        const block = ext - 4, version = buf.readUInt16LE(block + 2), blockEnd = block + buf.readUInt16LE(block);
        const off = block + (version >= 9 ? 46 : version >= 8 ? 42 : version >= 7 ? 38 : 20);
        let n = off;
        while (n + 1 < blockEnd && (buf[n] || buf[n + 1])) n += 2;
        const long = buf.toString("utf16le", off, n);
        if (long && /^[^\x00-\x1f]+$/.test(long)) name = long;
      }
      if (parts.length) parts.push(name);
    }
    at += size;
  }
  return parts.length > 1 ? parts.join("\\") : null;
}

// { target, name?, relativePath?, workingDir?, arguments?, icon? }, or null.
export function parseLnk(buf) {
  if (!buf || buf.length < 0x4c || buf.readUInt32LE(0) !== 0x4c || buf.toString("hex", 4, 20) !== LNK_CLSID) return null;
  try {
    const flags = buf.readUInt32LE(0x14);
    const unicode = !!(flags & 0x80);
    const cstr = (at, end = buf.length) => { let e = at; while (e < end && buf[e]) e++; return buf.toString("latin1", at, e); };
    const wstr = (at, end = buf.length) => { let e = at; while (e + 1 < end && (buf[e] || buf[e + 1])) e += 2; return buf.toString("utf16le", at, e); };
    let at = 0x4c, target = null;
    if (flags & 0x01) {
      const size = buf.readUInt16LE(at);
      target = idListPath(buf, at + 2, at + 2 + size);
      at += 2 + size;
    }
    if (flags & 0x02) {
      const size = buf.readUInt32LE(at), header = buf.readUInt32LE(at + 4), info = buf.readUInt32LE(at + 8);
      if (info & 0x01) {
        const end = at + size, uni = header >= 0x24;
        const base = uni && buf.readUInt32LE(at + 28) ? wstr(at + buf.readUInt32LE(at + 28), end) : cstr(at + buf.readUInt32LE(at + 16), end);
        const suffix = uni && buf.readUInt32LE(at + 32) ? wstr(at + buf.readUInt32LE(at + 32), end) : cstr(at + buf.readUInt32LE(at + 24), end);
        target = (base + (suffix && !base.endsWith("\\") ? "\\" : "") + suffix) || target;
      }
      at += size;
    }
    const out = { target };
    for (const [bit, key] of [[0x04, "name"], [0x08, "relativePath"], [0x10, "workingDir"], [0x20, "arguments"], [0x40, "icon"]]) {
      if (!(flags & bit)) continue;
      const n = buf.readUInt16LE(at);
      at += 2;
      out[key] = unicode ? buf.toString("utf16le", at, at + 2 * n) : buf.toString("latin1", at, at + n);
      at += unicode ? 2 * n : n;
    }
    while (at + 8 <= buf.length) {
      const size = buf.readUInt32LE(at);
      if (size < 8 || at + size > buf.length) break;
      if (buf.readUInt32LE(at + 4) === 0xa0000001 && size >= 0x314 && (flags & 0x200)) {
        const t = wstr(at + 8 + 260, at + 8 + 260 + 520) || cstr(at + 8, at + 8 + 260);
        if (t) out.target = t;
      }
      at += size;
    }
    return out;
  } catch { return null; }
}

// What a Squirrel shortcut starts: Update.exe --processStart "Discord.exe".
export function processStartOf(args) {
  return String(args || "").match(/--processStart(?:=|\s+)(?:"([^"]+)"|(\S+))/i)?.slice(1).find(Boolean) || null;
}
