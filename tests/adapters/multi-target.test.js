import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { applyMod, revertTransaction } from "../../src/mods/apply.js";
import { createToolHandlers } from "../../src/agent/bridge.js";
import { tempDir } from "../helpers/home.js";

test("Phase 6: applyMod dispatches multi-app targetKey parts, routes events across apps, and reverts each app cleanly", async () => {
  const makeFakeSession = (label) => {
    const ev = new EventEmitter();
    const applied = [];
    const reverted = [];
    const received = [];
    return {
      label,
      applied,
      reverted,
      received,
      apply: async (part) => { applied.push(part); return { handle: { id: `${label}-h${applied.length}` } }; },
      revert: async (h) => { reverted.push(h.id); return true; },
      on: (name, fn) => { ev.on(name, fn); return () => ev.off(name, fn); },
      emit: (name, data) => { received.push({ name, data }); ev.emit(name, data); },
      trigger: (name, data) => ev.emit(name, data),
    };
  };

  const slackWeb = makeFakeSession("slack");
  const notionWeb = makeFakeSession("notion");

  const mod = {
    id: "m-multi",
    title: "Slack to Notion bridge",
    target: { id: "slack", name: "Slack" },
    targets: [{ key: "slack", name: "Slack" }, { key: "notion", name: "Notion" }],
    parts: [
      { kind: "web", targetKey: "slack", css: ".s{}" },
      { kind: "web", targetKey: "notion", css: ".n{}" },
    ],
    routes: [
      { from: "slack:web:message", to: "notion:web:apply", part: { kind: "web", js: "notify()" } },
    ],
  };

  const tx = await applyMod(mod, { web: slackWeb }, {
    validate: false,
    sessionsByTarget: { slack: { web: slackWeb }, notion: { web: notionWeb } },
  });
  assert.equal(tx.ok, true);
  assert.equal(slackWeb.applied.length, 1);
  assert.equal(notionWeb.applied.length, 1);

  // Trigger event on Slack -> should forward to Notion web session!
  slackWeb.trigger("message", { text: "Ship it" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(notionWeb.applied.length, 2);
  assert.equal(notionWeb.applied[1].js, "notify()");

  const rev = await revertTransaction(tx);
  assert.equal(rev.ok, true);
  assert.deepEqual(slackWeb.reverted, ["slack-h1"]);
  assert.deepEqual(notionWeb.reverted, ["notion-h1"]);
});

test("Phase 6: new agent tools (native_synthesize_sig, system_inspect, network_inspect, pty_inspect, native_scan_value) work through bridge", async () => {
  const workspace = tempDir("morse-p6-");
  const h = createToolHandlers({
    workspace,
    target: { name: "TestApp", arch: "arm64" },
    sessions: {
      system: { inspect: async (q) => ({ windows: [{ id: 1 }], q }) },
      network: { inspect: async () => ({ proxyUrl: "http://127.0.0.1:9999", mitm: true, rules: [] }) },
      pty: { inspect: async (q) => ({ mode: q.mode, lines: ["ok"] }) },
      native: { inspect: async (q) => ({ scanId: "vs-1", query: q, count: 1, hits: [{ address: "0x1000", value: 42 }] }) },
    },
  });

  const sig = await h.native_synthesize_sig({ hex: "fd 7b bf a9 20 00 00 b0 c0 03 5f d6", arch: "arm64" });
  assert.equal(sig.pattern, "fd 7b bf a9 ?? ?? ?? ?? c0 03 5f d6");

  const sys = await h.system_inspect({ what: "windows" });
  assert.equal(sys.windows.length, 1);

  const net = await h.network_inspect({});
  assert.equal(net.mitm, true);

  const pty = await h.pty_inspect({ mode: "tmux" });
  assert.equal(pty.mode, "tmux");

  const scan = await h.native_scan_value({ valueType: "i32", value: 42 });
  assert.equal(scan.scanId, "vs-1");
});
