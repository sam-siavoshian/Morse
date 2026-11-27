// Fakes for the server's tests: sign-in tokens, OpenAI, the Supabase account
// functions, a clock, and Function URL events.

import crypto from "node:crypto";
import zlib from "node:zlib";
import { createHandler } from "../src/handler.js";
import { loadLimits } from "../src/config.js";
import { createMemoryStore } from "../src/store/memory.js";
import { createVerifier } from "../src/jwt.js";

export const SECRET = "test-jwt-secret-that-is-long-enough-0123456789";
export const USER = "11111111-2222-4333-8444-555555555555";
export const OTHER = "99999999-2222-4333-8444-555555555555";

const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

export function hsToken(claims = {}, { secret = SECRET, header = {} } = {}) {
  const h = b64({ alg: "HS256", typ: "JWT", ...header });
  const p = b64({ iss: "https://p.supabase.co/auth/v1", sub: USER, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600, ...claims });
  const sig = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

export function signWith(privateKey, alg, kid, claims = {}) {
  const h = b64({ alg, typ: "JWT", kid });
  const p = b64({ sub: USER, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600, ...claims });
  const data = Buffer.from(`${h}.${p}`);
  const sig = alg === "ES256"
    ? crypto.sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" })
    : crypto.sign(alg === "EdDSA" ? null : "sha256", data, privateKey);
  return `${h}.${p}.${sig.toString("base64url")}`;
}

export function clock(start = Date.now()) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  now.set = (ms) => { t = ms; };
  return now;
}

// A stand-in for OpenAI: answers from a list (or a function), records every body.
export function fakeOpenAI(answers = []) {
  const bodies = [];
  const respond = async (body) => {
    bodies.push(body);
    const a = typeof answers === "function" ? answers(body, bodies.length - 1) : answers[Math.min(bodies.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a ?? finalAnswer("Done.");
  };
  respond.bodies = bodies;
  return respond;
}

export const usage = (input = 1000, output = 100, cached = 0, write = 0) => ({ input_tokens: input, output_tokens: output, input_tokens_details: { cached_tokens: cached, cache_write_tokens: write } });
export const toolAnswer = (name = "report", args = { line: "Looking" }, id = "c1", u = usage()) => ({
  status: "completed", usage: u,
  output: [{ type: "reasoning", id: "r1", summary: [], encrypted_content: "ENC" }, { type: "function_call", id: "fc1", call_id: id, name, arguments: JSON.stringify(args) }],
});
export const finalAnswer = (text = "Done.", u = usage()) => ({ status: "completed", usage: u, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });

// The two Supabase functions, in memory, with the same rules as the SQL.
export function fakeAccounts({ balance = 100, suspended = false, createdAt = Date.parse("2026-01-01T00:00:00Z"), paid = true } = {}) {
  const users = new Map();
  const ledger = [];
  const calls = { state: 0, charge: 0 };
  const user = (id) => {
    if (!users.has(id)) users.set(id, { balance, suspended, createdAt, paid, exists: true });
    return users.get(id);
  };
  return {
    users, ledger, calls, user,
    down: false,
    async state(id) {
      calls.state++;
      if (this.down) { const { refuse } = await import("../src/errors.js"); throw refuse.accountsDown(); }
      const u = user(id);
      return { ...u };
    },
    async charge({ userId, amount, model, usage: u, requestId }) {
      calls.charge++;
      if (this.failCharge) throw new Error("Supabase charge_credits answered 500");
      const u2 = user(userId);
      const old = ledger.find((l) => l.requestId === requestId);
      if (old) return { balance: u2.balance, charged: old.amount, duplicate: true };
      ledger.push({ userId, amount, model, usage: u, requestId });
      u2.balance = Math.round((u2.balance - amount) * 100) / 100;
      return { balance: u2.balance, charged: amount, duplicate: false };
    },
  };
}

// abliteration: answers for Abliteration's responder (or null for a server without its key).
export function setup({ limits = {}, answers, abliteration = null, accounts = {}, store, now = clock() } = {}) {
  const L = loadLimits(limits);
  const s = store || createMemoryStore({ now });
  const acc = accounts.state ? accounts : fakeAccounts(accounts);
  const respond = typeof answers === "function" && answers.bodies ? answers : fakeOpenAI(answers);
  const logs = [];
  const log = Object.assign((f) => logs.push(f), { metric: (m) => logs.push({ metric: m }) });
  const ablit = abliteration ? fakeOpenAI(abliteration) : null;
  const handle = createHandler({ limits: L, store: s, verify: createVerifier({ secret: SECRET, now }), accounts: acc, respond, responders: ablit ? { abliteration: ablit } : {}, now, log });
  return { handle, store: s, accounts: acc, respond, abliteration: ablit, now, limits: L, logs };
}

let ids = 0;
export const runId = () => `run-${Date.now().toString(36)}-${(ids++).toString(36)}`;

export function stepBody(over = {}) {
  return {
    runId: over.runId || "run-aaaaaaaa", step: 0, model: "gpt-6-luna",
    context: { target: { name: "Notes", kind: "electron", platform: "darwin", arch: "arm64" }, dossier: { summary: "A notes app." }, mods: [] },
    input: [{ role: "user", content: [{ type: "input_text", text: "Add a word count" }] }],
    ...over,
  };
}

export function event({ path = "/v1/step", method = "POST", body, token = hsToken(), ip = "203.0.113.7", gzip = false, raw } = {}) {
  let payload = raw ?? (body === undefined ? "" : JSON.stringify(body));
  let buf = Buffer.from(payload);
  if (gzip) buf = zlib.gzipSync(buf);
  return {
    version: "2.0", rawPath: path,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": gzip ? "application/octet-stream" : "application/json" },
    requestContext: { http: { method, sourceIp: ip } },
    body: buf.length ? buf.toString("base64") : "", isBase64Encoded: true,
  };
}

export const parse = (res) => JSON.parse(res.body);
