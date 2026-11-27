// The Lambda entry: secrets from Parameter Store once per instance, the
// DynamoDB store, Supabase and OpenAI over fetch. Everything AWS is faked.
import test from "node:test";
import assert from "node:assert/strict";
import { createLambdaHandler, readSecrets } from "../src/lambda.js";
import { fakeDynamo } from "./fake-dynamo.js";
import { event, stepBody, hsToken, parse, finalAnswer, SECRET } from "./helpers.js";

const env = {
  SUPABASE_URL: "https://p.supabase.co", MORSE_JWT_MODE: "secret", MORSE_SSM_PREFIX: "/morse/",
  MORSE_TABLE: "morse", MORSE_LIMITS: '{"global":{"dailyUsd":100}}',
};

function fakes({ missing = [] } = {}) {
  const ssmCalls = [];
  const values = { "/morse/openai-api-key": "sk-server", "/morse/supabase-service-key": "sb_secret_x", "/morse/supabase-jwt-secret": SECRET };
  const ssm = async (input) => {
    ssmCalls.push(input);
    return { Parameters: input.Names.filter((n) => !missing.includes(n)).map((Name) => ({ Name, Value: values[Name] })) };
  };
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const ok = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
    if (url.endsWith("/rpc/cloud_account_state")) return ok({ exists: true, balance: 50, suspended: false, created_at: "2026-01-01T00:00:00Z", paid: true });
    if (url.endsWith("/rpc/charge_credits")) return ok({ balance: 49.9, charged: 0.04, duplicate: false });
    if (url === "https://api.openai.com/v1/responses") return ok(finalAnswer("Hi."));
    throw new Error(`unexpected ${url}`);
  };
  return { ssm, ssmCalls, fetch, seen, dynamo: fakeDynamo(), values, missing };
}

test("one Parameter Store read per instance, then steps run against Supabase and OpenAI with the server's keys", async () => {
  const f = fakes();
  const handler = createLambdaHandler(env, { ssm: f.ssm, dynamo: f.dynamo.send, fetch: f.fetch, log: Object.assign(() => {}, { metric() {} }) });
  const a = await handler(event({ body: stepBody({ runId: "run-lambda-1" }) }));
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(parse(a).balance, 49.9);
  const b = await handler(event({ body: stepBody({ runId: "run-lambda-2" }) }));
  assert.equal(b.statusCode, 200);
  assert.equal(f.ssmCalls.length, 1);
  assert.deepEqual(f.ssmCalls[0], { Names: ["/morse/openai-api-key", "/morse/supabase-service-key", "/morse/supabase-jwt-secret"], WithDecryption: true });
  const openai = f.seen.find((s) => s.url.includes("openai"));
  assert.equal(openai.headers.authorization, "Bearer sk-server");
  const charge = f.seen.find((s) => s.url.endsWith("charge_credits"));
  assert.equal(charge.headers.apikey, "sb_secret_x");
  assert.equal(charge.headers.authorization, undefined);           // a new-style secret key isn't a JWT
  assert.equal(charge.body.p_request_id.startsWith("step:"), true);
  assert.ok(f.dynamo.ops.some((o) => o.op === "PutItem" && o.input.TableName === "morse"));
  // The issuer is checked: a token from another project is refused.
  const other = await handler(event({ body: stepBody({ runId: "run-lambda-3" }), token: hsToken({ iss: "https://other.supabase.co/auth/v1" }) }));
  assert.equal(other.statusCode, 401);
});

test("a missing parameter: the server says it isn't ready, and tries again on the next request", async () => {
  const f = fakes({ missing: ["/morse/openai-api-key"] });
  const handler = createLambdaHandler(env, { ssm: f.ssm, dynamo: f.dynamo.send, fetch: f.fetch, log: Object.assign(() => {}, { metric() {} }) });
  const res = await handler(event({ body: stepBody() }));
  assert.equal(res.statusCode, 503);
  assert.match(parse(res).error.message, /isn't ready/);
  f.missing.length = 0;
  const again = await handler(event({ body: stepBody() }));
  assert.equal(again.statusCode, 200);
  assert.equal(f.ssmCalls.length, 2);
  await assert.rejects(readSecrets({ prefix: "/m/", names: ["a"], send: async () => ({ Parameters: [] }) }), /Missing parameters: \/m\/a/);
});
