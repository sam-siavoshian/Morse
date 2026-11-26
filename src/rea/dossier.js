// buildDossier / loadDossier — the bounded quick pass that turns a target into
// the Dossier in ARCHITECTURE.md, cached per app version under paths.dossiers.
// The agent digs deeper itself through the `rea` MCP server; this is the fast,
// honest overview that routes by kind and records evidence and limits.
//
//   electron/cef/webview → JS/Electron application graph (modules, IPC,
//                          bridges, routes) + Electron fuses
//   browser              → components only (it's Chromium itself)
//   native               → hardening, exports, imports, ObjC/Swift, rust/go,
//                          and function candidates when a decompile engine is
//                          present
//   dotnet               → .NET assembly identity + member inventory
//
// Every REA call is guarded: a missing tool, missing provider, or non-macOS
// host becomes a `limits` entry, never a crash. Results carry REA evidence ids,
// collected into `evidence`.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { createHost } from "../targets/index.js";
import { ReaClient } from "./client.js";
import { reaCommand } from "./provision.js";

export function dossierDir(target) {
  return path.join(paths.dossiers, sanitize(target.id || "unknown"));
}
export function dossierFile(target) {
  return path.join(dossierDir(target), `${sanitize(target.version || "unknown")}.json`);
}
const sanitize = s => String(s).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);

// Load a cached dossier for this target+version, or null.
export async function loadDossier(target) {
  try { return JSON.parse(await fs.readFile(dossierFile(target), "utf8")); }
  catch { return null; }
}

async function saveDossier(target, dossier) {
  try {
    await fs.mkdir(dossierDir(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(dossierFile(target), JSON.stringify(dossier, null, 2));
  } catch { /* caching is best-effort */ }
  return dossier;
}

// buildDossier(target, { depth, client, host, cwd, env, cache })
//   depth: how many function candidates to analyze deeply (default 6, bounded)
//   client: an injected ReaClient (tests pass a fake); otherwise one is spawned
//   cache: false to skip the cache read/write (default true)
export async function buildDossier(target, {
  depth = 6, client, host = createHost(), cwd = process.cwd(), env = process.env, cache = true,
} = {}) {
  if (cache) {
    const cached = await loadDossier(target);
    if (cached) return cached;
  }

  let own = false;
  if (!client) {
    const cmd = reaCommand(["mcp"], { cwd, env });
    client = new ReaClient({ command: cmd.command, args: cmd.args, env });
    try { await client.start(); } catch (e) {
      const dossier = emptyDossier(target, null, [`REA unavailable: ${e.message}`]);
      return cache ? saveDossier(target, dossier) : dossier;
    }
    own = true;
  }

  const ctx = { client, host, target, depth: Math.max(0, Math.min(depth, 32)), evidence: [], limits: [], components: [], summary: "" };
  try {
    await route(ctx);
  } catch (e) {
    ctx.limits.push(`dossier pass aborted: ${e.message}`);
  } finally {
    if (own) await client.stop();
  }

  const dossier = {
    target: compactTarget(target),
    createdAt: new Date().toISOString(),
    reaVersion: client.serverInfo?.version || null,
    summary: ctx.summary || summarize(target, ctx),
    components: ctx.components,
    js: ctx.js || null,
    native: ctx.native || null,
    dotnet: ctx.dotnet || null,
    evidence: dedupeEvidence(ctx.evidence),
    limits: ctx.limits,
  };
  return cache ? saveDossier(target, dossier) : dossier;
}

// ---- routing --------------------------------------------------------------

async function route(ctx) {
  const kind = ctx.target.kind;
  if (kind === "electron" || kind === "cef" || kind === "webview") return routeJs(ctx);
  if (kind === "browser") return routeBrowser(ctx);
  if (kind === "dotnet") return routeDotnet(ctx);
  if (kind === "native" || kind === "qt" || kind === "flutter" || kind === "java") return routeNative(ctx);
  ctx.limits.push(`no dossier route for kind "${kind}"; recorded components only`);
  ctx.components.push({ type: "runtime", runtimes: ctx.target.runtimes });
}

async function routeJs(ctx) {
  const { target } = ctx;
  ctx.components.push({ type: "runtime", runtimes: target.runtimes });

  // Fuses come from the Electron binary, not a .js source file.
  if (target.kind === "electron" && target.exe && !/\.(js|mjs|cjs|asar)$/i.test(target.exe)) {
    const fuses = await call(ctx, "inspect_electron_fuses", { path: target.exe });
    if (fuses.ok) ctx.components.push({ type: "electron-fuses", facts: trimObj(fuses.data?.normalized_result || fuses.data, 1500) });
    else ctx.limits.push(`inspect_electron_fuses: ${fuses.error}`);
  }

  const input = jsInputPath(ctx.host, target);
  if (!input) {
    ctx.limits.push("couldn't locate the app's JavaScript (app.asar / app dir) to analyze");
    ctx.js = null;
    return;
  }
  // `complete` inlines the application graph (nodes/edges/routes); `summary`
  // returns only coverage counts. We extract a bounded slice either way.
  const res = await call(ctx, "analyze_javascript_application", { input_path: input, detail: "complete" });
  if (!res.ok) { ctx.limits.push(`analyze_javascript_application: ${res.error}`); ctx.js = null; return; }
  const nr = res.data?.normalized_result || res.data;
  ctx.js = extractJs(nr);
  const jsLimits = arr(nr?.limitations).map(l => (typeof l === "string" ? l : JSON.stringify(l)));
  for (const l of jsLimits.slice(0, 5)) ctx.limits.push(`js: ${l}`);
  if (jsLimits.length > 5) ctx.limits.push(`js: …and ${jsLimits.length - 5} more analysis limitations`);
  ctx.components.push({ type: "js-app", inputPath: input, coverage: nr?.coverage || nr?.graph?.coverage || null });
}

async function routeBrowser(ctx) {
  ctx.components.push({ type: "runtime", runtimes: ctx.target.runtimes });
  ctx.js = null;
  ctx.limits.push("browser target: the renderer is Chromium itself; per-site analysis happens against the loaded page, not a bundled app graph");
}

async function routeDotnet(ctx) {
  const { target } = ctx;
  ctx.components.push({ type: "runtime", runtimes: target.runtimes });
  const id = await call(ctx, "inspect_managed_artifact", { path: target.exe, detail: "summary" });
  if (!id.ok) { ctx.limits.push(`inspect_managed_artifact: ${id.error}`); return; }
  const nr = id.data?.normalized_result || id.data;
  ctx.dotnet = {
    identity: pick(nr, ["assembly", "mvid", "frameworks", "identity", "classification"]),
    counts: nr?.counts || nr?.coverage || null,
  };
  const members = await call(ctx, "inspect_managed_members", { path: target.exe, detail: "summary" });
  if (members.ok) {
    const mr = members.data?.normalized_result || members.data;
    ctx.dotnet.members = { counts: mr?.counts || null };
  } else ctx.limits.push(`inspect_managed_members: ${members.error}`);
}

async function routeNative(ctx) {
  const { target } = ctx;
  ctx.components.push({ type: "runtime", runtimes: target.runtimes });
  const native = { exports: [], imports: [], classes: [], candidates: [], hardening: null };

  // Hardening — offline, works for ELF/PE/Mach-O.
  const hard = await call(ctx, "inspect_binary_hardening", { path: target.exe });
  if (hard.ok) native.hardening = summariseHardening(hard.data?.normalized_result || hard.data);
  else ctx.limits.push(`inspect_binary_hardening: ${hard.error}`);

  // Exports / imports.
  if (target.format === "macho") {
    // inspect_macho needs a macOS host; on other hosts it's unsupported.
    const macho = await openAnd(ctx, "inspect_macho", { detail: "summary" });
    if (macho.ok) native.machoSummary = trimObj(macho.data?.normalized_result || macho.data, 800);
    else ctx.limits.push(`inspect_macho: ${macho.error} (Mach-O inspection needs a macOS host)`);
    // ObjC / Swift metadata (also macOS-bound).
    const objc = await openAnd(ctx, "get_objc_classes", {});
    if (objc.ok) native.classes = namesOf(objc.data).slice(0, 200);
    else ctx.limits.push(`get_objc_classes: ${objc.error}`);
    const swift = await openAnd(ctx, "analyze_swift_types", {});
    if (swift.ok) native.swift = trimObj(swift.data, 600);
    else ctx.limits.push(`analyze_swift_types: ${swift.error}`);
  } else {
    const ex = await call(ctx, "inspect_native_exports", { path: target.exe, detail: "complete" });
    if (ex.ok) native.exports = countOrNames(ex.data?.normalized_result || ex.data);
    else ctx.limits.push(`inspect_native_exports: ${ex.error}`);
    if (target.format === "pe") {
      const im = await call(ctx, "inspect_pe_imports", { path: target.exe, detail: "complete" });
      if (im.ok) native.imports = countOrNames(im.data?.normalized_result || im.data);
      else ctx.limits.push(`inspect_pe_imports: ${im.error}`);
    } else if (target.format === "elf") {
      const dep = await call(ctx, "inspect_elf_dependencies", { path: target.exe, detail: "complete" });
      if (dep.ok) native.imports = countOrNames(dep.data?.normalized_result || dep.data);
      else ctx.limits.push(`inspect_elf_dependencies: ${dep.error}`);
    }
  }

  // Rust / Go embedded metadata — offline, cheap, often decisive.
  const rust = await call(ctx, "inspect_rust_binary", { path: target.exe, detail: "summary" });
  if (rust.ok && !rust.data?.error) native.rust = trimObj(rust.data?.normalized_result || rust.data, 400);
  const go = await call(ctx, "inspect_go_binary", { path: target.exe, detail: "summary" });
  if (go.ok && !go.data?.error) native.go = trimObj(go.data?.normalized_result || go.data, 400);

  // Function candidates need a decompile engine (Ghidra/Hopper/IDA/Kuna).
  await nativeCandidates(ctx, native);

  ctx.native = native;
}

// Open the binary, check whether an analysis provider is bound, then list a
// bounded set of procedures as candidates. No engine → an honest limit.
async function nativeCandidates(ctx, native) {
  const opened = await call(ctx, "open_binary", { path: ctx.target.exe });
  if (!opened.ok) { ctx.limits.push(`open_binary: ${opened.error}`); return; }
  const session = await call(ctx, "binary_session", { detail: "summary" });
  const bound = boundProvider(session.ok ? session.data : null);
  if (!bound) {
    ctx.limits.push("no decompilation provider is bound (Ghidra/Hopper/IDA/Kuna absent), so function boundaries and pseudocode are unavailable; static facts above still hold");
    await call(ctx, "close_binary", {});
    return;
  }
  const procs = await call(ctx, "list_procedures", { detail: "summary" });
  if (procs.ok) {
    const rows = rowsOf(procs.data).slice(0, Math.max(0, ctx.depth));
    for (const p of rows) {
      const name = p.name || p.symbol || null;
      const address = p.address ?? p.start ?? null;
      native.candidates.push({ name, address, size: p.size ?? null, evidence: name ? "symbol" : "procedure", provider: bound });
    }
  } else ctx.limits.push(`list_procedures: ${procs.error}`);
  await call(ctx, "close_binary", {});
}

// ---- REA call helpers -----------------------------------------------------

async function call(ctx, name, args) {
  try {
    const data = await ctx.client.call(name, args, { timeoutMs: 60000 });
    collectEvidence(ctx, data);
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: oneLine(e.message) };
  }
}

// Tools that operate on the already-open binary. Ensures it's open first.
async function openAnd(ctx, name, args) {
  if (!ctx._opened) {
    const o = await call(ctx, "open_binary", { path: ctx.target.exe });
    if (!o.ok) return { ok: false, error: `open_binary failed: ${o.error}` };
    ctx._opened = true;
  }
  return call(ctx, name, args);
}

function boundProvider(session) {
  if (!session) return null;
  const nr = session.normalized_result || session;
  const b = nr?.analysis_provider_binding || nr?.provider_binding || nr?.binding;
  if (b && (b.id || b.provider?.id)) return b.id || b.provider?.id;
  return null;
}

// ---- shaping helpers ------------------------------------------------------

function extractJs(nr) {
  if (!nr) return null;
  const graph = nr.graph || nr;
  const nodes = arr(graph.nodes);
  const byKind = {};
  for (const n of nodes) { const k = n.kind || "node"; byKind[k] = (byKind[k] || 0) + 1; }
  const modules = nodes.filter(n => /module|file|source|script/i.test(n.kind || "")).map(nodeLabel).filter(Boolean).slice(0, 200);
  const ipc = nodes.filter(n => /ipc|channel|message/i.test(n.kind || "")).map(nodeLabel).filter(Boolean).slice(0, 100);
  const bridges = nodes.filter(n => /bridge|preload|contextBridge|expose/i.test(n.kind || "")).map(nodeLabel).filter(Boolean).slice(0, 100);
  const routes = arr(nr.route_inventory?.routes || nr.routes).map(r => (typeof r === "string" ? r : r.path || r.route || r.id)).filter(Boolean).slice(0, 200);
  return {
    nodeKinds: byKind,
    modules,
    ipc,
    bridges,
    routes,
    commands: [],
    statistics: nr.statistics || nr.summary || null,
  };
}
const nodeLabel = n => n?.observations?.[0]?.label || n?.identity?.key || n?.node_id || null;

function summariseHardening(nr) {
  const img = arr(nr?.images)[0];
  if (!img) return trimObj(nr, 300);
  const out = {};
  for (const r of arr(img.rows)) out[r.property] = r.state;
  return { format: img.format, arch: img.architecture, bits: img.bits, ...out };
}

// { names:[...], count } — names when the rows carry them, else just a count.
function countOrNames(nr) {
  const rows = rowsOf(nr);
  const names = rows.map(r => (typeof r === "string" ? r : r.name || r.symbol || r.value || r.path || r.library)).filter(Boolean);
  const c = nr?.counts || nr?.coverage;
  const count = names.length || (c?.total ?? c?.examined ?? null);
  return { count, names: names.slice(0, 200) };
}

function rowsOf(res) {
  const nr = res?.normalized_result || res;
  if (!nr) return [];
  if (Array.isArray(nr)) return nr;
  for (const k of ["rows", "items", "results", "entries", "symbols", "exports", "imports", "procedures", "strings", "names", "dependencies", "packages", "classes"]) {
    if (Array.isArray(nr[k])) return nr[k];
  }
  return [];
}
function namesOf(res) {
  return rowsOf(res).map(r => (typeof r === "string" ? r : r.name || r.label || r.value)).filter(Boolean);
}

function collectEvidence(ctx, data) {
  const id = data?.evidence_id || data?.parameters?.parent_evidence_id;
  const op = data?.operation || data?.normalized_result?.parent_operation;
  if (id) ctx.evidence.push({ id, operation: op || null });
}
function dedupeEvidence(list) {
  const seen = new Set(); const out = [];
  for (const e of list) { if (seen.has(e.id)) continue; seen.add(e.id); out.push(e); }
  return out.slice(0, 100);
}

function summarize(target, ctx) {
  const bits = [`${target.name} — ${target.kind}`];
  if (target.version) bits[0] += ` ${target.version}`;
  if (target.format) bits.push(`${target.format}/${target.arch || "?"}`);
  if (ctx.js) bits.push(`${Object.values(ctx.js.nodeKinds || {}).reduce((a, b) => a + b, 0)} JS nodes`);
  if (ctx.native?.candidates?.length) bits.push(`${ctx.native.candidates.length} function candidates`);
  if (ctx.limits.length) bits.push(`${ctx.limits.length} limits`);
  return bits.join(" · ");
}

// ---- small utils ----------------------------------------------------------

function jsInputPath(host, target) {
  const pp = host.pp;
  const candidates = [];
  if (target.bundle) {
    const res = pp.join(target.bundle, "Contents", "Resources");
    candidates.push(pp.join(res, "app.asar"), pp.join(res, "app"));
  }
  if (target.exe) {
    const dir = pp.dirname(target.exe);
    candidates.push(pp.join(dir, "resources", "app.asar"), pp.join(dir, "resources", "app"));
    // Unpacked / dev app: the exe sits in the app dir itself (package.json next
    // to it, like demo/electron-app).
    if (host.exists(pp.join(dir, "package.json"))) candidates.push(dir);
  }
  for (const c of candidates) if (host.exists(c)) return host.real ? host.real(c) : c;
  return null;
}

function compactTarget(t) {
  return { id: t.id, name: t.name, kind: t.kind, version: t.version, exe: t.exe, bundle: t.bundle, format: t.format, arch: t.arch, platform: t.platform, runtimes: t.runtimes };
}
function emptyDossier(target, reaVersion, limits) {
  return { target: compactTarget(target), createdAt: new Date().toISOString(), reaVersion, summary: `${target.name} — ${target.kind}`, components: [{ type: "runtime", runtimes: target.runtimes }], js: null, native: null, dotnet: null, evidence: [], limits };
}

const arr = x => (Array.isArray(x) ? x : []);
const pick = (o, keys) => { const out = {}; for (const k of keys) if (o && o[k] != null) out[k] = o[k]; return out; };
const oneLine = s => String(s || "").replace(/\s+/g, " ").slice(0, 240);
function trimObj(o, n) { const s = typeof o === "string" ? o : JSON.stringify(o); return s.length > n ? JSON.parse(JSON.stringify(shallow(o, n))) : o; }
function shallow(o, n) { try { const s = JSON.stringify(o); if (s.length <= n) return o; } catch {} if (Array.isArray(o)) return o.slice(0, 20); if (o && typeof o === "object") { const out = {}; let c = 0; for (const [k, v] of Object.entries(o)) { if (c++ > 30) break; out[k] = typeof v === "object" && v ? "[…]" : v; } return out; } return o; }
