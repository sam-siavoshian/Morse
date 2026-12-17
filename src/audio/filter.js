// Playback and virtual microphone audio DSP filter + schema validation.
//
// An audio part has the shape:
//   {
//     kind: "audio",
//     where?: "auto" | "inside" | "outside",   // default "auto"
//     device?: "playback" | "mic",             // default "playback"
//     filter: {
//       gain?: number,                         // linear multiplier, e.g. 0.5 or 1.5 (0..8)
//       mute?: boolean,
//       muteRanges?: [{ startSec, endSec }],
//       eq?: { low?: number, mid?: number, high?: number }, // dB (-24..24)
//       pitch?: number,                        // playback pitch/rate multiplier (0.25..4)
//       route?: string,                        // optional backend route path for custom processing
//     }
//   }

export const AUDIO_WHERE = ["auto", "inside", "outside"];
export const AUDIO_DEVICES = ["playback", "mic"];

export function validateAudioPart(part) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!part || typeof part !== "object") return { ok: false, errors: ["audio part is not an object"] };
  if (part.kind !== "audio") bad(`audio part kind must be "audio", got ${JSON.stringify(part.kind)}`);
  if (part.where != null && !AUDIO_WHERE.includes(part.where)) bad(`audio part where must be one of ${AUDIO_WHERE.join(", ")}`);
  if (part.device != null && !AUDIO_DEVICES.includes(part.device)) bad(`audio part device must be one of ${AUDIO_DEVICES.join(", ")}`);

  const f = part.filter;
  if (!f || typeof f !== "object") {
    bad("audio part needs a filter object (gain, mute, muteRanges, eq, pitch, or route)");
  } else {
    const hasAny = f.gain != null || f.mute != null || f.muteRanges != null || f.eq != null || f.pitch != null || f.route != null;
    if (!hasAny) bad("audio filter needs at least one of gain, mute, muteRanges, eq, pitch, or route");
    if (f.gain != null && (typeof f.gain !== "number" || !Number.isFinite(f.gain) || f.gain < 0 || f.gain > 8)) {
      bad("audio filter.gain must be a number between 0 and 8");
    }
    if (f.mute != null && typeof f.mute !== "boolean") bad("audio filter.mute must be a boolean");
    if (f.muteRanges != null) {
      if (!Array.isArray(f.muteRanges)) bad("audio filter.muteRanges must be an array of { startSec, endSec }");
      else {
        f.muteRanges.forEach((r, i) => {
          if (!r || typeof r !== "object" || typeof r.startSec !== "number" || typeof r.endSec !== "number" || r.endSec < r.startSec) {
            bad(`audio filter.muteRanges[${i}] needs startSec <= endSec`);
          }
        });
      }
    }
    if (f.eq != null) {
      if (typeof f.eq !== "object") bad("audio filter.eq must be an object { low?, mid?, high? }");
      else {
        for (const band of ["low", "mid", "high"]) {
          if (f.eq[band] != null && (typeof f.eq[band] !== "number" || !Number.isFinite(f.eq[band]) || f.eq[band] < -24 || f.eq[band] > 24)) {
            bad(`audio filter.eq.${band} must be dB between -24 and 24`);
          }
        }
      }
    }
    if (f.pitch != null && (typeof f.pitch !== "number" || !Number.isFinite(f.pitch) || f.pitch < 0.25 || f.pitch > 4)) {
      bad("audio filter.pitch must be a number between 0.25 and 4");
    }
    if (f.route != null && (typeof f.route !== "string" || !f.route.trim())) {
      bad("audio filter.route must be a non-empty string");
    }
  }
  return { ok: errors.length === 0, errors };
}

const dbToLinear = (db) => Math.pow(10, (Number(db) || 0) / 20);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Apply an audio filter to PCM samples (Float32Array in [-1, 1] or Int16Array).
 * Returns a new typed array of the same class.
 */
export function applyAudioFilter(samples, filter = {}, { sampleRate = 48000, offsetSec = 0 } = {}) {
  const isInt16 = samples instanceof Int16Array;
  const n = samples.length;
  const floats = new Float32Array(n);
  if (isInt16) {
    for (let i = 0; i < n; i++) floats[i] = samples[i] / 32768;
  } else {
    floats.set(samples);
  }

  const gain = filter.mute === true ? 0 : (typeof filter.gain === "number" ? filter.gain : 1);
  const ranges = Array.isArray(filter.muteRanges) ? filter.muteRanges : [];
  const eq = filter.eq && typeof filter.eq === "object" ? filter.eq : null;
  const lowG = eq ? dbToLinear(eq.low) : 1;
  const midG = eq ? dbToLinear(eq.mid) : 1;
  const highG = eq ? dbToLinear(eq.high) : 1;

  // Simple 1-pole low-pass + high-pass crossover at ~250 Hz and ~4000 Hz for 3-band EQ.
  const alphaLow = eq ? clamp((2 * Math.PI * 250) / (sampleRate + 2 * Math.PI * 250), 0.001, 0.99) : 0;
  const alphaHigh = eq ? clamp((2 * Math.PI * 4000) / (sampleRate + 2 * Math.PI * 4000), 0.001, 0.99) : 0;
  let lpLow = 0;
  let lpHigh = 0;

  for (let i = 0; i < n; i++) {
    let x = floats[i];
    if (eq) {
      lpLow += alphaLow * (x - lpLow);
      lpHigh += alphaHigh * (x - lpHigh);
      const low = lpLow;
      const high = x - lpHigh;
      const mid = lpHigh - lpLow;
      x = low * lowG + mid * midG + high * highG;
    }
    let g = gain;
    if (ranges.length && g !== 0) {
      const t = offsetSec + i / sampleRate;
      for (let r = 0; r < ranges.length; r++) {
        if (t >= ranges[r].startSec && t <= ranges[r].endSec) { g = 0; break; }
      }
    }
    floats[i] = g === 0 ? 0 : clamp(x * g, -1, 1);
  }

  let outFloats = floats;
  if (typeof filter.pitch === "number" && filter.pitch !== 1 && n > 1) {
    const rate = clamp(filter.pitch, 0.25, 4);
    const outLen = Math.max(1, Math.round(n / rate));
    outFloats = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * rate;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = floats[Math.min(idx, n - 1)];
      const b = floats[Math.min(idx + 1, n - 1)];
      outFloats[i] = a + (b - a) * frac;
    }
  }

  if (isInt16) {
    const out = new Int16Array(outFloats.length);
    for (let i = 0; i < outFloats.length; i++) out[i] = Math.round(clamp(outFloats[i], -1, 1) * 32767);
    return out;
  }
  return outFloats;
}

export default { AUDIO_WHERE, AUDIO_DEVICES, validateAudioPart, applyAudioFilter };
