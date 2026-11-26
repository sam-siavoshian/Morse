// Resolve the server's runtime config from Morse settings + environment. The
// manager normally sets the env (token, port, dirs); everything has a sane
// default so `node backend/server.js` also runs standalone.

import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../../src/shared/paths.js";

export async function loadConfig(env = process.env) {
  let settings = {};
  try { settings = JSON.parse(await fs.readFile(paths.settings, "utf8")); } catch {}
  const b = (settings && settings.backend) || {};
  const t = b.transcribe || settings.transcribe || {};

  const token = env.MORSE_BACKEND_TOKEN || b.token || crypto.randomBytes(32).toString("hex");
  const host = env.MORSE_BACKEND_HOST || "127.0.0.1";
  const port = env.MORSE_BACKEND_PORT != null ? Number(env.MORSE_BACKEND_PORT) : (b.port != null ? Number(b.port) : 0);
  const featuresDir = env.MORSE_BACKEND_FEATURES || paths.backendFeatures;
  const dataDir = env.MORSE_BACKEND_DATA || path.join(paths.backend, "data");

  // Secrets a feature may request by declared name: Morse settings, plus any
  // MORSE_SECRET_<NAME> in the environment (the manager injects configured ones).
  const secrets = { ...(b.secrets || {}) };
  for (const [k, v] of Object.entries(env)) {
    const m = /^MORSE_SECRET_(.+)$/.exec(k);
    if (m) secrets[m[1].toLowerCase()] = v;
  }

  const transcribeCfg = {
    provider: env.MORSE_TRANSCRIBE_PROVIDER || t.provider || "auto",
    openai: {
      baseUrl: env.MORSE_OPENAI_BASE_URL || t.openai?.baseUrl || "https://api.openai.com/v1",
      apiKey: env.MORSE_OPENAI_API_KEY || t.openai?.apiKey || null,
      model: env.MORSE_OPENAI_TRANSCRIBE_MODEL || t.openai?.model || "whisper-1",
    },
  };

  return { token, host, port, featuresDir, dataDir, secrets, transcribeCfg, env };
}
