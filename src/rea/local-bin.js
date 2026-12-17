// Local binary symbol, demangling, and disassembly fallback for REA dossiers.
//
// When no external decompiler (Ghidra/Hopper/IDA/Kuna) is bound to REA, stripped
// or native binaries (C++, Rust, Swift, Go, Flutter/Dart, ObjC) would otherwise
// only expose raw dynamic exports. This module queries standard OS binary tools
// (`nm`, `otool`, `llvm-objdump`, `objdump`, `swift demangle`, `c++filt`) to
// recover readable function names, addresses, and class/method candidates.

import { extractInterestingStrings } from "./disasm.js";

const MAX_SYMBOLS = 300;
const SYMBOL_LINE = /^\s*([0-9a-fA-F]{6,16})\s+[tTsS]\s+(.+)$/;

export function parseNmOutput(text, { limit = MAX_SYMBOLS } = {}) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = SYMBOL_LINE.exec(line);
    if (!m) continue;
    const address = "0x" + m[1].replace(/^0+(?=[0-9a-fA-F])/, "");
    const raw = m[2].trim();
    if (!raw || raw.startsWith(".")) continue;
    out.push({ name: raw, address, evidence: "local-nm" });
    if (out.length >= limit) break;
  }
  return out;
}

export function detectSymbolLanguage(name) {
  const s = String(name || "");
  if (/^_?\$[sS]/.test(s) || /^_?_T/.test(s)) return "swift";
  if (/^_?_ZN?/.test(s)) return s.includes("17h") ? "rust" : "cpp";
  if (/^[+-]\[/.test(s)) return "objc";
  if (/^dart_|^_?kDart/i.test(s)) return "dart";
  return "c";
}

export function demangleSymbols(names, { host } = {}) {
  if (!host || typeof host.run !== "function" || !Array.isArray(names) || !names.length) return names || [];
  const swiftIdx = [];
  const cppIdx = [];
  const out = [...names];
  names.forEach((n, i) => {
    const lang = detectSymbolLanguage(n);
    if (lang === "swift") swiftIdx.push(i);
    else if (lang === "cpp" || lang === "rust") cppIdx.push(i);
  });

  if (swiftIdx.length && host.platform === "darwin") {
    const batch = swiftIdx.slice(0, 100).map((i) => names[i]);
    const res = host.run("swift", ["demangle", "--compact", ...batch]);
    if (res) {
      const lines = String(res).trim().split(/\r?\n/);
      lines.forEach((line, k) => { if (line.trim() && swiftIdx[k] != null) out[swiftIdx[k]] = line.trim(); });
    }
  }
  if (cppIdx.length) {
    const batch = cppIdx.slice(0, 100).map((i) => names[i]);
    const res = host.run("c++filt", batch);
    if (res) {
      const lines = String(res).trim().split(/\r?\n/);
      lines.forEach((line, k) => { if (line.trim() && cppIdx[k] != null) out[cppIdx[k]] = line.trim(); });
    }
  }
  return out;
}

/**
 * Extract local binary function symbols & disassembly snippet using OS tools.
 * Never throws; returns { tool, symbols, demangledCount, objcClasses? }.
 */
export function inspectBinaryLocally(exe, { host, limit = 150 } = {}) {
  if (!exe || !host || typeof host.run !== "function") return { tool: null, symbols: [], demangledCount: 0 };
  const nmArgs = host.platform === "darwin" ? ["-g", "-U", exe] : ["-D", "--defined-only", exe];
  let out = host.run("nm", nmArgs);
  let tool = out ? "nm" : null;
  if (!out && host.platform !== "darwin") {
    out = host.run("llvm-nm", ["--defined-only", exe]);
    if (out) tool = "llvm-nm";
  }
  const symbols = parseNmOutput(out, { limit });
  const strings = symbols.length < 20 ? extractInterestingStrings(exe, { host, limit: 60 }) : [];
  if (!symbols.length) return { tool, symbols: [], demangledCount: 0, strings };

  const demangled = demangleSymbols(symbols.map((s) => s.name), { host });
  let demangledCount = 0;
  const enriched = symbols.map((s, i) => {
    const d = demangled[i];
    const changed = d && d !== s.name;
    if (changed) demangledCount++;
    return {
      ...s,
      language: detectSymbolLanguage(s.name),
      ...(changed ? { demangled: d } : {}),
    };
  });
  return { tool, symbols: enriched, demangledCount, strings };
}

export default { parseNmOutput, detectSymbolLanguage, demangleSymbols, inspectBinaryLocally };
