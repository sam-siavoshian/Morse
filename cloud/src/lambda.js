// The Lambda entry point (template.yaml: Handler cloud/src/lambda.handler).
//
// Environment (set by template.yaml):
//   MORSE_TABLE             the DynamoDB table
//   MORSE_SSM_PREFIX        where the secrets are in Parameter Store, e.g. /morse/
//                           <prefix>openai-api-key, <prefix>supabase-service-key,
//                           and <prefix>supabase-jwt-secret when JWTs are checked with the secret;
//                           <prefix>abliteration-api-key is optional: without it,
//                           Abliteration's models are refused and the rest work
//   MORSE_ABLITERATION_URL  optional, in place of https://api.abliteration.ai/v1
//   SUPABASE_URL            https://<ref>.supabase.co
//   MORSE_JWT_MODE          "jwks" (Supabase signing keys) or "secret" (the project's JWT secret)
//   MORSE_LIMITS            optional JSON over src/config.js
//
// The secrets are read once per cold start (one GetParameters call) and kept
// in memory for the life of the instance. Nothing secret is in the template
// or the environment.

import { createHandler } from "./handler.js";
import { loadLimits } from "./config.js";
import { createDynamoStore, sdkSend } from "./store/dynamo.js";
import { createVerifier } from "./jwt.js";
import { createAccounts } from "./supabase.js";
import { createResponder } from "./openai.js";
import { PROVIDERS } from "../../src/agent/models.js";
import { createLog } from "./log.js";

// optional: names read in the same call that may be missing.
export async function readSecrets({ prefix, names, optional = [], send }) {
  const full = [...names, ...optional].map((n) => `${prefix}${n}`);
  const res = await send({ Names: full, WithDecryption: true });
  const out = {};
  for (const p of res?.Parameters || []) out[p.Name.slice(prefix.length)] = p.Value;
  const missing = names.filter((n) => !out[n]);
  if (missing.length) throw new Error(`Missing parameters: ${missing.map((n) => prefix + n).join(", ")}`);
  return out;
}

async function ssmSend() {
  const sdk = await import("@aws-sdk/client-ssm");
  const client = new sdk.SSMClient({});
  return (input) => client.send(new sdk.GetParametersCommand(input));
}

export async function build(env = process.env, { ssm, dynamo, fetch, log } = {}) {
  const prefix = env.MORSE_SSM_PREFIX || "/morse/";
  const mode = env.MORSE_JWT_MODE || "jwks";
  const supabaseUrl = (env.SUPABASE_URL || "").replace(/\/+$/, "");
  if (!supabaseUrl) throw new Error("SUPABASE_URL is not set.");
  const names = ["openai-api-key", "supabase-service-key", ...(mode === "secret" ? ["supabase-jwt-secret"] : [])];
  const secrets = await readSecrets({ prefix, names, optional: ["abliteration-api-key"], send: ssm || (await ssmSend()) });
  const ablit = secrets["abliteration-api-key"];
  return createHandler({
    limits: loadLimits(env.MORSE_LIMITS),
    store: createDynamoStore({ table: env.MORSE_TABLE, send: dynamo || (await sdkSend()) }),
    verify: createVerifier(mode === "secret"
      ? { secret: secrets["supabase-jwt-secret"], issuer: `${supabaseUrl}/auth/v1` }
      : { jwksUrl: `${supabaseUrl}/auth/v1/.well-known/jwks.json`, issuer: `${supabaseUrl}/auth/v1`, ...(fetch ? { fetch } : {}) }),
    accounts: createAccounts({ url: supabaseUrl, serviceKey: secrets["supabase-service-key"], ...(fetch ? { fetch } : {}) }),
    respond: createResponder({ apiKey: secrets["openai-api-key"], baseUrl: env.MORSE_OPENAI_URL || undefined, ...(fetch ? { fetch } : {}) }),
    responders: ablit ? { abliteration: createResponder({ apiKey: ablit, baseUrl: env.MORSE_ABLITERATION_URL || PROVIDERS.abliteration.baseUrl, ...(fetch ? { fetch } : {}) }) } : {},
    log: log || createLog(),
  });
}

// One per Lambda instance: the first request builds the handler (and reads
// the secrets); every later one reuses it. A failed start (a missing
// parameter) is tried again on the next request.
export function createLambdaHandler(env = process.env, deps = {}) {
  let ready = null;
  return async function handler(event) {
    ready ??= build(env, deps).catch((e) => { ready = null; throw e; });
    let handle;
    try { handle = await ready; }
    catch (e) {
      console.log(JSON.stringify({ event: "start_failed", error: String(e?.message || e).slice(0, 200) }));
      return { statusCode: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { code: "starting", message: "Morse's server isn't ready. Try again in a minute." } }) };
    }
    return handle(event);
  };
}

export const handler = createLambdaHandler();

export default handler;
