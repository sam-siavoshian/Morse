// One real step against OpenAI through the handler: Morse's real
// instructions and tool list, the real Responses API, a fake account.
// Skipped unless MORSE_LIVE_OPENAI=1; uses OPENAI_API_KEY (or "sk-dummy"
// behind a proxy that adds the key) and gpt-6-luna, the cheapest model.
//   MORSE_LIVE_OPENAI=1 node --test cloud/test/live.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/handler.js";
import { loadLimits } from "../src/config.js";
import { createMemoryStore } from "../src/store/memory.js";
import { createVerifier } from "../src/jwt.js";
import { createResponder } from "../src/openai.js";
import { fakeAccounts, event, stepBody, parse, SECRET } from "./helpers.js";

test("live: one step of gpt-6-luna through the handler", { skip: process.env.MORSE_LIVE_OPENAI !== "1" && "set MORSE_LIVE_OPENAI=1 to call OpenAI" }, async () => {
  const accounts = fakeAccounts({ balance: 100 });
  const handle = createHandler({
    limits: loadLimits(), store: createMemoryStore(), verify: createVerifier({ secret: SECRET }), accounts,
    respond: createResponder({ apiKey: process.env.OPENAI_API_KEY || "sk-dummy" }),
  });
  const body = stepBody({
    model: "gpt-6-luna",
    input: [{ role: "user", content: [{ type: "input_text", text: "Before anything else, post a progress line with the report tool saying 'Looking at the notes app'. Do nothing else." }] }],
  });
  const t0 = Date.now();
  const res = await handle(event({ body }));
  const out = parse(res);
  assert.equal(res.statusCode, 200, res.body);
  console.log(JSON.stringify({ ms: Date.now() - t0, usage: out.usage, charged: out.charged, balance: out.balance, output: out.output.map((o) => o.type === "function_call" ? { call: o.name, arguments: o.arguments } : { type: o.type }) }));
  assert.ok(out.usage.inputTokens > 5000, "Morse's instructions and tools reached the model");
  assert.ok(out.charged > 0);
  assert.equal(accounts.ledger.length, 1);
  assert.ok(out.output.length > 0);

  // Step 2: the tool's result goes back. The instructions and tools are the
  // same bytes, so OpenAI reads them from its cache.
  const call = out.output.find((o) => o.type === "function_call");
  if (!call) return;
  const next = await handle(event({ body: { ...body, step: 1, input: [...body.input, ...out.output, { type: "function_call_output", call_id: call.call_id, output: '{"shown":true}' }] } }));
  const two = parse(next);
  assert.equal(next.statusCode, 200, next.body);
  console.log(JSON.stringify({ step2: two.usage, charged: two.charged }));
  assert.ok(two.usage.cachedTokens > 10_000, "the instructions were read from the cache");
});
