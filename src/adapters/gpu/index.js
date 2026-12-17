// Anti-Cheat-Aware Universal GPU Swapchain Layer Adapter (`kind: "gpu"`):
//   - Always runs `detectAntiCheat()` first: if kernel anti-cheat is present,
//     refuses process injection cleanly and routes to the ban-safe OS compositor
//     + real-time video capture surface.
//   - For offline / non-anti-cheat GPU apps and games:
//     * Vulkan: generates standard Khronos implicit layer manifest + env (`VK_INSTANCE_LAYERS=VK_LAYER_MORSE_overlay`)
//     * macOS Metal: generates pure C-ABI `CAMetalLayer` / `presentDrawable:` Frida hook
//     * Windows DXGI: generates `IDXGISwapChain::Present` overlay spec

import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectAntiCheat, selectGpuMode } from "../../targets/anticheat.js";

const VK_LAYER_DIR = fileURLToPath(new URL("../../../native/morse-vk-layer/", import.meta.url));

export const name = "gpu";

export function vulkanLayerPath(platform = process.platform) {
  const file = platform === "darwin" ? "libmorse_vk_layer.dylib"
    : platform === "win32" ? "morse_vk_layer.dll"
    : "libmorse_vk_layer.so";
  const p = path.join(VK_LAYER_DIR, "build", file);
  return existsSync(p) ? p : path.join(VK_LAYER_DIR, "build", file);
}

export function validateGpuPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["gpu part must be an object"] };
  const api = part.api || "auto";
  if (!["auto", "metal", "dxgi", "vulkan"].includes(api)) {
    errors.push('gpu.api must be one of "auto", "metal", "dxgi", "vulkan"');
  }
  return { ok: errors.length === 0, errors };
}

/** Build a standard Khronos Vulkan implicit layer manifest for Morse's hardware overlay. */
export function buildVulkanLayerManifest(libraryPath = "./libmorse_vk_layer.so") {
  return {
    file_format_version: "1.0.0",
    layer: {
      name: "VK_LAYER_MORSE_overlay",
      type: "GLOBAL",
      library_path: libraryPath,
      api_version: "1.3.0",
      implementation_version: "1",
      description: "Morse hardware-accelerated overlay and frame-readback Vulkan layer",
      functions: {
        vkGetInstanceProcAddr: "morse_vkGetInstanceProcAddr",
        vkGetDeviceProcAddr: "morse_vkGetDeviceProcAddr",
      },
      enable_environment: { MORSE_VK_OVERLAY: "1" },
    },
  };
}

/** Pure C-ABI macOS Metal `presentDrawable:` frame observer script (zero ObjC JS bridge required). */
export function buildMetalPresentHookScript() {
  return `
(function () {
  var libobjc = Process.findModuleByName("libobjc.A.dylib");
  if (!libobjc) throw new Error("libobjc not loaded");
  var selReg = new NativeFunction(libobjc.getExportByName("sel_registerName"), "pointer", ["pointer"]);
  var getClass = new NativeFunction(libobjc.getExportByName("objc_getClass"), "pointer", ["pointer"]);
  var getMethod = new NativeFunction(libobjc.getExportByName("class_getInstanceMethod"), "pointer", ["pointer", "pointer"]);
  var getImp = new NativeFunction(libobjc.getExportByName("method_getImplementation"), "pointer", ["pointer"]);
  var cls = getClass(Memory.allocUtf8String("CAMetalLayer"));
  if (cls.isNull()) throw new Error("CAMetalLayer not loaded in this app");
  var m = getMethod(cls, selReg(Memory.allocUtf8String("nextDrawable")));
  if (m.isNull()) throw new Error("CAMetalLayer nextDrawable not found");
  var imp = getImp(m);
  var frames = 0;
  var h = Interceptor.attach(imp, {
    onLeave: function () {
      frames++;
      if (frames % 60 === 1) send({ kind: "tap", data: { gpu: "metal", frames: frames } });
    }
  });
  return function () { h.detach(); };
})();
`;
}

// Never blocks 3D games (including Fortnite/Valorant/Apex): selects the right
// mode automatically ("compositor-capture" for anti-cheat multiplayer titles,
// "swapchain-layer" for offline/creative 3D apps). Hardware DRM (HDCP/FairPlay/
// Widevine) is never bypassed.
export async function probe(target = null, opts = {}) {
  const sel = selectGpuMode({ target, processes: opts.processes, modules: opts.modules });
  return {
    ok: true,
    mode: sel.mode,
    ...(sel.antiCheat ? { antiCheat: sel.antiCheat } : {}),
    reason: sel.reason,
  };
}

export async function attach(target = null, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const ac = detectAntiCheat({ target, processes: opts.processes, modules: opts.modules });
  const sel = selectGpuMode({ target, processes: opts.processes, modules: opts.modules });
  const nativeSession = opts.nativeSession || null;
  const emitter = new EventEmitter();
  const active = new Map();
  let seq = 0;

  return {
    name,
    target,
    mode: sel.mode,
    antiCheat: ac,

    async inspect() {
      return { platform, mode: sel.mode, antiCheat: ac, active: [...active.keys()] };
    },

    async apply(part) {
      const v = validateGpuPart(part);
      if (!v.ok) throw new Error(`invalid gpu part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `gpu-${++seq}-${Date.now().toString(36)}`;

      if (sel.mode === "compositor-capture") {
        const compositor = platform === "win32"
          ? "dxgi-duplication+directcomposition"
          : platform === "darwin"
            ? "scstream+nspanel"
            : "pipewire-screencast";
        active.set(id, { id, mode: "compositor-capture", compositor, antiCheat: ac.engine, stop: () => {} });
        return {
          handle: { adapter: name, id },
          mode: "compositor-capture",
          compositor,
          antiCheat: ac.engine,
          note: sel.reason,
        };
      }

      const api = part.api && part.api !== "auto"
        ? part.api
        : (platform === "darwin" ? "metal" : platform === "win32" ? "dxgi" : "vulkan");
      let stop = () => {};
      let installedLive = false;
      let meta;

      if (api === "vulkan") {
        const libPath = vulkanLayerPath(platform);
        meta = {
          api,
          mode: "swapchain-layer",
          env: { VK_INSTANCE_LAYERS: "VK_LAYER_MORSE_overlay", VK_LAYER_PATH: VK_LAYER_DIR, MORSE_VK_OVERLAY: "1" },
          manifest: buildVulkanLayerManifest(libPath),
        };
      } else if (api === "metal") {
        const hookScript = buildMetalPresentHookScript();
        if (nativeSession && typeof nativeSession.apply === "function") {
          const res = await nativeSession.apply({ kind: "native", action: { kind: "advanced", script: hookScript } });
          installedLive = true;
          stop = () => nativeSession.revert(res.handle);
        }
        meta = { api, mode: "swapchain-layer", hookScript, installedLive };
      } else {
        meta = { api, mode: "swapchain-layer", hookTarget: "IDXGISwapChain::Present", installedLive };
      }

      active.set(id, { id, ...meta, stop });
      return { handle: { adapter: name, id }, ...meta };
    },

    async revert(handle) {
      const id = handle?.id;
      const rec = id ? active.get(id) : null;
      if (!rec) return false;
      active.delete(id);
      rec.stop();
      return true;
    },

    async detach() {
      for (const [id, rec] of [...active]) {
        active.delete(id);
        rec.stop();
      }
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(ev, fn) {
      emitter.on(ev, fn);
      return () => emitter.off(ev, fn);
    },
  };
}

export default { name, probe, attach, validateGpuPart, buildVulkanLayerManifest, buildMetalPresentHookScript };
