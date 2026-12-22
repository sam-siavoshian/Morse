// The privacy contract, checked on the wire. Morse runs inside other people's
// apps, so a usage report may carry only the fields listed below. This test
// drives the real service through a whole day of use (open, ask, keep, fail,
// undo, change it, remove, settings, a crash) with the real telemetry client
// on a fake network, and fails if ANY event that would leave the computer has
// a field outside this list, or carries the request, the app's name, its
// window title, a path, or the home folder.
//
// The list is written out here on purpose, not imported from
// src/telemetry/schema.js: sending a new field means changing this file too,
// in the same review.
import { home, tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { startTestService, collect } from "../service/helper.js";
import { fakeTarget } from "../service/fakes.js";
import { fakeWire, telemetryOn } from "./wire.js";

const COMMON = ["surface", "source", "morse_version", "app_version", "platform", "os", "os_version", "arch", "install_id", "signed_in", "plan", "$session_id",
  "$set", "$set_once", "$lib", "$lib_version", "$geoip_disable"];
const APP = ["app_kind", "app_hash"];
const COST = ["input_tokens", "cached_tokens", "output_tokens", "credits", "cost_usd", "revenue_usd", "margin_usd", "billed"];
const ALLOWED = {
  app_installed: ["already_installed"],
  app_opened: ["at_login"],
  app_updated: [],
  window_opened: ["page"],
  signed_in: ["method"],
  signed_out: [],
  checkout_opened: ["kind", "offer", "price_usd"],
  plan_page_opened: [],
  payment_received: ["kind", "offer", "amount_usd", "credits", "first_payment"],
  payment_refunded: ["kind", "offer", "amount_usd", "credits"],
  overlay_opened: [...APP, "ok", "resumed", "web_ok", "native_ok", "ui_ok", "saved_changes", "error_category"],
  request_sent: [...APP, "runner", "model", "turn", "attachments", "has_preview", "request_kind", "request_length"],
  run_finished: [...APP, "outcome", "runner", "model", ...COST, "duration_ms", "steps", "tool_calls", "turn", "error_category", "request_kind"],
  change_kept: [...APP, "runner", "model", "web_parts", "native_parts", "ui_parts", "backend_parts", "request_kind"],
  change_undone: [...APP, "runner", "model"],
  feature_removed: [...APP, "scope", "backend_features_removed"],
  model_picked: ["model"],
  credits_ran_out: [...APP, "runner", "model"],
  settings_changed: ["setting", "value"],
  key_saved: ["created", "known_service"],
  accessibility_asked: ["from", "ok"],
  $exception: ["$exception_list", "$exception_level", "$exception_fingerprint", "handled", "crash_kind", "process_type", "reason", "exit_code", "error_category"],
  $create_alias: ["distinct_id", "alias"],
};
const MESSAGE_KEYS = ["distinct_id", "event", "properties", "type", "library", "library_version", "timestamp", "uuid"];
// What PostHog keeps about the person: how Morse is set up, never who they are.
const PERSON_KEYS = ["platform", "app_version", "arch", "signed_in", "plan", "first_platform", "first_app_version"];
const EXCEPTION_KEYS = ["type", "value", "mechanism", "stacktrace"];
const FRAME_KEYS = ["platform", "filename", "in_app", "function", "lineno", "colno"];

// Fails on the first field outside the allowlist, naming it.
export function assertAllowed(events) {
  assert.ok(events.length > 0, "something was sent");
  for (const e of events) {
    const allowed = ALLOWED[e.event];
    assert.ok(allowed, `an event outside the allowlist: ${e.event}`);
    for (const k of Object.keys(e)) assert.ok(MESSAGE_KEYS.includes(k), `${e.event}: message field ${k}`);
    for (const [k, v] of Object.entries(e.properties)) {
      assert.ok(allowed.includes(k) || COMMON.includes(k), `${e.event}: property "${k}" is not on the allowlist`);
      if (k === "$set" || k === "$set_once") {
        for (const [pk, pv] of Object.entries(v)) {
          assert.ok(PERSON_KEYS.includes(pk), `${e.event}: person property "${pk}" is not on the allowlist`);
          assert.ok(["string", "boolean"].includes(typeof pv) && String(pv).length <= 64, `${k}.${pk}`);
        }
      } else if (k === "$exception_list") {
        for (const x of v) {
          for (const xk of Object.keys(x)) assert.ok(EXCEPTION_KEYS.includes(xk), `$exception_list field ${xk}`);
          for (const f of x.stacktrace?.frames || []) for (const fk of Object.keys(f)) assert.ok(FRAME_KEYS.includes(fk), `frame field ${fk}`);
        }
      } else {
        assert.ok(v === null || ["string", "number", "boolean"].includes(typeof v), `${e.event}.${k} is a ${typeof v}, not a plain value`);
        if (typeof v === "string") assert.ok(v.length <= 64, `${e.event}.${k} is a long string`);
      }
    }
  }
}

const REQUEST = "hide the sidebar where my bank balance 4417 shows";
const SECRET_APP = fakeTarget({
  name: "AcmeLedger", id: "com.acme.ledger-private", pid: 7311,
  exe: "/Users/alice/Applications/AcmeLedger.app/Contents/MacOS/AcmeLedger",
  window: { title: "Q3 payroll — AcmeLedger", bounds: { x: 0, y: 0, width: 800, height: 600 }, display: 0 },
});

test("every event that leaves the computer stays inside the allowlist and carries nothing of the person's", async (t) => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  const ctx = await startTestService({ telemetry, fakes: { targets: [SECRET_APP] } });
  t.after(ctx.stop);
  const call = (m, p) => ctx.client.call(m, p);

  // Open, ask, keep.
  const a = await call("session.open", {});
  const c = collect(ctx.client, a.sessionId);
  await call("session.request", { sessionId: a.sessionId, text: REQUEST });
  await c.waitFor("done");
  const kept = await call("session.keep", { sessionId: a.sessionId });
  // Ask for something that fails, then something to undo, then a change to a change.
  await call("session.request", { sessionId: a.sessionId, text: "fail on purpose: my password is hunter2" });
  await c.waitFor("error");
  let m = c.mark();
  await call("session.request", { sessionId: a.sessionId, text: "dim the header of my tax return" });
  await c.waitFor("done", { from: m });
  await call("session.undo", { sessionId: a.sessionId });
  m = c.mark();
  await call("session.request", { sessionId: a.sessionId, text: "dim the header" });
  await c.waitFor("done", { from: m });
  m = c.mark();
  await call("session.request", { sessionId: a.sessionId, text: "dim the header a bit more" });
  await c.waitFor("done", { from: m });
  await call("session.close", { sessionId: a.sessionId });       // a change left on screen: abandoned
  // Remove the kept change; settings; a crash report.
  await call("mods.remove", { id: kept.id });
  await call("settings.set", { model: "gpt-6.2-sol", hotkey: "Ctrl+Alt+KeyM", transcription: "off" });
  telemetry.exception(new Error(`couldn't read ${os.homedir()}/Documents/AcmeLedger/q3.csv`), { crash_kind: "unhandled_rejection", process_type: "service" });
  // A caller that tries to send more than the list allows.
  telemetry.capture("request_sent", { text: REQUEST, title: SECRET_APP.window.title, path: SECRET_APP.exe, runner: "openai" });
  telemetry.capture("made_up_event", { anything: 1 });
  await telemetry.shutdown();

  const events = wire.events();
  assertAllowed(events);

  // Everything the day should have produced went out.
  const names = new Set(events.map((e) => e.event));
  for (const n of ["app_installed", "overlay_opened", "request_sent", "run_finished", "change_kept", "change_undone", "feature_removed", "settings_changed", "$exception"]) assert.ok(names.has(n), `no ${n}`);
  assert.ok(!names.has("made_up_event"));
  const outcomes = wire.named("run_finished").map((e) => e.properties.outcome);
  assert.deepEqual(outcomes, ["kept", "failed", "undone", "revised", "abandoned"]);
  assert.equal(wire.named("run_finished")[1].properties.error_category, "model_service", "the model call failed");

  // What a request was for: a kind and a length, worked out here.
  for (const e of wire.named("request_sent").slice(0, 5)) assert.ok(e.properties.request_kind && e.properties.request_length, "each request has a kind");
  assert.ok(events.every((e) => e.event === "$create_alias" || e.properties.surface === "app"), "every event says it is the app's");

  // Settings say which setting; the value only for the model and the switch.
  const settings = Object.fromEntries(wire.named("settings_changed").map((e) => [e.properties.setting, e.properties.value]));
  assert.deepEqual(settings, { model: "gpt-6.2-sol", hotkey: undefined, transcription: undefined });

  // None of the person's words, the app's name, its window, its id, a path or the home folder.
  const raw = wire.rawText();
  for (const bad of [REQUEST, "bank balance", "hunter2", "tax return", "AcmeLedger", "Q3 payroll", "com.acme.ledger", "/Users/alice", "alice", os.homedir(), home, "Ctrl+Alt", "q3.csv", "Documents"]) {
    assert.ok(!raw.includes(bad), `"${bad}" reached the wire`);
  }
  // The app is a kind and a hash, the same hash for the same app every time.
  const hashes = new Set(events.filter((e) => e.properties.app_hash).map((e) => e.properties.app_hash));
  assert.equal(hashes.size, 1);
  assert.match([...hashes][0], /^[0-9a-f]{16}$/);
  assert.equal(wire.named("overlay_opened")[0].properties.app_kind, "electron");
});

test("the switch off in Settings: from that moment the service sends nothing", async (t) => {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire, { flushAt: 1000 });
  const ctx = await startTestService({ telemetry });
  t.after(ctx.stop);
  const a = await ctx.client.call("session.open", {});
  await ctx.client.call("settings.set", { telemetry: false });
  const c = collect(ctx.client, a.sessionId);
  await ctx.client.call("session.request", { sessionId: a.sessionId, text: "hide the sidebar" });
  await c.waitFor("done");
  await ctx.client.call("session.keep", { sessionId: a.sessionId });
  telemetry.exception(new Error("boom"));
  await telemetry.flush();
  assert.equal(wire.requests.length, 0, "not even the overlay_opened queued before the switch");
  // On again: reports resume, starting with the switch itself.
  await ctx.client.call("settings.set", { telemetry: true });
  await telemetry.shutdown();
  assert.deepEqual(wire.events().map((e) => [e.event, e.properties.setting, e.properties.value]), [["settings_changed", "telemetry", true]]);
});

test("the setting is validated like the others, on by default", async () => {
  const { createSettings, DEFAULTS } = await import("../../src/service/settings.js");
  assert.equal(DEFAULTS.telemetry, true);
  const s = createSettings({ file: path.join(tempDir(), "settings.json") });
  assert.equal((await s.load()).telemetry, true);
  await assert.rejects(s.set({ telemetry: "no" }), /Invalid value for telemetry/);
  assert.equal((await s.set({ telemetry: false })).telemetry, false);
});
