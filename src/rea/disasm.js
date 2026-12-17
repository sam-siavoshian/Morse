// Built-in stripped-binary disassembly, string extraction, and xref discovery.
//
// Works without Ghidra/IDA/Hopper/Kuna by driving standard OS binary tools
// (`strings`, `otool`, `llvm-objdump`, `objdump`) and parsing ARM64 / x86_64
// PC-relative references back to high-signal strings and selectors.

const DISASM_LINE = /^\s*([0-9a-fA-F]{6,16}):?\s+(?:([0-9a-fA-F]{2}(?:\s+[0-9a-fA-F]{2})*|[0-9a-fA-F]{8})\s+)?([a-zA-Z][a-zA-Z0-9._]*)(?:\s+(.*))?$/;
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

export function parseDisasmOutput(text, { limit = 200 } = {}) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = DISASM_LINE.exec(line);
    if (!m) continue;
    out.push({
      address: "0x" + m[1].replace(/^0+(?=[0-9a-fA-F])/, ""),
      raw: m[2] ? m[2].trim() : null,
      mnemonic: m[3].toLowerCase(),
      operands: (m[4] || "").trim(),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function disassembleFunction(exe, { host, startAddress = null, stopAddress = null, limit = 120 } = {}) {
  if (!exe || !host || typeof host.run !== "function") return { tool: null, instructions: [] };
  let out = null;
  let tool = null;
  if (host.platform === "darwin") {
    const args = ["-tV"];
    if (startAddress) args.push("-p", String(startAddress));
    args.push(exe);
    out = host.run("otool", args);
    if (out) tool = "otool";
  }
  if (!out) {
    const args = ["-d"];
    if (startAddress) args.push(`--start-address=${startAddress}`);
    if (stopAddress) args.push(`--stop-address=${stopAddress}`);
    args.push(exe);
    out = host.run("llvm-objdump", args);
    if (out) tool = "llvm-objdump";
    else {
      out = host.run("objdump", args);
      if (out) tool = "objdump";
    }
  }
  return { tool, instructions: parseDisasmOutput(out, { limit }) };
}

/**
 * Find PC-relative references in parsed disassembly (ARM64 adrp+add/adr and x86_64 RIP-relative lea/mov
 * or disassembler literal-pool comments) matching target addresses or string fragments.
 */
export function findStringXrefs(instructions, { query = null, addresses = [] } = {}) {
  const rx = query ? new RegExp(query, "i") : null;
  const addrSet = new Set(addresses.map((a) => String(a).toLowerCase()));
  const xrefs = [];
  for (let i = 0; i < instructions.length; i++) {
    const ins = instructions[i];
    const ops = ins.operands || "";
    const isPcRel =
      ins.mnemonic === "adrp" ||
      ins.mnemonic === "adr" ||
      ((ins.mnemonic === "lea" || ins.mnemonic === "mov") && /\brip\b/i.test(ops)) ||
      /;.*literal pool/i.test(ops);
    if (!isPcRel) continue;
    const hitAddr = [...addrSet].find((a) => ops.toLowerCase().includes(a));
    const hitQuery = rx ? rx.test(ops) : false;
    if (hitAddr || hitQuery || (!rx && !addrSet.size)) {
      xrefs.push({
        address: ins.address,
        mnemonic: ins.mnemonic,
        operands: ops,
        matched: hitAddr || (hitQuery ? query : null),
      });
    }
  }
  return xrefs;
}

export default {
  parseStringsOutput,
  extractInterestingStrings,
  parseDisasmOutput,
  disassembleFunction,
  findStringXrefs,
};
