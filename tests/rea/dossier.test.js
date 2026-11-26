// buildDossier routing/extraction against a fake ReaClient (no subprocess),
// plus loadDossier caching. Each fake tool returns a canned REA-shaped result.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";

async function withTmpHome(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-dossier-"));
  const prev = process.env.MORSE_HOME;
  process.env.MORSE_HOME = dir;
  // paths.js reads MORSE_HOME at import; re-import fresh each time.
  const { buildDossier, loadDossier } = await import("../../src/rea/dossier.js?" + Math.random());
  try { return await fn({ buildDossier, loadDossier, dir }); }
  finally { if (prev == null) delete process.env.MORSE_HOME; else process.env.MORSE_HOME = prev; await fs.rm(dir, { recursive: true, force: true }); }
}

// A fake client: canned responses keyed by tool name.
function fakeClient(responses, { calls = [] } = {}) {
  return {
    serverInfo: { name: "fake", version: "6.10.1" },
    async call(name, args) {
      calls.push({ name, args });
      const r = responses[name];
      if (r === undefined) throw new Error(`tool ${name} not available`);
      if (typeof r === "function") return r(args);
      return r;
    },
    async stop() {},
  };
}

// A fixture host that reports a JS app dir exists next to the exe.
function hostWith(existing = []) {
  const set = new Set(existing);
  return { pp: path.posix, platform: "linux", exists: p => set.has(p), real: p => p };
}

test("electron route: extracts JS graph, components, limits, evidence", async () => {
  await withTmpHome(async ({ buildDossier }) => {
    const appDir = "/opt/Tunes/resources/app";
    const client = fakeClient({
      inspect_electron_fuses: { evidence_id: "ev_fuse", normalized_result: { slices: [{ sentinel_count: 1 }] } },
      analyze_javascript_application: {
        evidence_id: "ev_js",
        normalized_result: {
          graph: { nodes: [
            { kind: "electron-main", observations: [{ label: "main.js" }] },
            { kind: "ipc-channel", observations: [{ label: "tunes:queue" }] },
            { kind: "context-bridge-api", observations: [{ label: "api" }] },
          ], coverage: { examined: 3, total: 3 } },
          route_inventory: { routes: ["/home", "/settings"] },
          limitations: ["a", "b", "c", "d", "e", "f", "g"],
        },
      },
    });
    const target = { id: "tunes", name: "Tunes", kind: "electron", version: "1.4.2", exe: "/opt/Tunes/Tunes", bundle: null, format: "elf", arch: "x64", platform: "linux", runtimes: [{ type: "electron" }] };
    const d = await buildDossier(target, { client, host: hostWith([appDir]), depth: 4 });
    assert.ok(d.js, "js section present");
    assert.equal(d.js.nodeKinds["ipc-channel"], 1);
    assert.deepEqual(d.js.routes, ["/home", "/settings"]);
    assert.ok(d.components.find(c => c.type === "electron-fuses"));
    assert.ok(d.components.find(c => c.type === "js-app"));
    assert.ok(d.evidence.find(e => e.id === "ev_js"));
    // Verbose JS limitations are capped (5 + a "…and N more").
    assert.ok(d.limits.filter(l => l.startsWith("js:")).length <= 6);
  });
});

test("native route: hardening, exports/imports, and honest no-engine limit", async () => {
  await withTmpHome(async ({ buildDossier }) => {
    const client = fakeClient({
      inspect_binary_hardening: { evidence_id: "ev_h", normalized_result: { images: [{ format: "elf", architecture: "x86_64", rows: [{ property: "pie", state: "enabled" }, { property: "nx", state: "enabled" }] }] } },
      inspect_native_exports: { normalized_result: { symbols: [{ name: "foo" }, { name: "bar" }] } },
      inspect_elf_dependencies: { normalized_result: { dependencies: [{ name: "libc.so.6" }] } },
      inspect_rust_binary: { error: "not rust" },
      inspect_go_binary: { error: "not go" },
      open_binary: { ok: true },
      binary_session: { normalized_result: { analysis_provider_binding: null } },
      close_binary: { ok: true },
    });
    const target = { id: "ls", name: "ls", kind: "native", version: "9", exe: "/bin/ls", bundle: null, format: "elf", arch: "x86_64", platform: "linux", runtimes: [{ type: "native-elf" }] };
    const d = await buildDossier(target, { client, host: hostWith([]), depth: 3 });
    assert.equal(d.native.hardening.pie, "enabled");
    assert.deepEqual(d.native.exports.names, ["foo", "bar"]);
    assert.deepEqual(d.native.imports.names, ["libc.so.6"]);
    assert.equal(d.native.candidates.length, 0);
    assert.ok(d.limits.some(l => /no decompilation provider/.test(l)));
  });
});

test("native route: lists candidates when a provider is bound", async () => {
  await withTmpHome(async ({ buildDossier }) => {
    const client = fakeClient({
      inspect_binary_hardening: { normalized_result: { images: [{ rows: [] }] } },
      inspect_native_exports: { normalized_result: { symbols: [] } },
      inspect_elf_dependencies: { normalized_result: { dependencies: [] } },
      inspect_rust_binary: { error: "x" }, inspect_go_binary: { error: "x" },
      open_binary: { ok: true },
      binary_session: { normalized_result: { analysis_provider_binding: { id: "ghidra" } } },
      list_procedures: { normalized_result: { procedures: [{ name: "compute_total", address: "0x1000", size: 64 }, { name: "main", address: "0x2000" }] } },
      close_binary: {},
    });
    const target = { id: "t", name: "t", kind: "native", version: "1", exe: "/x", format: "elf", arch: "x86_64", platform: "linux", runtimes: [] };
    const d = await buildDossier(target, { client, host: hostWith([]), depth: 10 });
    assert.equal(d.native.candidates.length, 2);
    assert.equal(d.native.candidates[0].name, "compute_total");
    assert.equal(d.native.candidates[0].provider, "ghidra");
  });
});

test("dotnet route: identity + members", async () => {
  await withTmpHome(async ({ buildDossier }) => {
    const client = fakeClient({
      inspect_managed_artifact: { normalized_result: { assembly: "App", mvid: "abc", frameworks: [".NETCoreApp,Version=v8.0"] } },
      inspect_managed_members: { normalized_result: { counts: { types: 42 } } },
    });
    const target = { id: "app", name: "App", kind: "dotnet", version: "1", exe: "/App.exe", format: "pe", arch: "x86_64", platform: "win32", runtimes: [{ type: "dotnet" }] };
    const d = await buildDossier(target, { client, host: hostWith([]), depth: 3 });
    assert.equal(d.dotnet.identity.assembly, "App");
    assert.equal(d.dotnet.members.counts.types, 42);
  });
});

test("loadDossier returns the cached pass; a second build reuses it", async () => {
  await withTmpHome(async ({ buildDossier, loadDossier }) => {
    let calls = 0;
    const client = fakeClient({ inspect_binary_hardening: () => { calls++; return { normalized_result: { images: [{ rows: [] }] } }; }, inspect_native_exports: {}, inspect_elf_dependencies: {}, inspect_rust_binary: { error: "" }, inspect_go_binary: { error: "" }, open_binary: {}, binary_session: { normalized_result: {} }, close_binary: {} });
    const target = { id: "cacheme", name: "c", kind: "native", version: "1", exe: "/c", format: "elf", arch: "x86_64", platform: "linux", runtimes: [] };
    await buildDossier(target, { client, host: hostWith([]) });
    const cached = await loadDossier(target);
    assert.ok(cached, "dossier cached to disk");
    const before = calls;
    await buildDossier(target, { client, host: hostWith([]) }); // served from cache
    assert.equal(calls, before, "no new REA calls on a cache hit");
  });
});

test("REA unavailable → an empty dossier with a clear limit, never a throw", async () => {
  await withTmpHome(async ({ buildDossier }) => {
    const client = { serverInfo: null, async call() { throw new Error("down"); }, async stop() {} };
    const target = { id: "x", name: "X", kind: "native", version: "1", exe: "/x", format: "elf", arch: "x64", platform: "linux", runtimes: [] };
    const d = await buildDossier(target, { client, host: hostWith([]), depth: 1 });
    assert.ok(Array.isArray(d.limits) && d.limits.length > 0);
    assert.equal(d.native.candidates.length, 0);
  });
});
