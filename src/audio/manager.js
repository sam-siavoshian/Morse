// Hearing an app for the features the person allowed to (capability
// "app_audio"). One tap per app (the helper, tap.js), shared by every feature
// listening to that app; each feature gets its own chunks.
//
// The feature's page part says where playback is: start({ track, positionMs }),
// mark({ track, positionMs, playing }) on play, pause, seek or a new track, and
// stop(). Audio is kept only while it plays, in memory, at most one chunk per
// feature: every `chunkMs` the chunk goes to the feature as a WAV with the
// track and the position it starts at, and the last `overlapMs` begin the next
// one (so a word cut at the edge is whole in one of them). A pause, a seek or a
// new track sends what there is (if it's at least `minChunkMs`) and starts
// counting from the new position. Nothing is written to disk.
//
// createAudioManager({ spawnTap, deliver, allowed, ... }) →
//   control(target, featureId, { action, track, positionMs, playing }) → { ok, ... } | { ok:false, error }
//   stopFeature(target, featureId, { again })   the feature's part went (mod off, undo,
//                                    removed), also while it waits to be allowed; again:
//                                    only its page went, and the next may go on (a reload)
//   stopTarget(target)               the app's page went (session closed, app quit)
//   listening(target?)               what is being heard, for status and tests
//
//   spawnTap(pids) → { onData(fn(Buffer)), onExit(fn(code, message)), stop() }
//   deliver(featureId, { track, offsetMs, durationMs, wav, sampleRate }) → Promise
//   allowed(featureId, target) → bool | Promise<bool>

import { wav } from "./wav.js";

const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000; // 16-bit mono
const TRACK = /^[\w:.\-/+=]{1,200}$/;
const MAX_POSITION_MS = 24 * 3600 * 1000;
const SEEK_SLACK_MS = 1500; // a position this far from where the audio says we are is a seek
const AGAIN_MS = 10000;     // how long a page may take to load and still go on with the last one's piece

export function createAudioManager({
  spawnTap, deliver, allowed = () => false, log = () => {},
  chunkMs = 30000, overlapMs = 2000, minChunkMs = 3000, maxPending = 3,
} = {}) {
  if (overlapMs >= chunkMs) throw new Error("overlapMs must be shorter than chunkMs");
  const chunkBytes = Math.round(chunkMs * BYTES_PER_MS) & ~1;
  const overlapBytes = Math.round(overlapMs * BYTES_PER_MS) & ~1;
  const apps = new Map(); // app key -> { tap, pids, features: Map<featureId, listener> }
  const keyOf = (t) => `${t?.id}\u0000${t?.pid}`;
  const waiting = new Set(); // starts and marks being allowed: { key, featureId, off }
  const ends = new Map();    // app key + feature -> the listener of a page that went, with a piece too short to send
  const endOf = (key, featureId) => `${key}\u0000${featureId}`;
  const cancel = (key, featureId) => { for (const w of waiting) if (w.key === key && (featureId == null || w.featureId === featureId)) w.off = true; };

  function ensureTap(app, target) {
    if (app.tap) return;
    const pids = [...new Set([target.pid, ...(Array.isArray(target.pids) ? target.pids : [])])].filter((p) => Number.isInteger(p) && p > 0);
    const tap = spawnTap(pids);
    app.tap = tap;
    tap.onData((buf) => {
      if (app.tap !== tap) return;
      for (const [featureId, l] of app.features) if (l.playing) take(featureId, l, buf);
    });
    tap.onExit((code, message) => {
      if (app.tap !== tap) return; // a tap Morse stopped itself, already replaced or gone
      app.tap = null;
      if (code !== 0) log("audio tap ended", code, message || "");
      for (const [featureId, l] of app.features) { flush(featureId, l); l.error = message || `the tap ended (${code})`; }
      app.features.clear();
      apps.delete(app.key);
    });
  }

  function take(featureId, l, buf) {
    let b = buf;
    if (l.carry) { b = Buffer.concat([l.carry, b]); l.carry = null; }
    if (b.length & 1) { l.carry = b.subarray(b.length - 1); b = b.subarray(0, b.length - 1); } // whole samples only
    l.parts.push(b); l.bytes += b.length;
    while (l.bytes >= chunkBytes) {
      const all = Buffer.concat(l.parts);
      const chunk = all.subarray(0, chunkBytes);
      send(featureId, l, chunk);
      const keepFrom = chunkBytes - overlapBytes;
      const rest = all.subarray(keepFrom);
      l.startMs += keepFrom / BYTES_PER_MS;
      l.parts = [Buffer.from(rest)]; l.bytes = rest.length;
    }
  }

  function flush(featureId, l) {
    if (l.bytes >= minChunkMs * BYTES_PER_MS) send(featureId, l, Buffer.concat(l.parts));
    l.parts = []; l.bytes = 0; l.carry = null;
  }

  function send(featureId, l, pcm) {
    if (l.pending >= maxPending) { l.dropped++; log("audio chunk dropped (the feature is behind)", featureId); return; }
    l.pending++;
    const chunk = { track: l.track, offsetMs: Math.round(l.startMs), durationMs: Math.round(pcm.length / BYTES_PER_MS), sampleRate: RATE, wav: wav(pcm, RATE) };
    l.sent++;
    Promise.resolve().then(() => deliver(featureId, chunk))
      .catch((e) => log("audio chunk not delivered", featureId, e?.message || e))
      .finally(() => { l.pending--; });
  }

  function check(body) {
    const action = body?.action;
    if (!["start", "mark", "stop"].includes(action)) return "action must be start, mark or stop";
    if (action === "stop") return null;
    if (typeof body.track !== "string" || !TRACK.test(body.track)) return "track must be an id (letters, digits and : . - / + =, at most 200)";
    if (!Number.isFinite(body.positionMs) || body.positionMs < 0 || body.positionMs > MAX_POSITION_MS) return "positionMs must be a position in the track, in milliseconds";
    if (body.playing != null && typeof body.playing !== "boolean") return "playing must be true or false";
    return null;
  }

  async function control(target, featureId, body = {}) {
    const bad = check(body);
    if (bad) return { ok: false, error: bad };
    if (!target?.pid) return { ok: false, error: "Morse doesn't know which app this is." };
    const key = keyOf(target);
    if (body.action === "stop") { stopFeature(target, featureId); return { ok: true, listening: false }; }
    const w = { key, featureId, off: false };
    waiting.add(w);
    let may;
    try { may = await allowed(featureId, target); } finally { waiting.delete(w); }
    if (w.off) return { ok: false, error: "Hearing the app was stopped." };
    if (!may) {
      return { ok: false, error: `The person hasn't allowed "${featureId}" to hear ${target.name || "this app"}.` };
    }
    let app = apps.get(key);
    if (!app) { app = { key, tap: null, features: new Map() }; apps.set(key, app); }
    let l = app.features.get(featureId);
    const playing = body.playing !== false;
    if (!l && (l = ends.get(endOf(key, featureId)))) {
      // The time the page took to load is silence, so what follows keeps its place.
      const gap = body.positionMs - (l.startMs + l.bytes / BYTES_PER_MS);
      if (playing && body.track === l.track && gap >= -SEEK_SLACK_MS && gap <= AGAIN_MS) {
        if (gap > 0) take(featureId, l, Buffer.alloc(Math.round(gap) * BYTES_PER_MS));
        app.features.set(featureId, l);
      } else l = null;
    }
    ends.delete(endOf(key, featureId));
    if (!l) {
      l = { track: body.track, startMs: body.positionMs, playing, parts: [], bytes: 0, carry: null, pending: 0, sent: 0, dropped: 0, error: null };
      app.features.set(featureId, l);
    } else {
      // Where the audio says playback is, against where the page says it is.
      const heardTo = l.startMs + l.bytes / BYTES_PER_MS;
      const jumped = body.track !== l.track || Math.abs(heardTo - body.positionMs) > SEEK_SLACK_MS;
      if (jumped || playing !== l.playing) {
        flush(featureId, l);
        l.track = body.track; l.startMs = body.positionMs;
      }
      l.playing = playing;
    }
    try { ensureTap(app, target); }
    catch (e) { app.features.delete(featureId); if (!app.features.size) apps.delete(key); return { ok: false, error: e?.message || String(e) }; }
    return { ok: true, listening: l.playing, track: l.track };
  }

  function stopFeature(target, featureId, { again = false } = {}) {
    const key = keyOf(target), end = endOf(key, featureId);
    cancel(key, featureId);
    if (!again) ends.delete(end);
    const app = apps.get(key);
    const l = app?.features.get(featureId);
    if (!l) return false;
    if (again && l.playing && l.bytes && l.bytes < minChunkMs * BYTES_PER_MS) {
      l.carry = null;
      clearTimeout(l.ending);
      l.ending = setTimeout(() => { if (ends.get(end) === l) ends.delete(end); }, AGAIN_MS);
      l.ending.unref();
      ends.set(end, l);
    } else flush(featureId, l);
    app.features.delete(featureId);
    if (!app.features.size) { app.tap?.stop(); app.tap = null; apps.delete(app.key); }
    return true;
  }

  function stopTarget(target) {
    const key = keyOf(target), app = apps.get(key);
    cancel(key);
    for (const end of ends.keys()) if (end.startsWith(`${key}\u0000`)) ends.delete(end);
    if (!app) return false;
    for (const [featureId, l] of app.features) flush(featureId, l);
    app.features.clear();
    app.tap?.stop(); app.tap = null;
    apps.delete(app.key);
    return true;
  }

  function listening(target) {
    const out = [];
    for (const app of apps.values()) {
      if (target && app.key !== keyOf(target)) continue;
      for (const [featureId, l] of app.features) out.push({ app: app.key, featureId, track: l.track, playing: l.playing, sent: l.sent, dropped: l.dropped });
    }
    return out;
  }

  return { control, stopFeature, stopTarget, listening, stopAll: () => { for (const w of waiting) w.off = true; for (const app of [...apps.values()]) { app.tap?.stop(); } apps.clear(); ends.clear(); } };
}
