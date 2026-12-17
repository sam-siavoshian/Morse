import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createWatcher } from "../../src/service/watcher.js";
import { createMod, validateMod } from "../../src/mods/schema.js";
import { modMatches, partsForTarget } from "../../src/mods/match.js";
import { applyMod, revertTransaction } from "../../src/mods/apply.js";
import { validateOverlayPart } from "../../src/adapters/ui/overlay.js";
import { JXA_TREE, parseHyprClients, parseSwayTree, windowBounds } from "../../src/adapters/ui/ax.js";
import { WIN_UIA_CS } from "../../src/adapters/ui/win-uia.js";

function fakeAdapter(name, log) {
  return {
    name,
    async probe() { return { ok: true }; },
    async attach(target) {
      const ee = new EventEmitter();
      let n = 0;
      return Object.assign(ee, {
        name,
        target,
        async apply(part) {
          const id = `${name}-${++n}`;
          log.push({ op: "apply", adapter: name, targetId: target.id, kind: part.kind, id });
          return { handle: { id } };
        },
        async revert(handle) {
          log.push({ op: "revert", adapter: name, targetId: target.id, id: handle.id });
          return true;
        },
        async detach() {},
      });
    },
  };
}

function makeWatcherEnv(modsList, targetsList) {
  const log = [];
  const adapters = new Map(["web", "native", "ui", "os", "audio"].map((n) => [n, fakeAdapter(n, log)]));
  const comp = {
    adapters: { get: (n) => adapters.get(n) },
    mods: {
      async list() { return modsList; },
      isSafeToApply(m) { return m.active !== false; },
      matches: modMatches,
      apply: (mod, sessions, backend) => applyMod(mod, sessions, { backend }),
      revert: (tx, sessions) => revertTransaction(tx, sessions),
      async setActive(id, v) { const m = modsList.find((x) => x.id === id); if (m) m.active = v; },
      async noteCrash() { return null; },
      async noteClean() {},
    },
    targets: {
      async processes() { return targetsList.map((t) => ({ pid: t.pid, ppid: 1, exe: t.exe || `/bin/${t.id}`, cmd: t.exe || `/bin/${t.id}` })); },
      async list() { return targetsList; },
      async fromPid(pid) { return targetsList.find((t) => t.pid === pid) || null; },
      sameSession() { return true; },
    },
    backend: { forMods: null },
  };
  const attachments = {
    async acquire(target, name) {
      const session = await adapters.get(name).attach(target);
      return { session, async release() { await session.detach(); } };
    },
  };
  return { comp, attachments, log };
}

test("watcher attaches os, audio, and web via:webview adapters via adapterForPart", async () => {
  const target = { id: "app.demo", name: "Demo", kind: "native", pid: 4242, pids: [4242], exe: "/Applications/Demo.app/Demo" };
  const mods = [
    createMod({
      id: "mod-os-audio-webview",
      match: { id: "app.demo", name: "Demo" },
      parts: [
        { kind: "os", surface: "scripting", verb: "run", args: { script: "return 1" } },
        { kind: "audio", device: "playback", filter: { gain: 0.5 } },
        { kind: "web", via: "webview", js: "console.log(1)" },
      ],
    }),
  ];
  const { comp, attachments, log } = makeWatcherEnv(mods, [target]);
  const watcher = createWatcher({ comp, attachments, interval: 60_000 });
  await watcher.tick();
  const appliedAdapters = log.filter((x) => x.op === "apply").map((x) => x.adapter).sort();
  assert.deepEqual(appliedAdapters, ["audio", "native", "os"]);
  await watcher.stop();
});

test("multi-app mod slices parts per target and system-scoped mod reconciles on system target", async () => {
  const appA = { id: "com.slack", name: "Slack", kind: "electron", pid: 1001, pids: [1001], exe: "/bin/slack" };
  const appB = { id: "com.mail", name: "Mail", kind: "native", pid: 1002, pids: [1002], exe: "/bin/mail" };
  const multiMod = createMod({
    id: "mod-multi",
    targets: [
      { key: "slack", id: "com.slack", name: "Slack" },
      { key: "mail", id: "com.mail", name: "Mail" },
    ],
    parts: [
      { kind: "web", target: "slack", js: "window.__s = 1;" },
      { kind: "os", target: "mail", surface: "scripting", verb: "run", args: { script: "return 1" } },
    ],
  });
  const sysMod = createMod({
    id: "mod-system",
    scope: "system",
    parts: [{ kind: "os", surface: "device", verb: "send-midi", args: { events: [{ type: "noteOn", note: 60, velocity: 100 }] } }],
  });
  assert.equal(validateMod(multiMod).ok, true);
  assert.equal(validateMod(sysMod).ok, true);
  assert.equal(partsForTarget(multiMod, appA).length, 1);
  assert.equal(partsForTarget(multiMod, appA)[0].kind, "web");
  assert.equal(partsForTarget(multiMod, appB).length, 1);
  assert.equal(partsForTarget(multiMod, appB)[0].kind, "os");

  const { comp, attachments, log } = makeWatcherEnv([multiMod, sysMod], [appA, appB]);
  const watcher = createWatcher({ comp, attachments, interval: 60_000 });
  await watcher.tick();
  assert.ok(log.some((x) => x.op === "apply" && x.targetId === "com.slack" && x.adapter === "web"));
  assert.ok(log.some((x) => x.op === "apply" && x.targetId === "com.mail" && x.adapter === "os"));
  assert.ok(log.some((x) => x.op === "apply" && x.targetId === "system" && x.adapter === "os"));
  await watcher.stop();
});

test("cross-part event routes forward adapter events and clean up on revert", async () => {
  const nativeEe = new EventEmitter();
  const seen = [];
  const sessions = {
    native: {
      async apply() { return { handle: { id: "n1" } }; },
      async revert() { return true; },
      on(ev, fn) { nativeEe.on(ev, fn); return () => nativeEe.off(ev, fn); },
    },
    ui: {
      async apply() { return { handle: { id: "u1" } }; },
      async revert() { return true; },
      setText(key, text) { seen.push({ key, text }); },
    },
  };
  const mod = createMod({
    id: "mod-bus",
    match: { id: "app.x" },
    routes: [{ from: "native:tap", to: "ui:setText", key: "status" }],
    parts: [
      { kind: "native", target: { kind: "export", module: "libc", symbol: "foo" }, action: { kind: "observe", onEnter: "emit(1)" } },
      { kind: "ui", overlay: { elements: [{ type: "text", id: "status", text: "init" }] } },
    ],
  });
  const tx = await applyMod(mod, sessions);
  assert.equal(tx.ok, true);
  nativeEe.emit("tap", { data: "bpm=128" });
  assert.deepEqual(seen, [{ key: "status", text: "bpm=128" }]);
  await revertTransaction(tx, sessions);
  nativeEe.emit("tap", { data: "bpm=140" });
  assert.equal(seen.length, 1);
});

test("overlay onClick accepts identifier and position; AX scripts emit identifiers and parse Wayland", async () => {
  const v = validateOverlayPart({
    kind: "ui",
    overlay: {
      elements: [
        { type: "button", label: "Record", onClick: { kind: "press", identifier: "rec-btn" } },
        { type: "button", label: "Canvas", onClick: { kind: "press", position: { x: 40, y: 80 } } },
      ],
    },
  });
  assert.equal(v.ok, true);
  assert.match(JXA_TREE, /AXIdentifier/);
  assert.match(WIN_UIA_CS, /AutomationId/);

  const hypr = parseHyprClients(JSON.stringify([{ address: "0x1", pid: 77, at: [10, 20], size: [800, 600], focused: true }]), [77]);
  assert.deepEqual(hypr, { wid: "0x1", bounds: { x: 10, y: 20, width: 800, height: 600 }, frontmost: true, compositor: "hyprland" });
  const sway = parseSwayTree(JSON.stringify({ nodes: [{ id: 9, pid: 88, focused: true, rect: { x: 5, y: 6, width: 400, height: 300 }, nodes: [] }] }), [88]);
  assert.deepEqual(sway, { wid: "9", bounds: { x: 5, y: 6, width: 400, height: 300 }, frontmost: true, compositor: "sway" });

  const prevWl = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = "wayland-1";
  try {
    const b = await windowBounds({ pid: 77, pids: [77], platform: "linux" }, {
      platform: "linux",
      run: async (bin) => (bin === "hyprctl" ? JSON.stringify([{ address: "0x1", pid: 77, at: [10, 20], size: [800, 600], focused: true }]) : null),
    });
    assert.equal(b.ok, true);
    assert.equal(b.transport, "wayland");
    assert.deepEqual(b.bounds, { x: 10, y: 20, width: 800, height: 600 });
  } finally {
    if (prevWl === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = prevWl;
  }
});
