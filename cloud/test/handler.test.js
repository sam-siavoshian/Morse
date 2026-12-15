// The handler: one step from the app to OpenAI and back, with Morse's
// instructions added on the server, the step charged once, and the answer
// kept for a retry.
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { setup, event, stepBody, parse, toolAnswer, finalAnswer, usage, fakeOpenAI, hsToken, USER, OTHER } from "./helpers.js";
import { instructionsText, briefingContext, stepTools } from "../../src/agent/instructions.js";
import { creditsFor } from "../../src/agent/models.js";

test("a step: the server adds Morse's instructions and tools, calls the model, charges, returns the output", async () => {
  const { handle, respond, accounts, logs } = setup({ answers: [toolAnswer("report", { line: "Looking" }, "c1", usage(20_000, 300, 15_000, 1000))] });
  const body = stepBody();
  const res = await handle(event({ body }));
  assert.equal(res.statusCode, 200);
  const out = parse(res);
  assert.equal(out.output.find((o) => o.type === "function_call").name, "report");
  assert.deepEqual(out.usage, { inputTokens: 20_000, cachedTokens: 15_000, cacheWriteTokens: 1000, outputTokens: 300 });
  const want = creditsFor("gpt-6-luna", out.usage);
  assert.equal(out.charged, want);
  assert.equal(out.balance, Math.round((100 - want) * 100) / 100);
  assert.equal(accounts.ledger.length, 1);
  assert.equal(accounts.ledger[0].requestId, `step:${USER}:run-aaaaaaaa:0`);

  // What reached OpenAI: Morse's own instructions first, built here from the app's facts.
  const sent = respond.bodies[0];
  assert.equal(sent.instructions, undefined);
  assert.equal(sent.input[0].role, "developer");
  assert.equal(sent.input[0].content[0].text, instructionsText(briefingContext(body.context)));
  assert.match(sent.input[0].content[0].text, /## Boundaries — these are firm/);
  assert.match(sent.input[0].content[0].text, /No DRM, licensing, entitlement/);
  assert.deepEqual(sent.input.slice(1), body.input);
  assert.deepEqual(sent.tools, stepTools("main"), "Morse's tools, retrieve_context and subagent");
  assert.equal(sent.store, false);
  assert.equal(sent.model, "gpt-6-luna");
  assert.equal(sent.max_output_tokens, 32_000);
  assert.match(sent.safety_identifier, /^[0-9a-f]{32}$/);
  assert.ok(!sent.safety_identifier.includes(USER.slice(0, 8)));

  // Logs carry ids and counts, never the conversation.
  const line = JSON.stringify(logs);
  assert.doesNotMatch(line, /Add a word count|A notes app|Looking/);
  assert.ok(logs.some((l) => l.event === "step" && l.userId === USER && l.inputTokens === 20_000));
});

test("the instructions are the same on every step of a run, so OpenAI's cache keeps them", async () => {
  const { handle, respond } = setup({ answers: [toolAnswer(), finalAnswer()] });
  await handle(event({ body: stepBody({ step: 0 }) }));
  await handle(event({ body: stepBody({ step: 1, input: [...stepBody().input, ...toolAnswer().output, { type: "function_call_output", call_id: "c1", output: "{}" }] }) }));
  assert.equal(JSON.stringify(respond.bodies[1].input[0]), JSON.stringify(respond.bodies[0].input[0]));
  assert.equal(JSON.stringify(respond.bodies[1].tools), JSON.stringify(respond.bodies[0].tools));
});

test("a retried step gets the same answer and isn't charged twice", async () => {
  const { handle, respond, accounts } = setup({ answers: [toolAnswer()] });
  const first = await handle(event({ body: stepBody() }));
  const again = await handle(event({ body: stepBody() }));
  assert.equal(again.statusCode, 200);
  assert.equal(again.body, first.body);
  assert.equal(respond.bodies.length, 1);       // the model isn't called again either
  assert.equal(accounts.ledger.length, 1);
  assert.equal(accounts.calls.charge, 1);
  // Another user with the same run id is a different step.
  const other = await handle(event({ body: stepBody(), token: hsToken({ sub: OTHER }) }));
  assert.equal(other.statusCode, 200);
  assert.equal(accounts.ledger.length, 2);
});

test("the ledger takes one charge per step id even if the stored answer is lost", async () => {
  const { handle, accounts, store } = setup({ answers: [toolAnswer(), toolAnswer()] });
  await handle(event({ body: stepBody() }));
  await store.del(`step#${USER}#run-aaaaaaaa#0`);   // as if the store lost it
  const res = await handle(event({ body: stepBody() }));
  assert.equal(res.statusCode, 200);
  assert.equal(accounts.ledger.length, 1);
  assert.equal(accounts.calls.charge, 2);
  assert.equal(parse(res).charged, accounts.ledger[0].amount);
});

test("a step that's still running can't be started twice", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const respond = fakeOpenAI(async () => { await gate; return finalAnswer(); });
  const { handle } = setup({ answers: respond });
  const a = handle(event({ body: stepBody() }));
  await new Promise((r) => setTimeout(r, 20));
  const b = await handle(event({ body: stepBody() }));
  assert.equal(b.statusCode, 409);
  assert.match(parse(b).error.message, /already running/);
  release();
  assert.equal((await a).statusCode, 200);
});

test("a model failure isn't charged, and the step can be tried again", async () => {
  const err = Object.assign(new Error("x"), { status: 502 });
  let n = 0;
  const respond = fakeOpenAI(() => (n++ === 0 ? (() => { throw err; })() : finalAnswer()));
  const { handle, accounts } = setup({ answers: respond });
  const bad = await handle(event({ body: stepBody() }));
  assert.equal(bad.statusCode, 502);
  assert.equal(parse(bad).error.message, "Morse's models didn't answer. Try again.");
  assert.equal(accounts.ledger.length, 0);
  const ok = await handle(event({ body: stepBody() }));
  assert.equal(ok.statusCode, 200);
  assert.equal(accounts.ledger.length, 1);
});

test("a gzip body is read; the answer of a final step frees the run's slot", async () => {
  const { handle, store } = setup({ answers: [finalAnswer("All done.")] });
  const res = await handle(event({ body: stepBody(), gzip: true }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).output[0].content[0].text, "All done.");
  assert.equal(await store.get(`slot#${USER}#0`), null);
  const kept = await store.get(`step#${USER}#run-aaaaaaaa#0`);
  assert.equal(JSON.parse(zlib.gunzipSync(kept.body)).output[0].content[0].text, "All done.");
});

test("an answer too big to keep: a retry is refused instead of run free", async () => {
  const big = finalAnswer("x".repeat(50_000));
  const { handle, accounts } = setup({ answers: [big], limits: { steps: { maxStoredBytes: 100 } } });
  assert.equal((await handle(event({ body: stepBody() }))).statusCode, 200);
  const again = await handle(event({ body: stepBody() }));
  assert.equal(again.statusCode, 409);
  assert.match(parse(again).error.message, /wasn't kept/);
  assert.equal(accounts.ledger.length, 1);
});

test("a charge that fails is logged loudly, and the answer still comes back", async () => {
  const { handle, accounts, logs } = setup({ answers: [finalAnswer()] });
  accounts.failCharge = true;
  const res = await handle(event({ body: stepBody() }));
  assert.equal(res.statusCode, 200);
  assert.ok(logs.some((l) => l.event === "charge_failed"));
  assert.ok(logs.some((l) => l.metric?.ChargeFailures === 1));
});

test("routes: health, end of a run, unknown paths and methods", async () => {
  const { handle, store } = setup({ answers: [toolAnswer()] });
  assert.equal((await handle(event({ path: "/v1/health", method: "GET", token: null }))).statusCode, 200);
  assert.equal((await handle(event({ path: "/nope", method: "GET" }))).statusCode, 404);
  assert.equal((await handle(event({ path: "/v1/step", method: "GET" }))).statusCode, 405);
  await handle(event({ body: stepBody() }));
  assert.equal((await store.get(`slot#${USER}#0`)).runId, "run-aaaaaaaa");
  const end = await handle(event({ path: "/v1/run/end", body: { runId: "run-aaaaaaaa" } }));
  assert.equal(end.statusCode, 200);
  assert.equal(await store.get(`slot#${USER}#0`), null);
  assert.equal((await handle(event({ path: "/v1/run/end", body: { runId: "run-aaaaaaaa" }, token: null }))).statusCode, 401);
});

test("an unexpected error is a plain 500 and is counted", async () => {
  const { handle, logs } = setup({ accounts: { state: async () => { throw new TypeError("boom"); } } });
  const res = await handle(event({ body: stepBody() }));
  assert.equal(res.statusCode, 500);
  assert.equal(parse(res).error.message, "Something went wrong on Morse's server. Try again.");
  assert.ok(logs.some((l) => l.metric?.ServerErrors === 1));
});

test("an Abliteration model: its own responder, its documented fields, its price; pictures left out for the text-only one", async () => {
  const { handle, respond, abliteration, accounts } = setup({ abliteration: [finalAnswer("Done.", usage(10_000, 1000, 4000, 0))] });
  const body = stepBody({ model: "abliterated-model-large-v2" });
  body.input = [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }, { type: "input_text", text: "Add a word count" }] }];
  const res = await handle(event({ body }));
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(respond.bodies.length, 0);                       // OpenAI isn't called
  const sent = abliteration.bodies[0];
  assert.deepEqual(Object.keys(sent).sort(), ["input", "instructions", "max_output_tokens", "model", "tools"]);
  assert.equal(sent.model, "abliterated-model-large-v2");
  assert.match(sent.instructions, /## Boundaries — these are firm/);   // Morse's instructions, built here
  assert.ok(!sent.input.some((i) => i.role === "developer"));
  assert.ok(!JSON.stringify(sent.input).includes("input_image"));
  const out = parse(res);
  assert.equal(out.charged, creditsFor("abliterated-model-large-v2", out.usage));
  assert.equal(out.charged, 6.05);                               // (6000 x $3 + 4000 x $0.30 + 1000 x $5) / 1e6 / 0.4
  assert.equal(accounts.ledger[0].model, "abliterated-model-large-v2");
});

test("an Abliteration model on a server without Abliteration's key is refused before it is charged", async () => {
  const { handle, respond, accounts } = setup();
  const res = await handle(event({ body: stepBody({ model: "abliterated-model-large-flash" }) }));
  assert.equal(res.statusCode, 400);
  assert.match(parse(res).error.message, /Abliterated Large Flash isn't available/);
  assert.equal(respond.bodies.length, 0);
  assert.equal(accounts.ledger.length, 0);
});

// The step's reads go out together, but each check still decides in its old
// order, and a write that the next one depends on is undone when it's refused.
test("a retried step still gets its answer while the account service is down", async () => {
  const { handle, accounts } = setup({ answers: [toolAnswer()] });
  const first = await handle(event({ body: stepBody() }));
  accounts.down = true;
  const again = await handle(event({ body: stepBody() }));
  assert.equal(again.statusCode, 200);
  assert.equal(again.body, first.body);
});

test("a step refused for want of a run slot doesn't keep its claim", async () => {
  const { handle } = setup({ answers: () => toolAnswer() });
  assert.equal((await handle(event({ body: stepBody({ runId: "run-one-xxx" }) }))).statusCode, 200);
  assert.equal((await handle(event({ body: stepBody({ runId: "run-two-xxx" }) }))).statusCode, 200);
  const refused = await handle(event({ body: stepBody({ runId: "run-three-x" }) }));
  assert.equal(parse(refused).error.code, "concurrent");
  // Once a slot is free, the same step runs: it was not left marked as running.
  await handle(event({ path: "/v1/run/end", body: { runId: "run-two-xxx" } }));
  assert.equal((await handle(event({ body: stepBody({ runId: "run-three-x" }) }))).statusCode, 200);
});

test("the charge is finished before the answer goes out, even when recording the spend fails", async () => {
  const s = setup({ answers: [toolAnswer()] });
  let charged = false;
  const charge = s.accounts.charge.bind(s.accounts);
  s.accounts.charge = async (a) => { await new Promise((r) => setTimeout(r, 30)); const out = await charge(a); charged = true; return out; };
  const add = s.store.add.bind(s.store);
  s.store.add = async (key, ...rest) => { if (key.startsWith("all#")) throw new Error("store down"); return add(key, ...rest); };
  const res = await s.handle(event({ body: stepBody() }));
  assert.equal(res.statusCode, 500);
  assert.equal(charged, true, "the charge was not cut off");
});

test("a step refused by the rate limit costs no account lookup", async () => {
  const { handle, accounts } = setup({ limits: { user: { stepsPerMinute: 1 } }, answers: () => toolAnswer() });
  assert.equal((await handle(event({ body: stepBody({ step: 0 }) }))).statusCode, 200);
  const before = accounts.calls.state;
  const res = await handle(event({ body: stepBody({ step: 1 }) }));
  assert.equal(parse(res).error.code, "step_rate");
  assert.equal(accounts.calls.state, before);
});
