// Recordings of Morse's own windows: only shapes leave, and only when allowed.
import { tempDir } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import path from "node:path";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createReplay, maskEvent, NOTICE_MS, recordingStart, sessionId } from "../../src/telemetry/replay.js";
import { fakeWire, KEY, telemetryOn } from "./wire.js";

const CSS = ".a{color:red}[data-state=open]{opacity:1}[data-size=sm]{height:1px}";
const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });
const PRIVATE = ["my bank balance 4417", "AcmeLedger", "alice@acme.com", "sk-live-1", "file:///Users/alice", "data:image/png", "secret-page", "hunter2"];
const page = () => ({ type: 2, timestamp: 2, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [
  { type: 1, id: 2, name: "html", publicId: "", systemId: "" },
  el(3, "html", { lang: "en" }, [
    el(4, "head", {}, [el(5, "link", { rel: "stylesheet", href: "file:///Users/alice/overlay.css" }), el(6, "style", {}, [text(7, ".x{content:'AcmeLedger'}")]), el(8, "title", {}, [text(9, "AcmeLedger")])]),
    el(10, "body", {}, [
      el(11, "button", { class: "a", "data-state": "open", "data-size": "AcmeLedger", title: "AcmeLedger", "aria-label": "alice@acme.com", "data-id": "secret-page" }, [text(12, "Keep")]),
      el(13, "p", { style: "color:red;background:url(data:image/png;base64,AAA);font-family:'AcmeLedger'" }, [text(14, "my bank balance 4417")]),
      el(15, "img", { src: "data:image/png;base64,AAA", alt: "AcmeLedger", rr_width: "16px" }),
      el(16, "input", { type: "text", value: "hunter2", placeholder: "alice@acme.com" }),
      el(17, "iframe", { src: "secret-page" }, [text(18, "my bank balance 4417")]),
      el(19, "a", { href: "file:///Users/alice" }, [text(20, "sk-live-1")]),
    ]),
  ]),
] } } });

test("a page's picture: Morse's own words and layout stay, everything of the person's goes", () => {
  const out = maskEvent(page(), "overlay", CSS);
  const raw = JSON.stringify(out);
  for (const bad of PRIVATE) assert.ok(!raw.includes(bad), `"${bad}" is in the recording`);
  assert.ok(raw.includes('"Keep"'), "a fixed label reads");
  assert.ok(raw.includes("** **** ******* ****"), "other text keeps only its length");
  const all = []; (function walk(n) { all.push(n); (n.childNodes || []).forEach(walk); })(out.data.node);
  const by = (id) => all.find((n) => n.id === id);
  assert.equal(by(5).attributes._cssText, CSS, "drawn with Morse's own stylesheet");
  assert.deepEqual(by(11).attributes, { class: "a", "data-state": "open" });
  assert.deepEqual(by(15).attributes, { rr_width: "16px" });
  assert.deepEqual(by(16).attributes, { type: "text" });
  assert.deepEqual(by(17).childNodes, []);
});

test("changes after it: typed text, new nodes, attributes and unknown kinds", () => {
  const at = (data) => maskEvent({ type: 3, timestamp: 3, data }, "settings", CSS);
  assert.deepEqual(at({ source: 5, id: 16, text: "hunter2", isChecked: false }).data, { source: 5, id: 16, text: "*******", isChecked: false });
  assert.equal(at({ source: 5, id: 16, text: "Keep" }).data.text, "****", "typed text is hidden even when it is one of Morse's words");
  const m = JSON.stringify(at({ source: 0, texts: [{ id: 14, value: "alice@acme.com" }], removes: [{ parentId: 1, id: 2, extra: "hunter2" }],
    attributes: [{ id: 11, attributes: { title: "AcmeLedger", class: "b", style: { "background-image": "url(data:image/png,1)", "--name": "AcmeLedger" }, value: "hunter2" } }],
    adds: [{ parentId: 10, nextId: null, node: el(30, "span", { title: "secret-page" }, [text(31, "my bank balance 4417")]) }] }));
  for (const bad of PRIVATE) assert.ok(!m.includes(bad), bad);
  assert.ok(m.includes('"class":"b"'));
  assert.equal(at({ source: 2, type: 2, id: 11, x: 4, y: 5 }).data.x, 4);
  for (const source of [8, 9, 10, 11, 13, 14, 15, "constructor", "__proto__"]) assert.equal(at({ source, text: "hunter2" }), null, `source ${source}`);
  assert.equal(maskEvent({ type: 5, timestamp: 1, data: { tag: "x", payload: "hunter2" } }, "overlay", CSS), null);
  assert.equal(maskEvent({ type: 6, timestamp: 1, data: { payload: "hunter2" } }, "overlay", CSS), null);
  assert.equal(maskEvent(page(), "parts", CSS), null, "only the bar and the Morse window");
  assert.ok(!JSON.stringify(maskEvent({ type: 4, timestamp: 1, data: { href: "file:///Users/alice", width: 5, height: 6 } }, "overlay", CSS)).includes("alice"));
});

function recorder(opts = {}) {
  const wire = fakeWire();
  const telemetry = telemetryOn(wire);
  const sent = [], sessions = [];
  const clock = { t: Date.now() };
  const replay = createReplay({ telemetry, config: KEY, css: () => CSS, now: () => clock.t, onSession: (id) => sessions.push(id),
    transport: async (url, o) => { sent.push({ url, body: JSON.parse(zlib.gunzipSync(o.body)) }); return { status: 200 }; }, ...opts });
  return { telemetry, replay, sent, sessions, clock };
}
const click = { type: 3, timestamp: 5, data: { source: 2, type: 2, id: 11, x: 1, y: 1 } };

test("a recording goes to PostHog under the install, one session for both windows", async () => {
  const { replay, sent, telemetry, sessions, clock } = recorder();
  assert.equal(replay.push("overlay", [click]), true, "it needs a full picture first");
  assert.equal(replay.push("overlay", [{ type: 4, timestamp: 1, data: { width: 9, height: 9 } }, page(), click]), false);
  assert.equal(replay.push("settings", [page()]), false);
  await replay.flush();
  assert.equal(sent.length, 2);
  const [a, b] = sent.map((s) => s.body);
  assert.match(sent[0].url, /\/s\/\?/);
  assert.equal(a.event, "$snapshot");
  assert.equal(a.properties.distinct_id, telemetry.distinctId);
  assert.equal(a.properties.$session_id, b.properties.$session_id);
  assert.notEqual(a.properties.$window_id, b.properties.$window_id);
  assert.deepEqual(a.properties.$snapshot_data.map((e) => e.type), [4, 2, 3]);
  assert.deepEqual(sessions, [a.properties.$session_id]);
  clock.t += 31 * 60_000;
  assert.equal(replay.push("overlay", [click]), true, "half an hour of nothing: a new recording, with a new picture");
  assert.equal(sessions.length, 2);
});

test("the switch off, or before the day it may start: nothing goes, and what was held is dropped", async () => {
  const off = recorder();
  off.replay.push("overlay", [page()]);
  off.telemetry.setEnabled(false);
  await off.replay.flush();
  assert.equal(off.sent.length, 0);
  assert.equal(off.replay.allowed, false);
  off.telemetry.setEnabled(true);
  await off.replay.flush();
  assert.equal(off.sent.length, 0, "not sent later either");
  const early = recorder({ from: () => Date.now() + 1e9 });
  assert.equal(early.replay.push("overlay", [page()]), false);
  await early.replay.flush();
  assert.equal(early.sent.length, 0);
});

test("when recording may start: at once on a new install, 30 days after telling someone who had Morse", () => {
  const now = Date.now();
  const fresh = path.join(tempDir("morse-rec-"), "home");
  assert.deepEqual([recordingStart({ home: fresh, now }).from, recordingStart({ home: fresh, now }).tell], [now, false]);
  const old = tempDir("morse-rec-");
  mkdirSync(old, { recursive: true });
  writeFileSync(path.join(old, "settings.json"), "{}");
  utimesSync(path.join(old, "settings.json"), new Date(now - 86_400_000), new Date(now - 86_400_000));
  const s = recordingStart({ home: old, now });
  assert.deepEqual([s.from, s.tell, s.notify], [Infinity, true, true], "nothing until they're told");
  // A notification tells nobody for sure: it is shown once, and the notice still has to be seen.
  s.notified(now);
  for (const x of [s, recordingStart({ home: old, now }), recordingStart({ home: old, now: now + 90 * 86_400_000 })]) assert.deepEqual([x.from, x.tell, x.notify], [Infinity, true, false]);
  assert.equal(s.told(now), now + NOTICE_MS);
  assert.deepEqual([s.from, s.tell], [now + NOTICE_MS, false]);
  const later = recordingStart({ home: old, now });
  assert.deepEqual([later.from, later.tell, later.notify], [now + NOTICE_MS, false, false], "told once");
  assert.ok(readFileSync(path.join(old, "recordings.json"), "utf8").includes("from"));
});

test("a session id is a version 7 UUID", () => {
  assert.match(sessionId(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(parseInt(sessionId(1_700_000_000_000).replaceAll("-", "").slice(0, 12), 16), 1_700_000_000_000);
});
