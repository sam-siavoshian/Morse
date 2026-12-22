// Hearing an app for a feature the person allowed (capability app_audio):
// the manager's chunks and positions (with a fake tap), the WAV it makes, the
// page bridge's /_morse/audio hook, the manifest, and the real macOS helper in
// the modes that ask macOS for nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { createAudioManager } from "../../src/audio/manager.js";
import { wav } from "../../src/audio/wav.js";
import { buildApp, makeSpawnTap, availability } from "../../src/audio/tap.js";
import { createBackendBridge, BACKEND_BINDING } from "../../src/adapters/web/backend-bridge.js";
import { validateManifest } from "../../backend/src/manifest.js";
import { wrapAdapters } from "../../src/service/compose.js";
import { tempDir } from "../helpers/home.js";

const exec = promisify(execFile);
const BPMS = 32; // bytes a millisecond at 16 kHz mono 16-bit
const SPOTIFY = { id: "com.spotify.client", name: "Spotify", pid: 4242, pids: [4242, 4243] };
const pcm = (ms, fill = 1) => { const b = Buffer.alloc(ms * BPMS); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(fill, i); return b; };
const tick = () => new Promise((r) => setImmediate(r));

function fakeTaps() {
  const taps = [];
  const spawnTap = (pids) => {
    const t = { pids, data: null, exit: null, stopped: false };
    taps.push(t);
    return { onData(fn) { t.data = fn; }, onExit(fn) { t.exit = fn; }, stop() { t.stopped = true; } };
  };
  return { taps, spawnTap };
}
function manager(over = {}) {
  const { taps, spawnTap } = fakeTaps();
  const sent = [];
  const m = createAudioManager({
    spawnTap, chunkMs: 1000, overlapMs: 200, minChunkMs: 300,
    deliver: async (featureId, c) => { sent.push({ featureId, ...c }); },
    allowed: async (featureId) => featureId !== "nosy",
    ...over,
  });
  return { m, taps, sent };
}

test("wav: a 44-byte RIFF header around 16 kHz mono 16-bit PCM", () => {
  const w = wav(pcm(10), 16000);
  assert.equal(w.length, 44 + 320);
  assert.equal(w.toString("ascii", 0, 4), "RIFF");
  assert.equal(w.toString("ascii", 8, 12), "WAVE");
  assert.equal(w.readUInt16LE(22), 1, "mono");
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt16LE(34), 16, "16-bit");
  assert.equal(w.readUInt32LE(40), 320);
});

test("chunks carry the track and where in it they start; the overlap repeats the edge", async () => {
  const { m, taps, sent } = manager();
  assert.deepEqual(await m.control(SPOTIFY, "lyrics", { action: "start", track: "spotify:track:abc", positionMs: 5000 }), { ok: true, listening: true, track: "spotify:track:abc" });
  assert.equal(taps.length, 1);
  assert.deepEqual(taps[0].pids, [4242, 4243], "every process of the app");
  taps[0].data(pcm(1250, 7));
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], wav: undefined }, { featureId: "lyrics", track: "spotify:track:abc", offsetMs: 5000, durationMs: 1000, sampleRate: 16000, wav: undefined });
  taps[0].data(pcm(550, 9));
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].offsetMs, 5800, "the next chunk starts 200 ms before the last one ended");
  // The last 200 ms of the first chunk are the first 200 ms of the second.
  const a = sent[0].wav.subarray(44), b = sent[1].wav.subarray(44);
  assert.deepEqual(b.subarray(0, 200 * BPMS), a.subarray(a.length - 200 * BPMS));
});

test("a pause sends what there is; a seek or a new track starts counting from the new position", async () => {
  const { m, taps, sent } = manager();
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t1", positionMs: 0 });
  taps[0].data(pcm(500));
  await m.control(SPOTIFY, "lyrics", { action: "mark", track: "t1", positionMs: 500, playing: false });
  await tick();
  assert.deepEqual(sent.map((c) => [c.track, c.offsetMs, c.durationMs]), [["t1", 0, 500]], "the pause sent the half chunk");
  taps[0].data(pcm(800));
  await tick();
  assert.equal(sent.length, 1, "nothing is kept while paused");
  // Seek to 60 s and play.
  await m.control(SPOTIFY, "lyrics", { action: "mark", track: "t1", positionMs: 60000, playing: true });
  taps[0].data(pcm(400));
  // A small drift is not a seek; a jump is.
  await m.control(SPOTIFY, "lyrics", { action: "mark", track: "t1", positionMs: 60500, playing: true });
  taps[0].data(pcm(200));
  await m.control(SPOTIFY, "lyrics", { action: "mark", track: "t2", positionMs: 0, playing: true });
  await tick();
  assert.deepEqual(sent.slice(1).map((c) => [c.track, c.offsetMs, c.durationMs]), [["t1", 60000, 600]], "one piece: 400 + 200 ms from 60 s, sent when the track changed");
  taps[0].data(pcm(100));
  await m.control(SPOTIFY, "lyrics", { action: "stop" });
  await tick();
  assert.equal(sent.length, 2, "under minChunkMs is not worth transcribing");
  assert.equal(taps[0].stopped, true, "the last listener gone: the tap stops");
});

test("only a feature the person allowed is heard; bad requests are refused plainly", async () => {
  const { m, taps } = manager();
  const r = await m.control(SPOTIFY, "nosy", { action: "start", track: "t", positionMs: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error, /hasn't allowed "nosy" to hear Spotify/);
  assert.equal(taps.length, 0, "no tap for a feature that may not hear");
  for (const [body, why] of [
    [{ action: "listen" }, /action must be/],
    [{ action: "start", track: "", positionMs: 0 }, /track must be/],
    [{ action: "start", track: "a b", positionMs: 0 }, /track must be/],
    [{ action: "start", track: "t", positionMs: -1 }, /positionMs/],
    [{ action: "start", track: "t", positionMs: "5" }, /positionMs/],
    [{ action: "start", track: "t", positionMs: 0, playing: "yes" }, /playing/],
  ]) assert.match((await m.control(SPOTIFY, "lyrics", body)).error, why, JSON.stringify(body));
  assert.match((await m.control({ id: "x" }, "lyrics", { action: "start", track: "t", positionMs: 0 })).error, /which app/);
});

test("a reload: hearing goes on with the piece it had, which is too short to send by itself; turned off, that piece is gone", async () => {
  const { m, taps, sent } = manager();
  const start = (positionMs, track = "t") => m.control(SPOTIFY, "lyrics", { action: "start", track, positionMs });
  await start(0);
  taps[0].data(pcm(200, 7));
  m.stopFeature(SPOTIFY, "lyrics", { again: true });
  assert.equal(taps[0].stopped, true, "nothing is recorded while there is no page");
  await start(300); // the page took 100 ms
  taps[1].data(pcm(200, 9));
  m.stopFeature(SPOTIFY, "lyrics");
  await tick();
  assert.deepEqual(sent.map((c) => [c.offsetMs, c.durationMs]), [[0, 500]], "one piece");
  const at = (ms) => sent[0].wav.readInt16LE(44 + ms * BPMS);
  assert.deepEqual([at(100), at(250), at(400)], [7, 0, 9], "each at its own time");
  for (const [what, then] of [["another place in the track", () => start(60000)], ["another track", () => start(200, "t2")], ["turned off meanwhile", () => { m.stopFeature(SPOTIFY, "lyrics"); return start(200); }], ["the app quit meanwhile", () => { m.stopTarget(SPOTIFY); return start(200); }]]) {
    sent.length = 0;
    await start(0); taps.at(-1).data(pcm(200));
    m.stopFeature(SPOTIFY, "lyrics", { again: true });
    await then(); taps.at(-1).data(pcm(200));
    m.stopFeature(SPOTIFY, "lyrics");
    await tick();
    assert.deepEqual(sent, [], `${what}: two short pieces, none worth sending`);
  }
});

test("a start that still waits to be allowed is over when the feature is turned off or the app goes", async () => {
  const answers = [];
  const { m, taps } = manager({ allowed: () => new Promise((r) => answers.push(r)) });
  for (const stop of [() => m.stopFeature(SPOTIFY, "lyrics"), () => m.stopTarget(SPOTIFY), () => m.control(SPOTIFY, "lyrics", { action: "stop" }), () => m.stopAll()]) {
    const started = m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
    await stop();
    answers.pop()(true);
    assert.match((await started).error, /was stopped/);
    assert.deepEqual([taps.length, m.listening()], [0, []]);
  }
  const other = m.control(SPOTIFY, "karaoke", { action: "start", track: "t", positionMs: 0 });
  m.stopFeature(SPOTIFY, "lyrics");
  answers.pop()(true);
  assert.equal((await other).ok, true, "another feature's start isn't touched");
});

test("two features share one tap and each gets its own chunks; removing one keeps the other", async () => {
  const { m, taps, sent } = manager();
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  await m.control(SPOTIFY, "karaoke", { action: "start", track: "t", positionMs: 0 });
  assert.equal(taps.length, 1);
  taps[0].data(pcm(1000));
  await tick();
  assert.deepEqual(sent.map((c) => c.featureId).sort(), ["karaoke", "lyrics"]);
  assert.equal(m.stopFeature(SPOTIFY, "lyrics"), true);
  assert.equal(taps[0].stopped, false, "karaoke still listens");
  taps[0].data(pcm(1000));
  await tick();
  assert.equal(sent.filter((c) => c.featureId === "lyrics").length, 1, "nothing more for the feature whose part went");
  assert.equal(m.stopTarget(SPOTIFY), true);
  assert.equal(taps[0].stopped, true);
  assert.deepEqual(m.listening(), []);
});

test("the app quitting (the tap ends) clears it; a stopped tap ending late doesn't touch a new one", async () => {
  const { m, taps } = manager();
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  taps[0].exit(5, "macOS didn't allow Morse to hear the app");
  assert.deepEqual(m.listening(), []);
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  assert.equal(taps.length, 2, "a new start makes a new tap");
  m.stopFeature(SPOTIFY, "lyrics");
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  taps[1].exit(0, ""); // the tap stopped before ends now
  assert.equal(m.listening().length, 1, "the third tap is still there");
});

test("a feature that is behind doesn't pile up audio: chunks past maxPending are dropped", async () => {
  const { m, taps } = manager({ deliver: () => new Promise(() => {}), maxPending: 2 });
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  for (let i = 0; i < 5; i++) taps[0].data(pcm(1000));
  await tick();
  const [l] = m.listening();
  assert.equal(l.sent, 2);
  assert.ok(l.dropped >= 2, JSON.stringify(l));
});

test("whole samples only: an odd byte waits for its other half", async () => {
  const { m, taps, sent } = manager();
  await m.control(SPOTIFY, "lyrics", { action: "start", track: "t", positionMs: 0 });
  const all = pcm(1000, 3);
  taps[0].data(all.subarray(0, 12345));
  taps[0].data(all.subarray(12345));
  await tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].wav.subarray(44), all);
});

// ---- the page's way in --------------------------------------------------------

function fakeSession() {
  return {
    handlers: {}, sent: [],
    on(ev, fn) { this.handlers[ev] = fn; return () => { delete this.handlers[ev]; }; },
    async send(method, params) { this.sent.push({ method, params }); return method === "Page.addScriptToEvaluateOnNewDocument" ? { identifier: "7" } : {}; },
    async call(payload) {
      const answers = () => this.sent.filter((s) => s.method === "Runtime.evaluate" && /__morseBackendResolve\(/.test(s.params.expression));
      const before = answers().length;
      this.handlers["Runtime.bindingCalled"]({ name: BACKEND_BINDING, payload: JSON.stringify(payload), executionContextId: 3 });
      for (let i = 0; i < 200 && answers().length === before; i++) await new Promise((r) => setTimeout(r, 5));
      return JSON.parse(/__morseBackendResolve\(\d+, (.*)\)$/s.exec(answers().pop().params.expression)[1]);
    },
  };
}

test("the page's POST /_morse/audio goes to Morse, never to the backend, and only for a feature its mod declared", async () => {
  const s = fakeSession();
  const heard = [], released = [];
  let fetched = 0;
  const bridge = createBackendBridge(s, {
    endpoint: { url: "http://127.0.0.1:7777", token: "T0K" },
    fetchImpl: async () => { fetched++; throw new Error("no"); },
    audio: async (req) => { heard.push(req); return { ok: true, listening: true }; },
    onRelease: (f) => released.push(f),
  });
  await bridge.install();
  const say = (featureId, body, method = "POST") => s.call({ rid: Math.floor(Math.random() * 1e9), featureId, path: "/_morse/audio", init: { method, body: JSON.stringify(body) } });
  assert.match((await say("lyrics", { action: "start" })).error, /may not use/, "no mod declares it yet");
  const release = bridge.grant("lyrics");
  const r = await say("lyrics", { action: "start", track: "t", positionMs: 0 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.body, { ok: true, listening: true });
  assert.deepEqual(heard, [{ featureId: "lyrics", body: { action: "start", track: "t", positionMs: 0 } }]);
  assert.match((await say("lyrics", {}, "GET")).error, /use POST/);
  assert.match((await s.call({ rid: 99, featureId: "lyrics", path: "/_morse/audio", init: { method: "POST", body: "{not json" } })).error, /must be JSON/);
  assert.equal(fetched, 0, "nothing went to the backend");
  release();
  assert.deepEqual(released, ["lyrics"], "the mod going stops hearing for it");
  // Without the hook (a service that can't hear): a plain refusal.
  const s2 = fakeSession();
  const b2 = createBackendBridge(s2, { endpoint: { url: "http://127.0.0.1:7777", token: "T0K" }, fetchImpl: async () => { throw new Error("no"); } });
  await b2.install(); b2.grant("lyrics");
  assert.match((await s2.call({ rid: 5, featureId: "lyrics", path: "_morse/audio", init: { method: "POST", body: "{}" } })).error, /isn't available here/);
});

test("the service wires a web session to hearing its own app, and stops when the session goes", async () => {
  const calls = [];
  const audio = { control: async (t, f, b) => { calls.push(["control", t.name, f, b.action]); return { ok: true }; }, stopFeature: (t, f) => calls.push(["stopFeature", t.name, f]), stopTarget: (t) => calls.push(["stopTarget", t.name]) };
  let given = null;
  const handlers = {};
  const session = { on: (ev, fn) => { handlers[ev] = fn; }, detach: async () => "detached" };
  const adapters = wrapAdapters({ adapters: { web: { attach: async (target, opts) => { given = opts; return session; } }, ui: { attach: async () => ({}) } } }, { audio });
  const s = await adapters.get("web").attach(SPOTIFY, { x: 1 });
  assert.equal(given.x, 1);
  await given.audio({ featureId: "lyrics", body: { action: "start" } });
  given.onRelease("lyrics");
  assert.equal(await s.detach(), "detached");
  handlers.detached();
  assert.deepEqual(calls, [["control", "Spotify", "lyrics", "start"], ["stopFeature", "Spotify", "lyrics"], ["stopTarget", "Spotify"], ["stopTarget", "Spotify"]]);
  assert.ok(adapters.get("ui"), "other adapters pass through");
});

test("feature.json: app_audio needs an audio route that is one of its own POST routes", () => {
  const base = { id: "lyrics", handler: "handler.js", routes: [{ method: "POST", path: "/transcribe", handler: "t" }, { method: "GET", path: "/l/:id", handler: "g" }] };
  const v = (x) => validateManifest({ ...base, ...x });
  const ok = v({ permissions: { capabilities: ["transcribe", "app_audio"] }, audio: "/transcribe" });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(ok.manifest.audio, "/transcribe");
  assert.match(ok.permissions.summary, /app_audio/);
  assert.match(v({ permissions: { capabilities: ["app_audio"] } }).errors.join(), /audio must name/);
  assert.match(v({ audio: "/transcribe" }).errors.join(), /needs "app_audio"/);
  assert.match(v({ permissions: { capabilities: ["app_audio"] }, audio: "/missing" }).errors.join(), /no POST \/missing/);
  assert.match(v({ permissions: { capabilities: ["app_audio"] }, audio: "/l/:id" }).errors.join(), /without parameters/);
  assert.match(v({ permissions: { capabilities: ["app_audio"] }, audio: "/_morse/audio" }).errors.join(), /audio must name/, "the reserved prefix can't be it");
});

// ---- the real macOS helper, in the modes that ask macOS for nothing ----------

const canBuild = process.platform === "darwin" && existsSync("/usr/bin/xcrun");
test("macOS: the helper builds as a signed 'Morse Audio.app' and answers --check, --help and a silent process without a prompt", { skip: !canBuild, timeout: 300000 }, async (t) => {
  try { await exec("/usr/bin/xcrun", ["--find", "swiftc"]); } catch { return t.skip("no Swift toolchain"); }
  const dir = tempDir("audio-tap-");
  const bin = await buildApp(dir);
  assert.ok(bin.endsWith("Morse Audio.app/Contents/MacOS/morse-audio-tap"));
  await exec("/usr/bin/codesign", ["--verify", "--strict", `${dir}/Morse Audio.app`]);
  // Signed like a release: hardened runtime, with Morse's entitlements (audio input among them).
  const info = (await exec("/usr/bin/codesign", ["-dv", "--verbose=2", `${dir}/Morse Audio.app`]).catch((e) => e)).stderr;
  assert.match(info, /flags=0x\w+\([^)]*runtime[^)]*\)/, info);
  const ents = (await exec("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", `${dir}/Morse Audio.app`])).stdout;
  assert.match(ents, /com\.apple\.security\.device\.audio-input/);
  const plist = (await exec("/usr/bin/plutil", ["-extract", "NSAudioCaptureUsageDescription", "raw", "-o", "-", `${dir}/Morse Audio.app/Contents/Info.plist`])).stdout;
  assert.match(plist, /hear the app it adds to/);
  const check = JSON.parse((await exec(bin, ["--check"])).stdout);
  assert.equal(typeof check.supported, "boolean");
  assert.match((await exec(bin, ["--help"])).stdout, /--pid/);
  await assert.rejects(exec(bin, ["--nope"]), (e) => e.code === 2);
  // A process that never played sound: refused before any tap is made (no permission prompt).
  const { spawn } = await import("node:child_process");
  const quiet = spawn(process.execPath, ["-e", "setTimeout(()=>{},20000)"], { stdio: "ignore" });
  try {
    const tap = makeSpawnTap({ bin })([quiet.pid]);
    const ended = await new Promise((resolve) => tap.onExit((code, message) => resolve({ code, message })));
    assert.deepEqual(ended, { code: 4, message: "the app hasn't played any sound yet" });
  } finally { quiet.kill(); }
});

test("release builds carry what hearing an app needs: the audio-input entitlement and the usage words", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const { USAGE } = await import("../../src/audio/tap.js");
  // The helper, signed on its own in development (tap.js).
  const own = readFileSync(new URL("../../app/build/entitlements.mac.plist", import.meta.url), "utf8");
  assert.match(own, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/, "the hardened runtime blocks audio capture without it");
  // The release: sign-mac.cjs signs Morse.app and every helper inside it with the host's entitlements.
  const sign = createRequire(import.meta.url)("../../app/scripts/sign-mac.cjs");
  assert.equal(sign.ENTITLEMENTS, fileURLToPath(new URL("../../app/host/entitlements.plist", import.meta.url)), "helpers get the same entitlements");
  assert.match(readFileSync(sign.ENTITLEMENTS, "utf8"), /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/);
  const conf = JSON.parse(readFileSync(new URL("../../app/host/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(conf.bundle.macOS.entitlements, "entitlements.plist");
  assert.equal(conf.bundle.macOS.infoPlist, "Info.plist");
  const info = readFileSync(new URL("../../app/host/Info.plist", import.meta.url), "utf8");
  assert.equal(/<key>NSAudioCaptureUsageDescription<\/key>\s*<string>([^<]*)<\/string>/.exec(info)?.[1], USAGE, "Morse's Info.plist and the helper say the same words");
});

test("availability checks macOS CoreAudio, Windows WASAPI, Linux PipeWire, and explains unsupported OSes", async () => {
  assert.deepEqual(await availability({ platform: "win32", winBin: "/nonexistent/morse-media-win.exe" }), {
    ok: false,
    reason: "Hearing one app on Windows needs the compiled morse-media-win WASAPI Process Loopback helper.",
  });
  assert.deepEqual(await availability({ platform: "freebsd" }), {
    ok: false,
    reason: "Hearing one app works on macOS 14.2+, Windows WASAPI, and Linux PipeWire.",
  });
  assert.deepEqual(await availability({ platform: "linux", run: async () => ({ stdout: "" }) }), {
    ok: false,
    reason: "Hearing one app on Linux needs PipeWire's pw-record (pipewire-audio-client-libraries).",
  });
  assert.deepEqual(await availability({ platform: "linux", run: async () => ({ stdout: "/usr/bin/pw-record\n" }) }), {
    ok: true,
    backend: "pipewire",
  });
});
