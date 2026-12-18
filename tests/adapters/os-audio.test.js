import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { validateAudioPart, applyAudioFilter } from "../../src/audio/filter.js";
import * as audioAdapter from "../../src/adapters/audio/index.js";
import * as osAdapter from "../../src/adapters/os/index.js";
import { validateOsPart } from "../../src/adapters/os/schema.js";
import { buildMidiEvents, macCoreMidiSwift } from "../../src/adapters/os/device.js";
import { parseMacAx, parseWinUia, parseAtspi, findByIdentifier, nodeAtPosition, clickAtPosition } from "../../src/adapters/ui/ax.js";
import * as uiAdapter from "../../src/adapters/ui/index.js";
import { adapters } from "../../src/adapters/index.js";
import { validatePart, adapterForPart } from "../../src/mods/schema.js";

test("audio filter: validates schema and transforms Float32 and Int16 PCM buffers", () => {
  assert.equal(validateAudioPart({ kind: "audio", where: "outside", filter: { gain: 0.5 } }).ok, true);
  assert.equal(validateAudioPart({ kind: "audio", device: "mic", filter: { eq: { low: 3, high: -3 } } }).ok, true);
  assert.equal(validateAudioPart({ kind: "audio", filter: {} }).ok, false);
  assert.equal(validateAudioPart({ kind: "audio", filter: { gain: 99 } }).ok, false);

  const src = new Float32Array([0.4, -0.4, 0.8, -0.8]);
  const scaled = applyAudioFilter(src, { gain: 0.5 });
  assert.ok(Math.abs(scaled[0] - 0.2) < 1e-5);
  assert.ok(Math.abs(scaled[2] - 0.4) < 1e-5);

  const muted = applyAudioFilter(src, { mute: true });
  assert.deepEqual([...muted], [0, 0, 0, 0]);

  const ranged = applyAudioFilter(new Float32Array(100).fill(0.5), { muteRanges: [{ startSec: 0.2, endSec: 0.5 }] }, { sampleRate: 100 });
  assert.equal(ranged[10], 0.5);
  assert.equal(ranged[30], 0);
  assert.equal(ranged[60], 0.5);

  const pcm16 = new Int16Array([10000, -10000, 20000, -20000]);
  const scaled16 = applyAudioFilter(pcm16, { gain: 0.5 });
  assert.ok(scaled16 instanceof Int16Array);
  assert.ok(Math.abs(scaled16[0] - 5000) <= 2);

  const pitched = applyAudioFilter(new Float32Array(100).fill(0.25), { pitch: 2 });
  assert.equal(pitched.length, 50);
});

test("audio adapter: macOS muted tap+replay, Linux pactl playback & virtual mic, and revert", async () => {
  assert.equal(adapters.audio, audioAdapter);
  assert.equal(validatePart({ kind: "audio", filter: { gain: 0.5 } }).adapter, "audio");
  assert.equal(adapterForPart({ kind: "audio", filter: { gain: 0.5 } }), "audio");

  // macOS muted tap + replay
  const spawned = [];
  let killed = false;
  const macSess = await audioAdapter.attach({ pid: 4242, name: "Spotify", platform: "darwin" }, {
    platform: "darwin",
    tapBin: "/fake/morse-audio-tap",
    spawn: (bin, args) => {
      spawned.push({ bin, args });
      return { stdin: { end() {} }, kill() { killed = true; } };
    },
  });
  const macRes = await macSess.apply({ kind: "audio", where: "outside", filter: { gain: 0.4 } });
  assert.equal(macRes.mode, "darwin-tap-replay");
  assert.deepEqual(spawned[0].args, ["--pid", "4242", "--mute", "--replay", "--gain", "0.4", "--control"]);
  assert.equal(await macSess.revert(macRes.handle), true);
  assert.equal(killed, true);

  // Linux PipeWire/PulseAudio playback gain + restore + virtual mic
  const pactlCalls = [];
  const sinkInputs = `Sink Input #77\n\tMute: no\n\tVolume: front-left: 65536 / 100% / 0.00 dB\n\tProperties:\n\t\tapplication.process.id = "9001"\n`;
  const linuxSess = await audioAdapter.attach({ pid: 9001, name: "Music", platform: "linux" }, {
    platform: "linux",
    run: async (file, args) => {
      pactlCalls.push([file, args]);
      if (args[0] === "list") return sinkInputs;
      if (args[0] === "load-module" && args[1] === "module-null-sink") return "101\n";
      if (args[0] === "load-module" && args[1] === "module-remap-source") return "102\n";
      return "";
    },
  });
  const lRes = await linuxSess.apply({ kind: "audio", where: "outside", filter: { gain: 0.5 } });
  assert.equal(lRes.mode, "linux-pactl");
  assert.ok(pactlCalls.some(([, a]) => a[0] === "set-sink-input-volume" && a[1] === "77" && a[2] === "50%"));
  await linuxSess.revert(lRes.handle);
  assert.ok(pactlCalls.some(([, a]) => a[0] === "set-sink-input-volume" && a[1] === "77" && a[2] === "100%"));

  const micRes = await linuxSess.apply({ kind: "audio", device: "mic", filter: { gain: 1.2 } });
  assert.equal(micRes.mode, "linux-virtual-mic");
  assert.deepEqual(micRes.moduleIds, ["102", "101"]);
  await linuxSess.revert(micRes.handle);
  assert.ok(pactlCalls.some(([, a]) => a[0] === "unload-module" && a[1] === "102"));
  assert.ok(pactlCalls.some(([, a]) => a[0] === "unload-module" && a[1] === "101"));
});

test("os adapter: validates parts, runs Apple Events/sdef, document import+revert, and virtual MIDI", async () => {
  assert.equal(adapters.os, osAdapter);
  assert.equal(validateOsPart({ kind: "os", surface: "scripting", verb: "run", args: { command: "activate" } }).ok, true);
  assert.equal(validateOsPart({ kind: "os", surface: "document", verb: "import", args: { path: "/tmp/a.fcpxml" } }).ok, true);
  assert.equal(validateOsPart({ kind: "os", surface: "nope", verb: "run" }).ok, false);
  assert.equal(validatePart({ kind: "os", surface: "device", verb: "midi-send", args: { notes: [{ note: 60 }] } }).adapter, "os");
  assert.equal(adapterForPart({ kind: "os", surface: "device", verb: "midi-send" }), "os");

  // CoreMIDI events & Swift generator
  const midi = buildMidiEvents({ notes: [{ note: 60, velocity: 100, startMs: 0, durationMs: 200 }], cc: [{ controller: 1, value: 64, atMs: 50 }] });
  assert.equal(midi.length, 3);
  assert.deepEqual(midi[0], { atMs: 0, bytes: [0x90, 60, 100] });
  assert.deepEqual(midi[1], { atMs: 50, bytes: [0xb0, 1, 64] });
  assert.deepEqual(midi[2], { atMs: 200, bytes: [0x80, 60, 0] });
  const swift = macCoreMidiSwift("Morse MIDI", midi);
  assert.match(swift, /MIDISourceCreate/);
  assert.match(swift, /MIDIReceived/);

  // Scripting & virtual MIDI on macOS via injected run
  const calls = [];
  const sess = await osAdapter.attach({ name: "Photoshop", bundle: "/Applications/Photoshop.app", platform: "darwin" }, {
    platform: "darwin",
    run: async (file, args) => {
      calls.push([file, args]);
      if (file === "sdef") return { ok: true, stdout: "<dictionary/>", stderr: "" };
      return { ok: true, stdout: "ok\n", stderr: "" };
    },
  });
  const dict = await sess.apply({ kind: "os", surface: "scripting", verb: "dictionary" });
  assert.equal(dict.dictionary, "<dictionary/>");
  const sc = await sess.apply({ kind: "os", surface: "scripting", verb: "run", args: { command: "count documents" } });
  assert.equal(sc.output, "ok");
  assert.ok(calls.some(([f, a]) => f === "osascript" && a[0] === "-e" && /tell application "Photoshop"/.test(a[1])));

  const midiRes = await sess.apply({ kind: "os", surface: "device", verb: "midi-send", args: { portName: "Morse MIDI", notes: [{ note: 64, durationMs: 120 }] } });
  assert.equal(midiRes.sent, 2);
  assert.ok(calls.some(([f]) => f === "/usr/bin/swift"));

  // Document write + open + backup restoration on revert
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-doc-"));
  const fcpxml = path.join(tmpDir, "edit.fcpxml");
  await fs.writeFile(fcpxml, "<fcpxml>old</fcpxml>");
  try {
    const docRes = await sess.apply({
      kind: "os",
      surface: "document",
      verb: "import",
      args: { path: fcpxml, content: "<fcpxml>new</fcpxml>" },
    });
    assert.equal(docRes.wrote, true);
    assert.equal(docRes.opened, true);
    assert.equal(await fs.readFile(fcpxml, "utf8"), "<fcpxml>new</fcpxml>");
    assert.ok(calls.some(([f, a]) => f === "open" && a[0] === "-a" && a[1] === "/Applications/Photoshop.app" && a[2] === fcpxml));

    await sess.revert(docRes.handle);
    assert.equal(await fs.readFile(fcpxml, "utf8"), "<fcpxml>old</fcpxml>");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("unnamed controls: parses identifiers, finds by identifier or position, and clicks at window-relative position", async () => {
  const macTree = parseMacAx({
    role: "AXWindow", title: "App", frame: { x: 100, y: 50, w: 800, h: 600 },
    children: [
      { role: "AXButton", title: "", AXIdentifier: "nib_play_btn", frame: { x: 120, y: 90, w: 40, h: 30 }, actions: ["AXPress"] },
      { role: "AXGroup", title: "", frame: { x: 200, y: 100, w: 300, h: 200 }, children: [
        { role: "AXSlider", title: "", AXIdentifier: "nib_gain_slider", frame: { x: 210, y: 110, w: 100, h: 20 } },
      ] },
    ],
  });
  const byId = findByIdentifier(macTree, "nib_play_btn");
  assert.ok(byId);
  assert.deepEqual(byId.path, [0]);

  const deepest = nodeAtPosition(macTree, { x: 230, y: 120 });
  assert.equal(deepest.identifier, "nib_gain_slider");
  assert.deepEqual(deepest.path, [1, 0]);

  const winTree = parseWinUia({ ControlType: "ControlType.Window", Name: "W", AutomationId: "win_root", BoundingRectangle: [0, 0, 500, 400], Children: [] });
  assert.equal(winTree.identifier, "win_root");

  const linTree = parseAtspi({ role: "frame", name: "F", "accessible-id": "atk_root", extents: [0, 0, 500, 400], children: [] });
  assert.equal(linTree.identifier, "atk_root");

  // clickAtPosition on Linux translates window-relative coordinates via windowBounds
  const xdoCalls = [];
  const res = await clickAtPosition({ pid: 123, platform: "linux" }, { x: 25, y: 40 }, {
    platform: "linux",
    run: async (file, args) => {
      xdoCalls.push([file, args]);
      if (args[0] === "getactivewindow") return "1001\n";
      if (args[0] === "getwindowpid") return "123\n";
      if (args[0] === "getwindowgeometry") return "WINDOW=1001\nX=100\nY=200\nWIDTH=800\nHEIGHT=600\n";
      return "";
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.position, { x: 125, y: 240 });
  assert.ok(xdoCalls.some(([f, a]) => f === "xdotool" && a[0] === "mousemove" && a[2] === "125" && a[3] === "240"));

  // ui adapter act() supports identifier and position directly
  const uiCalls = [];
  const uiSess = await uiAdapter.attach({ pid: 55, platform: "darwin" }, {
    platform: "darwin",
    run: async (file, args) => {
      uiCalls.push([file, args]);
      const script = args[3] || "";
      if (script.includes("shape(w")) return JSON.stringify({ role: "AXWindow", title: "App", frame: { x: 10, y: 20, w: 400, h: 300 }, children: [
        { role: "AXButton", title: "", AXIdentifier: "unnamed_rec", frame: { x: 30, y: 40, w: 30, h: 30 }, actions: ["AXPress"] },
      ] });
      if (script.includes("w.position()")) return JSON.stringify({ x: 10, y: 20, w: 400, h: 300 });
      return "ok\n";
    },
  });
  const actIdent = await uiSess.apply({ kind: "ui", automation: { kind: "press", identifier: "unnamed_rec" } });
  assert.ok(actIdent.handle);
  const actPos = await uiSess.apply({ kind: "ui", automation: { kind: "press", position: { x: 250, y: 200 } } });
  assert.deepEqual(actPos.position, { x: 260, y: 220 });
  await uiSess.detach();
});
