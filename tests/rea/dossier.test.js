// buildDossier routing and extraction against a fake client that answers with
// the shapes real REA 6.10 returns (captured from it), and refuses argument
// keys REA's schemas don't declare — the way the real server does.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";

import { buildDossier, loadDossier, dossierFile } from "../../src/rea/dossier.js";

// The input keys of each REA tool the dossier uses (from REA 6.10.1 tools/list).
const SCHEMA = {
  inspect_electron_fuses: ["path"],
  analyze_javascript_application: ["input_path", "format", "integrity_policy", "source_paths", "semantic_precision", "max_semantic_nodes", "max_semantic_nodes_per_file", "max_semantic_unknowns", "max_semantic_unknowns_per_file", "max_heap_mb", "analysis_timeout_ms", "detail", "view"],
  inspect_analysis_view: ["source", "view"],
  inspect_managed_artifact: ["max_snapshot_bytes", "max_metadata_representation_bytes", "path", "detail"],
  inspect_managed_members: ["max_snapshot_bytes", "max_metadata_representation_bytes", "path", "detail", "type_names"],
  inspect_binary_hardening: ["path", "max_file_bytes"],
  inspect_macho: ["detail", "native_command_timeout_ms"],
  get_objc_classes: ["pattern"],
  inspect_native_exports: ["path", "max_file_bytes", "detail"],
  inspect_pe_imports: ["path", "max_file_bytes", "max_dlls", "max_functions"],
  inspect_elf_dependencies: ["path", "max_file_bytes", "max_needed", "max_versions", "max_imports", "detail"],
  inspect_rust_binary: ["path", "architecture", "producer_limits", "max_rustc_hashes", "detail", "view"],
  inspect_go_binary: ["path", "architecture", "include_string_literals", "max_input_bytes", "max_report_bytes", "max_build_info_bytes", "max_header_search_bytes", "max_string_literals", "max_string_literal_bytes", "max_string_bytes", "max_string_header_scan_bytes", "max_string_candidates", "detail"],
  open_binary: ["path", "format", "architecture", "entry_point", "flash_offset", "partition_table_offset", "provider_id", "snapshot_path"],
  binary_session: ["detail", "refresh_candidates", "expected_package_version", "expected_catalog_digest", "expected_server_path"],
  list_procedures: ["document", "detail"],
  close_binary: ["snapshot_path", "overwrite"],
};

function fakeClient(responses) {
  const calls = [];
  return {
    calls,
    serverInfo: { name: "rea", version: "6.10.1" },
    async call(name, args) {
      calls.push({ name, args });
      if (!SCHEMA[name]) throw new Error(`unknown tool ${name}`);
      const bad = Object.keys(args).filter(k => !SCHEMA[name].includes(k));
      if (bad.length) throw new Error(`The arguments for MCP tool ${name} do not match its advertised input schema. Unrecognized key: "${bad[0]}"`);
      const r = responses[name];
      if (r === undefined) throw new Error(`${name} unavailable`);
      return typeof r === "function" ? r(args) : r;
    },
    async stop() {},
  };
}

async function tmpDir() { return fs.mkdtemp(path.join(os.tmpdir(), "morse-dossier-")); }
const hostWith = (existing = [], stats = {}) => ({ pp: path.posix, platform: "linux", exists: p => existing.includes(p), stat: p => stats[p] || null });

const ev = (id, operation, normalized_result) => ({ evidence_id: id, operation, normalized_result });
const ELF_SESSION = { result: { open: true, analysis_provider_binding: null, analysis_provider_candidates: [] } };
const elfNative = {
  inspect_binary_hardening: ev("ev_h", "inspect_binary_hardening", { images: [{ format: "elf", architecture: "x86_64", bits: 64, rows: [{ property: "pie", state: "enabled" }, { property: "nx", state: "enabled" }] }] }),
  inspect_native_exports: ev("ev_x", "inspect_native_exports", { exports: [
    { name: "plugin_init", value: "0x1200", size: "40", type: "function" },
    { name: "plugin_table", value: "0x9000", size: "8", type: "object" },
    { name: "plugin_run", value: "0x1300", size: "90", type: "function" },
  ] }),
  inspect_elf_dependencies: ev("ev_d", "inspect_elf_dependencies", { needed: [{ index: 0, name: "libc.so.6" }, { index: 1, name: "libm.so.6" }], imports: [{ name: "malloc" }, { name: "free" }] }),
  // Not Rust, not Go: REA still answers, with null metadata.
  inspect_rust_binary: ev("ev_r", "inspect_analysis_view", { kind: "summary", summary: { auditable_metadata: null, rustc_commit: null } }),
  inspect_go_binary: ev("ev_g", "inspect_analysis_view", { kind: "summary", summary: { build_info: null } }),
  open_binary: { result: { path: "/opt/w/w", format: "elf" } },
  binary_session: ELF_SESSION,
  close_binary: { result: null },
};
const ELF_TARGET = { id: "w", name: "w", kind: "native", version: "1.0", exe: "/opt/w/w", bundle: null, format: "elf", arch: "x64", platform: "linux", runtimes: [{ type: "native-elf" }] };

test("native ELF: hardening, libraries, imports, exported functions as candidates, no false Rust/Go", async () => {
  const client = fakeClient(elfNative);
  const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), cache: false, depth: 5 });
  assert.deepEqual(d.native.hardening, { format: "elf", arch: "x86_64", bits: 64, pie: "enabled", nx: "enabled" });
  assert.deepEqual(d.native.libraries, ["libc.so.6", "libm.so.6"]);
  assert.deepEqual(d.native.imports, { count: 2, names: ["malloc", "free"] });
  assert.deepEqual(d.native.candidates.map(c => c.name), ["plugin_init", "plugin_run"], "functions only, not data exports");
  assert.equal(d.native.candidates[0].evidenceId, "ev_x");
  assert.equal(d.native.rust, undefined);
  assert.equal(d.native.go, undefined);
  assert.ok(d.limits.some(l => /no decompiler is bound/.test(l)));
  assert.ok(client.calls.some(c => c.name === "close_binary"), "the opened binary is closed");
  assert.match(d.summary, /links libc\.so\.6, libm\.so\.6/);
  assert.match(d.summary, /hook candidates: plugin_init, plugin_run/);
  assert.deepEqual(d.evidence.map(e => e.id).slice(0, 3), ["ev_h", "ev_x", "ev_d"]);
});

test("native: depth bounds the candidates", async () => {
  const d = await buildDossier(ELF_TARGET, { client: fakeClient(elfNative), host: hostWith(), cache: false, depth: 1 });
  assert.equal(d.native.candidates.length, 1);
});

test("native: a bound decompiler adds the procedure count", async () => {
  const client = fakeClient({
    ...elfNative,
    binary_session: { result: { open: true, analysis_provider_binding: { provider: { id: "ghidra", name: "Ghidra" }, selection_source: "automatic" } } },
    list_procedures: ev("ev_p", "inspect_analysis_view", { parent_evidence_id: "ev_pp", coverage: { total: 1834 } }),
  });
  const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), cache: false });
  assert.deepEqual(d.native.procedures, { provider: "ghidra", count: 1834, evidenceId: "ev_pp" });
  assert.equal(d.limits.some(l => /no decompiler/.test(l)), false);
});

test("native PE: imports per DLL; the call carries only keys REA accepts", async () => {
  const client = fakeClient({
    ...elfNative,
    inspect_native_exports: ev("ev_x", "inspect_native_exports", { exports: [{ name: "DllMain", ordinal: 1, address: "0x1000", forwarder: null }, { name: "Fwd", forwarder: "KERNEL32.Sleep" }] }),
    inspect_pe_imports: ev("ev_i", "inspect_pe_imports", { imports: [{ name: "KERNEL32.dll", functions: [{ name: "CloseHandle" }, { name: null, ordinal: 12 }] }, { name: "USER32.dll", functions: [{ name: "MessageBoxW" }] }] }),
  });
  const d = await buildDossier({ ...ELF_TARGET, format: "pe", exe: "C:/w/w.exe", platform: "win32" }, { client, host: hostWith(), cache: false });
  assert.deepEqual(d.native.libraries, ["KERNEL32.dll", "USER32.dll"]);
  assert.deepEqual(d.native.imports.names, ["KERNEL32.dll!CloseHandle", "KERNEL32.dll!#12", "USER32.dll!MessageBoxW"]);
  assert.deepEqual(d.native.candidates.map(c => c.name), ["DllMain"], "a forwarded export is not a hook point here");
  assert.equal(d.limits.filter(l => /Unrecognized key/.test(l)).length, 0, JSON.stringify(d.limits));
});

test("native: too many exports to send falls back to the count", async () => {
  const client = fakeClient({
    ...elfNative,
    inspect_native_exports: args => {
      if (args.detail === "complete") throw new Error("complete MCP response exceeds the stdio response budget");
      return ev("ev_xs", "inspect_analysis_view", { parent_evidence_id: "ev_xp", coverage: { total: 65203 } });
    },
  });
  const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), cache: false });
  assert.deepEqual(d.native.exports, { count: 65203, names: [], evidenceId: "ev_xp" });
  assert.ok(d.limits.some(l => /too many exports/.test(l)));
});

test("electron: fuses, entry, IPC channels with locations, bridge API, modules, routes", async () => {
  const appDir = "/opt/Tunes/resources/app.asar";
  const loc = (source, line) => ({ location: { available: true, value: { kind: "source-range", source, start: { line, column: 0 } } } });
  const client = fakeClient({
    inspect_electron_fuses: ev("ev_f", "inspect_electron_fuses", {
      slices: [{ sentinel_count: 1, sentinels: [{ wire_version: 1, fuses: [{ name: "RunAsNode", state: "disabled" }, { name: "EnableNodeCliInspectArguments", state: "disabled" }, { name: "EnableEmbeddedAsarIntegrityValidation", state: "enabled" }] }] }],
      runtime_implications: [{ subject: "node_cli_inspect_arguments", outcome: "ignored" }],
    }),
    analyze_javascript_application: ev("ev_js", "inspect_analysis_view", {
      kind: "summary", parent_evidence_id: "ev_jsp",
      summary: { statistics: { parsed_javascript_files: 4 }, electron: { context_bridge_apis: 1 } },
      limitations: ["a", "b", "c", "d", "e", "f", "g"],
    }),
    inspect_analysis_view: args => {
      assert.deepEqual(args.source, { kind: "retained-evidence", evidence_id: "ev_jsp" });
      if (args.view.kind === "javascript-routes") return ev("ev_rt", "inspect_analysis_view", { items: [{ path: "/home" }, { path: "/settings" }] });
      if (args.view.where.kinds.includes("javascript-module")) {
        return ev("ev_m", "inspect_analysis_view", { rows: [{ kind: "javascript-module", properties: { path: "main.js" } }, { kind: "javascript-module", properties: {}, evidence: loc("preload.js", 2) }, { kind: "javascript-module", properties: { path: "main.js" } }] });
      }
      return ev("ev_v", "inspect_analysis_view", { coverage: { exhausted: true }, rows: [
        { kind: "electron-main", properties: { resolved_path: "main.js" } },
        { kind: "ipc-channel", properties: { channel: "tunes:queue" }, evidence: loc("main.js", 119) },
        { kind: "ipc-channel", properties: { channel: "tunes:queue" }, evidence: loc("preload.js", 9) },
        { kind: "ipc-handler", properties: { channel: "tunes:like" }, evidence: loc("main.js", 120) },
        { kind: "context-bridge-api", properties: { api_key: "tunes", members: ["queue", "like"] }, evidence: loc("preload.js", 4) },
        { kind: "browser-window", properties: { preload_path: "preload.js" }, evidence: loc("main.js", 66) },
        { kind: "endpoint", properties: { value: "app://tunes/index.html" } },
      ] });
    },
  });
  const target = { id: "tunes", name: "Tunes", kind: "electron", version: "1.4.2", exe: "/opt/Tunes/tunes", bundle: null, format: "elf", arch: "x64", platform: "linux", runtimes: [{ type: "electron" }] };
  const d = await buildDossier(target, { client, host: hostWith([appDir]), cache: false });
  const fuses = d.components.find(c => c.type === "electron-fuses");
  assert.deepEqual(fuses.fuses, { RunAsNode: "disabled", EnableNodeCliInspectArguments: "disabled", EnableEmbeddedAsarIntegrityValidation: "enabled" });
  assert.equal(fuses.implications.node_cli_inspect_arguments, "ignored");
  assert.equal(d.js.inputPath, appDir);
  assert.equal(d.js.entry, "main.js");
  assert.deepEqual(d.js.ipc, [{ channel: "tunes:queue", where: ["main.js:119", "preload.js:9"] }, { channel: "tunes:like", where: ["main.js:120"] }]);
  assert.deepEqual(d.js.bridges, [{ api: "tunes", members: ["queue", "like"], where: "preload.js:4" }]);
  assert.deepEqual(d.js.windows, [{ preload: "preload.js", where: "main.js:66" }]);
  assert.deepEqual(d.js.endpoints, ["app://tunes/index.html"]);
  assert.deepEqual(d.js.modules, ["main.js", "preload.js"]);
  assert.deepEqual(d.js.routes, ["/home", "/settings"]);
  assert.equal(d.limits.filter(l => l.startsWith("js:")).length, 6, "5 REA limitations + one 'and N more'");
  assert.match(d.summary, /IPC channel\(s\): tunes:queue, tunes:like/);
  assert.match(d.summary, /bridge window\.tunes \(queue, like\)/);
  assert.match(d.summary, /inspect args disabled/);
  const js = client.calls.find(c => c.name === "analyze_javascript_application");
  assert.equal(js.args.detail, "summary", "never the multi-megabyte complete graph");
});

test("electron on macOS: fuses are read from the bundle, JS from Contents/Resources", async () => {
  const bundle = "/Applications/Tunes.app";
  const client = fakeClient({ inspect_electron_fuses: ev("ev_f", "x", { slices: [{ sentinels: [] }] }) });
  const target = { id: "t", name: "Tunes", kind: "electron", version: "1", exe: `${bundle}/Contents/MacOS/Tunes`, bundle, format: "macho", platform: "darwin", runtimes: [] };
  const d = await buildDossier(target, { client, host: hostWith([`${bundle}/Contents/Resources/app.asar`]), cache: false });
  assert.equal(client.calls[0].args.path, bundle);
  assert.ok(d.limits.some(l => /no Electron fuse wire/.test(l)));
  assert.equal(client.calls.find(c => c.name === "analyze_javascript_application").args.input_path, `${bundle}/Contents/Resources/app.asar`);
});

test("dotnet: reads the apphost's .dll, identity from the summary view", async () => {
  const client = fakeClient({
    inspect_managed_artifact: args => ev("ev_m", "inspect_analysis_view", { summary: {
      assembly: { name: "App", version: "1.2.0.0" }, module: { name: "App.dll", mvid: "abc" },
      target_frameworks: [".NETCoreApp,Version=v8.0"], classification: { status: "managed", runtime_family: "coreclr" }, _path: args.path,
    } }),
    inspect_managed_members: ev("ev_mm", "inspect_analysis_view", { summary: { reported_counts: { types: 42, methods: 300 } } }),
  });
  const target = { id: "app", name: "App", kind: "dotnet", version: "1", exe: "C:/App/App.exe", format: "pe", arch: "x64", platform: "win32", runtimes: [{ type: "dotnet" }] };
  const d = await buildDossier(target, { client, host: hostWith(["C:/App/App.dll"]), cache: false });
  assert.equal(client.calls[0].args.path, "C:/App/App.dll");
  assert.deepEqual(d.dotnet.assembly, { name: "App", version: "1.2.0.0" });
  assert.deepEqual(d.dotnet.frameworks, [".NETCoreApp,Version=v8.0"]);
  assert.equal(d.dotnet.counts.types, 42);
});

test("dotnet: a PE without CLR metadata is reported, not described", async () => {
  const client = fakeClient({ inspect_managed_artifact: ev("ev_m", "x", { summary: { classification: { status: "not-managed" } } }) });
  const d = await buildDossier({ ...ELF_TARGET, kind: "dotnet", exe: "/x/a.exe" }, { client, host: hostWith(), cache: false });
  assert.equal(d.dotnet, null);
  assert.ok(d.limits.some(l => /no \.NET metadata/.test(l)));
});

test("cache: a completed pass is stored and reused; another version isn't", async () => {
  const dir = await tmpDir();
  try {
    const client = fakeClient(elfNative);
    await buildDossier(ELF_TARGET, { client, host: hostWith(), dir });
    const n = client.calls.length;
    assert.ok(await loadDossier(ELF_TARGET, { dir }));
    await buildDossier(ELF_TARGET, { client, host: hostWith(), dir });
    assert.equal(client.calls.length, n, "served from the cache");
    await buildDossier({ ...ELF_TARGET, version: "1.1" }, { client, host: hostWith(), dir });
    assert.ok(client.calls.length > n, "a new version gets a new pass");
    const names = await fs.readdir(path.join(dir, "w"));
    assert.deepEqual(names.sort(), ["1.0.json", "1.1.json"], "no temp files left behind");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("cache: without a version the key follows the binary, so an update re-runs", async () => {
  const dir = await tmpDir();
  try {
    const t = { ...ELF_TARGET, version: null };
    const a = dossierFile(t, { dir, host: hostWith([], { "/opt/w/w": { size: 10, mtimeMs: 1 } }) });
    const b = dossierFile(t, { dir, host: hostWith([], { "/opt/w/w": { size: 10, mtimeMs: 2 } }) });
    assert.notEqual(a, b);
    assert.match(path.basename(a), /^unversioned-[0-9a-f]{12}\.json$/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("cache: a pass where every REA call failed is returned but not stored", async () => {
  const dir = await tmpDir();
  try {
    const client = { serverInfo: null, async call() { throw new Error("REA is not running"); }, async stop() {} };
    const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), dir });
    assert.ok(d.limits.some(l => /inspect_binary_hardening: REA is not running/.test(l)));
    assert.equal(await loadDossier(ELF_TARGET, { dir }), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("REA that can't start: a dossier with the reason, never a throw, nothing cached", async () => {
  const dir = await tmpDir();
  try {
    const d = await buildDossier(ELF_TARGET, { host: hostWith(), dir, reaCmd: { command: path.join(dir, "no-such-rea"), args: [] } });
    assert.equal(d.reaVersion, null);
    assert.ok(d.limits.some(l => /^REA unavailable: couldn't start REA/.test(l)), JSON.stringify(d.limits));
    assert.equal(d.native, null);
    assert.equal(await loadDossier(ELF_TARGET, { dir }), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a cancelled pass stops, says so, and isn't cached", async () => {
  const dir = await tmpDir();
  try {
    const ac = new AbortController();
    const client = fakeClient({ ...elfNative, inspect_native_exports: () => { ac.abort(); throw Object.assign(new Error("cancelled"), { cancelled: true }); } });
    const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), dir, signal: ac.signal });
    assert.ok(d.limits.some(l => /stopped: cancelled/.test(l)));
    assert.equal(await loadDossier(ELF_TARGET, { dir }), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("the time budget skips what's left instead of running long", async () => {
  // A call starts only with at least 1 s of the budget left: the first one starts with 1.3 s and
  // leaves at most 0.95 s (as 1.2 s of 1.5 s left 0.3 s).
  const client = fakeClient({ ...elfNative, inspect_binary_hardening: async () => { await new Promise(r => setTimeout(r, 350)); return elfNative.inspect_binary_hardening; } });
  const d = await buildDossier(ELF_TARGET, { client, host: hostWith(), cache: false, budgetMs: 1300 });
  assert.equal(client.calls.length, 1, "nothing after the budget ran out");
  assert.ok(d.limits.some(l => /time budget/.test(l)));
});

test("browser and unknown kinds: components and a limit, no REA calls", async () => {
  const client = fakeClient({});
  const b = await buildDossier({ ...ELF_TARGET, kind: "browser" }, { client, host: hostWith(), cache: false });
  assert.ok(b.limits.some(l => /Chromium itself/.test(l)));
  const u = await buildDossier({ ...ELF_TARGET, kind: "tauri" }, { client, host: hostWith(), cache: false });
  assert.ok(u.limits.some(l => /no dossier route/.test(l)));
  assert.equal(client.calls.length, 0);
});
