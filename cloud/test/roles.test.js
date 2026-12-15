// Helpers and summaries on Morse's server: a helper's instructions and tools
// come from its role, never from the app; a summary is charged but counted and
// capped apart from steps; neither ends the run.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, event, stepBody, parse, toolAnswer, finalAnswer, USER } from "./helpers.js";
import { roleInstructionsText, stepTools, ROLES } from "../../src/agent/instructions.js";

const helperInput = [{ role: "user", content: [{ type: "input_text", text: "Find where the lyrics view gets its data." }] }];

test("a helper's step: the server picks the role's fixed instructions and tools, under the parent's run", async () => {
  const { handle, respond, accounts, store } = setup({ answers: [toolAnswer("report"), finalAnswer("Found it.")] });
  // The main agent's first step opens the run and holds its slot.
  assert.equal((await handle(event({ body: stepBody({ step: 0 }) }))).statusCode, 200);
  const res = await handle(event({ body: stepBody({ step: 1, role: "explore", input: helperInput }) }));
  assert.equal(res.statusCode, 200);
  const sent = respond.bodies[1];
  assert.equal(sent.input[0].role, "developer");
  assert.equal(sent.input[0].content[0].text, roleInstructionsText("explore"));
  assert.doesNotMatch(sent.input[0].content[0].text, /Notes|A notes app/, "a helper's instructions carry nothing from the app");
  assert.deepEqual(sent.tools, stepTools("explore"));
  for (const forbidden of ["mod_preview", "mod_save", "backend_deploy_feature", "ui_act", "native_hook", "native_call", "ask_user", "subagent"]) {
    assert.ok(!sent.tools.some((t) => t.name === forbidden), `explore never gets ${forbidden}`);
  }
  assert.equal(accounts.ledger.at(-1).requestId, `step:${USER}:run-aaaaaaaa:1`, "charged under the run, with its own step number");
  // The helper answered without a tool call: the run's slot is still the main agent's.
  assert.equal((await store.get(`slot#${USER}#0`)).runId, "run-aaaaaaaa");
  assert.deepEqual(stepTools("backend").map((t) => t.name), [...ROLES.backend.tools, "retrieve_context"]);
});

test("a summary is charged, but counted apart from steps and capped on its own; it doesn't end the run", async () => {
  const { handle, accounts, store } = setup({
    limits: { user: { maxStepsPerRequest: 1, maxSummariesPerRequest: 2, summariesPerMinute: 100 } },
    answers: () => finalAnswer("Summary of the earlier work."),
  });
  assert.equal((await handle(event({ body: stepBody({ step: 0 }) }))).statusCode, 200);
  // Two summaries go through even though the one step is used...
  for (const step of [1, 2]) {
    const r = await handle(event({ body: stepBody({ step, kind: "summary" }) }));
    assert.equal(r.statusCode, 200, `summary ${step}`);
    assert.ok(parse(r).charged > 0, "a summary is charged");
  }
  assert.equal(accounts.ledger.length, 3);
  // ...the third is over the summaries' own cap, and a step is over the steps' cap.
  assert.equal(parse(await handle(event({ body: stepBody({ step: 3, kind: "summary" }) }))).error.code, "max_summaries");
  assert.equal(parse(await handle(event({ body: stepBody({ step: 4 }) }))).error.code, "max_steps");
});

test("a summary or a helper's step can't open a new request, and unknown kinds and roles are refused", async () => {
  const { handle } = setup({ answers: () => finalAnswer() });
  for (const [over, why] of [[{ kind: "chat" }, /kind/], [{ role: "admin" }, /role/], [{ role: "__proto__" }, /role/]]) {
    const r = await handle(event({ body: stepBody(over) }));
    assert.equal(r.statusCode, 400);
    assert.match(parse(r).error.message, why);
  }
});

// From the security review: the step's labels (role, kind, step number) never
// decide whether a request is new; the server's run record does.
test("labels can't get around the request limits: helpers need a started request, a new run id always counts", async () => {
  const { handle, respond } = setup({ limits: { user: { requestsPerMinute: 1 } }, answers: () => finalAnswer("ok") });
  // A helper step for a request that never started: refused before the model is called.
  for (const over of [{ runId: "run-helper01", step: 0, role: "explore" }, { runId: "run-helper02", step: 3, role: "backend" }]) {
    const r = await handle(event({ body: stepBody(over) }));
    assert.equal(r.statusCode, 409, JSON.stringify(over));
    assert.equal(parse(r).error.code, "no_run");
  }
  assert.equal(respond.bodies.length, 0, "no model call for a request that hasn't started");

  // The one new request this minute.
  assert.equal((await handle(event({ body: stepBody({ runId: "run-first001", step: 0 }) }))).statusCode, 200);
  // A new run id labelled as a later step, or as a summary, is still a new request: over the limit.
  assert.equal(parse(await handle(event({ body: stepBody({ runId: "run-second01", step: 7 }) }))).error.code, "request_rate");
  assert.equal(parse(await handle(event({ body: stepBody({ runId: "run-second02", step: 0, kind: "summary" }) }))).error.code, "request_rate");
  // Steps, helpers and summaries of the request that did start go on as before.
  assert.equal((await handle(event({ body: stepBody({ runId: "run-first001", step: 1 }) }))).statusCode, 200);
  assert.equal((await handle(event({ body: stepBody({ runId: "run-first001", step: 2, role: "explore", input: helperInput }) }))).statusCode, 200);
  assert.equal((await handle(event({ body: stepBody({ runId: "run-first001", step: 3, kind: "summary" }) }))).statusCode, 200);
});

test("a summary can only summarize: a fixed instruction, no tools, nothing from the main briefing", async () => {
  const { handle, respond } = setup({ answers: () => finalAnswer("Summary.") });
  assert.equal((await handle(event({ body: stepBody({ step: 0 }) }))).statusCode, 200);
  assert.ok(respond.bodies[0].tools?.length > 0, "an ordinary step has tools");
  assert.equal((await handle(event({ body: stepBody({ step: 1, kind: "summary" }) }))).statusCode, 200);
  const sent = respond.bodies[1];
  assert.equal(sent.tools, undefined, "no tools: it can't act");
  assert.equal(sent.parallel_tool_calls, undefined);
  assert.match(sent.input[0].content[0].text, /^Summarize the conversation so far/);
  assert.doesNotMatch(sent.input[0].content[0].text, /Notes|A notes app|## Boundaries/, "not the main briefing");
  // A follow-up whose history is long can summarize first: it opens its request (and counts as one).
  assert.equal((await handle(event({ body: stepBody({ runId: "run-followup", step: 0, kind: "summary" }) }))).statusCode, 200);
  assert.equal(respond.bodies[2].tools, undefined);
});
