// Built-in stripped-binary disassembly, string extraction, and xref discovery.
//
// Works without Ghidra/IDA/Hopper/Kuna by driving standard OS binary tools
// (`strings`, `otool`, `llvm-objdump`, `objdump`) and parsing ARM64 / x86_64
// PC-relative references back to high-signal strings and selectors.

const STRING_OFFSET_LINE = /^\s*([0-9a-fA-F]+)\s+(.+)$/;

const HIGH_SIGNAL_STRING = /(https?:\/\/|wss?:\/\/|\/api\/|^[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_:]*$|\.[a-z]{2,4}$|error|failed|token|auth|play|pause|export|render|audio|video|window|socket|ipc|dart:|flutter)/i;

export function parseStringsOutput(text, { query = null, limit = 120 } = {}) {
  const rx = query ? new RegExp(query, "i") : null;
  const out = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = STRING_OFFSET_LINE.exec(line);
    if (!m) continue;
    const value = m[2].trim();
    if (value.length < 4 || value.length > 180) continue;
    if (seen.has(value)) continue;
    if (rx ? !rx.test(value) : !HIGH_SIGNAL_STRING.test(value)) continue;
    seen.add(value);
    out.push({ offset: "0x" + m[1].replace(/^0+(?=[0-9a-fA-F])/, ""), value });
    if (out.length >= limit) break;
  }
  return out;
}

export function extractInterestingStrings(exe, { host, query = null, limit = 80 } = {}) {
  if (!exe || !host || typeof host.run !== "function") return [];
  const raw = host.run("strings", ["-t", "x", "-n", "6", exe]);
  if (!raw) return [];
  return parseStringsOutput(raw, { query, limit });
}

export default {
  parseStringsOutput,
  extractInterestingStrings,
};
