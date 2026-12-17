import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { detectAntiCheat } from "../../src/targets/anticheat.js";
import { attach as attachVideo } from "../../src/adapters/video/index.js";
import { attach as attachGpu, probe as probeGpu, buildVulkanLayerManifest, buildMetalPresentHookScript } from "../../src/adapters/gpu/index.js";
import { createPartsLayer } from "../../app/parts.js";
import { validatePart, adapterForPart } from "../../src/mods/schema.js";

test("Phase 4: selectGpuMode routes Vanguard/EAC/Fortnite to ban-safe compositor (ok: true) and executes live hooks on offline 3D apps", async () => {
  const v = detectAntiCheat({ processes: ["Valorant.exe", "vgc.exe"] });
  assert.equal(v.protected, true);
  assert.equal(v.engine, "Riot Vanguard");
  assert.equal(v.recommendation, "os-compositor");

  const eac = await probeGpu({ name: "Fortnite", platform: "win32" }, { modules: ["EasyAntiCheat_EOS.dll"] });
  assert.equal(eac.ok, true, "Fortnite / EAC titles must work seamlessly via compositor-capture without being blocked");
  assert.equal(eac.mode, "compositor-capture");
  assert.equal(eac.antiCheat, "EasyAntiCheat");

  const safeSess = await attachGpu({ name: "Fortnite", platform: "win32" }, { platform: "win32", modules: ["EasyAntiCheat_EOS.dll"] });
  const r = await safeSess.apply({ kind: "gpu", api: "auto" });
  assert.equal(r.mode, "compositor-capture");
  assert.equal(r.compositor, "dxgi-duplication+directcomposition");
  await safeSess.detach();

  let appliedHook = null;
  let revertedHandle = null;
  const fakeNative = {
    apply: async (p) => { appliedHook = p; return { handle: { id: "h-metal" } }; },
    revert: async (h) => { revertedHandle = h; return true; },
  };
  const clean = await attachGpu({ name: "Blender", platform: "darwin" }, { platform: "darwin", processes: ["Blender"], nativeSession: fakeNative });
  const rm = await clean.apply({ kind: "gpu", api: "metal" });
  assert.equal(rm.api, "metal");
  assert.equal(rm.installedLive, true);
  assert.ok(appliedHook?.action?.script.includes("CAMetalLayer"));
  assert.doesNotThrow(() => new Function(rm.hookScript));
  assert.equal(buildVulkanLayerManifest().layer.name, "VK_LAYER_MORSE_overlay");
  assert.doesNotThrow(() => new Function(buildMetalPresentHookScript()));
  await clean.revert(rm.handle);
  assert.deepEqual(revertedHandle, { id: "h-metal" });
  await clean.detach();
});

test("Phase 4: video adapter streams frames, exposes virtual camera, and registers in schema", async () => {
  assert.equal(validatePart({ kind: "video", mode: "capture", fps: 30 }).ok, true);
  assert.equal(adapterForPart({ kind: "video", device: "camera" }), "video");
  assert.equal(adapterForPart({ kind: "gpu", api: "vulkan" }), "gpu");

  const fakeOut = new EventEmitter();
  const fakeChild = { stdout: fakeOut, kill: () => {} };
  const sess = await attachVideo({ id: "figma", windowId: 77, platform: "darwin" }, { platform: "darwin", helperBin: "/fake/morse-video-mac", spawn: () => fakeChild });
  const frames = [];
  sess.on("frame", (f) => frames.push(f));
  const cap = await sess.apply({ kind: "video", mode: "capture", windowId: 77, fps: 30 });
  assert.equal(cap.streaming, true);
  fakeOut.emit("data", Buffer.from(JSON.stringify({ event: "frame", seq: 1, width: 1280, height: 720, mime: "image/jpeg", data: "AAAA" }) + "\n"));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].width, 1280);

  const cam = await sess.apply({ kind: "video", mode: "vcam", name: "Morse Cam" });
  assert.equal(cam.driver, "CoreMediaIO Camera Extension");
  await sess.revert(cap.handle);
  await sess.revert(cam.handle);
  await sess.detach();
});

test("Phase 4: app/parts.js creates independent overlay windows per windowId on multi-window apps", () => {
  const created = [];
  class FakeWin extends EventEmitter {
    constructor() { super(); created.push(this); this.webContents = Object.assign(new EventEmitter(), { send: () => {} }); }
    removeMenu() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    loadURL() {}
    isDestroyed() { return false; }
    isVisible() { return false; }
    setBounds() {}
    setShape() {}
    showInactive() {}
    hide() {}
    destroy() {}
  }
  const layer = createPartsLayer({ BrowserWindow: FakeWin, ipcMain: new EventEmitter(), screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) }, preload: "/p", url: "file:///u", platform: "darwin" });
  layer.reset([
    { id: "o1", targetId: "notes", pid: 500, windowId: 1001, visible: true, bounds: { x: 0, y: 0, width: 600, height: 400 }, region: { x: 10, y: 10, width: 100, height: 40 }, overlay: { elements: [] } },
    { id: "o2", targetId: "notes", pid: 500, windowId: 1002, visible: true, bounds: { x: 700, y: 0, width: 600, height: 400 }, region: { x: 710, y: 10, width: 100, height: 40 }, overlay: { elements: [] } },
  ]);
  assert.equal(created.length, 2, "two distinct windowIds on the same PID must get two independent parts windows");
  layer.destroy();
});
