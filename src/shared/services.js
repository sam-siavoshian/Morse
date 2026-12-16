// Where a copy of Morse finds its online services: the account service
// (Supabase: sign in, credits, plans) and Morse's server (cloud/: the models).
//
// A released package carries config/services.json, written at release by
// app/scripts/stage.mjs from MORSE_SUPABASE_URL, MORSE_SUPABASE_ANON_KEY and
// MORSE_CLOUD_URL. Environment variables still win (development):
// SUPABASE_URL, SUPABASE_ANON_KEY, MORSE_CLOUD_URL.
//
// Nothing here is secret. The Supabase anon (publishable) key is public by
// design: every client holds it, and row-level security, not the key, decides
// what a signed-in person may read or change. The file must still say what it
// should: an address is https:// (or http://127.0.0.1 / localhost while
// developing), and a key is one token with no spaces. Anything else is left
// out with a line in the log, so a bad file can't point Morse somewhere else.
//
//   readServices({ env?, file?, log? }) → { supabaseUrl, supabaseAnonKey, cloudUrl }  (null where unset)
//   applyServices({ env?, file?, log? }) fills SUPABASE_URL, SUPABASE_ANON_KEY and
//     MORSE_CLOUD_URL in `env` from the file where they aren't set; returns readServices'.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SERVICES_FILE = fileURLToPath(new URL("../../config/services.json", import.meta.url));

const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An address Morse may use: https, or plain http to this computer only. */
export function serviceUrl(v) {
  if (typeof v !== "string" || !v.trim() || v.length > 2048) return null;
  let u;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol === "https:" || (u.protocol === "http:" && LOCAL.has(u.hostname))) return u.href.replace(/\/+$/, "");
  return null;
}

/** The anon key: one token of the characters such keys use. */
export function anonKey(v) {
  return typeof v === "string" && /^[A-Za-z0-9._-]{20,4096}$/.test(v.trim()) ? v.trim() : null;
}

export function readServices({ env = process.env, file = SERVICES_FILE, log = () => {} } = {}) {
  let fromFile = {};
  try { fromFile = JSON.parse(readFileSync(file, "utf8")) || {}; }
  catch (e) { if (e.code !== "ENOENT") log("services", `config/services.json isn't valid JSON, so it is left out: ${e.message}`); }
  const pick = (name, envValue, fileValue, check) => {
    if (envValue) {
      const ok = check(envValue);
      if (!ok) log("services", `${name} from the environment isn't a usable value, so it is left out`);
      return ok;
    }
    if (fileValue == null || fileValue === "") return null;
    const ok = check(fileValue);
    if (!ok) log("services", `${name} in config/services.json isn't a usable value, so it is left out`);
    return ok;
  };
  return {
    supabaseUrl: pick("the account service address", env.SUPABASE_URL, fromFile.supabaseUrl, serviceUrl),
    supabaseAnonKey: pick("the account service key", env.SUPABASE_ANON_KEY, fromFile.supabaseAnonKey, anonKey),
    cloudUrl: pick("Morse's server address", env.MORSE_CLOUD_URL, fromFile.cloudUrl, serviceUrl),
  };
}

export function applyServices({ env = process.env, file = SERVICES_FILE, log = () => {} } = {}) {
  const s = readServices({ env, file, log });
  const set = (k, v) => { if (v) env[k] = v; else delete env[k]; };
  set("SUPABASE_URL", s.supabaseUrl);
  set("SUPABASE_ANON_KEY", s.supabaseAnonKey);
  set("MORSE_CLOUD_URL", s.cloudUrl);
  return s;
}
