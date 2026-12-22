// src/telemetry: the PostHog client behind one small interface. With no key
// it does nothing at all; with the switch off it sends nothing; it batches,
// never throws, never blocks, and drops what it can't send when offline.
// Errors go out with their messages and stacks scrubbed.
import { home, tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { createTelemetry, telemetryConfig, installId, scrubText, parseStack, exceptionList, errorCategory } from "../../src/telemetry/index.js";
import { ROOT } from "../../src/telemetry/scrub.js";
import { fakeWire, telemetryOn, KEY } from "./wire.js";

test("no key: a no-op that touches neither the network nor the disk", async () => {
  const wire = fakeWire();
  const idFile = path.join(tempDir("morse-tel-"), "install-id");
  const t = createTelemetry({ source: "service", config: { key: null, host: null }, transport: wire.transport, idFile });
  assert.equal(t.active, false);
  t.capture("app_opened");
  t.exception(new Error("boom"));
  t.identify("acct_1");
  await t.flush();
  await t.shutdown();
  assert.equal(wire.attempts, 0);
  assert.equal(existsSync(idFile), false, "no install id is made");
});

test("the key comes from POSTHOG_KEY / POSTHOG_HOST, else config/telemetry.json; MORSE_TELEMETRY=off and DO_NOT_TRACK win", () => {
  const none = path.join(tempDir(), "missing.json");
  assert.deepEqual(telemetryConfig({ env: {}, file: none }), { key: null, host: "https://us.i.posthog.com" });
  assert.deepEqual(telemetryConfig({ env: { POSTHOG_KEY: "phc_a", POSTHOG_HOST: "https://eu.i.posthog.com/" }, file: none }), { key: "phc_a", host: "https://eu.i.posthog.com" });
  const file = path.join(tempDir(), "telemetry.json");
  writeFileSync(file, JSON.stringify({ posthogKey: "phc_file", posthogHost: "https://ph.example.com" }));
  assert.deepEqual(telemetryConfig({ env: {}, file }), { key: "phc_file", host: "https://ph.example.com" });
  assert.equal(telemetryConfig({ env: { POSTHOG_KEY: "phc_a" }, file }).key, "phc_a", "the environment wins over the file");
  assert.equal(telemetryConfig({ env: { POSTHOG_KEY: "phc_a", MORSE_TELEMETRY: "off" }, file }).key, null);
  assert.equal(telemetryConfig({ env: { POSTHOG_KEY: "phc_a", DO_NOT_TRACK: "1" }, file }).key, null);
  // The source tree sends nothing by itself. A release does: these tests also
  // run on a copy of one (app/scripts/release.mjs, verifyStage), which has the
  // file stage.mjs writes and not config/posthog.json, where the key is kept.
  const built = !existsSync(path.join(ROOT, "config", "posthog.json"));
  assert.equal(existsSync(path.join(ROOT, "config", "telemetry.json")), built, "config/telemetry.json is written by a release build, not committed");
  if (built) assert.match(telemetryConfig({ env: {} }).key, /^phc_/, "a release carries the key");
});

test("the install id: a random UUID made once in ~/.morse, 0600; app_installed goes out the first time only", async () => {
  const dir = tempDir("morse-tel-");
  const idFile = path.join(dir, "install-id");
  const a = installId(idFile), b = installId(idFile);
  assert.equal(a.created, true); assert.equal(b.created, false);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const { paths } = await import("../../src/shared/paths.js");
  assert.equal(paths.installId, path.join(home, "install-id"));

  const wire = fakeWire();
  const fresh = path.join(tempDir("morse-tel-"), "install-id");
  const t1 = createTelemetry({ source: "service", config: KEY, transport: wire.transport, idFile: fresh });
  t1.capture("app_opened");
  await t1.shutdown();
  const t2 = createTelemetry({ source: "shell", config: KEY, transport: wire.transport, idFile: fresh });
  t2.capture("app_opened");
  await t2.shutdown();
  assert.deepEqual(wire.events().map((e) => e.event), ["app_installed", "app_opened", "app_opened"]);
  assert.equal(new Set(wire.events().map((e) => e.distinct_id)).size, 1, "the service and the shell are the same install");
});

test("the switch off sends nothing: not new events, not ones already queued, not exceptions", async () => {
  const wire = fakeWire();
  const off = telemetryOn(wire, { enabled: false });
  off.capture("app_opened");
  off.exception(new Error("boom"));
  off.identify("acct_1");
  await off.flush();
  assert.equal(wire.attempts, 0);
  assert.equal(off.distinctId, null);

  // Turned off with events waiting in the queue: they go nowhere.
  const t = telemetryOn(wire, { flushAt: 100 });
  t.capture("app_opened");
  t.capture("overlay_opened", { ok: true });
  t.setEnabled(false);
  t.capture("request_sent", { runner: "openai" });
  await t.flush();
  await t.shutdown();
  assert.equal(wire.requests.length, 0, "nothing reached the network");

  // And back on: new events go again.
  const u = telemetryOn(wire, { enabled: false });
  u.setEnabled(true);
  u.capture("app_opened");
  await u.shutdown();
  assert.ok(wire.named("app_opened").length === 1);
});

test("batching: events wait for the batch size or the interval, then go in one request", async () => {
  const wire = fakeWire();
  const t = telemetryOn(wire, { flushAt: 3, flushInterval: 60_000 });
  t.capture("app_opened");                // app_installed + app_opened queued
  assert.equal(wire.attempts, 0, "capture only queues; it never waits on the network");
  t.capture("overlay_opened", { ok: true }); // 3: a batch
  await new Promise((r) => setTimeout(r, 50));
  t.capture("request_sent", { runner: "api" });
  await t.flush();
  await t.shutdown();
  assert.equal(wire.requests.length, 2);
  assert.ok(wire.requests.every((r) => r.url === `${KEY.host}/batch/`));
  assert.deepEqual(wire.requests.map((r) => r.body.batch.map((e) => e.event)), [["app_installed", "app_opened", "overlay_opened"], ["request_sent"]]);
  assert.equal(wire.requests[0].body.api_key, KEY.key);
});

test("offline: sends fail quietly, nothing is retried or thrown, and Morse goes on", async () => {
  const wire = fakeWire({ offline: true });
  const logged = [];
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a);
  try {
    const t = telemetryOn(wire, { flushAt: 2, log: (...a) => logged.push(a) });
    t.capture("app_opened");
    t.exception(new Error("boom"));
    await t.flush();
    assert.equal(wire.attempts, 1, "one try, no retries");
    assert.ok(t.stats.dropped >= 1);
    // Back online: the dropped events are not sent again, new ones are.
    wire.offline = false;
    t.capture("overlay_opened", { ok: true });
    await t.flush();
    await t.shutdown();
    assert.deepEqual(wire.events().map((e) => e.event), ["overlay_opened"]);
  } finally { console.error = origError; }
  assert.deepEqual(errors, [], "nothing printed");
});

test("a dead network can't hold up shutdown", async () => {
  // Telemetry's own timers don't keep a process alive; this test's process needs one.
  const alive = setInterval(() => {}, 1000);
  const t0 = Date.now();
  const t = createTelemetry({ source: "service", config: KEY, idFile: path.join(tempDir(), "id"), requestTimeout: 200,
    transport: (_url, { signal }) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
  t.capture("app_opened");
  await t.shutdown(1000);
  clearInterval(alive);
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
});

test("identify: the account id once there are accounts; the install id is aliased to it; null signs out", async () => {
  const wire = fakeWire();
  const t = telemetryOn(wire);
  t.capture("app_opened");
  const anon = t.distinctId;
  t.identify("acct_42");
  t.capture("overlay_opened", { ok: true });
  t.identify(null);
  t.capture("request_sent", {});
  t.identify("has spaces and / slashes");   // not an id: ignored
  await t.shutdown();
  const alias = wire.named("$create_alias")[0];
  assert.deepEqual([alias.distinct_id, alias.properties.alias], ["acct_42", anon]);
  assert.equal(wire.named("overlay_opened")[0].distinct_id, "acct_42");
  assert.equal(wire.named("overlay_opened")[0].properties.signed_in, true);
  assert.equal(wire.named("request_sent")[0].distinct_id, anon);
  assert.equal(wire.named("request_sent")[0].properties.install_id, anon);
});

// ---------------------------------------------------------------- scrubbing

const HOME = os.homedir();
const USER = os.userInfo().username;

test("scrubText: no paths, home folder, user name, URLs, emails or keys", () => {
  const cases = [
    [`ENOENT: no such file or directory, open '${HOME}/.morse/settings.json'`, /^ENOENT: no such file or directory, open '<path>'$/],
    ["EACCES: open '/Users/alice/Library/Application Support/Spotify/prefs'", /<path>/],
    ["C:\\Users\\Alice Smith\\AppData\\Roaming\\Morse\\x.json failed", /^<path> failed$/],
    ["fetch https://api.example.com/v1/x?token=abc123 failed for bob@example.com", /^fetch <url> failed for <email>$/],
    ["Bearer sk-live-abcdefghijklmnopqrstuvwxyz and phc_abcdefghijklmnopqrstuvwxyz0123456789", /^<secret> and <secret>$/],
    [`${USER} can't write here`, /^<user> can't write here$/],
    [`${ROOT}/src/service/sessions.js:120:7 threw`, /^src\/service\/sessions\.js:120:7 threw$/],
  ];
  for (const [input, want] of cases) {
    const out = scrubText(input);
    assert.match(out, want, `${input} -> ${out}`);
    assert.ok(!out.includes(HOME), out);
    assert.ok(!/alice|Alice/.test(out), out);
  }
  assert.ok(scrubText("x".repeat(2000)).length <= 300, "bounded");
});

test("stacks: Morse's own frames by their place in the tree, every other path hidden, crashing frame last", () => {
  const stack = [
    "TypeError: Cannot read properties of undefined (reading 'x')",
    `    at Session.forward (${ROOT}/src/service/sessions.js:512:9)`,
    `    at file://${ROOT}/src/agent/index.js:88:5`,
    `    at async helper (${HOME}/projects/secret-app/build/main.js:3:1)`,
    "    at /Users/alice/Applications/Thing.app/Contents/Resources/app.asar/main.js:1:2",
    `    at Object.<anonymous> (${ROOT}/node_modules/posthog-node/dist/index.js:1:1)`,
    "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
  ].join("\n");
  const frames = parseStack(stack);
  assert.equal(frames.length, 6);
  assert.deepEqual(frames.at(-1), { platform: "node:javascript", filename: "src/service/sessions.js", in_app: true, function: "Session.forward", lineno: 512, colno: 9 });
  assert.equal(frames.at(-2).filename, "src/agent/index.js");
  assert.equal(frames.at(-3).filename, "<path>");
  assert.equal(frames.at(-4).filename, "<path>");
  assert.deepEqual([frames.at(-5).filename, frames.at(-5).in_app], ["node_modules/posthog-node/dist/index.js", false]);
  assert.equal(frames[0].filename, "node:internal/process/task_queues");
  const all = JSON.stringify(frames);
  for (const bad of [HOME, "alice", "secret-app", "Thing.app", ROOT]) assert.ok(!all.includes(bad), `${bad} in ${all}`);
});

test("exceptionList: a real error, with its cause, scrubbed all the way down", () => {
  const cause = new Error(`couldn't read ${HOME}/.ssh/id_rsa`);
  const err = new Error(`write failed for /home/${USER}/notes/today.md`, { cause });
  const list = exceptionList(err, { handled: true });
  assert.equal(list.length, 2);
  assert.equal(list[0].type, "Error");
  assert.equal(list[0].mechanism.handled, true);
  assert.ok(list[0].stacktrace.frames.length > 0);
  assert.ok(list[0].stacktrace.frames.some((f) => f.filename === "tests/telemetry/telemetry.test.js" && f.in_app));
  const all = JSON.stringify(list);
  for (const bad of [HOME, ".ssh", "notes/today", ROOT]) assert.ok(!all.includes(bad), `${bad} in ${all}`);
  // Something thrown that isn't an Error says only that.
  assert.equal(exceptionList("the request text the person typed")[0].value, "A value that isn't an Error was thrown");
  assert.equal(exceptionList({ secret: "x" })[0].value, "A value that isn't an Error was thrown");
});

test("exception(): what goes out for a crash", async () => {
  const wire = fakeWire();
  const t = telemetryOn(wire);
  const err = new Error(`boom in ${HOME}/x`);
  t.exception(err, { crash_kind: "uncaught_exception", process_type: "service", fatal: true, message: "never sent", path: "/etc/passwd" });
  await t.shutdown();
  const [e] = wire.named("$exception");
  assert.equal(e.properties.$exception_level, "fatal");
  assert.equal(e.properties.crash_kind, "uncaught_exception");
  assert.equal(e.properties.error_category, "crash");
  assert.match(e.properties.$exception_fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(e.properties.$exception_list[0].value, "boom in <path>");
  assert.ok(!("message" in e.properties) && !("path" in e.properties));
  assert.ok(!wire.rawText().includes(HOME));
});

test("errorCategory: a few coarse words, never the message", () => {
  assert.equal(errorCategory(Object.assign(new Error("x"), { code: "out_of_credits" })), "out_of_credits");
  assert.equal(errorCategory({ message: "You're out of credits. Add credits in Morse's settings to keep going." }), "out_of_credits");
  assert.equal(errorCategory("Cancelled."), "cancelled");
  assert.equal(errorCategory("Sign in to your Morse account to use Morse's models."), "signed_out");
  assert.equal(errorCategory("Morse's models aren't set up on this computer yet (no OPENAI_API_KEY)."), "signed_out");
  assert.equal(errorCategory("The model service answered 500: oops"), "model_service");
  assert.equal(errorCategory("Morse stopped this request after 60 steps without finishing."), "step_limit");
  assert.equal(errorCategory("Morse stopped this request at its limit of 300 credits."), "step_limit");
  assert.equal(errorCategory("The agent stopped before it finished."), "stopped_early");
  assert.equal(errorCategory("Couldn't find that on the page."), "other");
});
