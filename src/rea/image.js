// The load layout of an executable image, read from its own headers: where
// each segment sits in the file and in memory, the preferred image base, and
// the function-start table the toolchain left in it (ELF .eh_frame_hdr, PE
// .pdata, Mach-O LC_FUNCTION_STARTS). Pure parsing of a Buffer, no I/O.
//
// This is what the quick code index (quick.js) stands on when a binary is too
// large for REA's decompiler, and what maps a static address (REA's, or one
// read from the file) to an offset from the module base in a running process:
//
//   runtime address = module base + (static address − image base)
//
// That holds for every format: the loader maps the lowest segment at the module
// base and keeps the segments' relative layout.
//
//   readImage(buf)           → Image | null   (64-bit ELF / PE32+ / Mach-O, x86-64 or arm64)
//   image.toVaddr(fileOff)   → vaddr | null
//   image.toFile(vaddr)      → file offset | null
//   image.functionStarts()   → sorted [{ start, end? }] (cached; may be empty)

const PAGE = 0x1000;

export function readImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  try {
    if (buf.readUInt32BE(0) === 0x7f454c46) return elf(buf);
    if (buf.readUInt16LE(0) === 0x5a4d) return pe(buf);
    const m = buf.readUInt32LE(0);
    if (m === 0xfeedfacf) return macho(buf, 0);
    if (buf.readUInt32BE(0) === 0xcafebabe) return fat(buf);
  } catch { /* truncated or malformed: not an image we can read */ }
  return null;
}

function finish(img) {
  img.segments.sort((a, b) => a.vaddr - b.vaddr);
  img.toVaddr = off => {
    const s = img.segments.find(s => off >= s.fileOff && off < s.fileOff + s.fileSize);
    return s ? off - s.fileOff + s.vaddr : null;
  };
  img.toFile = va => {
    const s = img.segments.find(s => va >= s.vaddr && va < s.vaddr + s.fileSize);
    return s ? va - s.vaddr + s.fileOff : null;
  };
  let starts = null;
  img.functionStarts = () => (starts ??= dedupeStarts(img.readStarts()));
  return img;
}

function dedupeStarts(list) {
  list.sort((a, b) => a.start - b.start);
  const out = [];
  for (const f of list) if (!out.length || out[out.length - 1].start !== f.start) out.push(f);
  return out;
}

// ---- ELF (64-bit little-endian) ---------------------------------------------

const EM = { 62: "x86_64", 183: "arm64" };

function elf(buf) {
  if (buf[4] !== 2 || buf[5] !== 1) return null; // ELFCLASS64, little-endian only
  const u64 = o => Number(buf.readBigUInt64LE(o));
  const arch = EM[buf.readUInt16LE(0x12)] || null;
  const phoff = u64(0x20), phentsize = buf.readUInt16LE(0x36), phnum = buf.readUInt16LE(0x38);
  const segments = [];
  let ehHdr = null;
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    const type = buf.readUInt32LE(o), flags = buf.readUInt32LE(o + 4);
    const seg = { fileOff: u64(o + 8), vaddr: u64(o + 16), fileSize: u64(o + 32), memSize: u64(o + 40), exec: !!(flags & 1), write: !!(flags & 2) };
    if (type === 1) segments.push(seg);
    if (type === 0x6474e550) ehHdr = seg; // PT_GNU_EH_FRAME
  }
  if (!segments.length) return null;
  const base = Math.min(...segments.map(s => s.vaddr)) & ~(PAGE - 1);
  const img = { format: "elf", arch, imageBase: base, segments, pie: buf.readUInt16LE(0x10) === 3 };
  img.readStarts = () => (ehHdr ? ehFrameStarts(buf, img, ehHdr) : []);
  return finish(img);
}

// .eh_frame_hdr's binary-search table: (initial location, FDE address) pairs,
// in the near-universal datarel|sdata4 encoding. The FDE gives the length when
// its pc_begin is pcrel|sdata4 (checked against the table, not assumed).
function ehFrameStarts(buf, img, hdr) {
  const o = hdr.fileOff;
  if (buf[o] !== 1) return [];
  const ptrEnc = buf[o + 1], countEnc = buf[o + 2], tableEnc = buf[o + 3];
  if (tableEnc !== 0x3b || countEnc !== 0x03 || (ptrEnc & 0x0f) !== 0x0b) return [];
  const count = buf.readUInt32LE(o + 8);
  const out = [];
  for (let i = 0, p = o + 12; i < count && p + 8 <= buf.length; i++, p += 8) {
    const start = hdr.vaddr + buf.readInt32LE(p);
    const fdeVa = hdr.vaddr + buf.readInt32LE(p + 4);
    let end;
    const f = img.toFile(fdeVa);
    if (f != null && f + 16 <= buf.length) {
      const pcBeginAt = fdeVa + 8;
      if (pcBeginAt + buf.readInt32LE(f + 8) === start) end = start + buf.readUInt32LE(f + 12);
    }
    out.push(end ? { start, end } : { start });
  }
  return out;
}

// ---- PE32+ -------------------------------------------------------------------

const MACHINE = { 0x8664: "x86_64", 0xaa64: "arm64" };

function pe(buf) {
  const e = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(e) !== 0x4550) return null;
  const arch = MACHINE[buf.readUInt16LE(e + 4)] || null;
  const nsec = buf.readUInt16LE(e + 6), optSize = buf.readUInt16LE(e + 20);
  const opt = e + 24;
  if (buf.readUInt16LE(opt) !== 0x20b) return null; // PE32+ only
  const base = Number(buf.readBigUInt64LE(opt + 24));
  const dirs = opt + 112;
  const exc = { rva: buf.readUInt32LE(dirs + 3 * 8), size: buf.readUInt32LE(dirs + 3 * 8 + 4) };
  const segments = [{ fileOff: 0, vaddr: base, fileSize: Math.min(buf.readUInt32LE(opt + 60), buf.length), memSize: buf.readUInt32LE(opt + 60), exec: false, write: false, name: "headers" }];
  for (let i = 0, s = opt + optSize; i < nsec; i++, s += 40) {
    const ch = buf.readUInt32LE(s + 36);
    segments.push({
      name: buf.subarray(s, s + 8).toString("latin1").replace(/\0+$/, ""),
      vaddr: base + buf.readUInt32LE(s + 12), memSize: buf.readUInt32LE(s + 8),
      fileOff: buf.readUInt32LE(s + 20), fileSize: buf.readUInt32LE(s + 16),
      exec: !!(ch & 0x20000000), write: !!(ch & 0x80000000),
    });
  }
  const img = { format: "pe", arch, imageBase: base, segments, pie: true };
  img.readStarts = () => {
    if (!exc.rva || !exc.size) return [];
    const f = img.toFile(base + exc.rva);
    if (f == null) return [];
    const out = [];
    if (arch === "x86_64") {
      for (let p = f; p + 12 <= f + exc.size && p + 12 <= buf.length; p += 12) {
        const b = buf.readUInt32LE(p), en = buf.readUInt32LE(p + 4);
        if (b) out.push({ start: base + b, end: base + en });
      }
    } else {
      for (let p = f; p + 8 <= f + exc.size && p + 8 <= buf.length; p += 8) {
        const b = buf.readUInt32LE(p), info = buf.readUInt32LE(p + 4);
        if (!b) continue;
        // Packed unwind data (Flag 1 or 2) carries the length in 4-byte units.
        out.push((info & 3) ? { start: base + b, end: base + b + ((info >>> 2) & 0x7ff) * 4 } : { start: base + b });
      }
    }
    return out;
  };
  return finish(img);
}

// ---- Mach-O (64-bit, thin or the host's slice of a fat file) ---------------

const CPU = { 0x01000007: "x86_64", 0x0100000c: "arm64" };

function fat(buf) {
  const n = buf.readUInt32BE(4);
  const want = process.arch === "arm64" ? 0x0100000c : 0x01000007;
  let pick = null;
  for (let i = 0; i < n; i++) {
    const o = 8 + i * 20;
    const cpu = buf.readUInt32BE(o), off = buf.readUInt32BE(o + 8);
    if (!pick || cpu === want) pick = { cpu, off };
  }
  return pick ? macho(buf, pick.off) : null;
}

function macho(buf, at) {
  if (buf.readUInt32LE(at) !== 0xfeedfacf) return null;
  const arch = CPU[buf.readUInt32LE(at + 4)] || null;
  const ncmds = buf.readUInt32LE(at + 16);
  const segments = [];
  let fstarts = null, textVa = null;
  for (let i = 0, c = at + 32; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(c), size = buf.readUInt32LE(c + 4);
    if (cmd === 0x19) { // LC_SEGMENT_64
      const name = buf.subarray(c + 8, c + 24).toString("latin1").replace(/\0+$/, "");
      const prot = buf.readUInt32LE(c + 60);
      const seg = { name, vaddr: Number(buf.readBigUInt64LE(c + 24)), memSize: Number(buf.readBigUInt64LE(c + 32)), fileOff: at + Number(buf.readBigUInt64LE(c + 40)), fileSize: Number(buf.readBigUInt64LE(c + 48)), exec: !!(prot & 4), write: !!(prot & 2) };
      if (name === "__TEXT") textVa = seg.vaddr;
      if (name !== "__PAGEZERO") segments.push(seg);
    } else if (cmd === 0x26) { // LC_FUNCTION_STARTS
      fstarts = { off: at + buf.readUInt32LE(c + 8), size: buf.readUInt32LE(c + 12) };
    }
    c += size;
  }
  if (!segments.length) return null;
  const base = textVa ?? Math.min(...segments.map(s => s.vaddr));
  const img = { format: "macho", arch, imageBase: base, segments, pie: true };
  img.readStarts = () => {
    if (!fstarts) return [];
    const out = [];
    let addr = base, p = fstarts.off;
    const end = Math.min(fstarts.off + fstarts.size, buf.length);
    while (p < end) {
      let v = 0, shift = 0, b;
      do { b = buf[p++]; v += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80 && p < end);
      if (v === 0) break;
      addr += v;
      out.push({ start: addr });
    }
    return out;
  };
  return finish(img);
}
