// Binary-header facts: format and architecture from the first bytes of a file.
// Works on Buffers only, so every platform's logic is unit-testable on Linux.
//
// Architectures use Node's process.arch names (x64, ia32, arm64, arm,
// riscv64), as the TargetContext contract does, plus "universal" for a
// multi-slice Mach-O.

// How many bytes classifyHeader needs (it chases the PE header offset).
export const HEADER_BYTES = 0x400;

// → { format: "macho"|"pe"|"elf"|null, arch, bits, endian }
export function classifyHeader(buf) {
  const none = { format: null, arch: null, bits: null, endian: null };
  if (!buf || buf.length < 4) return none;

  // Mach-O: thin FEEDFACE / FEEDFACF in either byte order; fat CAFEBABE(F).
  // (Java class files also start with CAFEBABE; they never pass as an app
  // executable here because a fat header's slice count is small.)
  const m = buf.readUInt32BE(0);
  if ((m === 0xcafebabe || m === 0xcafebabf) && buf.length >= 8 && buf.readUInt32BE(4) > 0 && buf.readUInt32BE(4) < 32) {
    return { format: "macho", arch: "universal", bits: null, endian: "big" };
  }
  const thin = { 0xfeedface: [32, "big"], 0xcefaedfe: [32, "little"], 0xfeedfacf: [64, "big"], 0xcffaedfe: [64, "little"] }[m];
  if (thin) {
    if (buf.length < 8) return { format: "macho", arch: null, bits: thin[0], endian: thin[1] };
    const cpu = thin[1] === "big" ? buf.readUInt32BE(4) : buf.readUInt32LE(4);
    return { format: "macho", arch: MACHO_CPU[cpu >>> 0] ?? null, bits: thin[0], endian: thin[1] };
  }

  // PE: "MZ", then "PE\0\0" at e_lfanew, then the machine field.
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    if (buf.length >= 0x40) {
      const off = buf.readUInt32LE(0x3c);
      if (off + 6 <= buf.length && buf.readUInt32BE(off) === 0x50450000) {
        const machine = buf.readUInt16LE(off + 4);
        const arch = PE_MACHINE[machine] ?? null;
        return { format: "pe", arch, bits: arch == null ? null : (arch === "ia32" || arch === "arm" ? 32 : 64), endian: "little" };
      }
    }
    return { format: "pe", arch: null, bits: null, endian: "little" };
  }

  // ELF: class at 4 (1=32, 2=64), data at 5 (1=LE, 2=BE), e_machine at 18.
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const bits = buf[4] === 2 ? 64 : buf[4] === 1 ? 32 : null;
    const endian = buf[5] === 1 ? "little" : buf[5] === 2 ? "big" : null;
    const machine = buf.length >= 20 && endian ? (endian === "big" ? buf.readUInt16BE(18) : buf.readUInt16LE(18)) : null;
    return { format: "elf", arch: ELF_MACHINE[machine] ?? null, bits, endian };
  }
  return none;
}

const MACHO_CPU = { 0x0100000c: "arm64", 0x01000007: "x64", 0x0000000c: "arm", 0x00000007: "ia32" };
const PE_MACHINE = { 0x8664: "x64", 0x014c: "ia32", 0xaa64: "arm64", 0x01c0: "arm", 0x01c4: "arm" };
const ELF_MACHINE = { 0x3e: "x64", 0x03: "ia32", 0xb7: "arm64", 0x28: "arm", 0xf3: "riscv64" };

// A managed (.NET) PE has a non-zero CLR runtime header: data directory 14 of
// the optional header.
export function isManagedPe(buf) {
  try {
    if (!buf || buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return false;
    const off = buf.readUInt32LE(0x3c);
    if (off + 26 > buf.length || buf.readUInt32BE(off) !== 0x50450000) return false;
    const opt = off + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : NaN);
    const entry = dirs + 14 * 8;
    if (!(entry + 8 <= buf.length)) return false;
    return buf.readUInt32LE(entry) !== 0;
  } catch { return false; }
}
