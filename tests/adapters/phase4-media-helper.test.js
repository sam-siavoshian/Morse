import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import audioAdapter, { buildMacAudioTapArgs, winWasapiScript } from "../../src/adapters/audio/index.js";
import { availability, makeSpawnTap } from "../../src/audio/tap.js";
import { createPersistentMidiPort, winMultiMidiScript, buildMidiEvents } from "../../src/adapters/os/device.js";

test("buildMacAudioTapArgs wires EQ, pitch, rate, muteRanges, outputDevice, and live control", () => {
  const args = buildMacAudioTapArgs([1234], {
    gain: 0.75,
    pitch: 2,
    rate: 1.25,
    eq: [3, 0, -4],
    muteRanges: [{ start: 10, end: 15 }, { start: 30, end: 32 }],
  }, { outputDevice: "BlackHole", control: true });

  assert.ok(args.includes("--mute"));
  assert.ok(args.includes("--replay"));
  assert.ok(args.includes("--control"));
  assert.equal(args[args.indexOf("--gain") + 1], "0.75");
  assert.equal(args[args.indexOf("--pitch") + 1], "200");
  assert.equal(args[args.indexOf("--rate") + 1], "1.25");
  assert.equal(args[args.indexOf("--eq") + 1], "3,0,-4");
  assert.equal(args[args.indexOf("--mute-ranges") + 1], "10-15,30-32");
  assert.equal(args[args.indexOf("--output-device") + 1], "BlackHole");
});

test("win32 audio playback uses real WASAPI COM script and restores previous volume on revert", async () => {
  const calls = [];
  const session = await audioAdapter.attach(
    { id: "win.app", name: "App", pid: 555, platform: "win32" },
    {
      platform: "win32",
      run: async (bin, args) => {
        calls.push({ bin, args });
        return "1|0.85|0";
      },
    },
  );
  const res = await session.apply({ kind: "audio", device: "playback", filter: { gain: 0.3 } });
  assert.equal(res.mode, "win32-wasapi");
  const script = winWasapiScript(555, { volume: 0.3, mute: false });
  assert.match(script, /IAudioSessionManager2/);
  assert.match(script, /ISimpleAudioVolume/);
  await session.revert(res.handle);
  assert.equal(calls.length, 2);
  await session.detach();
});

test("inside audio playback installs in-place PCM float32 scaling hook", async () => {
  const applied = [];
  const nativeSession = {
    async apply(part) { applied.push(part); return { handle: { id: "nat-pcm-1" } }; },
    async revert() { return true; },
  };
  const session = await audioAdapter.attach(
    { id: "com.demo", name: "Demo", pid: 99, platform: "darwin" },
    { platform: "darwin", nativeSession },
  );
  const res = await session.apply({ kind: "audio", device: "playback", where: "inside", filter: { gain: 0.5 } });
  assert.equal(res.mode, "inside-pcm-dsp");
  assert.equal(applied[0].action.kind, "advanced");
  assert.match(applied[0].action.script, /AudioUnitRender/);
  assert.match(applied[0].action.script, /writeFloat/);
  await session.detach();
});

test("Linux PipeWire audio tap availability and pw-record spawning", async () => {
  const ok = await availability({
    platform: "linux",
    run: async () => ({ stdout: "/usr/bin/pw-record\n" }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.backend, "pipewire");

  const spawned = [];
  const spawnTap = makeSpawnTap({
    platform: "linux",
    start: (bin, args) => {
      spawned.push({ bin, args });
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.stdin = { end() {} };
      c.kill = () => {};
      return c;
    },
  });
  const tap = spawnTap([4321]);
  assert.equal(spawned[0].bin, "pw-record");
  assert.ok(spawned[0].args.includes("--target"));
  assert.ok(spawned[0].args.includes("4321"));
  tap.stop();
});

test("persistent CoreMIDI daemon protocol and Windows multi-event WinMM script", async () => {
  const writes = [];
  const fakeChild = new EventEmitter();
  fakeChild.stdout = new EventEmitter();
  fakeChild.stdin = {
    write(chunk) {
      writes.push(chunk);
      const msg = JSON.parse(chunk);
      if (msg.op === "midi") {
        setTimeout(() => fakeChild.stdout.emit("data", JSON.stringify({ ok: true, sent: msg.events.length }) + "\n"), 0);
      }
    },
    end() {},
  };
  fakeChild.kill = () => {};

  const port = createPersistentMidiPort({
    bin: "/tmp/morse-audio-tap",
    portName: "Morse Logic",
    start: () => {
      setTimeout(() => fakeChild.stdout.emit("data", JSON.stringify({ ready: true, portName: "Morse Logic" }) + "\n"), 0);
      return fakeChild;
    },
  });

  const events = buildMidiEvents({ notes: [{ note: 60, velocity: 100, startMs: 0, durationMs: 200 }, { note: 64, velocity: 90, startMs: 100, durationMs: 200 }] });
  const r = await port.send(events);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 4);
  port.close();

  const winScript = winMultiMidiScript(events);
  assert.match(winScript, /foreach \(\$e in \$evs\)/);
  assert.match(winScript, /Start-Sleep -Milliseconds/);
  // All 4 events (2 note-on + 2 note-off) encoded in $evs
  const matches = winScript.match(/@\(\d+,\d+\)/g) || [];
  assert.equal(matches.length, 4);
});
