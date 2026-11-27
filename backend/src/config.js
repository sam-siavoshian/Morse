// The server's runtime config, from its environment only. The manager
// (src/backend) reads Morse's settings on the host and passes what the server
// needs as these variables, the same way in a child process and in Docker.
//
//   MORSE_BACKEND_TOKEN       bearer token (a random one is made and announced if unset)
//   MORSE_BACKEND_HOST/PORT   bind address (127.0.0.1 / 0 = OS picks)
//   MORSE_BACKEND_FEATURES    feature folders
//   MORSE_BACKEND_DATA        server.sqlite, feature databases, blobs
//   MORSE_TRANSCRIBE_PROVIDER auto | local | openai | off
//   MORSE_OPENAI_API_KEY, MORSE_OPENAI_BASE_URL, MORSE_OPENAI_TRANSCRIBE_MODEL
//   MORSE_WHISPER_BIN, MORSE_WHISPER_MODEL
//   MORSE_SECRET_<NAME>       a secret features may request as "<name>" (lowercased)

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

export function loadConfig(env = process.env) {
  const home = path.join(env.MORSE_HOME || path.join(os.homedir(), ".morse"), "backend");
  const generated = !env.MORSE_BACKEND_TOKEN;
  const secrets = {};
  for (const [k, v] of Object.entries(env)) {
    const m = /^MORSE_SECRET_(.+)$/.exec(k);
    if (m && v) secrets[m[1].toLowerCase()] = v;
  }
  // The values the person typed in when a feature first asked for them
  // (src/backend/index.js setSecrets), by their exact names.
  try {
    const typed = env.MORSE_SECRETS_JSON ? JSON.parse(env.MORSE_SECRETS_JSON) : {};
    for (const [k, v] of Object.entries(typed || {})) if (typeof v === "string" && v) secrets[String(k).toLowerCase()] = v;
  } catch {}
  return {
    token: env.MORSE_BACKEND_TOKEN || crypto.randomBytes(32).toString("hex"),
    tokenGenerated: generated,
    host: env.MORSE_BACKEND_HOST || "127.0.0.1",
    port: Number(env.MORSE_BACKEND_PORT || 0),
    featuresDir: env.MORSE_BACKEND_FEATURES || path.join(home, "features"),
    dataDir: env.MORSE_BACKEND_DATA || path.join(home, "data"),
    secrets,
    transcribeCfg: {
      provider: env.MORSE_TRANSCRIBE_PROVIDER || "auto",
      openai: {
        baseUrl: env.MORSE_OPENAI_BASE_URL || "https://api.openai.com/v1",
        apiKey: env.MORSE_OPENAI_API_KEY || null,
        model: env.MORSE_OPENAI_TRANSCRIBE_MODEL || "whisper-1",
      },
    },
    env,
  };
}
