// Outside device surface:
//   - virtual MIDI source (macOS CoreMIDI, Linux ALSA/amidi, Windows WinMM) so
//     Logic, GarageBand, Ableton, etc. receive real MIDI notes into the open project.
//   - virtual microphone setup (Linux PipeWire/PulseAudio virtual source, macOS
//     CoreAudio virtual device detection/routing) so calls can select Morse's
//     processed audio as their mic.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { psArgs } from "../../shared/powershell.js";
import { helperPath } from "../../audio/tap.js";

const execFileAsync = promisify(execFile);

const defaultRun = (file, args, opts = {}) =>
  execFileAsync(file, args, { encoding: "utf8", timeout: 30000, windowsHide: true, ...opts })
    .then((r) => ({ ok: true, stdout: r.stdout || "", stderr: r.stderr || "" }))
    .catch((e) => ({ ok: false, error: e.stderr?.trim() || e.message, stdout: e.stdout || "", stderr: e.stderr || "" }));

/** Build timed MIDI byte events [{ atMs, bytes: [status, d1, d2] }] from notes/cc/raw. */
export function buildMidiEvents({ notes = [], cc = [], bytes = [] } = {}) {
  const events = [];
  for (const n of Array.isArray(notes) ? notes : []) {
    const ch = Math.max(0, Math.min(15, (Number(n.channel) || 1) - 1));
    const pitch = Math.max(0, Math.min(127, Math.round(Number(n.note ?? 60))));
    const vel = Math.max(1, Math.min(127, Math.round(Number(n.velocity ?? 100))));
    const startMs = Math.max(0, Number(n.startMs ?? 0));
    const durMs = Math.max(10, Number(n.durationMs ?? 250));
    events.push({ atMs: startMs, bytes: [0x90 | ch, pitch, vel] });
    events.push({ atMs: startMs + durMs, bytes: [0x80 | ch, pitch, 0] });
  }
  for (const c of Array.isArray(cc) ? cc : []) {
    const ch = Math.max(0, Math.min(15, (Number(c.channel) || 1) - 1));
    const ctrl = Math.max(0, Math.min(127, Math.round(Number(c.controller ?? 1))));
    const val = Math.max(0, Math.min(127, Math.round(Number(c.value ?? 64))));
    events.push({ atMs: Math.max(0, Number(c.atMs ?? 0)), bytes: [0xb0 | ch, ctrl, val] });
  }
  if (Array.isArray(bytes) && bytes.length) {
    events.push({ atMs: 0, bytes: bytes.map((b) => Number(b) & 0xff) });
  }
  return events.sort((a, b) => a.atMs - b.atMs);
}

/** Generate the Swift CoreMIDI script that publishes a virtual source and sends events. */
export function macCoreMidiSwift(portName, events, settleMs = 150) {
  const safePort = JSON.stringify(String(portName || "Morse MIDI"));
  const rows = events.map((e) => `(${Math.round(e.atMs)}, [${e.bytes.join(", ")}])`).join(", ");
  return `import Foundation
import CoreMIDI

var client = MIDIClientRef()
var source = MIDIEndpointRef()
guard MIDIClientCreateWithBlock("MorseMIDI" as CFString, &client, nil) == noErr else { exit(2) }
guard MIDISourceCreate(client, ${safePort} as CFString, &source) == noErr else { exit(3) }
usleep(${Math.max(20, Math.min(2000, settleMs)) * 1000})

let events: [(Int, [UInt8])] = [${rows}]
var elapsed = 0
for (atMs, data) in events {
  if atMs > elapsed { usleep(UInt32((atMs - elapsed) * 1000)); elapsed = atMs }
  var pktList = MIDIPacketList()
  let pkt = MIDIPacketListInit(&pktList)
  _ = MIDIPacketListAdd(&pktList, MemoryLayout<MIDIPacketList>.size, pkt, 0, data.count, data)
  MIDIReceived(source, &pktList)
}
usleep(50000)
MIDIEndpointDispose(source)
MIDIClientDispose(client)
print("ok")
`;
}

/**
 * Persistent macOS CoreMIDI virtual source backed by `morse-audio-tap --midi-daemon`.
 * Keeps the virtual port open across sends so DAWs (Logic, Ableton, GarageBand)
 * see a stable port with zero cold-start latency.
 */
export function createPersistentMidiPort({ bin, portName = "Morse MIDI", start = spawn } = {}) {
  if (!bin) throw new Error("createPersistentMidiPort needs a morse-audio-tap binary path");
  const child = start(bin, ["--midi-daemon", "--port-name", String(portName)], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiters = [];
  let readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });

  child.stdout?.on("data", (chunk) => {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let obj = null;
      try { obj = JSON.parse(line); } catch {}
      if (obj?.ready) { readyResolve?.(obj); continue; }
      const next = waiters.shift();
      if (next) next(obj || { ok: false, error: line });
    }
  });

  return {
    portName,
    ready,
    async send(events) {
      await ready;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("persistent MIDI daemon timed out")), 10_000);
        waiters.push((res) => { clearTimeout(timer); resolve(res); });
        try { child.stdin.write(JSON.stringify({ op: "midi", events }) + "\n"); }
        catch (e) { clearTimeout(timer); reject(e); }
      });
    },
    close() {
      try { child.stdin.write(JSON.stringify({ op: "quit" }) + "\n"); child.stdin.end(); } catch {}
      try { child.kill("SIGTERM"); } catch {}
    },
  };
}

/** Build a PowerShell WinMM script that sends ALL timed MIDI events in sequence. */
export function winMultiMidiScript(events) {
  const rows = events.map((e) => {
    const b = e.bytes || [];
    const packed = ((b[0] || 0) & 0xff) | (((b[1] || 0) & 0xff) << 8) | (((b[2] || 0) & 0xff) << 16);
    return `@(${Math.max(0, Math.round(e.atMs || 0))},${packed})`;
  }).join(",");
  return `Add-Type -MemberDefinition '[DllImport("winmm.dll")] public static extern int midiOutOpen(out IntPtr h, int id, IntPtr cb, IntPtr inst, int flags); [DllImport("winmm.dll")] public static extern int midiOutShortMsg(IntPtr h, int msg); [DllImport("winmm.dll")] public static extern int midiOutClose(IntPtr h);' -Name Midi -Namespace Morse
$h = [IntPtr]::Zero
if ([Morse.Midi]::midiOutOpen([ref]$h, 0, [IntPtr]::Zero, [IntPtr]::Zero, 0) -eq 0) {
  $evs = @(${rows})
  $elapsed = 0
  foreach ($e in $evs) {
    $at = [int]$e[0]; $msg = [int]$e[1]
    if ($at -gt $elapsed) { Start-Sleep -Milliseconds ($at - $elapsed); $elapsed = $at }
    [void][Morse.Midi]::midiOutShortMsg($h, $msg)
  }
  [void][Morse.Midi]::midiOutClose($h)
  'ok'
} else { 'open failed' }`;
}

const persistentPorts = new Map(); // portName -> persistent port

export async function runDevice(target, { verb, args = {} } = {}, { platform = target?.platform || process.platform, run = defaultRun, spawnImpl = spawn, tapBin = null } = {}) {
  if (verb === "midi-send" || verb === "virtual-midi") {
    const portName = args.portName || "Morse MIDI";
    const events = buildMidiEvents(args);
    if (!events.length) return { ok: false, error: "midi-send needs notes, cc, or bytes" };

    if (platform === "darwin") {
      if (args.persistent === true) {
        const bin = tapBin || (await helperPath({ platform }).catch(() => null));
        if (bin) {
          let port = persistentPorts.get(portName);
          if (!port) {
            port = createPersistentMidiPort({ bin, portName, start: spawnImpl });
            persistentPorts.set(portName, port);
          }
          try {
            const res = await port.send(events);
            if (res?.ok) {
              return {
                ok: true,
                portName,
                sent: res.sent ?? events.length,
                persistent: true,
                revert: () => {
                  port.close();
                  if (persistentPorts.get(portName) === port) persistentPorts.delete(portName);
                },
              };
            }
          } catch {
            port.close();
            persistentPorts.delete(portName);
          }
        }
      }
      const swift = macCoreMidiSwift(portName, events, args.settleMs ?? 150);
      const r = await run("/usr/bin/swift", ["-e", swift]);
      return r.ok
        ? { ok: true, portName, sent: events.length }
        : { ok: false, error: r.error || "CoreMIDI virtual source failed", portName };
    }

    if (platform === "linux") {
      const hex = events.map((e) => e.bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ")).join(" ");
      const port = args.port || "virtual";
      const r = await run("amidi", ["-p", port, "-S", hex]);
      return r.ok
        ? { ok: true, portName: port, sent: events.length }
        : { ok: false, error: r.error || "amidi failed (install alsa-utils or open a virtual ALSA MIDI port)" };
    }

    if (platform === "win32") {
      const script = winMultiMidiScript(events);
      const r = await run("powershell", psArgs(script));
      return r.ok && r.stdout.includes("ok")
        ? { ok: true, portName, sent: events.length }
        : { ok: false, error: r.error || r.stdout || "WinMM MIDI send failed" };
    }

    return { ok: false, error: `virtual MIDI not supported on ${platform}` };
  }

  if (verb === "virtual-mic") {
    const label = args.name || "Morse Virtual Mic";
    if (platform === "linux") {
      const sinkName = `morse_vmic_${Date.now().toString(36)}`;
      const s1 = await run("pactl", ["load-module", "module-null-sink", `sink_name=${sinkName}`, `sink_properties=device.description="${label}"`]);
      if (!s1.ok) return { ok: false, error: s1.error || "pactl load-module failed" };
      const s2 = await run("pactl", ["load-module", "module-remap-source", `master=${sinkName}.monitor`, `source_name=${sinkName}_src`, `source_properties=device.description="${label}"`]);
      const moduleIds = [s2.ok ? s2.stdout.trim() : "", s1.stdout.trim()].filter(Boolean);
      return {
        ok: true,
        deviceName: label,
        moduleIds,
        revert: async () => { for (const id of moduleIds) await run("pactl", ["unload-module", id]).catch(() => {}); },
      };
    }
    if (platform === "darwin") {
      const r = await run("system_profiler", ["SPAudioDataType"]);
      const match = /BlackHole[^\n]*|Soundflower[^\n]*|Morse Virtual[^\n]*/i.exec(r.stdout || "");
      return {
        ok: true,
        deviceName: match ? match[0].trim() : label,
        detected: !!match,
        note: match
          ? `Virtual input "${match[0].trim()}" is ready to select as the microphone.`
          : "No CoreAudio virtual mic driver detected yet (install BlackHole 2ch or Morse Virtual Audio and select it in the call app).",
      };
    }
    return { ok: true, deviceName: label, note: `Select "${label}" as the input device in ${target?.name || "the app"}.` };
  }

  return { ok: false, error: `unknown device verb: ${verb}` };
}

export default { buildMidiEvents, macCoreMidiSwift, runDevice };
