// "app_audio": a feature the person allowed may hear the app it adds to, and
// only that app. The person allows it once per feature and app (the feature's
// permission prompt, src/service/sessions.js); what they allowed is kept in
// ~/.morse/backend/audio-grants.json (0600) as { featureId: [appId] }.
//
// createAudio({ backend, log, manager? }) →
//   control(target, featureId, body)   the page part's start / mark / stop (backend-bridge.js)
//   stopFeature(target, featureId), stopTarget(target)
//   grants: { allows(featureId, appId), add(featureId, appId), dropFeature(featureId) }
//   availability()                     { ok, reason? } (tap.js)
//
// Chunks go to the feature's own route, the one its feature.json names in
// "audio" (e.g. "/transcribe"): POST <route>?track=<id>&offset=<seconds>&duration=<seconds>
// with the WAV as the body (content-type audio/wav), through the backend
// manager like any call, so they reach only that feature.

import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "../shared/paths.js";
import { createAudioManager } from "./manager.js";
import { availability, helperPath, makeSpawnTap } from "./tap.js";

const file = () => path.join(paths.backend, "audio-grants.json");
let q = Promise.resolve();
const serial = (fn) => { const next = q.then(fn, fn); q = next.catch(() => {}); return next; };
async function read() {
  try { const v = JSON.parse(await fs.readFile(file(), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
async function write(all) {
  await fs.mkdir(paths.backend, { recursive: true, mode: 0o700 });
  const tmp = `${file()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file());
}
const appKey = (target) => String(target?.id || target?.bundle || target?.name || "");

export const audioGrants = {
  allows: (featureId, appId) => serial(async () => ((await read())[featureId] || []).includes(appId)),
  add: (featureId, appId) => serial(async () => {
    const all = await read();
    all[featureId] = [...new Set([...(all[featureId] || []), appId])];
    await write(all);
  }),
  dropFeature: (featureId) => serial(async () => {
    const all = await read();
    if (!Object.hasOwn(all, featureId)) return false;
    delete all[featureId];
    await write(all);
    return true;
  }),
};
export { appKey };

export function createAudio({ backend, log = () => {}, manager = null, spawnTap = null } = {}) {
  let bin = null;
  let avail = null;
  const lazySpawn = (pids) => {
    if (!bin) throw new Error("Morse's audio helper isn't ready.");
    return makeSpawnTap({ bin })(pids);
  };
  async function deliver(featureId, chunk) {
    const list = (await backend.features().catch(() => [])) || [];
    const route = list.find((f) => (f?.id || f) === featureId)?.audio;
    if (typeof route !== "string") throw new Error(`feature "${featureId}" names no audio route`);
    const qs = new URLSearchParams({ track: chunk.track, offset: String(chunk.offsetMs / 1000), duration: String(chunk.durationMs / 1000) });
    const r = await backend.call(featureId, `${route}?${qs}`, { method: "POST", body: chunk.wav, headers: { "content-type": "audio/wav" } });
    if (r && r.ok === false) throw new Error(`the feature answered ${r.status}`);
  }
  const m = manager || createAudioManager({
    spawnTap: spawnTap || lazySpawn,
    deliver,
    allowed: (featureId, target) => audioGrants.allows(featureId, appKey(target)),
    log,
  });
  return {
    async control(target, featureId, body) {
      if (!spawnTap && !manager && !bin) {
        const a = await (avail ??= availability());
        if (!a.ok) return { ok: false, error: a.reason };
        bin = await helperPath();
      }
      return m.control(target, featureId, body);
    },
    stopFeature: (target, featureId, how) => m.stopFeature(target, featureId, how),
    stopTarget: (target) => m.stopTarget(target),
    listening: (target) => m.listening(target),
    stopAll: () => m.stopAll(),
    grants: audioGrants,
    // Asked once a run: the first answer can build the helper in development.
    availability: () => (avail ??= availability().catch((e) => { avail = null; throw e; })),
  };
}
