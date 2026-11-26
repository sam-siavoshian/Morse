// The `transcribe` capability: timestamped segments (and words when the
// provider gives them) from an audio buffer, behind ONE interface. The
// provider is chosen by settings:
//   - "whisper": a local whisper.cpp / openai-whisper / faster-whisper binary,
//     used only when one is already on PATH (we never auto-download a model);
//   - "openai": any OpenAI-compatible POST /v1/audio/transcriptions endpoint,
//     base URL + key from Morse settings;
//   - "auto" (default): openai if a key is configured, else local whisper;
//   - "fake": an injected function, for tests.
// Shape returned: { provider, language?, duration?, text, segments:[{start,end,text,words?}] }.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const WHISPER_BINS = ["whisper-cli", "whisper-cpp", "main", "whisper", "faster-whisper", "whisperx"];

async function onPath(name, env = process.env) {
  const dirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, name);
    try { await fs.access(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

export async function detectWhisper(env = process.env) {
  if (env.MORSE_WHISPER_BIN) return { bin: env.MORSE_WHISPER_BIN, model: env.MORSE_WHISPER_MODEL || null };
  for (const name of WHISPER_BINS) {
    const bin = await onPath(name, env);
    if (bin) return { bin, model: env.MORSE_WHISPER_MODEL || null };
  }
  return null;
}

// What provider would be used, and why not the others — for GET /health and settings UIs.
export async function transcribeStatus(cfg = {}, env = process.env) {
  const hasOpenAI = !!(cfg.openai && cfg.openai.apiKey);
  const whisper = await detectWhisper(env);
  const providers = [];
  if (cfg.provider === "fake") providers.push("fake");
  if ((cfg.provider === "auto" || cfg.provider === "openai" || !cfg.provider) && hasOpenAI) providers.push("openai");
  if ((cfg.provider === "auto" || cfg.provider === "whisper" || !cfg.provider) && whisper) providers.push("whisper");
  return {
    available: providers.length > 0,
    providers,
    whisper: whisper ? { bin: whisper.bin, model: whisper.model, hasModel: !!whisper.model } : null,
    openai: hasOpenAI ? { baseUrl: cfg.openai.baseUrl || "https://api.openai.com/v1", model: cfg.openai.model || "whisper-1" } : null,
    hint: providers.length ? null : "Set backend.transcribe.openai.apiKey in Morse settings, or install whisper.cpp / openai-whisper and set MORSE_WHISPER_MODEL.",
  };
}

// audio: Buffer. opts: { mime, language, provider }.
export async function transcribe(audio, opts = {}, cfg = {}, env = process.env) {
  const buf = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);
  if (!buf.length) throw new Error("transcribe: empty audio");
  const want = opts.provider || cfg.provider || "auto";

  if (want === "fake") {
    if (typeof cfg.fake !== "function") throw new Error("transcribe: fake provider has no function");
    return normalize(await cfg.fake(buf, opts), "fake");
  }
  if ((want === "openai" || want === "auto") && cfg.openai && cfg.openai.apiKey) {
    try { return await transcribeOpenAI(buf, opts, cfg.openai); }
    catch (e) { if (want === "openai") throw e; /* auto: fall through to whisper */ }
  }
  if (want === "whisper" || want === "auto") {
    const w = await detectWhisper(env);
    if (w) return await transcribeWhisper(buf, opts, w, env);
    if (want === "whisper") throw new Error("transcribe: no local whisper binary found on PATH");
  }
  throw new Error("transcribe: no provider configured (set an OpenAI key or install local whisper)");
}

// OpenAI-compatible multipart upload. whisper-1 returns verbose_json with
// segments and (with the granularity hint) words.
export async function transcribeOpenAI(buf, opts, cfg) {
  const baseUrl = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = cfg.model || "whisper-1";
  const mime = opts.mime || "audio/wav";
  const ext = (mime.split(";")[0].split("/")[1] || "wav").replace(/[^a-z0-9]/gi, "") || "wav";
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mime.split(";")[0] }), `audio.${ext}`);
  form.append("model", model);
  form.append("response_format", "verbose_json");
  // Word timestamps are only offered by the whisper-1 family; harmless elsewhere.
  form.append("timestamp_granularities[]", "segment");
  form.append("timestamp_granularities[]", "word");
  if (opts.language) form.append("language", opts.language);

  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.apiKey}` },
    body: form,
  });
  if (res.status === 401 || res.status === 403) throw new Error("transcribe: OpenAI key was rejected");
  if (!res.ok) throw new Error(`transcribe: OpenAI returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return normalize(j, "openai");
}

// Local whisper. Writes a temp input file, runs the binary asking for JSON,
// reads timestamped segments back. Supports whisper.cpp (-oj) and
// openai-whisper (--output_format json) shapes.
export async function transcribeWhisper(buf, opts, w, env = process.env) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-tx-"));
  const inFile = path.join(dir, "audio." + ((opts.mime || "audio/wav").split("/")[1] || "wav").split(";")[0]);
  try {
    await fs.writeFile(inFile, buf);
    const base = path.basename(w.bin);
    let args, outJson;
    if (/whisper-cli|whisper-cpp|^main$/.test(base)) {
      if (!w.model) throw new Error("transcribe: whisper.cpp needs a model (set MORSE_WHISPER_MODEL)");
      outJson = inFile + ".json";
      args = ["-m", w.model, "-f", inFile, "-oj", "-of", inFile, "-ml", "1"];
    } else {
      // openai-whisper / whisperx / faster-whisper CLI
      args = [inFile, "--output_dir", dir, "--output_format", "json", "--word_timestamps", "True"];
      if (w.model) args.push("--model", w.model);
      if (opts.language) args.push("--language", opts.language);
      outJson = path.join(dir, path.basename(inFile).replace(/\.[^.]+$/, ".json"));
    }
    await run(w.bin, args, env);
    const j = JSON.parse(await fs.readFile(outJson, "utf8"));
    return normalize(j, "whisper");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function run(bin, args, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(bin)} exited ${code}: ${err.slice(0, 300)}`))));
  });
}

// Fold every provider's shape into { provider, text, segments:[{start,end,text,words?}], ... }.
function normalize(j, provider) {
  if (!j || typeof j !== "object") return { provider, text: String(j ?? ""), segments: [] };
  const out = { provider, text: (j.text || "").trim(), segments: [] };
  if (j.language) out.language = j.language;
  if (j.duration != null) out.duration = j.duration;

  const allWords = Array.isArray(j.words)
    ? j.words.map((w) => ({ word: (w.word ?? w.text ?? "").trim(), start: num(w.start), end: num(w.end) }))
    : null;

  if (Array.isArray(j.segments) && j.segments.length) {
    for (const s of j.segments) {
      const seg = { start: num(s.start), end: num(s.end), text: (s.text || "").trim() };
      const words = Array.isArray(s.words) ? s.words : (allWords ? allWords.filter((w) => w.start >= seg.start - 0.001 && w.end <= seg.end + 0.001) : null);
      if (words && words.length) seg.words = words.map((w) => ({ word: (w.word ?? w.text ?? "").trim(), start: num(w.start), end: num(w.end) }));
      out.segments.push(seg);
    }
  } else if (out.text) {
    // No timestamps from this provider: one segment spanning the clip.
    out.segments.push({ start: 0, end: num(j.duration) || 0, text: out.text, ...(allWords ? { words: allWords } : {}) });
  }
  if (!out.text && out.segments.length) out.text = out.segments.map((s) => s.text).join(" ").trim();
  return out;
}
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// A deterministic fake for tests: splits audio length into fake timed lines.
export function fakeTranscriber(lines) {
  return async (buf) => {
    const words = (lines || ["hello world", "this is a test"]);
    const per = Math.max(1, Math.round((buf.length % 97) / 10) + 1);
    const segments = words.map((text, i) => ({ start: i * per, end: (i + 1) * per, text }));
    return { text: words.join(" "), segments, language: "en", duration: words.length * per, _hash: crypto.createHash("sha1").update(buf).digest("hex").slice(0, 8) };
  };
}
