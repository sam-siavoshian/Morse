// The `transcribe` capability: timestamped segments (and words when the
// provider gives them) from audio bytes, behind one interface. The USER picks
// the provider (Morse settings -> MORSE_TRANSCRIBE_PROVIDER); a feature cannot:
//   - "local":  a whisper.cpp (whisper-cli) or openai-whisper-compatible CLI
//               (whisper, whisper-ctranslate2) already installed. Morse never
//               downloads a model.
//   - "openai": any OpenAI-compatible POST <base>/audio/transcriptions.
//   - "auto":   openai when a key is configured, else local.
//   - "off":    refuse.
// In-process tests may pass cfg.provider "fake" with cfg.fake = async (buf, opts) => result.
// Result: { provider, language?, duration?, text, segments:[{ start, end, text, words?:[{ word, start, end }], no_speech_prob?, compression_ratio?, avg_logprob? }] } (seconds).

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const CLI_BINS = ["whisper-cli", "whisper-cpp", "whisper", "whisper-ctranslate2"];
const OPENAI_TIMEOUT_MS = 10 * 60 * 1000;
const LOCAL_TIMEOUT_MS = 30 * 60 * 1000;

// Mime type -> a file extension both ffmpeg and the OpenAI API recognise.
const EXT = {
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav",
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/aac": "m4a",
  "audio/webm": "webm", "video/webm": "webm", "audio/ogg": "ogg", "audio/opus": "ogg", "audio/flac": "flac", "audio/x-flac": "flac",
};
export function extFor(mime) { return EXT[String(mime || "").split(";")[0].trim().toLowerCase()] || "wav"; }

async function onPath(name, env) {
  for (const d of (env.PATH || "").split(path.delimiter).filter(Boolean)) {
    for (const n of process.platform === "win32" ? [`${name}.exe`, name] : [name]) {
      const p = path.join(d, n);
      try { await fs.access(p, fs.constants.X_OK); return p; } catch {}
    }
  }
  return null;
}

export async function detectWhisper(env = process.env) {
  if (env.MORSE_WHISPER_BIN) return { bin: env.MORSE_WHISPER_BIN, model: env.MORSE_WHISPER_MODEL || null };
  // Every name is looked up at once; the first in CLI_BINS order that exists wins.
  const found = await Promise.all(CLI_BINS.map((name) => onPath(name, env)));
  const bin = found.find(Boolean);
  return bin ? { bin, model: env.MORSE_WHISPER_MODEL || null } : null;
}

// GET /health asks what transcription would use on every call. The PATH
// search behind it is shared by calls made at the same time and reused for
// STATUS_TTL_MS, so a busy /health does not search PATH each time; a whisper
// installed or removed shows within that time.
const STATUS_TTL_MS = 5_000;
let detected = null; // { key, at, promise }
function detectWhisperShared(env) {
  const key = `${env.PATH}\0${env.MORSE_WHISPER_BIN}\0${env.MORSE_WHISPER_MODEL}`;
  const now = Date.now();
  if (!detected || detected.key !== key || now - detected.at > STATUS_TTL_MS) {
    const promise = detectWhisper(env);
    detected = { key, at: now, promise };
    promise.catch(() => { if (detected?.promise === promise) detected = null; });
  }
  return detected.promise;
}
const isCpp = (bin) => /whisper-(cli|cpp)(\.exe)?$/i.test(path.basename(bin)) || /^main(\.exe)?$/i.test(path.basename(bin));

function provider(cfg) { return ({ whisper: "local", node: "local" })[cfg.provider] || cfg.provider || "auto"; }

// What would be used, and why not, for GET /health.
export async function transcribeStatus(cfg = {}, env = process.env) {
  const want = provider(cfg);
  const hasKey = !!cfg.openai?.apiKey;
  const w = want === "off" || want === "openai" || want === "fake" ? null : await detectWhisperShared(env);
  const usable = w && (!isCpp(w.bin) || w.model);
  const providers = [];
  if (want === "fake") providers.push("fake");
  if ((want === "auto" || want === "openai") && hasKey) providers.push("openai");
  if ((want === "auto" || want === "local") && usable) providers.push("local");
  return {
    setting: want, available: providers.length > 0, providers,
    local: w ? { bin: w.bin, model: w.model } : null,
    openai: hasKey ? { baseUrl: cfg.openai.baseUrl, model: cfg.openai.model } : null,
    hint: providers.length ? null
      : want === "off" ? "Transcription is turned off in Morse settings."
      : w && !usable ? "whisper.cpp was found but needs a model: set MORSE_WHISPER_MODEL to a ggml model file."
      : "Set MORSE_OPENAI_API_KEY (or OPENAI_API_KEY) for the service, or install whisper.cpp / openai-whisper.",
  };
}

// audio: Buffer. opts (from the feature): { mime, language, prompt }.
export async function transcribe(audio, opts = {}, cfg = {}, env = process.env) {
  const buf = Buffer.from(audio);
  if (!buf.length) throw new Error("transcribe: empty audio");
  const o = { mime: typeof opts.mime === "string" ? opts.mime : "audio/wav", language: typeof opts.language === "string" && /^[a-z]{2,3}$/i.test(opts.language) ? opts.language.toLowerCase() : null, prompt: typeof opts.prompt === "string" ? opts.prompt.slice(0, 1000) : null };
  const want = provider(cfg);
  if (want === "off") throw new Error("transcribe: transcription is turned off in Morse settings");
  if (want === "fake") return normalize(await cfg.fake(buf, o), "fake");
  let openaiError = null;
  if ((want === "openai" || want === "auto") && cfg.openai?.apiKey) {
    try { return await transcribeOpenAI(buf, o, cfg.openai); }
    catch (e) { if (want === "openai") throw e; openaiError = e; }
  } else if (want === "openai") throw new Error("transcribe: OpenAI is selected but no API key is configured (MORSE_OPENAI_API_KEY)");
  const w = await detectWhisper(env);
  if (w) return transcribeLocal(buf, o, w, env);
  if (openaiError) throw openaiError; // the real reason, not "nothing configured"
  throw new Error(want === "local" ? "transcribe: no local whisper found (install whisper.cpp or openai-whisper, or set MORSE_WHISPER_BIN)"
    : "transcribe: no provider configured (set MORSE_OPENAI_API_KEY or install a local whisper)");
}

// OpenAI-compatible multipart upload; verbose_json gives segments and words.
export async function transcribeOpenAI(buf, opts, cfg) {
  const baseUrl = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const mime = String(opts.mime || "audio/wav").split(";")[0];
  const form = new FormData();
  form.append("file", new Blob([buf], { type: mime }), `audio.${extFor(mime)}`);
  form.append("model", cfg.model || "whisper-1");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  form.append("timestamp_granularities[]", "word");
  if (opts.language) form.append("language", opts.language);
  if (opts.prompt) form.append("prompt", opts.prompt);
  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: "POST", headers: { authorization: `Bearer ${cfg.apiKey}` }, body: form, signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) throw new Error("transcribe: the OpenAI key was rejected");
  if (!res.ok) throw new Error(`transcribe: OpenAI returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return normalize(await res.json(), "openai");
}

// One local transcription at a time: whisper uses every core it can get.
let localQueue = Promise.resolve();
export function transcribeLocal(buf, opts, w, env = process.env) {
  const run = localQueue.then(() => runLocal(buf, opts, w, env));
  localQueue = run.catch(() => {});
  return run;
}

async function runLocal(buf, opts, w, env) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "morse-tx-"));
  const inFile = path.join(dir, `audio.${extFor(opts.mime)}`);
  try {
    await fs.writeFile(inFile, buf);
    let args, outJson;
    if (isCpp(w.bin)) {
      // whisper.cpp reads 16 kHz WAV (other formats only in ffmpeg-enabled builds).
      if (!w.model) throw new Error("transcribe: whisper.cpp needs a model (set MORSE_WHISPER_MODEL to a ggml model file)");
      args = ["-m", w.model, "-f", inFile, "-ojf", "-of", path.join(dir, "out"), "-np"];
      if (opts.language) args.push("-l", opts.language);
      if (opts.prompt) args.push("--prompt", opts.prompt);
      outJson = path.join(dir, "out.json");
    } else {
      // openai-whisper and whisper-ctranslate2 share this command line.
      args = [inFile, "--output_dir", dir, "--output_format", "json", "--word_timestamps", "True", "--verbose", "False"];
      if (w.model) args.push("--model", w.model);
      if (opts.language) args.push("--language", opts.language);
      if (opts.prompt) args.push("--initial_prompt", opts.prompt);
      outJson = path.join(dir, "audio.json");
    }
    await exec(w.bin, args, env);
    return normalize(JSON.parse(await fs.readFile(outJson, "utf8")), "local");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function exec(bin, args, env) {
  return new Promise((resolve, reject) => {
    // Only what a program needs to run: never the server's token or anyone's keys.
    const bare = {};
    for (const k of ["PATH", "Path", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG", "LC_ALL"]) if (env?.[k]) bare[k] = env[k];
    const p = spawn(bin, args, { env: bare, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`${path.basename(bin)} took longer than ${LOCAL_TIMEOUT_MS / 60000} minutes`)); }, LOCAL_TIMEOUT_MS);
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${path.basename(bin)} exited ${code}: ${err.slice(-300)}`)); });
  });
}

// Every provider's shape -> { provider, text, segments:[{start,end,text,words?}], language?, duration? }.
export function normalize(j, provider) {
  if (!j || typeof j !== "object") return { provider, text: String(j ?? "").trim(), segments: [] };
  if (Array.isArray(j.transcription)) return fromWhisperCpp(j, provider);
  const out = { provider, text: String(j.text || "").trim(), segments: [] };
  if (j.language) out.language = j.language;
  if (j.duration != null) out.duration = num(j.duration);
  const word = (w) => ({ word: String(w.word ?? w.text ?? "").trim(), start: num(w.start), end: num(w.end) });
  const allWords = Array.isArray(j.words) ? j.words.map(word) : null;
  if (Array.isArray(j.segments) && j.segments.length) {
    for (const s of j.segments) {
      const seg = { start: num(s.start), end: num(s.end), text: String(s.text || "").trim() };
      // Kept when Whisper gives them: how likely the segment is no speech, and how
      // repetitive its text is (a loop it made up), for features that filter on them.
      for (const k of ["no_speech_prob", "compression_ratio", "avg_logprob"]) if (Number.isFinite(s[k])) seg[k] = s[k];
      const words = Array.isArray(s.words) ? s.words.map(word) : allWords?.filter((w) => w.start >= seg.start - 0.001 && w.end <= seg.end + 0.001);
      if (words?.length) seg.words = words;
      out.segments.push(seg);
    }
  } else if (out.text) {
    out.segments.push({ start: 0, end: num(j.duration), text: out.text, ...(allWords?.length ? { words: allWords } : {}) });
  }
  if (!out.text) out.text = out.segments.map((s) => s.text).join(" ").trim();
  return out;
}

// whisper.cpp -ojf: { result:{language}, transcription:[{ offsets:{from,to} (ms), text, tokens:[{ text, offsets }] }] }.
function fromWhisperCpp(j, provider) {
  const segments = j.transcription.map((s) => {
    const seg = { start: num(s.offsets?.from) / 1000, end: num(s.offsets?.to) / 1000, text: String(s.text || "").trim() };
    const words = [];
    for (const t of Array.isArray(s.tokens) ? s.tokens : []) {
      const text = String(t.text || "");
      if (!text.trim() || /^\[_.*\]$|^<\|.*\|>$/.test(text.trim())) continue; // special tokens: [_BEG_], [_TT_n], <|endoftext|>
      const tok = { word: text.trim(), start: num(t.offsets?.from) / 1000, end: num(t.offsets?.to) / 1000 };
      if (/^\s/.test(text) || !words.length) words.push(tok);
      else { const last = words[words.length - 1]; last.word += text.trim(); last.end = tok.end; }
    }
    if (words.length) seg.words = words;
    return seg;
  }).filter((s) => s.text);
  const out = { provider, text: segments.map((s) => s.text).join(" ").trim(), segments };
  if (j.result?.language) out.language = j.result.language;
  if (segments.length) out.duration = segments[segments.length - 1].end;
  return out;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
