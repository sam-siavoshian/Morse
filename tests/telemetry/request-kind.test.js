// What a request is for, worked out from its words on this computer.
import test from "node:test";
import assert from "node:assert/strict";
import { KINDS, requestKind, requestLength } from "../../src/telemetry/request-kind.js";
import { sanitize } from "../../src/telemetry/schema.js";

test("a request's kind", () => {
  for (const [text, kind] of [
    ["add a button that exports this table to CSV", "export_import"],
    ["summarize this thread with AI", "ai"],
    ["add a countdown timer to my note", "track"],
    ["make the sidebar dark mode", "look"],
    ["send this to Slack", "connect"],
    ["remind me when someone replies", "notify"],
    ["archive everything automatically every morning", "automate"],
    ["press cmd+k to jump to a channel, as a shortcut", "shortcut"],
    ["let me filter my messages by person", "find"],
    ["the button you added doesn't work", "fix"],
    ["undo the last change", "undo_or_remove"],
    ["add a panel on the right", "add_control"],
    ["what can you do here?", "ask"],
    ["zzz", "other"], ["", "other"], [null, "other"],
  ]) assert.equal(requestKind(text), kind, String(text));
});

test("only a kind and a rough length can be sent, whatever a caller passes", () => {
  assert.equal(requestLength("hide it"), "short");
  assert.equal(requestLength("word ".repeat(20)), "medium");
  assert.equal(requestLength("word ".repeat(80)), "long");
  assert.ok(KINDS.includes("other"));
  assert.deepEqual(sanitize("request_sent", { request_kind: "my bank balance", request_length: "my bank balance", text: "my bank balance" }), { request_kind: "other", request_length: "other" });
});
