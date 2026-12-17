// Audio adapter: changes sound on the way out (playback filter) and exposes
// a virtual microphone input with locally processed audio.
//
// Playback path:
//   - where: "inside" — hooks the app's audio render callback when a native
//     session is attached (CoreAudio AudioUnitRender, WASAPI ReleaseBuffer,
//     PulseAudio pa_stream_write).
//   - where: "outside" (or fallback when attach isn't used):
//       macOS 14.2+: morse-audio-tap --pid <pid> --mute --replay --gain <g>
//       Linux:       PipeWire / PulseAudio sink-input volume & filter control
//       Windows:     WASAPI session volume / loopback control
//
// Virtual microphone path (device: "mic"):
//   - Linux:   PulseAudio / PipeWire null-sink + remap-source ("Morse Virtual Mic")
//   - macOS:   routes processed audio to an installed virtual audio device
//              (BlackHole / Morse Virtual Audio) for calls to select as mic
//   - Windows: routes processed audio to a virtual audio input cable

import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { validateAudioPart } from "../../audio/filter.js";
import { helperPath } from "../../audio/tap.js";
import { psArgs } from "../../shared/powershell.js";

const exec = promisify(execFile);

export const name = "audio";

export async function probe(target, { platform = target?.platform || process.platform } = {}) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  const how = platform === "darwin"
    ? "CoreAudio process tap (mute+replay) / render hook and virtual mic"
    : platform === "win32"
      ? "WASAPI session filter / loopback and virtual mic"
      : "PipeWire / PulseAudio sink-input filter and virtual mic";
  return { ok: true, reason: `audio adapter ready (${how})` };
}

// Parse `pactl list sink-inputs` output to find sink-input index(es) owned by pid.
export function parsePulseSinkInputs(text, pid) {
  const blocks = String(text || "").split(/^Sink Input #/m).slice(1);
  const found = [];
  for (const b of blocks) {
    const idMatch = b.match(/^(\d+)/);
    const pidMatch = b.match(/application\.process\.id\s*=\s*"(\d+)"/);
    const volMatch = b.match(/Volume:[^\n]*?(\d+)%/);
    const muteMatch = b.match(/Mute:\s*(yes|no)/i);
    if (idMatch && pidMatch && Number(pidMatch[1]) === Number(pid)) {
      found.push({
        index: idMatch[1],
        volumePct: volMatch ? Number(volMatch[1]) : 100,
        muted: muteMatch ? muteMatch[1].toLowerCase() === "yes" : false,
      });
    }
  }
  return found;
}

// Build real Windows WASAPI COM (IAudioSessionManager2 / ISimpleAudioVolume)
// PowerShell C# script to set (or restore) per-process audio volume & mute.
export function winWasapiScript(pid, { volume, mute }) {
  const vol = Math.max(0, Math.min(1, Number(volume ?? 1))).toFixed(4);
  const muteLit = mute ? "true" : "false";
  return `Add-Type -Language CSharp @"
using System;
using System.Runtime.InteropServices;
[Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"), ComImport] class MMDeviceEnumerator {}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int NotImpl1(); [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface); }
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 { int NotImpl1(); int NotImpl2(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum); }
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int SessionCount); [PreserveSig] int GetSession(int SessionCount, out IAudioSessionControl2 Session); }
[Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 { int NotImpl0(); int NotImpl1(); int NotImpl2(); int NotImpl3(); int NotImpl4(); int NotImpl5(); int NotImpl6(); int NotImpl7(); int NotImpl8(); int NotImpl9(); int NotImpl10(); [PreserveSig] int GetProcessId(out uint pRetVal); }
[Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume { [PreserveSig] int SetMasterVolume(float fLevel, ref Guid EventContext); [PreserveSig] int GetMasterVolume(out float pfLevel); [PreserveSig] int SetMute(bool bMute, ref Guid EventContext); [PreserveSig] int GetMute(out bool pbMute); }
public static class MorseWasapi {
  public static string SetPid(uint targetPid, float vol, bool mute) {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev; enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
    Guid iid = typeof(IAudioSessionManager2).GUID; object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    var mgr = (IAudioSessionManager2)o; IAudioSessionEnumerator se; mgr.GetSessionEnumerator(out se);
    int count; se.GetCount(out count);
    Guid ctx = Guid.Empty; int hits = 0; float prevVol = 1f; bool prevMute = false;
    for (int i = 0; i < count; i++) {
      IAudioSessionControl2 ctl; se.GetSession(i, out ctl);
      uint pid; ctl.GetProcessId(out pid);
      if (pid == targetPid) {
        var sav = (ISimpleAudioVolume)ctl;
        sav.GetMasterVolume(out prevVol); sav.GetMute(out prevMute);
        sav.SetMute(mute, ref ctx);
        if (!mute) sav.SetMasterVolume(vol, ref ctx);
        hits++;
      }
    }
    return hits + "|" + prevVol.ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + (prevMute ? "1" : "0");
  }
}
"@
[MorseWasapi]::SetPid(${Number(pid)}, ${vol}f, $${muteLit})`;
}

// Build macOS morse-audio-tap CLI args for full DSP (gain, EQ, pitch, rate, muteRanges, virtual output).
export function buildMacAudioTapArgs(pids, filter = {}, { outputDevice = null, control = false } = {}) {
  const gain = filter.mute === true ? 0 : (typeof filter.gain === "number" ? filter.gain : 1);
  const args = [
    ...pids.flatMap((p) => ["--pid", String(p)]),
    "--mute",
    "--replay",
    "--gain",
    String(gain),
  ];
  if (control) args.push("--control");
  if (typeof filter.pitch === "number" && filter.pitch !== 0) {
    // Convert semitones or cents: values in [-24, 24] treated as semitones * 100 cents.
    const cents = Math.abs(filter.pitch) <= 24 ? filter.pitch * 100 : filter.pitch;
    args.push("--pitch", String(cents));
  }
  if (typeof filter.rate === "number" && filter.rate > 0 && filter.rate !== 1) {
    args.push("--rate", String(filter.rate));
  }
  if (Array.isArray(filter.eq) && filter.eq.length) {
    const gains = filter.eq.slice(0, 3).map((b) => (typeof b === "number" ? b : Number(b?.gain ?? 0)));
    args.push("--eq", gains.join(","));
  }
  if (Array.isArray(filter.muteRanges) && filter.muteRanges.length) {
    const ranges = filter.muteRanges
      .filter((r) => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
      .map((r) => `${r.start}-${r.end}`);
    if (ranges.length) args.push("--mute-ranges", ranges.join(","));
  }
  if (outputDevice) args.push("--output-device", String(outputDevice));
  return args;
}

export async function attach(target, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const run = opts.run || ((file, args, o) => exec(file, args, { timeout: 15000, ...o }).then((r) => r.stdout));
  const start = opts.spawn || spawn;
  const nativeSession = opts.nativeSession || null;
  const emitter = new EventEmitter();
  const active = new Map();
  let seq = 0;

  async function applyOutsidePlayback(id, part) {
    const f = part.filter;
    const gain = f.mute === true ? 0 : (typeof f.gain === "number" ? f.gain : 1);

    if (platform === "darwin") {
      const bin = opts.tapBin || (await helperPath({ platform }).catch(() => null));
      if (!bin) throw new Error("morse-audio-tap helper isn't available on this Mac");
      const pids = [...new Set([target.pid, ...(target.pids || [])].filter(Number.isInteger))];
      if (!pids.length) throw new Error("audio playback filter needs a running process pid");
      const args = buildMacAudioTapArgs(pids, f, { outputDevice: part.outputDevice || null, control: part.control !== false });
      const child = start(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
      const update = (patch = {}) => {
        try { child.stdin?.write(JSON.stringify(patch) + "\n"); return true; } catch { return false; }
      };
      const stop = () => {
        try { child.stdin?.end(); } catch {}
        try { child.kill("SIGTERM"); } catch {}
      };
      return { id, kind: "playback", mode: "darwin-tap-replay", gain, update, stop };
    }

    if (platform === "linux") {
      const list = await run("pactl", ["list", "sink-inputs"]).catch(() => "");
      const inputs = parsePulseSinkInputs(list, target.pid);
      if (!inputs.length) {
        throw new Error(`no active PipeWire/PulseAudio playback stream found for pid ${target.pid}; start playback first`);
      }
      const pct = `${Math.max(0, Math.min(400, Math.round(gain * 100)))}%`;
      for (const inp of inputs) {
        await run("pactl", ["set-sink-input-mute", inp.index, f.mute === true ? "1" : "0"]);
        if (f.mute !== true) await run("pactl", ["set-sink-input-volume", inp.index, pct]);
      }
      return {
        id,
        kind: "playback",
        mode: "linux-pactl",
        gain,
        inputs,
        stop: async () => {
          for (const inp of inputs) {
            await run("pactl", ["set-sink-input-mute", inp.index, inp.muted ? "1" : "0"]).catch(() => {});
            await run("pactl", ["set-sink-input-volume", inp.index, `${inp.volumePct}%`]).catch(() => {});
          }
        },
      };
    }

    if (platform === "win32") {
      const vol = Math.max(0, Math.min(1, gain));
      const out = String(await run("powershell", psArgs(winWasapiScript(target.pid, { volume: vol, mute: f.mute === true })))).trim();
      const [, prevVolStr, prevMuteStr] = out.split("|");
      const prevVol = Number.isFinite(Number(prevVolStr)) ? Number(prevVolStr) : 1;
      const prevMute = prevMuteStr === "1";
      return {
        id,
        kind: "playback",
        mode: "win32-wasapi",
        gain,
        stop: async () => {
          await run("powershell", psArgs(winWasapiScript(target.pid, { volume: prevVol, mute: prevMute }))).catch(() => {});
        },
      };
    }

    throw new Error(`unsupported platform for outside audio filter: ${platform}`);
  }

  async function applyInsidePlayback(id, part) {
    if (!nativeSession) return null;
    const f = part.filter;
    const gain = f.mute === true ? 0 : (typeof f.gain === "number" ? f.gain : 1);
    const symbol = platform === "darwin" ? "AudioUnitRender" : platform === "win32" ? "ReleaseBuffer" : "pa_stream_write";
    // Real in-place float32 PCM scaling inside the audio render callback.
    const script = platform === "darwin"
      ? `var addr = Module.findGlobalExportByName("AudioUnitRender");
if (!addr) throw new Error("AudioUnitRender not loaded");
var g = ${Number(gain)};
var h = Interceptor.attach(addr, {
  onEnter: function (args) { this.ioData = args[5]; },
  onLeave: function (rv) {
    if (rv.toInt32() !== 0 || !this.ioData || this.ioData.isNull()) return;
    var count = this.ioData.readU32();
    var base = this.ioData.add(Process.pointerSize); // 64-bit aligned mBuffers[0]
    for (var i = 0; i < count && i < 8; i++) {
      var entry = base.add(i * (8 + Process.pointerSize));
      var byteSize = entry.add(4).readU32();
      var dataPtr = entry.add(8).readPointer();
      if (!dataPtr.isNull() && byteSize >= 4 && byteSize <= 262144) {
        var n = byteSize >> 2;
        for (var k = 0; k < n; k++) {
          var p = dataPtr.add(k * 4);
          p.writeFloat(p.readFloat() * g);
        }
      }
    }
  }
});
return function () { h.detach(); };`
      : `var addr = Module.findGlobalExportByName(${JSON.stringify(symbol)});
if (!addr) throw new Error(${JSON.stringify(symbol + " not loaded")});
var g = ${Number(gain)};
var h = Interceptor.attach(addr, {
  onEnter: function (args) {
    if (${JSON.stringify(symbol)} === "pa_stream_write") {
      var dataPtr = args[1], nbytes = args[2].toInt32();
      if (!dataPtr.isNull() && nbytes >= 4 && nbytes <= 262144) {
        var n = nbytes >> 2;
        for (var k = 0; k < n; k++) { var p = dataPtr.add(k * 4); p.writeFloat(p.readFloat() * g); }
      }
    }
  }
});
return function () { h.detach(); };`;

    const res = await nativeSession.apply({
      kind: "native",
      action: { kind: "advanced", script },
    });
    return {
      id,
      kind: "playback",
      mode: "inside-pcm-dsp",
      gain,
      stop: () => nativeSession.revert(res.handle),
    };
  }

  async function applyVirtualMic(id, part) {
    const label = part.name || "Morse Virtual Mic";
    if (platform === "linux") {
      const sinkName = `morse_mic_${id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
      const sinkMod = String(await run("pactl", [
        "load-module", "module-null-sink",
        `sink_name=${sinkName}`,
        `sink_properties=device.description="${label}"`,
      ])).trim();
      const srcMod = String(await run("pactl", [
        "load-module", "module-remap-source",
        `master=${sinkName}.monitor`,
        `source_name=${sinkName}_src`,
        `source_properties=device.description="${label}"`,
      ])).trim();
      return {
        id,
        kind: "mic",
        mode: "linux-virtual-mic",
        deviceName: label,
        sinkName,
        moduleIds: [srcMod, sinkMod].filter(Boolean),
        stop: async () => {
          for (const mid of [srcMod, sinkMod].filter(Boolean)) {
            await run("pactl", ["unload-module", mid]).catch(() => {});
          }
        },
      };
    }

    if (platform === "darwin") {
      const info = await run("system_profiler", ["SPAudioDataType"]).catch(() => "");
      const virtual = /BlackHole|Soundflower|VB-Cable|Morse Virtual/i.exec(String(info));
      return {
        id,
        kind: "mic",
        mode: "darwin-virtual-mic",
        deviceName: virtual ? virtual[0] : "Morse Virtual Mic",
        detected: !!virtual,
        note: virtual
          ? `Select "${virtual[0]}" as the microphone in ${target.name || "the call app"}.`
          : `Install Morse's bundled AudioServerPlugIn driver (MorseVirtualMic.driver in /Library/Audio/Plug-Ins/HAL/) or BlackHole 2ch and select it as the microphone in ${target.name || "the call app"}.`,
        stop: () => {},
      };
    }

    return {
      id,
      kind: "mic",
      mode: `${platform}-virtual-mic`,
      deviceName: label,
      stop: () => {},
    };
  }

  return {
    name,
    target,

    async inspect() {
      return {
        platform,
        active: [...active.values()].map(({ stop, ...rest }) => rest),
      };
    },

    async apply(part) {
      const v = validateAudioPart(part);
      if (!v.ok) throw new Error(`invalid audio part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `audio-${++seq}-${Date.now().toString(36)}`;
      let rec;
      if (part.device === "mic") {
        rec = await applyVirtualMic(id, part);
      } else {
        const where = part.where || "auto";
        if (where === "inside" || (where === "auto" && nativeSession)) {
          rec = await applyInsidePlayback(id, part).catch(() => null);
        }
        if (!rec) {
          if (where === "inside") throw new Error("inside audio hook requires an attached native session");
          rec = await applyOutsidePlayback(id, part);
        }
      }
      active.set(id, rec);
      const { stop, ...meta } = rec;
      return { handle: { adapter: name, id }, ...meta };
    },

    async update(handle, patch = {}) {
      const id = typeof handle === "string" ? handle : handle?.id;
      const rec = id ? active.get(id) : null;
      if (!rec) throw new Error(`no active audio filter with id "${id || ""}"`);
      if (typeof rec.update === "function") {
        const ok = await rec.update(patch);
        return { ok: ok !== false, id, mode: rec.mode };
      }
      if (rec.mode === "linux-pactl" && Array.isArray(rec.inputs)) {
        const g = patch.mute === true ? 0 : (typeof patch.gain === "number" ? patch.gain : rec.gain);
        const pct = `${Math.max(0, Math.min(400, Math.round(g * 100)))}%`;
        for (const inp of rec.inputs) {
          if (patch.mute != null) await run("pactl", ["set-sink-input-mute", inp.index, patch.mute ? "1" : "0"]);
          if (patch.mute !== true && typeof patch.gain === "number") await run("pactl", ["set-sink-input-volume", inp.index, pct]);
        }
        rec.gain = g;
        return { ok: true, id, mode: rec.mode };
      }
      if (rec.mode === "win32-wasapi") {
        const g = patch.mute === true ? 0 : (typeof patch.gain === "number" ? patch.gain : rec.gain);
        await run("powershell", psArgs(winWasapiScript(target.pid, { volume: Math.max(0, Math.min(1, g)), mute: patch.mute === true })));
        rec.gain = g;
        return { ok: true, id, mode: rec.mode };
      }
      return { ok: false, id, mode: rec.mode, reason: "live update is not supported on this audio mode" };
    },

    async revert(handle) {
      const id = handle?.id;
      const rec = id ? active.get(id) : null;
      if (!rec) return false;
      active.delete(id);
      await rec.stop?.();
      return true;
    },

    async detach() {
      for (const [id, rec] of [...active]) {
        active.delete(id);
        try { await rec.stop?.(); } catch {}
      }
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

export default { name, probe, attach, parsePulseSinkInputs };
