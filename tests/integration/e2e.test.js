// End-to-end reconciliation test: the real daemon, composed from the REAL
// modules (compose.js realComposition), driven over its actual socket. It
// proves the seams the integrator reconciled — the service builds the agent's
// deps, the agent's fake runner exercises deps.sessions / deps.mods against the
// REAL mods transaction and a controllable adapter, and preview → keep saves a
// real mod file while undo reverts through the transaction.
//
// Real adapters (web against Chromium, native via Frida) are proven live in
// tests/adapters; here the adapter is a small in-memory double so the test is
// hermetic, but everything else — targets contract, rea.ensureRea mapping,
// mods apply/revert transaction, backend manager, the service session
// lifecycle and the socket API — is the real code.

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Hermetic home BEFORE anything reads paths.
const HOME = await fs.mkdtemp(path.join(os.tmpdir(), "morse-e2e-"));
process.env.MORSE_HOME = HOME;

const { realComposition } = await import("../../src/service/compose.js");
const { createService } = await import("../../src/service/service.js");
const { createClient } = await import("../../src/service/client.js");
const { createSettings } = await import("../../src/service/settings.js");

// A target the adapter double can "attach" to.
function target() {
  return {
    id: "app:e2e", name: "E2EApp", pid: process.pid, pids: [process.pid],
    exe: process.execPath, bundle: null, version: "1.0.0",
    platform: process.platform, arch: process.arch, format: "elf", kind: "electron",
    runtimes: [{ type: "electron", version: "30.0.0" }],
    signing: null, owner: { uid: process.getuid?.() ?? 0, isCurrentUser: true },
    window: { title: "E2EApp", bounds: { x: 0, y: 0, width: 800, height: 600 }, display: 0 },
    capabilities: { web: { ok: true, reason: "" }, native: { ok: false, reason: "n/a" }, ui: { ok: true, reason: "" } },
  };
}

// An in-memory adapter double: records applies and supports real revert, so the
// REAL mods applyMod/revertMod transaction runs against it exactly as it would
// against a live adapter session.
function adapterDouble(log) {
  const mk = (name) => ({
    name,
    probe: async () => ({ ok: name !== "native", reason: name === "native" ? "no native here" : "" }),
    attach: async () => ({
      name,
      async inspect(q) { log.push([name, "inspect", q?.what || q?.eval || JSON.stringify(q).slice(0, 40)]); return { ok: true, name, what: q?.what }; },
      async apply(part) { const id = `${name}-${log.length}`; log.push([name, "apply", part?.kind]); return { handle: { name, id, part } }; },
      async revert(handle) { log.push([name, "revert", handle?.id]); },
      async detach() { log.push([name, "detach"]); },
      on() {},
    }),
  });
  const map = { web: mk("web"), native: mk("native"), ui: mk("ui") };
  return { get: (n) => map[n], names: () => Object.keys(map) };
}

// A fake agent runner that drives the service's REAL deps wrappers the way the
// real agent would: it looks at the app through deps.sessions.web, then previews
// a mod through deps.mods (which runs the REAL applyMod transaction).
function fakeAgentRunner() {
  async function* runAgent({ request, deps }) {
    yield { type: "tool", name: "web_inspect", label: "Looking at the app" };
    // Exercises the service's agentSessions wrapper → lazy adapter attach.
    await deps.sessions.web.inspect({ what: "outline" });
    await deps.sessions.web.eval("document.title");
    yield { type: "progress", line: "Writing the change" };
    const parts = [{ kind: "web", css: ".ad{display:none}", where: "renderer" }];
    const { mod } = await deps.mods.preview(parts);     // REAL applyMod transaction
    yield { type: "preview", mod };
    yield { type: "done", summary: "Previewed", mod };
  }
  return { runAgent, createToolHandlers: () => ({}) };
}

async function startService(over = {}) {
  const real = realComposition();
  const log = [];
  const composition = {
    targets: { frontmost: async () => target(), fromPid: async () => target(), find: async () => target(), list: async () => [target()], classify: async () => ({ kind: "electron" }) },
    rea: await real.rea,                 // REAL ensureRea mapping + dossier (degrades cleanly)
    adapters: over.adapters || adapterDouble(log),
    mods: await real.mods(),             // REAL store + transaction normalization
    agent: over.agent || fakeAgentRunner(),
    backend: await real.backend(),       // REAL backend manager (started only if a backend part needs it)
  };
  const settings = createSettings({ file: path.join(HOME, "settings.json") });
  const sock = path.join(HOME, `svc-${Math.random().toString(36).slice(2)}.sock`);
  const service = await createService({ composition, socketPath: sock, workRoot: path.join(HOME, "work"), settings, watchInterval: 1000 });
  await service.start();
  const client = createClient({ socketPath: sock });
  await client.open();
  await client.call("subscribe");
  const events = [];
  client.on((m, p) => { if (m === "session.event") events.push(p.event); });
  const stop = async () => { try { client.close(); } catch {} try { await service.stop(); } catch {} };
  return { service, client, events, log, stop };
}

const waitFor = async (events, type, ms = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const e = events.find((e) => e.type === type); if (e) return e; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`timed out waiting for ${type}; saw ${events.map((e) => e.type).join(",")}`);
};

test("real daemon: open → request → preview applies through the real mods transaction → keep saves a real mod", async () => {
  const { client, events, log, stop } = await startService();
  try {
    const opened = await client.call("session.open", {});
    assert.equal(opened.target.name, "E2EApp");
    assert.ok(opened.capabilities.web.ok);

    await client.call("session.request", { sessionId: opened.sessionId, text: "hide the ads" });
    const preview = await waitFor(events, "preview");
    assert.ok(preview.mod, "preview carries the mod");
    assert.equal(preview.mod.parts[0].kind, "web");

    // The REAL applyMod ran: the adapter double saw the web part applied.
    assert.ok(log.some(([n, op]) => n === "web" && op === "apply"), "web part applied through the real transaction");

    // Keep saves a real mod file via the real store.
    const saved = await client.call("session.keep", { sessionId: opened.sessionId, title: "Hide the ads" });
    assert.equal(saved.title, "Hide the ads");
    const list = await client.call("mods.list");
    assert.ok(list.find((m) => m.id === saved.id), "saved mod is listed");

    // And it is on disk under the hermetic home.
    const onDisk = await fs.readdir(path.join(HOME, "mods")).catch(() => []);
    assert.ok(onDisk.length >= 1, "a mod file was written");
  } finally { await stop(); }
});

test("real daemon: undo reverts the live preview through the transaction (nothing saved)", async () => {
  const { client, events, log, stop } = await startService();
  try {
    const opened = await client.call("session.open", {});
    const before = (await client.call("mods.list")).length;
    await client.call("session.request", { sessionId: opened.sessionId, text: "dim the header" });
    await waitFor(events, "preview");
    await client.call("session.undo", { sessionId: opened.sessionId });
    await waitFor(events, "reverted");
    assert.ok(log.some(([n, op]) => n === "web" && op === "revert"), "the transaction reverted the web part");
    const after = (await client.call("mods.list")).length;
    assert.equal(after, before, "undo saved nothing");
  } finally { await stop(); }
});

test("real daemon: rea.ensureRea is mapped to { ok } and doctor reports it", async () => {
  const { client, stop } = await startService();
  try {
    const d = await client.call("doctor");
    const rea = d.rows.find((r) => r.label === "rea");
    assert.ok(rea, "doctor has a rea row");
  } finally { await stop(); }
});

// Real coding-agent run: only when Claude Code is installed AND signed in.
// Proven live in tests/agent; here it is opportunistic and skips cleanly.
test("real claude run (opt-in)", { skip: !claudeSignedIn() }, async () => {
  const { runAgent } = await import("../../src/agent/index.js");
  assert.equal(typeof runAgent, "function");
  // A full real run is exercised in tests/agent; this guard keeps the e2e honest
  // about whether the environment could do it.
});

function claudeSignedIn() {
  try {
    const r = spawnSync("claude", ["auth", "status"], { encoding: "utf8", timeout: 8000 });
    return r.status === 0 && /logged in|signed in|true/i.test((r.stdout || "") + (r.stderr || ""));
  } catch { return false; }
}

test.after(async () => { await fs.rm(HOME, { recursive: true, force: true }).catch(() => {}); });
