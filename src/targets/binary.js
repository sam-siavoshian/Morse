// Pure binary-header facts: format, arch, and the Electron fuse wire. Nothing
// here touches the filesystem or a process — it works on Buffers, so every
// platform's logic is unit-testable on Linux CI with a handful of bytes.
//
// Salvaged and merged from v1's native-dbi/discover.js (classifyHeader) and
// daemon/fuses.js (the fuse wire reader). Read-only by nature.

export const BINARY_FORMATS = ["macho", "pe", "elf"];

// Magic-number classification of the first bytes of a file.
// Returns { format: "macho"|"pe"|"elf"|null, arch: string|null, bits, endian }.
export function classifyHeader(buf) {
  if (!buf || buf.length < 4) return { format: null, arch: null, bits: null, endian: null };
  const be32 = o => buf.readUInt32BE(o);
  const le32 = o => buf.readUInt32LE(o);
  const le16 = o => buf.readUInt16LE(o);

  // Mach-O: thin (FEEDFACE/FEEDFACF) in BE or LE byte order, plus the fat/
  // universal wrapper CAFEBABE/CAFEBABF (a container over thin slices).
  const m = be32(0);
  if (m === 0xcafebabe || m === 0xcafebabf) return { format: "macho", arch: "universal", bits: null, endian: null };
  if (m === 0xfeedface || m === 0xcefaedfe) {
    const cpu = m === 0xfeedface ? be32(4) : le32(4);
    return { format: "macho", arch: machoArch(cpu), bits: 32, endian: m === 0xfeedface ? "big" : "little" };
  }
  if (m === 0xfeedfacf || m === 0xcffaedfe) {
    const cpu = m === 0xfeedfacf ? be32(4) : le32(4);
    return { format: "macho", arch: machoArch(cpu), bits: 64, endian: m === 0xfeedfacf ? "big" : "little" };
  }

  // PE: "MZ", then "PE\0\0" and a machine field at e_lfanew.
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    if (buf.length >= 0x40) {
      const peOff = le32(0x3c);
      if (peOff + 6 <= buf.length && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45) {
        const machine = le16(peOff + 4);
        return { format: "pe", arch: peArch(machine), bits: machine === 0x14c ? 32 : 64, endian: "little" };
      }
    }
    return { format: "pe", arch: null, bits: null, endian: "little" };
  }

  // ELF: 0x7F 'E' 'L' 'F'. class at 4 (1=32, 2=64), data at 5 (1=LE, 2=BE),
  // machine at 18 in the file's byte order.
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const bits = buf[4] === 2 ? 64 : buf[4] === 1 ? 32 : null;
    const endian = buf[5] === 1 ? "little" : buf[5] === 2 ? "big" : null;
    let machine = null;
    if (buf.length >= 20) machine = endian === "big" ? buf.readUInt16BE(18) : le16(18);
    return { format: "elf", arch: elfArch(machine, bits), bits, endian };
  }

  return { format: null, arch: null, bits: null, endian: null };
}

function machoArch(cpu) {
  // CPU_ARCH_ABI64 = 0x01000000; arm64 = 12|ABI64, x86_64 = 7|ABI64, arm = 12, x86 = 7.
  switch (cpu >>> 0) {
    case 0x0100000c: return "arm64";
    case 0x01000007: return "x86_64";
    case 0x0000000c: return "arm";
    case 0x00000007: return "x86";
    default: return null;
  }
}

function peArch(machine) {
  switch (machine) {
    case 0x8664: return "x86_64";
    case 0x14c: return "x86";
    case 0xaa64: return "arm64";
    case 0x1c0: case 0x1c4: return "arm";
    default: return null;
  }
}

function elfArch(machine, bits) {
  switch (machine) {
    case 0x3e: return "x86_64";
    case 0xb7: return "arm64";
    case 0x03: return "x86";
    case 0x28: return "arm";
    case 0xf3: return "riscv";
    default: return bits ? `${bits}-bit` : null;
  }
}

// How many header bytes to read for classifyHeader + a PE offset chase.
export const HEADER_BYTES = 0x200;

// ---- Electron fuse wire ---------------------------------------------------
// Electron bakes a "fuse wire" into its binary: a sentinel followed by
// [version, length, ...one byte per fuse]. "1" on, "0" off, "r" removed.
// Reading it tells us an app is Electron and whether it honours inspector
// flags / validates its own ASAR. Read-only: Morse never rewrites it (that
// would break the code signature).

export const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
export const FUSE_NAMES = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
  "WasmTrapHandlers",
];

function fuseWireAt(buf, at) {
  const o = at + FUSE_SENTINEL.length;
  if (o + 2 > buf.length) return null;
  const version = buf[o];
  const length = Math.min(buf[o + 1], buf.length - o - 2);
  const fuses = {};
  for (let i = 0; i < length; i++) {
    const b = String.fromCharCode(buf[o + 2 + i]);
    fuses[FUSE_NAMES[i] || `Fuse${i}`] = b === "1" ? "enabled" : b === "0" ? "disabled" : b === "r" ? "removed" : `unknown(${b})`;
  }
  return { version, length, fuses };
}

// The first fuse wire in a buffer, or null. For small reads only; a whole
// Electron Framework is hundreds of MB and read incrementally elsewhere.
export function readFuseWire(buf) {
  if (!buf) return null;
  const at = buf.indexOf(FUSE_SENTINEL);
  return at < 0 ? null : fuseWireAt(buf, at);
}
