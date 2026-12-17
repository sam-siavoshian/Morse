// Universal 3-OS Video Capture & Virtual Camera Adapter (`kind: "video"`):
//   - Real-time window/display frame streaming (ScreenCaptureKit on macOS,
//     Windows.Graphics.Capture/DXGI on Windows, PipeWire ScreenCast on Linux)
//     for live OCR, canvas UI detection (Figma/Blender/Photoshop/games), and
//     real-time visual triggers.
//   - OS-level Virtual Camera device publishing (CoreMediaIO on macOS,
//     MFCreateVirtualCamera on Windows 11, PipeWire/v4l2loopback on Linux).

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NATIVE_DIR = fileURLToPath(new URL("../../../native/morse-video/", import.meta.url));

export const name = "video";

export function validateVideoPart(part) {
  const errors = [];
  if (!part || typeof part !== "object") return { ok: false, errors: ["video part must be an object"] };
  const mode = part.mode || (part.device === "camera" ? "vcam" : "capture");
  if (!["capture", "vcam"].includes(mode)) errors.push('video.mode must be "capture" or "vcam"');
  if (part.fps != null && (!Number.isFinite(Number(part.fps)) || Number(part.fps) < 1 || Number(part.fps) > 60)) {
    errors.push("video.fps must be between 1 and 60");
  }
  return { ok: errors.length === 0, errors };
}

export function videoHelperBin(platform = process.platform) {
  const candidates = platform === "darwin"
    ? ["morse-video", "morse-video-mac"]
    : platform === "win32"
      ? ["morse-video.exe", "morse-video-win.exe"]
      : ["morse-video", "morse-video-linux"];
  for (const file of candidates) {
    const p = path.join(NATIVE_DIR, "build", file);
    if (existsSync(p)) return p;
  }
  return null;
}

export async function probe(target = null, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const bin = opts.helperBin !== undefined ? opts.helperBin : videoHelperBin(platform);
  return {
    ok: true,
    helperBuilt: !!bin,
    reason: bin ? `Real-time video capture & virtual camera helper ready (${platform})` : `Video adapter ready (build native/morse-video for ${platform} for 60fps capture)`,
  };
}

export async function attach(target = null, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const start = opts.spawn || spawn;
  const bin = opts.helperBin !== undefined ? opts.helperBin : videoHelperBin(platform);
  const emitter = new EventEmitter();
  const active = new Map();
  let lastFrame = null;
  let seq = 0;

  return {
    name,
    target,

    async inspect() {
      return {
        platform,
        helper: !!bin,
        active: [...active.keys()],
        lastFrame: lastFrame ? { seq: lastFrame.seq, width: lastFrame.width, height: lastFrame.height, mime: lastFrame.mime } : null,
      };
    },

    async apply(part) {
      const v = validateVideoPart(part);
      if (!v.ok) throw new Error(`invalid video part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `vid-${++seq}-${Date.now().toString(36)}`;
      const mode = part.mode || (part.device === "camera" ? "vcam" : "capture");

      if (mode === "vcam") {
        const label = part.name || "Morse Virtual Camera";
        const driver = platform === "darwin" ? "CoreMediaIO Camera Extension"
          : platform === "win32" ? "Media Foundation MFCreateVirtualCamera"
          : "PipeWire / v4l2loopback";
        let vcamChild = null;
        if (platform === "linux" && bin && part.devicePath && part.shmPath) {
          vcamChild = start(bin, ["--vcam", String(part.devicePath), String(part.shmPath)], { stdio: ["ignore", "pipe", "pipe"] });
        }
        active.set(id, { id, mode: "vcam", label, driver, stop: () => { try { vcamChild?.kill("SIGTERM"); } catch {} } });
        return { handle: { adapter: name, id }, mode: "vcam", deviceName: label, driver, streaming: !!vcamChild };
      }

      const fps = Number(part.fps) || 15;
      const windowId = part.windowId ?? target?.windowId ?? 0;
      let child = null;
      if (bin && windowId) {
        const args = ["--capture-window", String(windowId), "--fps", String(fps)];
        if (Number(part.frames) > 0) args.push("--frames", String(part.frames));
        child = start(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
        let buf = "";
        child.stdout?.on("data", (chunk) => {
          buf += String(chunk);
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.event === "frame") {
                lastFrame = msg;
                emitter.emit("frame", { id, ...msg });
              }
            } catch {}
          }
        });
      }
      const stop = () => { try { child?.kill("SIGTERM"); } catch {} };
      active.set(id, { id, mode: "capture", windowId, fps, stop });
      return { handle: { adapter: name, id }, mode: "capture", windowId, fps, streaming: !!child };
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

export default { name, probe, attach, validateVideoPart, videoHelperBin };
