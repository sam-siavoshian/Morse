// ctx.notify: a feature asks for a system notification. The server checks
// the "notify" capability, the size and the rate, and keeps what passed in
// one feed, GET /notifications, that the Morse service reads and shows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, bundle, route } from "./helpers.js";
import { NOTES_PER_MINUTE } from "../../backend/src/registry.js";

const HANDLER = `
export async function ping(req, res, ctx) {
  const b = req.json() || {};
  try { const seq = await ctx.notify(b.object ? { title: b.title, body: b.body, tag: b.tag } : b.title, b.body); res.json({ ok: true, seq }); }
  catch (e) { res.json({ ok: false, error: String(e.message) }); }
}`;
const post = (S, id, body) => S.json(`/f/${id}/ping`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("ctx.notify: checked, kept in the feed, and read by long-poll", async () => {
  const S = await startServer();
  try {
    const caps = (c) => ({ routes: [route("POST", "/ping", "ping")], permissions: { capabilities: c } });
    assert.equal((await S.deploy("prices", bundle("prices", caps(["notify"]), HANDLER))).ok, true);
    assert.equal((await S.deploy("quiet", bundle("quiet", caps([]), HANDLER))).ok, true);

    // Without the capability: refused, and nothing reaches the feed.
    const no = await post(S, "quiet", { title: "Hi" });
    assert.equal(no.ok, false);
    assert.match(no.error, /did not declare the "notify" capability/);

    // A long-poll that is waiting gets the next one as soon as it is made.
    const waiting = S.json("/notifications?since=latest&wait=5000");
    await new Promise((r) => setTimeout(r, 100));
    const ok = await post(S, "prices", { title: "The price dropped", body: "Headphones are\n$40 now." });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const got = await waiting;
    assert.equal(got.events.length, 1);
    assert.equal(got.events[0].channel, "prices", "the channel is the feature that asked");
    assert.deepEqual(got.events[0].data, { title: "The price dropped", body: "Headphones are $40 now." }, "line breaks folded into one line");

    // The object form, with a tag.
    assert.equal((await post(S, "prices", { object: true, title: "Build failed", body: "main, 2 tests", tag: "ci" })).ok, true);
    const after = await S.json(`/notifications?since=${got.next}`);
    assert.deepEqual(after.events.map((e) => e.data), [{ title: "Build failed", body: "main, 2 tests", tag: "ci" }]);

    // Bad input.
    assert.match((await post(S, "prices", { title: "  " })).error, /needs a title/);
    assert.match((await post(S, "prices", { title: "x".repeat(81) })).error, /longer than 80/);
    assert.match((await post(S, "prices", { title: "t", body: "x".repeat(301) })).error, /longer than 300/);
    assert.match((await post(S, "prices", { object: true, title: "t", tag: "no spaces" })).error, /tag must be/);

    // Rate: two were shown this minute; the rest up to the limit pass, then refused.
    for (let i = 2; i < NOTES_PER_MINUTE; i++) assert.equal((await post(S, "prices", { title: `n${i}` })).ok, true);
    const flood = await post(S, "prices", { title: "one too many" });
    assert.equal(flood.ok, false);
    assert.match(flood.error, /more than 5 notifications in a minute/);
    const all = await S.json("/notifications");
    assert.equal(all.events.length, NOTES_PER_MINUTE);
    assert.ok(all.events.every((e) => e.channel === "prices"));

    // The feed needs the server's token, like every management route.
    assert.equal((await fetch(`${S.base}/notifications`)).status, 401);
    // A feature's own events feed doesn't carry them.
    assert.equal((await S.json("/f/prices/_morse/events")).events.length, 0);
  } finally { await S.app.close(); }
});

test("a feature declaring notify passes the manifest check", async () => {
  const { validateManifest } = await import("../../backend/src/manifest.js");
  const v = validateManifest({ id: "n1", routes: [{ method: "GET", path: "/", handler: "h" }], permissions: { capabilities: ["notify"] } });
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.manifest.permissions.capabilities, ["notify"]);
});
