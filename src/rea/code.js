// The code of one binary, as the agent's native tools read it: find the
// functions behind a behaviour (by name, by a string the behaviour shows, by a
// reference to an address), read one function (pseudocode, disassembly,
// callers and callees), and know the image base every address is relative to,
// so the native adapter can find the same code in the running process.
//
//   openCode(file, opts)   → CodeView (one per binary; owns its REA session)
//   codeFor(file, opts)    → a shared CodeView, closed after it sits idle
//   view.info()            → { file, format, arch, engine, imageBase, size, limits }
//   view.find({ name | string | ref, limit })
//                          → { engine, functions:[{ address, name?, why }], limits }
//   view.read(address, { view: "pseudocode"|"disassembly"|"info" })
//                          → { engine, function:{ address, name?, end? }, view, text?, callers?, callees?, limits }
//   view.close()
//
// Two engines, chosen per binary:
//   rea    REA with its bound decompiler (Ghidra, Hopper, IDA, Kuna): function
//          boundaries, names, strings, references, pseudocode. Used when one is
//          set up and the binary is small enough for it to analyse whole.
//   quick  Morse reads the image itself (quick.js) — strings, references and
//          function starts in seconds on any size — and asks REA's Rizin
//          provider for the disassembly of one function at a time. No
//          pseudocode. Used for very large binaries, or when no decompiler is
//          set up.
//
// Every address is a hex string in the engine's address space; `imageBase` is
// what turns it into a module offset (address − imageBase). Nothing here
// changes the binary: REA only reads.

import { promises as fs } from "node:fs";
import path from "node:path";
import { ReaClient } from "./client.js";
import { reaCommand } from "./provision.js";
import { readImage, findStrings, findRefs, containingFunction } from "./quick.js";

// Above this size the decompiler is not asked to analyse the whole binary.
// Ghidra needs roughly 30–40× the file in memory and minutes per MB.
export const DECOMPILE_MAX_BYTES = 64 * 1024 * 1024;
const FIRST_CALL_MS = 15 * 60_000;  // the decompiler's first call analyses the whole binary
const CALL_MS = 3 * 60_000;
const MAX_TEXT = 60_000;

const hex = n => "0x" + Number(n).toString(16);
const num = a => (typeof a === "number" ? a : typeof a === "string" && /^(0x)?[0-9a-f]+$/i.test(a.trim()) ? parseInt(a.trim().replace(/^0x/i, ""), 16) : NaN);
const arr = x => (Array.isArray(x) ? x : []);
const clip = (s, max = MAX_TEXT) => (typeof s === "string" && s.length > max ? `${s.slice(0, max)}\n… [${s.length - max} more characters]` : s);

export class CodeView {
  constructor(file, { client = null, reaCmd, env = process.env, decompileMaxBytes, engine } = {}) {
    this.file = path.resolve(file);
    this.env = env;
    this.reaCmd = reaCmd || null;
    this.client = client;
    this.ownClient = !client;
    this.decompileMaxBytes = decompileMaxBytes ?? envBytes(env.MORSE_DECOMPILE_MAX_MB) ?? DECOMPILE_MAX_BYTES;
    this.forced = engine || null;
    this.engine = null;
    this.limits = [];
    this.opened = false;
    this.ready = null;
  }

  // Pick the engine and get it ready. Idempotent.
  start() {
    return (this.ready ??= (async () => {
      const st = await fs.stat(this.file);
      this.size = st.size;
      if (this.forced !== "quick" && (this.forced === "rea" || st.size <= this.decompileMaxBytes)) {
        try {
          await this.#rea("open_binary", { path: this.file });
          this.opened = true;
          const s = await this.#rea("binary_session", { detail: "summary" });
          const provider = s?.result?.analysis_provider_binding?.provider?.id
            || arr(s?.result?.analysis_provider_candidates).find(c => c.selected)?.provider?.id || null;
          const usable = provider || arr(s?.result?.analysis_provider_candidates).some(c => c?.availability?.status === "available");
          if (usable) { this.engine = "rea"; this.provider = provider; return; }
          this.limits.push("REA has no decompiler set up (Ghidra, Hopper, IDA or Kuna), so this uses Morse's quick index: no pseudocode. `morse doctor` says how to set one up.");
        } catch (e) {
          if (this.forced === "rea") throw e;
          this.limits.push(`REA couldn't open the binary for decompiling (${oneLine(e.message)}); using Morse's quick index.`);
        }
      } else if (this.forced === "quick") {
        this.limits.push("the quick index was asked for: strings, references and function starts read from the file, disassembly through REA's Rizin provider, no pseudocode.");
      } else {
        this.limits.push(`${(st.size / 1048576).toFixed(0)} MB is more than the decompiler is given whole (${(this.decompileMaxBytes / 1048576).toFixed(0)} MB; MORSE_DECOMPILE_MAX_MB), so this uses Morse's quick index: strings, references and function starts read from the file, disassembly of one function at a time through REA's Rizin provider, no pseudocode.`);
      }
      this.engine = "quick";
      this.buf = await fs.readFile(this.file);
      this.img = readImage(this.buf);
      if (!this.img) throw new Error(`${path.basename(this.file)} isn't an image the quick index reads (64-bit ELF, PE32+ or Mach-O)`);
    })());
  }

  async info() {
    await this.start();
    return { file: this.file, size: this.size, engine: this.engine, provider: this.provider || null, imageBase: await this.imageBase(), format: this.img?.format ?? null, arch: this.img?.arch ?? null, limits: [...this.limits] };
  }

  // The address the engine's addresses are relative to (hex string).
  async imageBase() {
    await this.start();
    if (this.base != null) return this.base;
    if (this.engine === "quick") return (this.base = hex(this.img.imageBase));
    const segs = await this.#rea("list_segments", {}, { first: true });
    const rows = arr(segs?.normalized_result ?? segs?.result);
    const b = rows.find(r => r?.image_base)?.image_base ?? (rows.length ? rows.map(r => num(r.start)).filter(Number.isFinite).sort((a, b) => a - b)[0] : null);
    if (b == null) throw new Error("REA reported no segments, so the image base is unknown");
    return (this.base = typeof b === "string" ? b : hex(b));
  }

  // Functions behind a name, a string or a reference.
  async find({ name, string, ref, regex = false, limit = 20 } = {}) {
    await this.start();
    limit = Math.max(1, Math.min(Number(limit) || 20, 100));
    const limits = [];
    let functions = [];
    if (name) functions = await this.#byName(String(name), { regex, limit }, limits);
    else if (string != null && string !== "") functions = await this.#byString(String(string), { limit }, limits);
    else if (ref != null && ref !== "") functions = await this.#byRef(ref, { limit }, limits);
    else throw new Error("find needs one of name, string or ref");
    return { engine: this.engine, imageBase: await this.imageBase(), functions: functions.slice(0, limit), limits: [...this.limits, ...limits] };
  }

  // One function: pseudocode, disassembly or info (with callers and callees).
  async read(address, { view = "pseudocode" } = {}) {
    await this.start();
    if (!Number.isFinite(num(address))) throw new Error(`not an address: ${address}`);
    const a = hex(num(address));
    return this.engine === "rea" ? this.#readRea(a, view) : this.#readQuick(a, view);
  }

  async close() {
    const c = this.client;
    this.client = null;
    this.buf = null;
    if (c && this.ownClient) await c.stop().catch(() => {});
    else if (c && this.opened) await c.call("close_binary", {}).catch(() => {});
  }

  // ---- rea engine ------------------------------------------------------------

  async #rea(name, args, { first = false } = {}) {
    if (!this.client) {
      const cmd = this.reaCmd || reaCommand(["mcp"], { env: this.env });
      this.client = new ReaClient({ command: cmd.command, args: cmd.args, env: cmd.env || this.env });
      await this.client.start();
    }
    const firstCall = !this.analysed && !["open_binary", "binary_session", "close_binary", "execute_rizin_command"].includes(name);
    const r = await this.client.call(name, args, { timeoutMs: firstCall || first ? FIRST_CALL_MS : CALL_MS });
    if (firstCall) this.analysed = true;
    return r;
  }

  async #byName(pattern, { regex, limit }, limits) {
    if (this.engine === "quick") {
      limits.push("names: the quick index has no function names; a stripped binary has only its exports and imports (native_inspect what=exports in the running process)");
      return [];
    }
    const r = await this.#rea("search_procedures", { pattern, mode: regex ? "regex" : "literal", case_sensitive: false, detail: "complete" });
    // The program's own functions, best match first. Imported library
    // functions (and the stubs that jump to them) are not code of this
    // binary: they are listed last, marked, so they never crowd out its own.
    const rows = arr(r?.normalized_result).filter(p => !p?.procedure?.external && !/^EXTERNAL:/.test(String(p?.address)));
    const own = [], stubs = [];
    for (const p of rows) (isImportStub(p) ? stubs : own).push(p);
    own.sort((a, b) => nameRank(a.value, pattern, regex) - nameRank(b.value, pattern, regex));
    if (stubs.length && own.length < limit) limits.push(`${stubs.length} match(es) are imported library functions (stubs into another module), listed last with import:true; hook those with {kind:'export', symbol} instead`);
    return [...own.map(p => ({ address: p.address, name: p.value, why: { name: pattern } })),
      ...stubs.map(p => ({ address: p.address, name: String(p.value).replace(/^<EXTERNAL>::/, ""), import: true, why: { name: pattern } }))].slice(0, limit);
  }

  async #byString(text, { limit }, limits) {
    if (this.engine === "quick") {
      const strs = findStrings(this.img, this.buf, text, { limit: 128 });
      if (!strs.length) return [];
      const byAddr = new Map(strs.map(s => [s.address, s]));
      const refs = findRefs(this.img, this.buf, [...byAddr.keys()], { kinds: ["data"], limit: 1024 });
      if (refs.length >= 1024) limits.push("more than 1024 references; showing the first");
      // Code using the exact string first, then the shortest strings.
      const rank = new Map(strs.map((s, i) => [s.address, i]));
      refs.sort((a, b) => rank.get(a.target) - rank.get(b.target) || a.at - b.at);
      return this.#functionsAt(refs.map(r => ({ at: r.at, why: { string: byAddr.get(r.target).string, stringAddress: hex(r.target), at: hex(r.at), insn: r.insn } })), limit);
    }
    const r = await this.#rea("search_strings", { pattern: text, mode: "literal", case_sensitive: true, detail: "complete" });
    // The likeliest strings first: equal to the text, then the shortest. Many
    // strings that merely contain the text are symbol names nothing refers to,
    // so keep reading until enough code sites are found (bounded).
    const all = arr(r?.normalized_result).slice().sort((a, b) => (String(b.value) === text) - (String(a.value) === text) || String(a.value).length - String(b.value).length);
    const sites = [];
    let read = 0, unreferenced = 0;
    for (const s of all) {
      if (read >= STRINGS_READ || sites.length >= limit * 4) break;
      read++;
      const x = await this.#rea("xrefs", { address: s.address });
      const at = arr(x?.normalized_result);
      if (!at.length) unreferenced++;
      for (const a of at.slice(0, 32)) sites.push({ at: a, why: { string: s.value, stringAddress: s.address, at: a } });
    }
    if (all.length > read) limits.push(`${all.length} strings contain the text; references were read for ${read} of them (exact and shortest first)`);
    if (!sites.length && unreferenced) limits.push(`${unreferenced} matching string(s) have no references from code (symbol names, or data tables): try a longer, more specific text the app shows, or search by \`name\``);
    return this.#functionsAt(sites, limit);
  }

  async #byRef(ref, { limit }, limits) {
    const target = num(ref);
    if (!Number.isFinite(target)) throw new Error(`not an address: ${ref}`);
    if (this.engine === "quick") {
      const refs = findRefs(this.img, this.buf, [target], { limit: 256 });
      if (refs.length >= 256) limits.push("more than 256 references; showing the first");
      return this.#functionsAt(refs.map(r => ({ at: r.at, why: { ref: hex(target), at: hex(r.at), kind: r.kind, insn: r.insn } })), limit);
    }
    const x = await this.#rea("xrefs", { address: hex(target) });
    return this.#functionsAt(arr(x?.normalized_result).slice(0, 64).map(at => ({ at, why: { ref: hex(target), at } })), limit);
  }

  // Sites → the distinct functions containing them, in order of first site.
  async #functionsAt(sites, limit) {
    const out = new Map();
    for (const s of sites) {
      if (out.size >= limit) break;
      let fn = null;
      if (this.engine === "quick") {
        const f = containingFunction(this.img, this.buf, num(s.at));
        if (f) fn = { address: hex(f.start), ...(f.end != null && { end: hex(f.end) }), boundary: f.source };
      } else {
        const r = await this.#rea("resolve_containing_procedure", { address: String(s.at), detail: "complete" }).catch(() => null);
        const p = r?.normalized_result?.found ? r.normalized_result.procedure : null;
        if (p) fn = { address: p.address, name: p.name, ...(p.body?.ranges?.length && { end: p.body.ranges[p.body.ranges.length - 1].end }) };
      }
      const key = fn?.address ?? `site:${s.at}`;
      const prev = out.get(key);
      if (prev) { prev.sites.push(s.why); continue; }
      out.set(key, fn ? { ...fn, why: s.why, sites: [s.why] } : { address: null, why: { ...s.why, note: `no function contains ${s.at}: it is data (a table or structure that holds the string's address), not code. To find the code that uses it, search ref:"${s.at}"` }, sites: [s.why] });
    }
    return [...out.values()].map(f => (f.sites.length === 1 ? (({ sites, ...rest }) => rest)(f) : f));
  }

  async #readRea(a, view) {
    const limits = [...this.limits];
    const info = await this.#rea("procedure_info", { procedure: a });
    const pi = info?.normalized_result || {};
    const fn = { address: pi.entrypoint || a, name: pi.name || null, size: pi.length ?? null, signature: pi.signature || null };
    const out = { engine: "rea", provider: this.provider || null, imageBase: await this.imageBase(), function: fn, view };
    if (view === "pseudocode") {
      const r = await this.#rea("procedure_pseudo_code", { procedure: fn.address, detail: "complete" });
      out.text = clip(typeof r?.normalized_result === "string" ? r.normalized_result.trim() : r?.normalized_result ?? null);
      if (out.text == null) limits.push("the decompiler returned no pseudocode for this function; read its disassembly");
    } else if (view === "disassembly") {
      const r = await this.#rea("procedure_assembly", { procedure: fn.address });
      out.text = clip(typeof r?.normalized_result === "string" ? r.normalized_result : JSON.stringify(r?.normalized_result ?? null));
    } else {
      const [callers, callees] = await Promise.all([
        this.#rea("procedure_callers", { procedure: fn.address, detail: "complete" }).catch(() => null),
        this.#rea("procedure_callees", { procedure: fn.address, detail: "complete" }).catch(() => null),
      ]);
      out.callers = arr(callers?.normalized_result).slice(0, 100);
      // Each callee with its name and whether it is a stub for an import, so
      // the program's own functions stand out from library calls.
      out.callees = [];
      for (const c of arr(callees?.normalized_result).slice(0, 40)) {
        const ci = await this.#rea("procedure_info", { procedure: String(c) }).catch(() => null);
        const n = ci?.normalized_result;
        out.callees.push({ address: String(c), name: n?.name ?? null, ...(n?.classification && { external: !!n.classification.external, thunk: !!n.classification.thunk }) });
      }
      out.locals = arr(pi.locals).slice(0, 50);
    }
    out.limits = limits;
    return out;
  }

  async #readQuick(a, view) {
    const limits = [...this.limits];
    const f = containingFunction(this.img, this.buf, num(a));
    const start = f ? f.start : num(a);
    if (!f) limits.push("no function boundary is known here; disassembly starts at the address given");
    else if (f.source === "guess") limits.push("the function's start is a guess from the code's shape (no unwind entry covers it); confirm it before relying on it");
    const fn = { address: hex(start), ...(f?.end != null && { end: hex(f.end) }), boundary: f?.source || null };
    const out = { engine: "quick", imageBase: hex(this.img.imageBase), function: fn, view };
    if (view === "info") {
      const refs = findRefs(this.img, this.buf, [start], { kinds: ["call", "jump"], limit: 100 });
      out.callers = refs.map(r => ({ at: hex(r.at), kind: r.kind, function: (c => (c ? hex(c.start) : null))(containingFunction(this.img, this.buf, r.at)) }));
      if (f?.end != null) out.callees = quickCallees(this.img, this.buf, start, f.end);
      else limits.push("callees need the function's end, which isn't known here; read its disassembly");
      out.limits = limits;
      return out;
    }
    if (view === "pseudocode") limits.push("no pseudocode on the quick index (no decompiler took this binary); this is disassembly");
    out.view = "disassembly";
    out.text = clip(await this.#rizinDisassembly(start, f?.end));
    out.limits = limits;
    return out;
  }

  // One function's disassembly through REA's Rizin provider, in raw mode with
  // the image's own segments mapped at their addresses (Rizin's full loader
  // takes many minutes on a very large binary; raw mode starts in seconds).
  async #rizinDisassembly(start, end) {
    const maps = this.img.segments.filter(s => s.fileSize > 0).map(s => `om 3 ${hex(s.vaddr)} ${hex(s.fileSize)} ${hex(s.fileOff)} ${s.exec ? "r-x" : "r--"}`);
    const len = end != null && end > start && end - start <= 64 * 1024 ? `pD ${end - start}` : "pd 400";
    const arch = this.img.arch === "arm64" ? { asm_arch: "arm", asm_bits: 64 } : { asm_arch: "x86", asm_bits: 64 };
    const r = await this.#rea("execute_rizin_command", {
      path: this.file, ...arch, base_address: "0x0", command_timeout_ms: 120000,
      command: ["e scr.color=0", "e asm.bytes=false", ...maps, `${len} @ ${hex(start)}`].join("; "),
    });
    const nr = r?.normalized_result || {};
    let text = String(nr.stdout || "");
    // Without a known end, stop at the padding after the function.
    if (end == null) { const i = text.search(/\n\s*0x[0-9a-f]+\s+int3\b/); if (i > 0) text = text.slice(0, i); }
    if (!text.trim()) throw new Error(`Rizin printed no disassembly${nr.stderr ? `: ${oneLine(nr.stderr)}` : ""} (set REA_RIZIN_COMMAND or put rizin on PATH)`);
    return text;
  }
}

// Direct call targets in [start, end): `thunk` when the target is not a known
// function start (an import stub inside a PLT-like table, or a mid-function
// jump), so the program's own functions stand out.
function quickCallees(img, buf, start, end) {
  const from = img.toFile(start), to = img.toFile(end - 1);
  if (from == null || to == null) return [];
  const starts = new Set(img.functionStarts().map(f => f.start));
  const seen = new Map();
  if (img.arch === "arm64") {
    for (let i = from; i + 4 <= to + 1; i += 4) {
      const w = buf.readUInt32LE(i);
      if (((w & 0xfc000000) >>> 0) !== 0x94000000) continue;
      const t = img.toVaddr(i) + (((w & 0x3ffffff) << 6) >> 4);
      if (!seen.has(t)) seen.set(t, { address: hex(t), at: hex(img.toVaddr(i)), thunk: !starts.has(t) });
    }
  } else {
    for (let i = from; i + 5 <= to + 1; i++) {
      if (buf[i] !== 0xe8) continue;
      const t = img.toVaddr(i) + 5 + buf.readInt32LE(i + 1);
      if (img.toFile(t) == null || seen.has(t)) continue;
      seen.set(t, { address: hex(t), at: hex(img.toVaddr(i)), thunk: !starts.has(t) });
    }
  }
  return [...seen.values()].slice(0, 100);
}

export function openCode(file, opts) { return new CodeView(file, opts); }

// Shared views, keyed by file identity, closed after `idleMs` without use.
const shared = new Map();
export async function codeFor(file, { idleMs = 10 * 60_000, ...opts } = {}) {
  const abs = path.resolve(file);
  const st = await fs.stat(abs);
  const key = `${abs}:${st.size}:${st.mtimeMs}`;
  let e = shared.get(key);
  if (!e) {
    e = { view: openCode(abs, opts), timer: null };
    shared.set(key, e);
    const close = e.view.close.bind(e.view);
    e.view.close = async () => { shared.delete(key); clearTimeout(e.timer); await close(); };
  }
  clearTimeout(e.timer);
  e.timer = setTimeout(() => e.view.close(), idleMs);
  e.timer.unref?.();
  return e.view;
}

export async function closeAllCode() {
  await Promise.all([...shared.values()].map(e => e.view.close()));
}

// How many matching strings a string search reads references for.
const STRINGS_READ = 48;

// A stub that only jumps into another module (a PLT entry): REA names it after
// the import ("<EXTERNAL>::g_free") and marks it a thunk.
function isImportStub(p) {
  return /^<EXTERNAL>::/.test(String(p?.value || "")) || (p?.procedure?.thunk && /EXTERNAL/.test(String(p?.procedure?.thunk_target || "")));
}

// 0 for the name itself, 1 for a name starting with it, 2 for one ending with
// it, 3 for any other match; then shorter names first.
export function nameRank(name, pattern, regex = false) {
  const n = String(name || "").toLowerCase(), q = String(pattern || "").toLowerCase();
  const base = regex ? 3 : n === q ? 0 : n.startsWith(q) ? 1 : n.endsWith(q) ? 2 : 3;
  return base * 10000 + Math.min(n.length, 9999);
}

function envBytes(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n * 1048576 : null; }
function oneLine(s) { return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300); }
