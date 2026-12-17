// buildDossier / loadDossier — the quick, bounded REA pass that turns a
// TargetContext into the Dossier of ARCHITECTURE.md, cached per app version at
// ~/.morse/dossiers/<target.id>/<version>.json. The agent digs deeper itself
// through the `rea` MCP server; this is the overview it starts from.
//
//   electron / cef / webview  Electron fuses + the JS application: entry,
//                             IPC channels, contextBridge APIs, windows,
//                             endpoints, modules, routes
//   browser                   components only (the renderer is Chromium)
//   dotnet                    assembly identity + member counts
//   native / qt / flutter /   hardening, exports, imports, Mach-O/ObjC/Swift
//   java                      facts on macOS, Rust/Go metadata; exported
//                             functions as hook candidates; the procedure
//                             count when a decompiler is bound
//
// Every REA call is guarded: a failure becomes a `limits` entry, never a
// throw. The whole pass shares one time budget. Evidence ids are REA's
// content digests of each result, so the agent can cite and re-derive them.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../shared/paths.js";
import { createHost } from "../targets/index.js";
import { ReaClient } from "./client.js";
import { reaCommand } from "./provision.js";
import { buildSurfaceMap, summarizeSurfaces } from "./surfaces.js";
import { inspectBinaryLocally } from "./local-bin.js";

const CALL_TIMEOUT_MS = 60000;
// REA's default per-file read cap is 64 MiB; Electron Framework, Chrome and
// Node are bigger than that.
const MAX_FILE_BYTES = 512 * 1024 * 1024;

// ---- cache ------------------------------------------------------------------

const sanitize = s => String(s).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);

// The cache key is the app version. Without one, it's a fingerprint of the
// executable (size + mtime) so an updated binary never reuses a stale pass.
function versionKey(target, host) {
  if (target.version) return sanitize(target.version);
  const st = target.exe ? host.stat?.(target.exe) : null;
  if (!st) return "unknown";
  return "unversioned-" + crypto.createHash("sha256").update(`${target.exe}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 12);
}

export function dossierDir(target, { dir = paths.dossiers } = {}) {
  return path.join(dir, sanitize(target.id || "unknown"));
}
export function dossierFile(target, { dir = paths.dossiers, host = createHost() } = {}) {
  return path.join(dossierDir(target, { dir }), `${versionKey(target, host)}.json`);
}

// The cached dossier for this target and version, or null.
export async function loadDossier(target, { dir, host } = {}) {
  try {
    const d = JSON.parse(await fs.readFile(dossierFile(target, { dir, host }), "utf8"));
    return d && typeof d === "object" && d.target ? d : null;
  } catch { return null; }
}

async function saveDossier(target, dossier, { dir, host }) {
  const file = dossierFile(target, { dir, host });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(tmp, JSON.stringify(dossier, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file); // atomic: a concurrent reader sees old or new, never half
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

// ---- build ------------------------------------------------------------------

// buildDossier(target, { depth, client, host, cwd, env, cache, dir, budgetMs, signal })
//   depth:    how many hook candidates to list (default 12, at most 64)
//   client:   a started ReaClient to use (tests inject one); else one is
//             spawned for this pass and stopped after it
//   cache:    false skips reading and writing the cache
//   budgetMs: the time budget for the whole pass (default 2 minutes)
//   reaCmd:   { command, args } to spawn instead of reaCommand(["mcp"])
export async function buildDossier(target, {
  depth = 12, client, host = createHost(), cwd = process.cwd(), env = process.env,
  cache = true, dir, budgetMs = 120000, signal, reaCmd,
} = {}) {
  if (cache) {
    const cached = await loadDossier(target, { dir, host });
    if (cached) return cached;
  }

  let own = false;
  if (!client) {
    const cmd = reaCmd || reaCommand(["mcp"], { cwd, env });
    client = new ReaClient({ command: cmd.command, args: cmd.args, env: cmd.env || env });
    try { await client.start(); } catch (e) {
      // Not cached: REA may well be there next time.
      return dossierOf(target, { host, limits: [`REA unavailable: ${oneLine(e.message)}`] });
    }
    own = true;
  }

  const ctx = {
    client, host, target, signal,
    depth: Math.max(0, Math.min(Number(depth) || 0, 64)),
    deadline: Date.now() + budgetMs,
    evidence: [], limits: [], components: [{ type: "runtime", runtimes: target.runtimes || [] }],
    js: null, native: null, dotnet: null, calls: 0, failures: 0,
  };
  let aborted = false;
  try {
    await route(ctx);
  } catch (e) {
    aborted = true;
    ctx.limits.push(`dossier pass stopped: ${oneLine(e.message)}`);
  } finally {
    if (own) await client.stop();
  }

  const dossier = dossierOf(target, { ...ctx, reaVersion: client.serverInfo?.version || null });
  // Cache only a pass that ran: not one cut short, nor one where REA failed
  // every call (it was broken, not the app).
  const ran = !aborted && !(ctx.calls > 0 && ctx.failures === ctx.calls);
  if (cache && ran) await saveDossier(target, dossier, { dir, host });
  return dossier;
}

function dossierOf(target, { reaVersion = null, components, js = null, native = null, dotnet = null, evidence = [], limits = [], host = null }) {
  components ??= [{ type: "runtime", runtimes: target.runtimes || [] }];
  const d = {
    target: {
      id: target.id, name: target.name, kind: target.kind, version: target.version ?? null,
      exe: target.exe, bundle: target.bundle ?? null, format: target.format ?? null,
      arch: target.arch ?? null, platform: target.platform, runtimes: target.runtimes || [],
    },
    createdAt: new Date().toISOString(),
    reaVersion,
    summary: "",
    components,
    js, native, dotnet,
    surfaces: [],
    evidence: dedupe(evidence, e => e.id).slice(0, 100),
    limits,
  };
  d.surfaces = buildSurfaceMap({ target, dossier: d, host });
  d.summary = summarize(d);
  return d;
}

// ---- routes -----------------------------------------------------------------

async function route(ctx) {
  const kind = ctx.target.kind;
  if (!ctx.target.exe) { ctx.limits.push("the target has no executable path to analyse"); return; }
  if (kind === "electron" || kind === "cef" || kind === "webview") return routeJs(ctx);
  if (kind === "browser") {
    ctx.limits.push("browser: the renderer is Chromium itself; inspect the loaded page with the web adapter instead of a bundled app graph");
    return;
  }
  if (kind === "dotnet") return routeDotnet(ctx);
  if (["native", "qt", "flutter", "java"].includes(kind)) {
    if (kind === "java") ctx.limits.push("java: this pass reads the JVM launcher binary, not the application's jars");
    if (kind === "flutter") ctx.limits.push("flutter: Dart code is AOT-compiled into a separate library this pass doesn't read");
    return routeNative(ctx);
  }
  ctx.limits.push(`no dossier route for kind "${kind}"`);
}

async function routeJs(ctx) {
  const { target, host } = ctx;
  if (target.kind === "electron") {
    // macOS keeps the fuse wire in Electron Framework; REA finds it from the bundle.
    const at = target.platform === "darwin" && target.bundle ? target.bundle : target.exe;
    if (!/\.(c|m)?js$/i.test(at)) {
      const r = await call(ctx, "inspect_electron_fuses", { path: at });
      if (r.ok) {
        const fuses = fusesOf(r.data);
        if (fuses) ctx.components.push({ type: "electron-fuses", ...fuses });
        else ctx.limits.push("no Electron fuse wire found in the binary; fuse state is unknown");
      }
    }
  }

  const input = jsInputPath(host, target);
  if (!input) { ctx.limits.push("couldn't find the app's JavaScript (app.asar or app/) to analyse; web_modules reads it live from the running app (.spa bundles, a V8 snapshot)"); return; }
  const remaining = ctx.deadline - Date.now();
  const res = await call(ctx, "analyze_javascript_application", {
    input_path: input, detail: "summary", analysis_timeout_ms: Math.max(1000, Math.min(remaining - 5000, 90000)),
  }, { timeoutMs: Math.min(remaining, 120000) });
  if (!res.ok) return;
  const nr = res.data?.normalized_result || {};
  const parent = nr.parent_evidence_id;
  const sum = nr.summary || {};
  const js = {
    inputPath: input,
    entry: null,
    modules: [], ipc: [], bridges: [], windows: [], endpoints: [], routes: [],
    commands: [], // not extracted by the quick pass
    statistics: sum.statistics || null,
    electron: sum.electron || null,
    evidenceId: parent || null,
  };
  for (const l of arr(nr.limitations).slice(0, 5)) ctx.limits.push(`js: ${oneLine(l)}`);
  if (arr(nr.limitations).length > 5) ctx.limits.push(`js: …and ${nr.limitations.length - 5} more (evidence ${parent})`);
  ctx.js = js;
  if (!parent) { ctx.limits.push("js: REA returned no retained evidence id, so no facts were read"); return; }

  const source = { kind: "retained-evidence", evidence_id: parent };
  const facts = await call(ctx, "inspect_analysis_view", { source, view: {
    kind: "javascript-facts",
    where: { kinds: ["electron-main", "ipc-channel", "ipc-handler", "context-bridge-api", "browser-window", "endpoint"] },
    property_keys: ["resolved_path", "declared_path", "channel", "side", "api_key", "members", "preload_path", "value"],
    offset: 0, limit: 200,
  } });
  if (facts.ok) {
    const rows = arr(facts.data?.normalized_result?.rows);
    const ipc = new Map(), bridges = new Map();
    for (const r of rows) {
      const p = r.properties || {}, at = whereOf(r);
      if (r.kind === "electron-main") js.entry ??= p.resolved_path || p.declared_path || null;
      else if ((r.kind === "ipc-channel" || r.kind === "ipc-handler") && typeof p.channel === "string") {
        const e = ipc.get(p.channel) || ipc.set(p.channel, { channel: p.channel, where: [] }).get(p.channel);
        if (at && !e.where.includes(at)) e.where.push(at);
      } else if (r.kind === "context-bridge-api" && p.api_key) {
        bridges.set(p.api_key, { api: p.api_key, members: arr(p.members).map(m => (typeof m === "string" ? m : m?.name)).filter(Boolean).slice(0, 50), where: at });
      } else if (r.kind === "browser-window") js.windows.push({ preload: p.preload_path ?? null, where: at });
      else if (r.kind === "endpoint" && p.value != null) js.endpoints.push(String(p.value));
    }
    js.ipc = [...ipc.values()].slice(0, 100);
    js.bridges = [...bridges.values()];
    js.windows = js.windows.slice(0, 20);
    js.endpoints = [...new Set(js.endpoints)].slice(0, 50);
    if (facts.data?.normalized_result?.coverage?.exhausted === false) ctx.limits.push(`js: more Electron facts than the first 200 (evidence ${parent})`);
  }

  const mods = await call(ctx, "inspect_analysis_view", { source, view: {
    kind: "javascript-facts", where: { kinds: ["javascript-module"] }, property_keys: ["path"], offset: 0, limit: 500,
  } });
  if (mods.ok) {
    js.modules = [...new Set(arr(mods.data?.normalized_result?.rows).map(r => r.properties?.path || whereOf(r)?.replace(/:\d+$/, "")).filter(Boolean))].slice(0, 200);
  }

  const routes = await call(ctx, "inspect_analysis_view", { source, view: { kind: "javascript-routes", collection: "routes", offset: 0, limit: 64 } });
  if (routes.ok) js.routes = arr(routes.data?.normalized_result?.items).map(i => i?.path).filter(Boolean);
  ctx.components.push({ type: "js-app", inputPath: input, statistics: js.statistics });
}

async function routeDotnet(ctx) {
  const { target, host } = ctx;
  // A .NET Core app's .exe is a native apphost; the IL is in <name>.dll.
  const pp = host.pp;
  const dll = pp.join(pp.dirname(target.exe), pp.basename(target.exe).replace(/\.exe$/i, "") + ".dll");
  const assemblyPath = /\.exe$/i.test(target.exe) && host.exists(dll) ? dll : target.exe;
  const art = await call(ctx, "inspect_managed_artifact", { path: assemblyPath, detail: "summary" });
  if (!art.ok) return;
  const s = art.data?.normalized_result?.summary || {};
  if (s.classification?.status === "not-managed") { ctx.limits.push(`${assemblyPath} has no .NET metadata`); return; }
  ctx.dotnet = {
    path: assemblyPath,
    assembly: s.assembly ?? null,
    module: s.module ?? null,
    frameworks: arr(s.target_frameworks),
    runtime: s.classification?.runtime_family ?? null,
    counts: null,
  };
  const mem = await call(ctx, "inspect_managed_members", { path: assemblyPath, detail: "summary" });
  if (mem.ok) ctx.dotnet.counts = mem.data?.normalized_result?.summary?.reported_counts ?? null;
}

async function routeNative(ctx) {
  const { target } = ctx;
  const exe = target.exe;
  const native = { hardening: null, exports: null, imports: null, libraries: [], classes: [], candidates: [], procedures: null };
  ctx.native = native;

  const hard = await call(ctx, "inspect_binary_hardening", { path: exe, max_file_bytes: MAX_FILE_BYTES });
  if (hard.ok) native.hardening = hardeningOf(hard.data?.normalized_result);

  if (target.format === "pe" || target.format === "elf") {
    const ex = await call(ctx, "inspect_native_exports", { path: exe, max_file_bytes: MAX_FILE_BYTES, detail: "complete" }, { quiet: true });
    if (!ex.ok) {
      // Too many exports to send inline: take the count from the summary view.
      const sum = await call(ctx, "inspect_native_exports", { path: exe, max_file_bytes: MAX_FILE_BYTES, detail: "summary" });
      if (sum.ok) {
        const nr = sum.data?.normalized_result;
        native.exports = { count: nr?.coverage?.total ?? null, names: [], evidenceId: nr?.parent_evidence_id || null };
        ctx.limits.push(`inspect_native_exports: too many exports to list inline (${native.exports.count ?? "?"}); page them through the rea server`);
      }
    } else {
      const rows = arr(ex.data?.normalized_result?.exports);
      native.exports = { count: rows.length, names: rows.map(r => r.name).filter(Boolean).slice(0, 200) };
      // Exported functions are hookable by name, with the export table as evidence.
      native.candidates = rankCandidates(rows
        .filter(r => r.name && !r.forwarder && (r.type == null || r.type === "function")))
        .slice(0, ctx.depth)
        .map(r => ({ name: r.name, address: r.address ?? r.value ?? null, evidence: "export", evidenceId: ex.data.evidence_id || null }));
    }
  }
  if (target.format === "pe") {
    const im = await call(ctx, "inspect_pe_imports", { path: exe, max_file_bytes: MAX_FILE_BYTES });
    if (im.ok) {
      const dlls = arr(im.data?.normalized_result?.imports);
      native.libraries = dlls.map(d => d.name).filter(Boolean);
      const fns = dlls.flatMap(d => arr(d.functions).map(f => `${d.name}!${f.name ?? `#${f.ordinal}`}`));
      native.imports = { count: fns.length, names: fns.slice(0, 200) };
    }
  } else if (target.format === "elf") {
    const dep = await call(ctx, "inspect_elf_dependencies", { path: exe, max_file_bytes: MAX_FILE_BYTES, detail: "complete" });
    if (dep.ok) {
      const nr = dep.data?.normalized_result || {};
      native.libraries = arr(nr.needed).map(n => n.name).filter(Boolean);
      const names = arr(nr.imports).map(i => (typeof i === "string" ? i : i?.name)).filter(Boolean);
      native.imports = { count: names.length, names: names.slice(0, 200) };
    }
  }

  const rust = await call(ctx, "inspect_rust_binary", { path: exe, detail: "summary" });
  const rs = rust.ok ? rust.data?.normalized_result?.summary : null;
  if (rs && (rs.auditable_metadata || rs.rustc_commit)) native.rust = { rustc: rs.rustc_commit ?? null, auditable: !!rs.auditable_metadata };
  const go = await call(ctx, "inspect_go_binary", { path: exe, detail: "summary" });
  const gs = go.ok ? go.data?.normalized_result?.summary : null;
  if (gs?.build_info) native.go = trim(gs.build_info, 600);

  // Everything below works on REA's open-binary session.
  const opened = await call(ctx, "open_binary", { path: exe });
  if (!opened.ok) return;
  try {
    if (target.format === "macho") {
      const m = await call(ctx, "inspect_macho", { detail: "summary" });
      if (m.ok) native.macho = trim(m.data?.normalized_result?.summary ?? null, 1500);
      const objc = await call(ctx, "get_objc_classes", {});
      if (objc.ok) native.classes = namesOf(objc.data).slice(0, 200);
    }
    const session = await call(ctx, "binary_session", { detail: "summary" });
    const provider = session.ok ? session.data?.result?.analysis_provider_binding?.provider?.id || null : null;
    if (!provider) {
      const local = inspectBinaryLocally(exe, { host: ctx.host, limit: Math.max(ctx.depth * 3, 60) });
      if (local.strings && local.strings.length) {
        native.strings = local.strings.slice(0, 60);
      }
      if (local.symbols.length) {
        native.localSymbols = { tool: local.tool, count: local.symbols.length, demangledCount: local.demangledCount, sample: local.symbols.slice(0, 80) };
        if (!native.candidates.length) {
          native.candidates = local.symbols.slice(0, ctx.depth).map((s) => ({
            name: s.demangled || s.name,
            symbol: s.name,
            address: s.address,
            language: s.language,
            evidence: s.evidence,
          }));
        }
      } else {
        ctx.limits.push("no decompiler is bound (Ghidra/Hopper/IDA/Kuna), so function boundaries and pseudocode aren't available; the hook candidates are exports only");
      }
      return;
    }
    const procs = await call(ctx, "list_procedures", { detail: "summary" });
    if (procs.ok) {
      const nr = procs.data?.normalized_result || {};
      native.procedures = { provider, count: nr.coverage?.total ?? null, evidenceId: nr.parent_evidence_id || null };
    }
  } finally {
    await call(ctx, "close_binary", {}, { quiet: true });
  }
}

// ---- REA call ---------------------------------------------------------------

async function call(ctx, name, args, { timeoutMs = CALL_TIMEOUT_MS, quiet = false } = {}) {
  const remaining = ctx.deadline - Date.now();
  if (remaining < 1000) {
    if (!quiet) ctx.limits.push(`${name}: skipped, the dossier's time budget was spent`);
    return { ok: false };
  }
  if (ctx.signal?.aborted) throw new Error("cancelled");
  ctx.calls++;
  try {
    const data = await ctx.client.call(name, args, { timeoutMs: Math.min(timeoutMs, remaining), signal: ctx.signal });
    const id = data?.evidence_id;
    if (id) ctx.evidence.push({ id, operation: data.operation === "inspect_analysis_view" ? `${data.normalized_result?.parent_operation || name} (view)` : data.operation || name });
    return { ok: true, data };
  } catch (e) {
    if (e.cancelled) throw e;
    ctx.failures++;
    if (!quiet) ctx.limits.push(`${name}: ${oneLine(e.message)}`);
    return { ok: false };
  }
}

// ---- shaping ----------------------------------------------------------------

function fusesOf(data) {
  const nr = data?.normalized_result;
  const wire = arr(nr?.slices).flatMap(s => arr(s.sentinels))[0];
  if (!wire) return null;
  const fuses = {};
  for (const f of arr(wire.fuses)) if (f?.name) fuses[f.name] = f.state;
  const implications = {};
  for (const i of arr(nr.runtime_implications)) if (i?.subject) implications[i.subject] = i.outcome;
  return { wireVersion: wire.wire_version ?? null, fuses, implications, evidenceId: data.evidence_id || null };
}

function hardeningOf(nr) {
  const img = arr(nr?.images)[0];
  if (!img) return null;
  const out = { format: img.format ?? null, arch: img.architecture ?? null, bits: img.bits ?? null };
  for (const r of arr(img.rows)) if (r?.property) out[r.property] = r.state;
  return out;
}

function namesOf(data) {
  const nr = data?.normalized_result ?? data?.result ?? data;
  const rows = Array.isArray(nr) ? nr : arr(nr?.classes ?? nr?.rows ?? nr?.items);
  return rows.map(r => (typeof r === "string" ? r : r?.name || r?.value)).filter(Boolean);
}

// "main.js:119" from a fact row's evidence location.
function whereOf(row) {
  const v = row?.evidence?.location?.available ? row.evidence.location.value : null;
  if (!v) return null;
  if (v.kind === "source-range") return v.start?.line != null ? `${v.source}:${v.start.line}` : v.source;
  return v.path || null;
}

// Where the app's JavaScript is: the bundle's or install dir's app.asar / app/,
// or (an unpacked app run by a stock Electron) the dir with package.json.
function jsInputPath(host, target) {
  const pp = host.pp;
  const cands = [];
  if (target.bundle) {
    const res = pp.join(target.bundle, "Contents", "Resources");
    cands.push(pp.join(res, "app.asar"), pp.join(res, "app"));
  }
  const dir = pp.dirname(target.exe);
  cands.push(pp.join(dir, "resources", "app.asar"), pp.join(dir, "resources", "app"));
  if (host.exists(pp.join(dir, "package.json"))) cands.push(dir);
  return cands.find(c => host.exists(c)) || null;
}

function summarize(d) {
  const t = d.target;
  const parts = [`${t.name} — ${t.kind}${t.version ? ` ${t.version}` : ""}${t.format ? ` (${t.format}/${t.arch || "?"})` : ""}`];
  const fuses = d.components.find(c => c.type === "electron-fuses");
  if (fuses?.fuses) {
    const on = k => fuses.fuses[k];
    parts.push(`fuses: inspect args ${on("EnableNodeCliInspectArguments") ?? "?"}, asar integrity ${on("EnableEmbeddedAsarIntegrityValidation") ?? "?"}`);
  }
  if (d.js) {
    if (d.js.entry) parts.push(`main ${d.js.entry}`);
    if (d.js.ipc.length) parts.push(`${d.js.ipc.length} IPC channel(s): ${d.js.ipc.slice(0, 8).map(i => i.channel).join(", ")}`);
    if (d.js.bridges.length) parts.push(`bridge ${d.js.bridges.map(b => `window.${b.api}${b.members.length ? ` (${b.members.slice(0, 6).join(", ")})` : ""}`).join("; ")}`);
    if (d.js.modules.length) parts.push(`${d.js.modules.length} module(s)`);
    if (d.js.routes.length) parts.push(`${d.js.routes.length} route(s)`);
  }
  if (d.native) {
    const n = d.native;
    if (n.libraries.length) parts.push(`links ${n.libraries.slice(0, 6).join(", ")}${n.libraries.length > 6 ? "…" : ""}`);
    if (n.exports) parts.push(`${n.exports.count} export(s)`);
    if (n.imports) parts.push(`${n.imports.count} import(s)`);
    if (n.classes.length) parts.push(`${n.classes.length} ObjC class(es)`);
    if (n.rust) parts.push("Rust");
    if (n.go) parts.push("Go");
    if (n.procedures) parts.push(`${n.procedures.count ?? "?"} procedures via ${n.procedures.provider}`);
    if (n.candidates.length) parts.push(`hook candidates: ${n.candidates.map(c => c.name).join(", ")}`);
  }
  if (d.dotnet) parts.push(`.NET ${d.dotnet.frameworks.join(", ") || "assembly"}${d.dotnet.counts?.types != null ? `, ${d.dotnet.counts.types} types` : ""}`);
  const surf = summarizeSurfaces(d.surfaces);
  if (surf) parts.push(`surfaces (${surf})`);
  if (d.limits.length) parts.push(`${d.limits.length} limit(s) recorded`);
  return parts.join(" · ");
}

// Exported functions most likely to sit behind something a person does, first:
// UI event handlers by their conventional names (on_*, *_clicked, *_activate,
// *_changed, *_cb, *Handler, *Callback…), then the rest in export order.
// Runtime and linker symbols (_init, _start, __libc…) go last.
const HANDLER = /^on_|^on[A-Z]|_(clicked|activated?|changed|toggled|pressed|released|selected|response|cb|callback|handler)$|(Clicked|Activated?|Changed|Toggled|Pressed|Handler|Callback)$/;
const RUNTIME = /^(_init|_fini|_start|main|__|_ITM_|_IO_|_dl_|_edata|_end|frame_dummy|register_tm_clones|deregister_tm_clones)/;
export function rankCandidates(rows) {
  const score = r => (HANDLER.test(r.name) ? 0 : RUNTIME.test(r.name) ? 2 : 1);
  return rows.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => a.s - b.s || a.i - b.i).map(x => x.r);
}

const arr = x => (Array.isArray(x) ? x : []);
const oneLine = s => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
const dedupe = (list, key) => { const seen = new Set(); return list.filter(x => !seen.has(key(x)) && seen.add(key(x))); };
function trim(v, max) {
  if (v == null) return null;
  const s = JSON.stringify(v);
  return s.length <= max ? v : { truncated: true, preview: s.slice(0, max) };
}
