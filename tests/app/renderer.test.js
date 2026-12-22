// The renderer: the overlay and the Morse window, as built into app/ui from
// app/renderer (React + the owner's design system). Each page runs in a real
// Chromium with a stand-in for the preload bridge (window.morse), and the test
// drives it the way the shell and a person do: the shell's messages in, keys
// and presses, and checks what is drawn and which IPC calls come out.
// Skips cleanly when playwright/Chromium aren't available.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { promises as fs, readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const UI = path.join(APP, "ui");
const SRC = path.join(APP, "renderer", "src");
const PAGES = ["overlay", "settings", "parts"];
// The sandboxed frame added code runs in: two plain files, copied by the build.
const FRAME = ["frame.html", "frame.js"];
const SERVED = [...PAGES.flatMap((p) => [`${p}.html`, `${p}.js`, `${p}.css`]), ...FRAME];

function loadChromium() {
  for (const spec of ["playwright", "playwright-core", "/opt/node-tools/node_modules/playwright/index.js"]) {
    try { return require(spec).chromium; } catch {}
  }
  return null;
}

// ---------------------------------------------------------------- the build and the source

test("app/ui holds exactly the files the shell serves, built from app/renderer", async () => {
  assert.deepEqual((await fs.readdir(UI)).sort(), [...SERVED].sort());
  for (const page of PAGES) {
    const html = readFileSync(path.join(UI, `${page}.html`), "utf8");
    // One script and one stylesheet, from the page's own origin (the CSP allows only 'self').
    assert.match(html, new RegExp(`<script type="module"[^>]*src="/${page}.js"`));
    assert.match(html, new RegExp(`<link rel="stylesheet"[^>]*href="/${page}.css"`));
    assert.doesNotMatch(html, /<script>(?!<\/script>)|<style>/, "no inline script or style");
    const js = readFileSync(path.join(UI, `${page}.js`), "utf8");
    assert.doesNotMatch(js, /import\(|from"\.\/|from "\.\//, "no chunks to fetch");
  }
  // The frame: a classic script (a module is fetched with CORS, which its opaque origin can't pass), nothing inline.
  const frame = readFileSync(path.join(UI, "frame.html"), "utf8");
  assert.match(frame, /<script src="\/frame\.js"><\/script>/);
  assert.doesNotMatch(frame, /type="module"|<script>|<style>/);
  assert.equal(readFileSync(path.join(UI, "frame.js"), "utf8"), readFileSync(path.join(APP, "renderer", "frame", "frame.js"), "utf8"));
  // The kit's tokens and its reduced motion come with the stylesheet.
  const css = readFileSync(path.join(UI, "overlay.css"), "utf8");
  assert.match(css, /data-theme/);
  assert.match(css, /--motion-enter/);
  assert.match(css, /prefers-reduced-motion/);
  // Electron 33 crashes on a keyframe whose scale is a calc(); the build rewrites them.
  for (const block of css.match(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g) || []) assert.doesNotMatch(block, /(^|[;{])scale:calc\(/, block);
});

test("the renderer's source passes the design system's check, and speaks plain words", async () => {
  const files = [];
  const walk = async (dir) => { for (const e of await fs.readdir(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else files.push(p); } };
  await walk(SRC);
  const check = path.join(APP, "renderer", "node_modules", "@sam", "design-system", "check", "kit-check.mjs");
  if (existsSync(check)) {
    const { scan } = await import(pathToFileURL(check).href);
    if (typeof scan === "function") {
      const found = scan({ roots: ["src"], cwd: path.join(APP, "renderer") });
      const list = found.offences || [];
      assert.equal(list.length, 0, JSON.stringify(list.slice(0, 5)));
    }
  }
  const text = files.filter((f) => /\.tsx?$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
  // What the person reads: no mechanism words, no hand-made controls, the voice's rules.
  const strings = [...text.matchAll(/"([^"\n]{3,})"|`([^`\n]{3,})`|>([^<>{}\n]{3,})</g)].map((m) => m[1] || m[2] || m[3]).join("\n");
  for (const word of [/\bCDP\b/, /\binject/i, /\bhook\b/i, /\bsorry\b/i, /\bplease\b/i, /\bsuccessfully\b/i, /!\s*$/m]) assert.ok(!word.test(strings), `copy avoids ${word}`);
  assert.doesNotMatch(text, /<button\b|<input\b|<textarea\b/, "controls come from the kit");
});

test("billing in the models: out of credits is kept as a code, a signed-out balance isn't low, paying is watched for a while", async () => {
  const mod = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  const { initial, reduce, lowOnCredits } = mod;
  const { paidSignature, keepWatching, WATCH_FOR_MS } = await import(pathToFileURL(path.join(SRC, "settings", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Notes" }, sessionId: "s1", settings: {} });
  s = reduce(s, { type: "submit", text: "x", now: 0 });
  assert.equal(reduce(s, { type: "event", event: { type: "error", message: "You're out of credits.", code: "out_of_credits" } }).error.code, "out_of_credits");
  assert.equal(reduce(s, { type: "event", event: { type: "error", message: "boom", code: "something_else" } }).error.code, undefined, "no other code is kept");
  assert.equal(lowOnCredits({ balance: 0, needsSignIn: true }), false, "a signed-out balance is not \"low\": the way out is signing in");
  assert.equal(lowOnCredits({ balance: 3 }), true);

  // Credits, not a day limit: nothing about a day or a reset is left in the model.
  assert.equal(mod.usageOf, undefined);
  assert.equal(mod.resetsIn, undefined);

  // A run's cost moves the balance; nothing else is counted.
  let r = reduce(initial, { type: "open", target: { name: "Notes" }, sessionId: "s2", settings: { credits: { balance: 100 } } });
  r = reduce(r, { type: "submit", text: "x", now: 0 });
  r = reduce(r, { type: "event", event: { type: "done", summary: "", usage: { credits: 2.5 } } });
  assert.deepEqual(r.settings.credits, { balance: 97.5 });
  const a = { configured: true, signedIn: true, balance: 46, plan: null, renews: null, cancelAtPeriodEnd: false };
  const w = { since: 1000, before: paidSignature(a) };
  assert.equal(keepWatching(w, 2000, a), true, "nothing changed yet");
  assert.equal(keepWatching(w, 2000, { ...a, balance: 1046 }), false, "the credits came");
  assert.equal(keepWatching(w, 2000, { ...a, plan: "pro" }), false, "the plan came");
  assert.equal(keepWatching(w, 1000 + WATCH_FOR_MS, a), false, "never for more than 3 minutes");
  assert.equal(keepWatching(null, 2000, a), false);
});

test("the placeholder's ideas: the first types at once, then held, deleted, a pause, round and round", async () => {
  const { placeholderAt, roundEnd, TIMING } = await import(pathToFileURL(path.join(SRC, "overlay", "ideas.ts")).href);
  const first = "Add a feature to Ghostty", ideas = ["Ab", "Cde"];
  assert.deepEqual(placeholderAt(first, ideas, 0), { text: "A", idea: "Ab" }, "the first idea's first letter at 0 ms: nothing to wait through");
  assert.deepEqual(placeholderAt(first, ideas, TIMING.type), { text: "Ab", idea: "Ab" }, "typing");
  assert.deepEqual(placeholderAt(first, ideas, 2 * TIMING.type + 5), { text: "Ab", idea: "Ab" }, "held whole");
  let t = 2 * TIMING.type + TIMING.hold;
  assert.equal(placeholderAt(first, ideas, t + TIMING.erase).text, "A", "deleted");
  t += 2 * TIMING.erase;
  assert.deepEqual(placeholderAt(first, ideas, t), { text: "", idea: null }, "a pause after it");
  t += TIMING.gap;
  assert.deepEqual(placeholderAt(first, ideas, t), { text: "C", idea: "Cde" }, "then the next");
  const round = ["Ab", "Cde"].reduce((sum, i) => sum + i.length * (TIMING.type + TIMING.erase) + TIMING.hold + TIMING.gap, 0);
  assert.deepEqual(placeholderAt(first, ideas, round + 1), placeholderAt(first, ideas, 1), "round and round");
  assert.deepEqual(placeholderAt(first, [], 99_999), { text: first, idea: null }, "no ideas: the usual words");
  assert.deepEqual(placeholderAt(first, ideas, 0, { reduced: true }), { text: "Ab", idea: "Ab" }, "reduced motion: the first idea whole at once");
  assert.deepEqual(placeholderAt(first, ideas, TIMING.swap + 1, { reduced: true }), { text: "Cde", idea: "Cde" }, "reduced motion: whole ideas, no typing");

  assert.equal(roundEnd(ideas), round);
  assert.equal(placeholderAt(first, ideas, round - TIMING.gap - 1).idea, "Cde", "the last idea is still going a moment before");
  assert.deepEqual(placeholderAt(first, ideas, round - 1), { text: "", idea: null }, "and gone in the round's last pause");
  assert.equal(roundEnd([]), Infinity, "no ideas: no round to end");
  assert.equal(roundEnd(ideas, { reduced: true }), 2 * TIMING.swap);
});

test("better ideas mid-round: the one on screen goes on, the new ones follow it, no jump", async () => {
  const { placeholderAt, continueWith, TIMING } = await import(pathToFileURL(path.join(SRC, "overlay", "ideas.ts")).href);
  const first = "Add a feature to Ghostty", list = ["Ab", "Cde", "Fg"], fresh = ["Hij", "cde", "Kl"];
  const spanAb = 2 * (TIMING.type + TIMING.erase) + TIMING.hold + TIMING.gap;
  for (const reduced of [false, true]) {
    for (const ms of [0, 50, TIMING.type * 2 + 100, spanAb - 1, spanAb + 10, spanAb + 2000, 60_000]) {
      const before = placeholderAt(first, list, ms, { reduced });
      const next = continueWith(list, ms, fresh, { reduced });
      assert.deepEqual(placeholderAt(first, next.ideas, next.at, { reduced }), before, `${reduced ? "reduced, " : ""}at ${ms} ms the box shows the same`);
      assert.ok(next.ideas.includes("Hij") && next.ideas.includes("Kl"), "the new ones are in");
      assert.equal(next.ideas.filter((x) => x.toLowerCase() === "cde").length, 1, "no idea twice");
    }
  }
  assert.deepEqual(continueWith(list, 10, fresh), { ideas: ["Ab", "Hij", "cde", "Kl"], at: 10 }, "during the first idea: it stays, then the new ones");
  assert.deepEqual(continueWith([], 99, fresh), { ideas: fresh, at: 0 }, "nothing showing: the new ones from the start");
});

test("the placeholder wakes only when its words change, and never misses a change", async () => {
  const { placeholderAt, nextChangeIn, TIMING } = await import(pathToFileURL(path.join(SRC, "overlay", "ideas.ts")).href);
  const first = "Add a feature to Ghostty", ideas = ["Ab", "Cde", "Fghij klm"];
  const round = ideas.reduce((sum, i) => sum + TIMING.gap + i.length * (TIMING.type + TIMING.erase) + TIMING.hold, 0);
  for (const reduced of [false, true]) {
    const end = 2 * round + 500;
    // Every ms where the words change, found by looking at each ms.
    const changes = [];
    for (let t = 1; t < end; t++) if (placeholderAt(first, ideas, t, { reduced }).text !== placeholderAt(first, ideas, t - 1, { reduced }).text) changes.push(t);
    // Where a composer that sleeps nextChangeIn ms at a time wakes.
    const wakes = new Set();
    for (let t = 0; t < end;) {
      const wait = nextChangeIn(first, ideas, t, { reduced });
      assert.ok(Number.isInteger(wait) && wait >= 1, `wait ${wait} at ${t}`);
      t += wait;
      wakes.add(t);
    }
    for (const c of changes) assert.ok(wakes.has(c), `${reduced ? "reduced: " : ""}the change at ${c} ms is seen when it happens`);
    // A wake for each change, and few others (one per phase at most): not 25 a second.
    assert.ok(wakes.size <= changes.length + 4 * ideas.length * 3 + 8, `${wakes.size} wakes for ${changes.length} changes`);
  }
  const held = 2 * TIMING.type + 10;
  assert.equal(placeholderAt(first, ideas, held).text, "Ab");
  assert.equal(nextChangeIn(first, ideas, held), TIMING.hold - 10, "an idea held whole: one wake when it starts going");
  assert.equal(nextChangeIn(first, [], 5), Infinity, "no ideas: the words never change");
});

test("a timer part wakes as its seconds turn over, not four times a second", async () => {
  const { nextTickIn, startRun, timerText, toggleRun } = await import(pathToFileURL(path.join(SRC, "parts", "model.ts")).href);
  const sw = { type: "timer", key: "s" }, tea = { type: "timer", key: "t", mode: "countdown", seconds: 10, autostart: true }, clock = { type: "timer", key: "c", mode: "clock" };
  assert.equal(nextTickIn(sw, startRun(sw, 0), 5_000), Infinity, "a stopwatch not started doesn't tick");
  const running = toggleRun(startRun(sw, 0), sw, 1_000);
  assert.equal(nextTickIn(sw, running, 3_300), 700);
  assert.equal(nextTickIn(tea, startRun(tea, 0), 2_300), 700);
  assert.equal(nextTickIn(tea, startRun(tea, 0), 9_000), 1_000);
  assert.equal(nextTickIn(tea, startRun(tea, 0), 10_000), Infinity, "over: the countdown stops by itself");
  assert.equal(nextTickIn(clock, startRun(clock, 0), 1_700_000_000_250), 750);
  // The text changes exactly at the wake, never between wakes.
  for (const [el, run] of [[sw, running], [tea, startRun(tea, 0)], [clock, startRun(clock, 0)]]) {
    const base = el === clock ? 1_700_000_000_000 : 0;
    for (let now = base + 1_000; now < base + 12_000; now += 137) {
      const wait = nextTickIn(el, run, now);
      if (!Number.isFinite(wait)) continue;
      assert.equal(timerText(el, run, now + wait - 1), timerText(el, run, now), `${el.key} steady until ${now + wait}`);
      assert.notEqual(timerText(el, run, now + wait), timerText(el, run, now), `${el.key} changes at ${now + wait}`);
    }
  }
});

test("the overlay's model: the ideas morse:open came with, as the box may show them", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  const open = (ideas, extra = {}) => reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: null, pending: true, ideas, ...extra }).ideas;
  assert.deepEqual(open({ source: "model", ideas: ["Show a", 5, "", "x".repeat(201), "Show b"] }), { list: ["Show a", "Show b"], source: "model" }, "short lines only");
  assert.deepEqual(open({ source: "anything", ideas: ["Show a"] }), { list: ["Show a"], source: "list" }, "not the server's unless it says so");
  assert.equal(open({ ideas: Array.from({ length: 50 }, (_, i) => `Show ${i}`) }).list.length, 20, "at most 20");
  assert.equal(open(undefined), null, "none sent: the box asks");
  assert.equal(open({ ideas: [] }), null);
  assert.equal(open({ ideas: "Show a" }), null);
  assert.equal(open({ ideas: ["Show a"] }, { pick: true }), null, "the app list has no box");
});

test("the overlay's model: a bar drawn at the shortcut, its session after; a request sent before then waits for it", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: null, pending: true, settings: { effectiveHotkey: "Alt+Space" } });
  assert.equal(s.screen, "bar");
  assert.equal(s.pending, true);
  assert.equal(s.offline, false, "pending isn't offline: the box takes typing at once");
  const waiting = reduce(s, { type: "submit", text: "Add lyrics", now: 5 });
  assert.equal(waiting.screen, "working");
  assert.equal(waiting.held, "Add lyrics", "held until the session is there");
  const ready = reduce(waiting, { type: "session", target: { name: "Spotify", icon: "data:image/png;base64,x", pid: 4242 }, capabilities: { web: { ok: true } }, settings: { model: "a" }, sessionId: "s1" });
  assert.equal(ready.pending, false);
  assert.equal(ready.offline, false);
  assert.equal(ready.screen, "working", "the session doesn't take the screen away");
  assert.equal(ready.held, "Add lyrics", "still held: the overlay sends it now");
  assert.equal(ready.target.icon, "data:image/png;base64,x");
  assert.deepEqual(ready.settings, { effectiveHotkey: "Alt+Space", model: "a" });
  assert.equal(reduce(ready, { type: "sent" }).held, null);
  assert.equal(reduce(s, { type: "session", sessionId: null }).offline, true, "the session couldn't open: offline");
  assert.equal(reduce(ready, { type: "session", sessionId: "s2", target: { name: "Slack" } }), ready, "a second session for the same bar is ignored");
  assert.equal(reduce(reduce(s, { type: "hide" }), { type: "session", sessionId: "s1" }).screen, "closed", "closed before it came: not drawn");
  assert.equal(reduce(reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1" }), { type: "submit", text: "x" }).held, null, "with a session, nothing is held");
  assert.equal(reduce(initial, { type: "open", target: {}, sessionId: null, pick: true, pending: true }).pending, false, "the app list is never pending");
});

test("the overlay's model: events that came within one frame are drawn together, and nothing new draws nothing", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Notes" }, sessionId: "s1" });
  s = reduce(s, { type: "submit", text: "x", now: 0 });
  const events = [
    { event: { type: "plan", steps: [{ title: "Look", state: "now" }] }, now: 1 },
    { event: { type: "tool", label: "Reading" }, now: 2 },
    { event: { type: "progress", line: "Writing" }, now: 3 },
  ];
  const together = reduce(s, { type: "events", events });
  const oneByOne = events.reduce((st, { event, now }) => reduce(st, { type: "event", event, now }), s);
  assert.deepEqual(together, oneByOne);
  assert.equal(together.line, "Writing");
  assert.equal(reduce(together, { type: "event", event: { type: "progress", line: "Writing" }, now: 4 }), together, "the same line again: the same state, so nothing is drawn");
  assert.equal(reduce(together, { type: "event", event: { type: "tool" }, now: 4 }), together, "an empty line keeps the last one");
  assert.equal(reduce(together, { type: "events", events: [] }), together);
});

test("the parts model: a timer's time comes from the clock, pauses, stops at zero and reads plainly", async () => {
  const { formatDuration, ranFor, settleRun, startRun, timerMode, timerText, toggleRun, countdownMs } = await import(pathToFileURL(path.join(SRC, "parts", "model.ts")).href);
  assert.deepEqual([0, 999, 5_000, 65_000, 3_599_000, 3_723_000, -50].map(formatDuration), ["0:00", "0:00", "0:05", "1:05", "59:59", "1:02:03", "0:00"]);
  const sw = { type: "timer", key: "s" };
  assert.equal(timerMode(sw), "stopwatch");
  assert.equal(timerMode({ type: "timer", mode: "nope" }), "stopwatch");
  let r = startRun(sw, 1000);
  assert.deepEqual(r, { since: null, banked: 0 }, "a stopwatch waits for Start");
  r = toggleRun(r, sw, 1000);
  assert.equal(timerText(sw, r, 6_500), "0:05");
  r = toggleRun(r, sw, 6_500);
  assert.deepEqual(r, { since: null, banked: 5_500 });
  assert.equal(ranFor(r, 99_999), 5_500, "paused: time stands still");
  r = toggleRun(r, sw, 10_000);
  assert.equal(ranFor(r, 11_000), 6_500, "resumes from where it paused");
  assert.equal(ranFor({ since: 5_000, banked: 0 }, 4_000), 0, "a clock that stepped back never shows less than zero");

  const tea = { type: "timer", key: "t", mode: "countdown", seconds: 3, autostart: true };
  assert.equal(countdownMs(tea), 3000);
  assert.equal(countdownMs({ ...tea, seconds: 0 }), 0);
  assert.equal(countdownMs({ ...tea, seconds: 1.5 }), 0);
  r = startRun(tea, 0);
  assert.equal(r.since, 0, "autostart");
  assert.equal(timerText(tea, r, 0), "0:03");
  assert.equal(timerText(tea, r, 100), "0:03", "rounds up: 0:00 only when it is over");
  assert.equal(timerText(tea, r, 2_100), "0:01");
  assert.equal(settleRun(r, tea, 2_999), r, "still running");
  r = settleRun(r, tea, 3_400);
  assert.deepEqual(r, { since: null, banked: 3000 }, "stops at zero");
  assert.equal(timerText(tea, r, 9_000), "0:00");
  assert.deepEqual(toggleRun(r, tea, 9_000), { since: 9_000, banked: 0 }, "Start after zero starts over");
  assert.equal(settleRun(r, sw, 1), r, "only a countdown settles");

  const clock = { type: "timer", key: "c", mode: "clock", autostart: true };
  assert.equal(startRun(clock, 5).since, null, "a clock has nothing to start");
  assert.match(timerText(clock, startRun(clock, 0), new Date(2026, 11, 15, 17, 4, 9).getTime()), /\d{1,2}:04:09/);
});

test("the overlay's model: Morse's own steps, done with and without a change, undo and stop", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: {} });
  assert.equal(s.screen, "bar"); assert.equal(s.offline, false);
  assert.equal(reduce(initial, { type: "open", sessionId: null }).offline, true);
  s = reduce(s, { type: "submit", text: "Add synced lyrics", now: 0 });
  assert.equal(s.screen, "working");
  assert.deepEqual(s.plan, [], "no steps until Morse says them: none are made up");
  s = reduce(s, { type: "event", event: { type: "tool", name: "backend_deploy_feature", label: "Writing lyrics" } });
  assert.deepEqual(s.plan, [], "a tool call doesn't tick anything");
  s = reduce(s, { type: "event", event: { type: "plan", steps: [
    { title: "Find where Spotify shows the song", state: "done" },
    { title: "Turn the song into timed lines", state: "now" },
    { title: "Show the lines under the player", state: "next" },
    { title: "   ", state: "done" }, { title: 7, state: "done" }, null,
    { title: "Odd state", state: "skipped" },
  ] } });
  assert.deepEqual(s.plan, [
    { title: "Find where Spotify shows the song", state: "done" },
    { title: "Turn the song into timed lines", state: "now" },
    { title: "Show the lines under the player", state: "next" },
    { title: "Odd state", state: "next" },
  ], "blank or broken steps are dropped; an unknown state is not a tick");
  assert.equal(reduce(s, { type: "event", event: { type: "plan", steps: "nope" } }).plan, s.plan, "a broken plan keeps the last one");
  assert.equal(reduce(s, { type: "event", event: { type: "plan", steps: Array.from({ length: 20 }, (_, i) => ({ title: `s${i}`, state: "next" })) } }).plan.length, 7);
  assert.deepEqual(reduce(s, { type: "submit", text: "Again", now: 1 }).plan, [], "a new request starts with no steps");
  // Seen for real: the Keep / Change / Undo card vanished a second after it showed, when Morse
  // went on to check its work with a screenshot. Work behind the card doesn't take it away.
  const shown = reduce(s, { type: "event", event: { type: "preview", mod: { title: "Synced lyrics" } } });
  assert.equal(shown.screen, "preview");
  let after = reduce(shown, { type: "event", event: { type: "tool", name: "screenshot", label: "Looking at the screen" } });
  after = reduce(after, { type: "event", event: { type: "progress", line: "Checking it on screen" } });
  after = reduce(after, { type: "event", event: { type: "plan", steps: [{ title: "Check it on screen", state: "done" }] } });
  assert.equal(after.screen, "preview", "the card stays until the person acts");
  assert.equal(after.preview.title, "Synced lyrics");
  // It says Morse is still at it, and with what: "Try it" was shown while Morse was still
  // fixing the feature, and trying it then showed something half done.
  assert.equal(after.checking, true);
  assert.equal(after.line, "Checking it on screen");
  const ready = reduce(after, { type: "event", event: { type: "done", summary: "Ready", mod: { title: "Synced lyrics" } } });
  assert.equal(ready.screen, "preview");
  assert.equal(ready.checking, false, "the run's end is what makes it ready");
  assert.equal(ready.unseen, null);
  assert.equal(reduce(after, { type: "event", event: { type: "error", message: "x" } }).checking, false);
  assert.equal(reduce(after, { type: "event", event: { type: "cancelled" } }).checking, false);
  assert.equal(reduce(after, { type: "event", event: { type: "reverted" } }).checking, false);
  // Nobody can see it yet: said, until the app's window shows up.
  const hidden = reduce(after, { type: "event", event: { type: "done", summary: "x", mod: { title: "Lyrics" }, unseen: "window" } });
  assert.equal(hidden.unseen, "window");
  assert.equal(reduce(hidden, { type: "event", event: { type: "onscreen" } }).unseen, null);
  assert.equal(reduce(after, { type: "event", event: { type: "done", summary: "x", mod: { title: "Lyrics" }, unseen: "nonsense" } }).unseen, null);
  // The app was closed or reopened under it: nothing to keep any more, and the work goes on.
  const gone = reduce(after, { type: "event", event: { type: "preview.gone" } });
  assert.equal(gone.screen, "working");
  assert.equal(gone.preview, null);
  assert.equal(gone.checking, false);
  const asking = reduce(s, { type: "event", event: { type: "question", id: "q", question: "Which?" } });
  const stillAsking = reduce(asking, { type: "event", event: { type: "plan", steps: [{ title: "Wait for you", state: "now" }] } });
  assert.equal(stillAsking.screen, "question", "a new plan doesn't hide a question");
  assert.equal(stillAsking.plan[0].title, "Wait for you");
  assert.equal(reduce(s, { type: "event", event: { type: "done", summary: "x", mod: { title: "Lyrics" } } }).screen, "preview");
  const nothing = reduce(s, { type: "event", event: { type: "done", summary: "Done" } });
  assert.equal(nothing.screen, "bar"); assert.match(nothing.notice.text, /Nothing to keep/);
  assert.equal(nothing.notice.tone, "neutral", "nothing was added: no tick");
  // A run that ends without a feature, with Morse's reply: shown whole, never with a tick.
  const why = "I couldn’t add a live timer to Ghostty’s top-right corner. Morse can place an overlay there, but it can’t update the display every second with the adapters available for Ghostty";
  const cant = reduce(s, { type: "event", event: { type: "done", summary: why } });
  assert.deepEqual(cant.notice, { text: `${why}.`, tone: "reply" });
  assert.equal(reduce(cant, { type: "dismiss-notice" }).notice, null);
  assert.match(reduce(s, { type: "event", event: { type: "reverted", warning: "Reopen Spotify to finish undoing." } }).notice.text, /Reopen/);
  assert.equal(reduce(s, { type: "event", event: { type: "kept", mod: {} } }).screen, "closed");
});

// ---------------------------------------------------------------- in Chromium

// Each file with the CSP the host gives it (app/shell.js cspFor = app/host/src/scheme.rs csp_for),
// answered inside the browser (Playwright routes every request, the frames'
// too): no TCP port, so a busy machine's port pool can't fail the page load.
const { cspFor } = await import(pathToFileURL(path.join(APP, "shell.js")).href);
const ORIGIN = "http://morse.test";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
async function serve(context) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.replace(/^\//, "");
    if (url.origin !== ORIGIN || !SERVED.includes(name)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(name)], headers: { "content-security-policy": cspFor(`/${name}`) }, body: readFileSync(path.join(UI, name)) });
  });
}

// window.morse as preload.cjs exposes it: on, send, invoke, platform. It records what the page sends.
function bridge() {
  // The main frame only, as the host injects it: a sandboxed frame gets nothing.
  if (window.top !== window) return;
  const ls = {};
  window.__sent = [];
  window.morse = {
    platform: "linux",
    on(c, f) { (ls[c] ||= []).push(f); return () => { ls[c] = ls[c].filter((x) => x !== f); }; },
    send(c, p) { window.__sent.push([c, p ?? null]); },
    invoke(c, p) {
      window.__sent.push([c, p ?? null]);
      // A test can answer a channel itself (window.__answers[channel](payload)), rejecting like Electron does.
      const answer = window.__answers?.[c];
      if (answer) return Promise.resolve().then(() => answer(p));
      return Promise.resolve({ ...(window.__settings || {}), ...p });
    },
  };
  window.__emit = (c, p) => (ls[c] || []).forEach((f) => f(p));
}

async function withPage(t, page, fn) {
  const chromium = loadChromium();
  if (!chromium) return t.skip("playwright/Chromium not available");
  let browser;
  try { browser = await chromium.launch(); } catch (e) { return t.skip(`Chromium won't start: ${e.message.split("\n")[0]}`); }
  try {
    const context = await browser.newContext({ viewport: page === "overlay" ? { width: 760, height: 640 } : { width: 720, height: 600 } });
    await serve(context);
    const p = await context.newPage();
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.addInitScript(bridge);
    await p.goto(`${ORIGIN}/${page}.html?theme=light`);
    const api = {
      p,
      emit: (c, x) => p.evaluate(([c, x]) => window.__emit(c, x), [c, x]),
      event: (e) => p.evaluate((e) => window.__emit("session.event", { event: e }), e),
      sent: () => p.evaluate(() => window.__sent),
      last: async (c) => (await p.evaluate(() => window.__sent)).filter(([x]) => x === c).at(-1)?.[1],
      text: () => p.evaluate(() => document.body.innerText),
    };
    await fn(api);
    assert.deepEqual(errors, [], "no errors on the page");
  } finally {
    await browser.close();
  }
}

// Words a person shouldn't have to know: the machinery's names.
const JARGON = /\bbackend\b|\bdeploy|\bagent\b|\bruntime\b|\bmods?\b|\bpreview\b|capabilit|instrument/i;

const open = (o, extra = {}) => o.emit("morse:open", { target: { name: "Spotify" }, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: "s1", ...extra });

// What the shell answers to morse:ideas: each call takes the next list (the last one again once they run out).
// A list is from Morse's server; { source, ideas } says where it came from.
const TERMINAL_IDEAS = ["Explain any failed command in plain words and suggest the fix", "Show which files a command changed when it finishes", "Copy the last command's output with one shortcut"];
const answerIdeas = (o, ...lists) => o.p.evaluate((lists) => {
  let n = 0;
  window.__answers = { ...window.__answers, "morse:ideas": () => {
    const l = lists[Math.min(n++, lists.length - 1)];
    return Array.isArray(l) ? { source: "model", ideas: l } : l;
  } };
}, lists);
const ideaAsks = async (o) => (await o.sent()).filter(([c]) => c === "morse:ideas");

test("overlay: the bar, typed with the keyboard, sends the request", async (t) => {
  await withPage(t, "overlay", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "morse:ready"));
    assert.equal(await o.p.locator("[role=dialog]").count(), 0, "nothing drawn until the shell opens it");
    await open(o);
    await o.emit("morse:mods", { mods: [] });
    const dialog = o.p.getByRole("dialog", { name: "Morse in Spotify" });
    await dialog.waitFor();
    const prompt = o.p.getByRole("textbox", { name: "What do you want in Spotify?" });
    assert.ok(await prompt.evaluate((el) => el === document.activeElement), "the prompt has the focus");
    assert.ok(await o.p.getByRole("button", { name: "Send" }).isDisabled());
    await o.p.keyboard.type("Add synced lyrics to songs that don’t have any");
    await o.p.keyboard.press("Shift+Enter");
    assert.equal(await o.last("morse:submit"), undefined, "Shift+Enter is a new line");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:submit"), { text: "Add synced lyrics to songs that don’t have any" });
    // The window follows the card's height.
    const size = await o.last("morse:size");
    assert.ok(size && size.height > 100 && size.height <= 640, JSON.stringify(size));
    await o.p.keyboard.press("Escape");
    assert.ok((await o.sent()).some(([c]) => c === "morse:close"), "Esc closes");
  });
});

test("overlay: working, a question, a permission, the live change, an error, and stop", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.p.keyboard.type("Let me schedule messages to send later");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "tool", name: "dossier", label: "Reading how Slack sends a message" });
    await o.event({ type: "tool", name: "backend_deploy_feature", label: "Writing the scheduler" });
    await o.p.getByText("Writing the scheduler").first().waitFor(); // the shimmer draws the line twice
    const steps = o.p.getByRole("list", { name: "Steps" });
    assert.equal(await steps.count(), 0, "no list of made-up steps before Morse says its own");
    // Morse's own steps for this request; only what it says is done gets a tick.
    await o.event({ type: "plan", steps: [
      { title: "Find how Slack sends a message", state: "done" },
      { title: "Keep messages until their time", state: "now" },
      { title: "Add Send later to the message box", state: "next" },
    ] });
    await steps.waitFor();
    assert.equal(await steps.locator("li").count(), 3);
    assert.match((await steps.locator("[aria-current=step]").textContent()).replace(/\s+/g, " "), /^Now: Keep messages until their time/);
    const said = (await steps.innerText()).replace(/\s+/g, " ");
    assert.match(said, /Find how Slack sends a message/);
    assert.doesNotMatch(said, /Building the server part|Setting up saved data|Testing it/, "none of the old fixed steps");
    assert.equal(await steps.locator("li[data-state=done]").count(), 1, "one tick: the one step Morse said it did");
    assert.match(await o.text(), /Writing the scheduler/);
    await o.p.getByRole("button", { name: "Stop" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "morse:cancel"));

    await o.event({ type: "question", id: "q1", question: "Which time zone?", choices: ["Mine", "The recipient’s"] });
    const first = o.p.getByRole("button", { name: "Mine" });
    await first.waitFor();
    assert.ok(await first.evaluate((el) => el === document.activeElement), "the first answer has the focus");
    await o.p.keyboard.press("Tab");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:answer"), { id: "q1", answer: "The recipient’s" });

    await o.event({ type: "question", id: "q2", question: "What should it be called?" });
    await o.p.getByRole("textbox", { name: "Your answer" }).fill("Send later");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:answer"), { id: "q2", answer: "Send later" });

    await o.event({ type: "permission", id: "p1", permission: { kind: "feature", feature: "Scheduled messages", storage: true, hosts: ["slack.com"], secrets: ["Slack token"] } });
    await o.p.getByText("Allow Scheduled messages?").waitFor();
    assert.match(await o.text(), /Connect to slack\.com/);
    assert.doesNotMatch(await o.text(), JARGON);
    const allow = o.p.getByRole("button", { name: /^Allow/ });
    assert.ok(await allow.isDisabled(), "Allow waits for the key");
    await o.p.getByLabel("Slack token").fill("xoxb-1");
    await allow.click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p1", grant: true, secrets: { "Slack token": "xoxb-1" } });

    // A command on this computer: shown whole, where it runs and what it sets.
    await o.event({ type: "permission", id: "h1", permission: { kind: "host", action: "run", command: "brew install ffmpeg && ffmpeg -version", cwd: "/Users/x/Movies", env: ["HOMEBREW_NO_ANALYTICS=1"] } });
    await o.p.getByText("Let Morse run this command?").waitFor();
    const cmd = o.p.getByLabel("The command");
    assert.match(await cmd.innerText(), /brew install ffmpeg && ffmpeg -version/);
    assert.match(await cmd.innerText(), /In \/Users\/x\/Movies/);
    assert.match(await cmd.innerText(), /HOMEBREW_NO_ANALYTICS=1/, "each variable with its value");
    await o.p.getByRole("button", { name: "Not now" }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "h1", grant: false });
    // Too long to fit: Allow waits until the person has scrolled to the end of it.
    const long = Array.from({ length: 30 }, (_, i) => `echo step-${i}`).join("\n");
    await o.event({ type: "permission", id: "h3", permission: { kind: "host", action: "run", command: long, cwd: "/tmp" } });
    await o.p.getByText("Scroll to the end to read all of it.").waitFor();
    const allowLong = o.p.getByRole("button", { name: /^Allow/ });
    assert.ok(await allowLong.isDisabled(), "Allow waits while part of the command is out of sight");
    await o.p.getByLabel("All of it: scroll to read").evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
    await o.p.waitForFunction(() => ![...document.querySelectorAll("button")].find((b) => /^Allow/.test(b.textContent || ""))?.disabled);
    // A second long request replacing the first starts unread again: nothing carries over.
    await o.event({ type: "permission", id: "h4", permission: { kind: "host", action: "run", command: long.replace(/step/g, "next"), cwd: "/tmp" } });
    await o.p.getByText("echo next-0").waitFor();
    assert.ok(await o.p.getByRole("button", { name: /^Allow/ }).isDisabled(), "a new request is read afresh");
    await o.p.getByLabel("All of it: scroll to read").evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
    await o.p.waitForFunction(() => ![...document.querySelectorAll("button")].find((b) => /^Allow/.test(b.textContent || ""))?.disabled);
    await allowLong.click();
    assert.deepEqual(await o.last("morse:answer"), { id: "h4", grant: true });
    // A file outside Morse's folder.
    await o.event({ type: "permission", id: "h2", permission: { kind: "host", action: "write", path: "/Users/x/notes.txt" } });
    await o.p.getByText("Let Morse change this file?").waitFor();
    assert.match(await o.p.getByLabel("The file").innerText(), /\/Users\/x\/notes\.txt/);
    await o.p.getByRole("button", { name: /^Allow/ }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "h2", grant: true });
    // A feature that runs a program and uses a folder says so on its card.
    await o.event({ type: "permission", id: "p3", permission: { kind: "feature", feature: "Convert", commands: ["ffmpeg"], paths: ["/Users/x/Movies"], packages: true } });
    await o.p.getByText("Allow Convert?").waitFor();
    assert.match(await o.text(), /Run ffmpeg/);
    assert.match(await o.text(), /Read and change files in \/Users\/x\/Movies/);
    assert.match(await o.text(), /Download its code packages from npm/);
    await o.p.getByRole("button", { name: /^Allow/ }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p3", grant: true });

    await o.event({ type: "permission", id: "p2", permission: { kind: "relaunch", again: true } });
    // Seen for real: the agent's parallel tool calls replaced the prompt with
    // the working screen, so the person never saw it. The prompt stays.
    await o.event({ type: "tool", name: "Read", label: "Reading the feature's files" });
    await o.event({ type: "progress", line: "Still looking" });
    await o.p.getByText("Restart Spotify?").waitFor();
    assert.match(await o.text(), /restarts it this way each time you open it/);
    await o.p.getByRole("button", { name: "Not now" }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p2", grant: false });

    // done with a mod is the new feature to try: Keep / Change / Undo.
    await o.event({ type: "done", summary: "Ready", mod: { title: "Scheduled messages", parts: [{ kind: "web" }, { kind: "backend", feature: "scheduled" }] } });
    const keep = o.p.getByRole("button", { name: /^Keep/ });
    await keep.waitFor();
    assert.ok(await keep.evaluate((el) => el === document.activeElement), "Keep has the focus: Enter keeps");
    assert.equal(await o.p.getByRole("list", { name: "What Morse added" }).locator("li").count(), 2);
    await o.p.getByRole("button", { name: "Change" }).click();
    await o.p.getByRole("textbox", { name: "What should change in Scheduled messages?" }).waitFor();
    await o.event({ type: "preview", mod: { title: "Scheduled messages" } });
    await o.p.getByRole("button", { name: "Undo" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "morse:undo"));
    await o.event({ type: "reverted" });
    await o.p.getByText("Undone.", { exact: true }).waitFor();
    await o.event({ type: "preview", mod: { title: "Scheduled messages" } });
    // In the app, and Morse still checks it: not "Try it" yet, and no new request to send meanwhile.
    await o.p.getByText("Checking", { exact: true }).waitFor();
    await o.event({ type: "tool", name: "screenshot", label: "Looking at Slack" });
    await o.p.getByText("Looking at Slack").first().waitFor();
    assert.equal(await o.p.getByText("Try it", { exact: true }).count(), 0);
    assert.ok(await o.p.getByRole("button", { name: "Change" }).isDisabled());
    // Done, but Morse never found the app's window: said, with what to do.
    await o.event({ type: "done", summary: "Ready", mod: { title: "Scheduled messages" }, unseen: "window" });
    await o.p.getByText("Not on screen", { exact: true }).waitFor();
    await o.p.locator("[role=dialog]").getByText(/Bring the window up to try it/).first().waitFor();
    assert.ok(await o.p.getByRole("button", { name: "Show me" }).isDisabled());
    await o.event({ type: "onscreen" });
    await o.p.getByText("Try it", { exact: true }).waitFor();
    assert.ok(await o.p.getByRole("button", { name: "Change" }).isEnabled());
    await o.p.waitForFunction(() => /^Keep/.test((document.activeElement?.textContent || "").trim()));
    await o.p.keyboard.press("Enter");
    assert.ok((await o.sent()).some(([c]) => c === "morse:keep"));
    await o.event({ type: "kept", mod: {} });
    await o.p.locator("[role=dialog]").waitFor({ state: "detached", timeout: 3000 }); // kept: the overlay goes

    await open(o);
    await o.event({ type: "error", message: "Couldn’t find where Slack sends a message", hint: "Open a conversation, then try again." });
    const alert = o.p.getByRole("alert");
    await alert.waitFor();
    assert.match(await alert.innerText(), /Couldn’t find where Slack sends a message/);
    await o.p.getByRole("button", { name: "Try again" }).click();
    await o.p.getByRole("textbox", { name: "What do you want in Spotify?" }).waitFor();
  });
});

test("the overlay's model: opened with no app, the app list first; a screen on top lets the run go on, and Back finds it where it got to", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  const picking = reduce(initial, { type: "open", target: {}, sessionId: null, settings: {}, pick: true });
  assert.equal(picking.screen, "pick", "Morse opened by itself: the list of apps first");
  assert.equal(reduce(picking, { type: "back" }).screen, "bar");
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: {} });
  assert.equal(s.screen, "bar", "over an app: the bar (its name in the header opens the app list as a dropdown)");
  s = reduce(s, { type: "submit", text: "Add synced lyrics", now: 0 });
  s = reduce(s, { type: "show-mods" });
  assert.equal(s.screen, "mods", "while Morse works too: that run goes on");
  s = reduce(s, { type: "event", event: { type: "progress", line: "Reading the player" } });
  assert.equal(s.screen, "mods", "Morse's work doesn't take the list away");
  assert.equal(s.line, "Reading the player", "but it is followed");
  s = reduce(s, { type: "event", event: { type: "question", id: "q1", question: "Under the player?" } });
  assert.equal(s.screen, "mods");
  s = reduce(s, { type: "back" });
  assert.equal(s.screen, "question", "back: where the session got to meanwhile");
  assert.equal(s.question.question, "Under the player?");
  assert.equal(s.returnTo, null);
  // Kept from elsewhere closes everything, whatever is on top.
  assert.equal(reduce(reduce(s, { type: "show-mods" }), { type: "event", event: { type: "kept" } }).screen, "closed");
});

test("the overlay's model: a session drawn again from its view lands where the live one was", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  const base = { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: { credits: { balance: 50 } } };
  const live = [
    { type: "progress", line: "Thinking" },
    { type: "plan", steps: [{ title: "Find the player", state: "done" }, { title: "Add the lines", state: "now" }] },
    { type: "tool", name: "web_eval", label: "Adding the lines" },
  ];
  // The view as the service keeps it: one of each kind, in the order they came.
  const view = (events) => ({ request: "Add synced lyrics", startedAt: 1000, events });
  let s = reduce(initial, { ...base, view: view([live[1], live[2]]) });
  assert.equal(s.screen, "working");
  assert.equal(s.request, "Add synced lyrics");
  assert.equal(s.startedAt, 1000, "its clock runs from when it started, not from now");
  assert.equal(s.line, "Adding the lines");
  assert.deepEqual(s.plan.map((x) => x.state), ["done", "now"]);

  s = reduce(initial, { ...base, view: view([live[1], live[2], { type: "question", id: "q1", question: "Under the player?", choices: ["Yes", "No"] }]) });
  assert.equal(s.screen, "question");
  assert.equal(s.question.id, "q1", "answerable as it was");

  const preview = { type: "preview", mod: { title: "Synced lyrics", parts: [{ kind: "web" }] } };
  s = reduce(initial, { ...base, view: view([live[1], preview, live[2]]) });
  assert.equal(s.screen, "preview", "work after the change doesn't take Keep away");
  s = reduce(initial, { ...base, view: view([preview, { type: "permission", id: "p1", permission: { kind: "relaunch" } }]) });
  assert.equal(s.screen, "permission");
  s = reduce(initial, { ...base, view: view([preview, live[2], { type: "answered" }]) });
  assert.equal(s.screen, "working", "answered since: working, as it was live");

  s = reduce(initial, { ...base, view: view([live[1], { type: "done", summary: "It's live.", mod: { title: "Synced lyrics" } }]) });
  assert.equal(s.screen, "preview");
  assert.equal(s.settings.credits.balance, 50, "a run's cost isn't taken again (the service sends none)");
  s = reduce(initial, { ...base, view: view([live[1], { type: "done", summary: "There are 4 songs without lyrics" }]) });
  assert.equal(s.screen, "bar");
  assert.equal(s.notice.text, "There are 4 songs without lyrics.", "Morse's reply, still there");
  s = reduce(initial, { ...base, view: view([live[1], { type: "error", message: "Couldn't reach the player" }]) });
  assert.equal(s.screen, "error");
  s = reduce(initial, { ...base, view: view([preview, { type: "cancelled" }]) });
  assert.equal(s.screen, "bar");
  assert.equal(s.preview, null);

  assert.equal(reduce(initial, { ...base, view: { request: "", events: [] } }).screen, "bar", "nothing asked yet: the bar");
  assert.equal(reduce(initial, { ...base, view: null }).screen, "bar");
  assert.equal(reduce(initial, { ...base, sessionId: null, view: view([live[0]]) }).screen, "bar", "no session: nothing to draw again");
  assert.equal(reduce(initial, { ...base, view: { request: 5, events: "nope" } }).screen, "bar", "a broken view is ignored");
  const many = Array.from({ length: 100 }, (_, i) => ({ type: "progress", line: `l${i}` }));
  assert.equal(reduce(initial, { ...base, view: view(many) }).line, "l31", "at most 32 events are folded in");
});

test("the overlay's model: minimized and back, kept as it is; closing or opening again is full size", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  assert.equal(reduce(initial, { type: "mini", on: true }).mini, false, "nothing open: nothing to minimize");
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: {} });
  s = reduce(s, { type: "submit", text: "Add synced lyrics", now: 0 });
  s = reduce(s, { type: "mini", on: true });
  assert.equal(s.mini, true);
  assert.equal(s.screen, "working", "the screen underneath is kept");
  s = reduce(s, { type: "event", event: { type: "question", id: "q", question: "Which?" } });
  assert.equal(s.mini, true, "Morse needing you doesn't pop it open");
  assert.equal(s.screen, "question");
  assert.equal(reduce(s, { type: "mini", on: false }).screen, "question");
  assert.equal(reduce(s, { type: "hide" }).mini, false);
  assert.equal(reduce(s, { type: "event", event: { type: "kept" } }).mini, false);
  assert.equal(reduce(s, { type: "open", target: { name: "Slack" }, sessionId: "s2", settings: {} }).mini, false);
  assert.equal(reduce(s, { type: "open", target: { name: "Slack" }, sessionId: "s2", settings: {}, mini: true }).mini, true);
  assert.equal(reduce(s, { type: "open", target: {}, sessionId: null, settings: {}, pick: true, mini: true }).mini, false, "the list of apps is never small");
});

test("the overlay's model: how a session reads at a glance", async () => {
  const { sessionStatus } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  assert.deepEqual(sessionStatus("working"), { word: "Building", tone: "live" });
  assert.deepEqual(sessionStatus("question"), { word: "Needs you", tone: "attention" });
  assert.deepEqual(sessionStatus("permission"), { word: "Needs you", tone: "attention" });
  assert.deepEqual(sessionStatus("preview"), { word: "Try it", tone: "success" });
  assert.deepEqual(sessionStatus("error"), { word: "Didn’t work", tone: "danger" });
  for (const x of ["idle", "done", "", "made-up"]) assert.equal(sessionStatus(x), null, x);
});

test("overlay: Minimize shrinks it to a small bar that says how the work is going; Open brings it back", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    // Half a request typed, minimized and back: still there.
    const prompt = o.p.getByRole("textbox", { name: "What do you want in Spotify?" });
    await prompt.waitFor();
    await prompt.focus();
    await o.p.keyboard.type("Add synced");
    await o.p.getByRole("button", { name: "Minimize" }).click();
    await o.emit("morse:mini", { on: true });
    await o.p.getByRole("toolbar", { name: "Morse in Spotify, minimized" }).waitFor();
    await o.emit("morse:mini", { on: false });
    assert.equal(await prompt.inputValue(), "Add synced");
    await prompt.focus();
    await o.p.keyboard.type(" lyrics");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "progress", line: "Reading the player" });
    await o.p.getByRole("button", { name: "Minimize" }).click();
    assert.deepEqual(await o.last("morse:minimize"), { on: true }, "the shell is asked");
    assert.equal(await o.p.getByRole("button", { name: "Minimize" }).count(), 1, "nothing changes until the shell says so");
    await o.emit("morse:mini", { on: true });
    const bar = o.p.getByRole("toolbar", { name: "Morse in Spotify, minimized" });
    await bar.waitFor();
    assert.ok(await o.p.locator("[role=dialog]").isHidden(), "the whole overlay is out of sight (kept, hidden, so nothing typed is lost)");
    assert.match(await bar.innerText(), /Reading the player/);
    assert.match(await bar.innerText(), /\ds/, "and for how long");
    // The window follows the small bar (the page reports its height once it has drawn it).
    await o.p.waitForFunction(() => (window.__sent.filter(([c]) => c === "morse:size").at(-1)?.[1]?.height ?? 999) < 100);
    await o.event({ type: "question", id: "q1", question: "Under the player?" });
    await bar.getByText("Needs you", { exact: true }).waitFor();
    await o.event({ type: "preview", mod: { title: "Synced lyrics" } });
    await o.event({ type: "progress", line: "Checking the lyrics" });
    await bar.getByText("Checking the lyrics").first().waitFor();
    assert.equal(await bar.getByText("Ready to try", { exact: true }).count(), 0, "not ready while Morse still checks it");
    await o.event({ type: "done", summary: "Ready", mod: { title: "Synced lyrics" } });
    await bar.getByText("Ready to try", { exact: true }).waitFor();
    await bar.getByRole("button", { name: "Open" }).click();
    assert.deepEqual(await o.last("morse:minimize"), { on: false });
    await o.emit("morse:mini", { on: false });
    await o.p.getByRole("button", { name: "Keep" }).waitFor();
    // Esc on the small bar puts it away, as on the overlay.
    await o.emit("morse:mini", { on: true });
    await bar.waitFor();
    const closes = (await o.sent()).filter(([c]) => c === "morse:close").length;
    await bar.getByRole("button", { name: "Close" }).click();
    assert.equal((await o.sent()).filter(([c]) => c === "morse:close").length, closes + 1);
    // No session (the service isn't answering): nothing to minimize.
    await open(o, { sessionId: null });
    assert.equal(await o.p.getByRole("button", { name: "Minimize" }).count(), 0);
  });
});

test("overlay: opened again over an app Morse is working in, it is where it was", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { view: { request: "Add synced lyrics", startedAt: Date.now() - 65_000, events: [
      { type: "plan", steps: [{ title: "Find the player", state: "done" }, { title: "Add the lines", state: "now" }] },
      { type: "progress", line: "Adding the lines" },
    ] } });
    await o.p.getByText("Adding the lines").first().waitFor();
    assert.match(await o.text(), /1:0\d/, "the time since it started, not since it was opened again");
    assert.match(await o.text(), /Add synced lyrics/);
    await o.p.getByRole("button", { name: "Stop" }).waitFor();
  });
});

test("overlay: the app list is a small dropdown from the app's name: sessions in it with how each is going, a check on the one on screen, open or end one", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => {
      window.__ended = [];
      window.__answers = {
        "morse:apps": () => ({
          apps: [{ pid: 3, name: "Morse", self: true }, { pid: 7, name: "Figma" }, { pid: 9, name: "Slack" }, { pid: 11, name: "Notes" }],
          sessions: [{ id: "a", pid: 7, name: "Figma", state: "working", request: "Add a grid", current: true }, { id: "b", pid: 9, name: "Slack", state: "question", request: "Schedule messages" }, { id: "c", pid: 12, name: "Mail", state: "idle", request: "" }]
            .filter((x) => !window.__ended.includes(x.id)),
        }),
        "morse:end": (p) => { window.__ended.push(p.sessionId); return { ok: true }; },
      };
    });
    await open(o, { target: { name: "Figma" } });
    await o.p.getByRole("textbox", { name: "What do you want in Figma?" }).click();
    await o.p.keyboard.type("Add a grid");
    await o.p.keyboard.press("Enter");
    await o.p.getByRole("button", { name: "Stop" }).waitFor();
    const bar = await o.p.locator("[data-morse=bar]").boundingBox();
    const trigger = o.p.getByRole("button", { name: "Figma. Choose another app" });
    await trigger.click();
    await o.p.getByRole("menuitem", { name: /Notes/ }).waitFor();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    // A dropdown over the overlay: the card under it keeps its size and what it shows.
    const after = await o.p.locator("[data-morse=bar]").boundingBox();
    assert.equal(Math.round(after.height), Math.round(bar.height), "the card doesn't turn into the list");
    const list = await o.p.locator("[data-morse=apps]").boundingBox();
    assert.ok(list.width <= 300, `a small list (${Math.round(list.width)} px wide)`);
    assert.ok(list.height <= 340, `a short list (${Math.round(list.height)} px tall)`);
    assert.ok(await o.p.getByRole("textbox", { name: "Find an app" }).evaluate((el) => el === document.activeElement), "the search has the keyboard");
    // One list, in order: Morse, the sessions, the other apps.
    const names = await o.p.getByRole("menuitem").evaluateAll((els) => els.map((el) => el.textContent.trim()));
    assert.deepEqual(names.map((n) => n.split(/Change|Building|Needs/)[0].trim()), ["Morse", "Figma", "Slack", "Mail", "Notes"]);
    assert.match(names[1], /Building/);
    assert.match(names[2], /Needs you/);
    assert.equal(await o.p.getByRole("menuitem", { name: /Slack/ }).count(), 1, "an app with a session is listed once, as its session");
    assert.equal(await o.p.getByRole("menuitem", { name: /Figma/ }).getByLabel("On screen now").count(), 1, "the one on screen has a check");
    assert.doesNotMatch(await o.text(), JARGON);

    await o.p.getByRole("menuitem", { name: /Slack/ }).click();
    assert.deepEqual(await o.last("morse:switch"), { sessionId: "b" });
    await o.p.locator("[data-morse=apps]").waitFor({ state: "detached" });

    // Ending one that's waiting on the person asks first; Cancel keeps it. Its X doesn't open it.
    const switches = (await o.sent()).filter(([c]) => c === "morse:switch").length;
    await trigger.click();
    await o.p.getByRole("button", { name: "End the session in Slack" }).click();
    const ask = o.p.getByRole("alertdialog");
    await ask.waitFor();
    assert.equal((await o.sent()).filter(([c]) => c === "morse:switch").length, switches, "the X ends, it doesn't open");
    assert.match(await ask.innerText(), /End the session in Slack\?[\s\S]*takes back a change you didn’t keep/);
    await ask.getByRole("button", { name: "Cancel" }).click();
    await o.p.getByRole("alertdialog").waitFor({ state: "detached" });
    assert.deepEqual(await o.p.evaluate(() => window.__ended), []);
    await trigger.click();
    await o.p.getByRole("button", { name: "End the session in Slack" }).click();
    await o.p.getByRole("alertdialog").getByRole("button", { name: "End session" }).click();
    await o.p.getByRole("alertdialog").waitFor({ state: "detached" });
    assert.deepEqual(await o.p.evaluate(() => window.__ended), ["b"]);
    await trigger.click();
    await o.p.getByRole("menuitem", { name: /Notes/ }).waitFor();
    assert.equal(await o.p.getByRole("button", { name: "End the session in Slack" }).count(), 0, "ended, and the list asked for again");
    assert.doesNotMatch(await o.p.getByRole("menuitem", { name: /Slack/ }).innerText(), /Needs you/, "Slack is still open: listed as an app now");
    // An idle one ends at once, in the list: nothing to lose.
    await o.p.getByRole("button", { name: "End the session in Mail" }).click();
    await o.p.getByRole("button", { name: "End the session in Mail" }).waitFor({ state: "detached" });
    assert.equal(await o.p.getByRole("alertdialog").count(), 0);
    assert.deepEqual(await o.p.evaluate(() => window.__ended), ["b", "c"]);

    // Esc closes the dropdown, not the overlay.
    const closes = (await o.sent()).filter(([c]) => c === "morse:close").length;
    await o.p.keyboard.press("Escape");
    await o.p.locator("[data-morse=apps]").waitFor({ state: "detached" });
    assert.equal((await o.sent()).filter(([c]) => c === "morse:close").length, closes, "the overlay stays");
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");

    // The one on screen: typing finds it, Enter goes back to it as it is now.
    await o.event({ type: "progress", line: "Drawing the grid" });
    await trigger.click();
    await o.p.getByRole("textbox", { name: "Find an app" }).fill("fig");
    await o.p.keyboard.press("Enter");
    await o.p.locator("[data-morse=apps]").waitFor({ state: "detached" });
    await o.p.getByText("Drawing the grid").first().waitFor();
    assert.equal((await o.sent()).filter(([c]) => c === "morse:switch").length, switches, "already on screen: nothing to switch");
  });
});

test("the overlay's model: signing in, only between runs; a run that needs an account says so", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Spotify" }, sessionId: "s1", settings: {} });
  assert.equal(reduce(s, { type: "signin" }).screen, "signin", "from the bar");
  assert.equal(reduce(reduce(s, { type: "signin" }), { type: "back" }).screen, "bar", "and back");
  s = reduce(s, { type: "submit", text: "Add synced lyrics", now: 0 });
  assert.equal(reduce(s, { type: "signin" }).screen, "working", "not while Morse works");
  s = reduce(s, { type: "event", event: { type: "error", message: "Sign in to your Morse account to use Morse's models.", code: "signed_out" } });
  assert.equal(s.screen, "error");
  assert.equal(s.error.code, "signed_out");
  assert.equal(reduce(s, { type: "signin" }).screen, "signin", "from the card");
  const other = reduce(s, { type: "event", event: { type: "error", message: "x", code: "made_up" } });
  assert.equal(other.error?.code, undefined, "no other code gets through");
});

test("overlay: a run that needs an account offers Sign in, in place", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.p.getByRole("textbox").first().fill("Add a word count");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "error", message: "Sign in to your Morse account to use Morse's models.", code: "signed_out" });
    await o.p.getByText("Sign in to use Morse’s models.").waitFor();
    assert.equal(await o.p.getByRole("button", { name: "Try again" }).count(), 0, "trying again won't help");
    await o.p.getByRole("button", { name: "Sign in" }).click();
    await o.p.getByRole("heading", { name: "Sign in to Morse" }).waitFor();
    await o.p.getByRole("textbox", { name: "Email" }).waitFor();
  });
});

test("overlay: opened by itself, it lists the open apps; type, then Enter, works on that one", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => {
      window.__answers = { "morse:apps": () => ({ apps: [
        { pid: 101, name: "Spotify" }, { pid: 202, name: "Slack" }, { pid: 303, name: "Notes" },
      ] }) };
    });
    await o.emit("morse:open", { target: {}, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: null, pick: true });
    const dialog = o.p.getByRole("dialog", { name: "Morse: choose an app" });
    await dialog.waitFor();
    // The dropdown opens by itself, from "Choose an app" in the header.
    await o.p.getByRole("menuitem", { name: "Notes" }).waitFor();
    const find = o.p.getByRole("textbox", { name: "Find an app" });
    await o.p.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Find an app");
    assert.ok(await find.evaluate((el) => el === document.activeElement), "the search has the focus");
    assert.equal(await o.p.getByRole("heading", { name: "Choose an app" }).count(), 1, "no app behind it: the header says what to do");
    assert.equal(await o.p.getByRole("button", { name: "Choose an app" }).getAttribute("aria-expanded"), "true");
    assert.doesNotMatch(await o.text(), JARGON);
    await o.p.keyboard.type("sl");
    await o.p.getByRole("menuitem", { name: "Spotify" }).waitFor({ state: "detached" });
    assert.equal(await o.p.getByRole("menuitem").count(), 1, "only Slack is left");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("morse:switch"), { pid: 202 });
    await o.p.locator("[data-morse=apps]").waitFor({ state: "detached" });
    // Esc, with the dropdown closed, still puts Morse away.
    await o.p.keyboard.press("Escape");
    assert.ok((await o.sent()).some(([c]) => c === "morse:close"));
  });
});

test("overlay: the app's name in the header switches to another app, while Morse works too", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => { window.__answers = { "morse:apps": () => ({ apps: [{ pid: 7, name: "Figma" }] }) }; });
    await open(o);
    await o.emit("morse:mods", { mods: [] });
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.getByRole("menuitem", { name: "Figma" }).click();
    assert.deepEqual(await o.last("morse:switch"), { pid: 7 });
    // Closed without choosing: a press outside it, and the bar is as it was.
    await open(o);
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.getByRole("menuitem", { name: "Figma" }).waitFor();
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.locator("[data-morse=apps]").waitFor({ state: "detached" });
    await o.p.getByRole("textbox", { name: "What do you want in Spotify?" }).waitFor();
    // While Morse works too: the run stays on screen under the list.
    await o.p.getByRole("textbox", { name: "What do you want in Spotify?" }).click();
    await o.p.keyboard.type("Add synced lyrics");
    await o.p.keyboard.press("Enter");
    await o.p.getByRole("button", { name: "Stop" }).waitFor();
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.getByRole("menuitem", { name: "Figma" }).waitFor();
    assert.equal(await o.p.getByRole("button", { name: "Stop" }).count(), 1, "the run is still there under it");
  });
});

test("overlay: the app list opens with the list kept ready, then the one read again", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => {
      window.__answers = { "morse:apps": (p) => (p?.cached
        ? { apps: [{ pid: 7, name: "Figma" }], fresh: false }
        : new Promise((r) => setTimeout(() => r({ apps: [{ pid: 7, name: "Figma" }, { pid: 8, name: "Notes" }], fresh: true }), 400))) };
    });
    await open(o);
    await o.emit("morse:mods", { mods: [] });
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.getByRole("menuitem", { name: "Figma" }).waitFor({ timeout: 300 });
    assert.equal(await o.p.getByRole("menuitem", { name: "Notes" }).count(), 0, "the kept list, at once");
    assert.equal(await o.p.getByText("Finding your open apps…").count(), 0, "no wait for it");
    await o.p.getByRole("menuitem", { name: "Notes" }).waitFor();
    const asks = (await o.sent()).filter(([c]) => c === "morse:apps").map(([, p]) => p);
    assert.deepEqual(asks, [{ cached: true }, null], "the kept one, then a new one");
    // A list read just now (none was kept): not asked for twice.
    await o.p.keyboard.press("Escape");
    await o.p.evaluate(() => { window.__sent.length = 0; window.__answers = { "morse:apps": () => ({ apps: [{ pid: 9, name: "Mail" }], fresh: true }) }; });
    await o.p.getByRole("button", { name: "Spotify. Choose another app" }).click();
    await o.p.getByRole("menuitem", { name: "Mail" }).waitFor();
    await o.p.waitForTimeout(100);
    assert.equal((await o.sent()).filter(([c]) => c === "morse:apps").length, 1);
  });
});

test("overlay: Show me takes the person to a feature; with nothing to point at, it says where it is", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.emit("morse:mods", { mods: [
      { id: "m1", title: "Word count", active: true, parts: [{ kind: "web" }], find: { say: "Under the editor", selector: "#wc", steps: [{ go: "/editor" }] } },
      { id: "m2", title: "Quick hotkey", active: true, parts: [{ kind: "native" }], find: { say: "Press Cmd+Shift+L" } },
      { id: "m3", title: "Timer", active: true, parts: [{ kind: "ui" }] },
    ] });
    await o.p.getByRole("button", { name: "Features in Spotify" }).click();
    await o.p.getByRole("button", { name: "Show me Word count" }).click();
    assert.deepEqual(await o.last("morse:show"), { modId: "m1" });
    // Not found on screen: the shell brings the overlay back and says so.
    await o.emit("morse:shown", { found: false, modId: "m1", say: "Under the editor" });
    await o.p.getByText(/couldn’t find “Word count” on screen\. Under the editor/).waitFor();
    await o.emit("morse:shown", { found: true, modId: "m3", say: null });
    await o.p.getByText(/couldn’t find/).waitFor({ state: "detached" });
    // Nothing on screen to point at (code inside the app): said at once, the overlay stays.
    const shows = (await o.sent()).filter(([c]) => c === "morse:show").length;
    await o.p.getByRole("button", { name: "Show me Quick hotkey" }).click();
    await o.p.getByText(/couldn’t find “Quick hotkey” on screen\. Press Cmd\+Shift\+L/).waitFor();
    assert.equal((await o.sent()).filter(([c]) => c === "morse:show").length, shows, "not asked to point at what isn't on screen");
    // A part Morse draws over the app: it pulses.
    await o.p.getByRole("button", { name: "Show me Timer" }).click();
    assert.deepEqual(await o.last("morse:show"), { modId: "m3" });
    assert.doesNotMatch(await o.text(), JARGON);
  });
});

test("overlay: when the open apps can't be listed, it says what to do instead", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => { window.__answers = { "morse:apps": () => Promise.reject(new Error("blocked")) }; });
    await o.emit("morse:open", { target: {}, capabilities: {}, settings: {}, sessionId: null, pick: true });
    await o.p.getByText(/couldn't list your open apps/).waitFor();
    assert.equal(await o.p.getByRole("menuitem").count(), 0, "nothing to pick");
  });
});

test("overlay: an open bar nobody touches writes nothing to the page but its placeholder's next letter", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, TERMINAL_IDEAS);
    await open(o, { target: { name: "Ghostty" } });
    await o.p.getByRole("textbox").waitFor();
    await o.p.waitForTimeout(300);
    const writes = await o.p.evaluate(async () => {
      const seen = [];
      const mo = new MutationObserver((rs) => {
        for (const r of rs) seen.push(r.type === "attributes" ? `${r.attributeName}@${(r.target instanceof Element && r.target.getAttribute("data-slot")) || r.target.nodeName}` : `${r.type}@${r.target.nodeName}`);
      });
      mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
      await new Promise((r) => setTimeout(r, 2500));
      mo.disconnect();
      return seen;
    });
    assert.ok(writes.filter((w) => w === "placeholder@composer-prompt").length >= 10, `it types its ideas: ${writes.length} writes`);
    // Each letter used to draw the composer again and restyle a hidden copy of the box: ~480 writes a second.
    const other = writes.filter((w) => !/^(placeholder|style)@composer-prompt$/.test(w));
    assert.deepEqual(other.slice(0, 10), [], `${other.length} other writes`);
    assert.ok(writes.length < 2.5 * 40, `${writes.length} writes in 2.5 s`);
  });
});

test("overlay: a run being worked on, left alone, doesn't keep the page redrawing (the radar and the shimmer run on the compositor)", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.p.getByRole("textbox").waitFor();
    await o.p.keyboard.type("Add synced lyrics");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "plan", steps: [{ title: "Look", state: "done" }, { title: "Build", state: "now" }, { title: "Check", state: "next" }] });
    await o.event({ type: "progress", line: "Reading how Spotify draws its lyrics" });
    await o.p.getByRole("status", { name: "Building" }).waitFor();
    await o.p.waitForTimeout(1500); // the step enters and settles
    const cdp = await o.p.context().newCDPSession(o.p);
    await cdp.send("Performance.enable");
    const count = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "RecalcStyleCount").value;
    const before = await count();
    await o.p.waitForTimeout(3000);
    const perSecond = ((await count()) - before) / 3;
    // The radar's dots fading as SVG rects and the shimmer's moving background restyled the page 60 times a second.
    // Each loop's end still wakes it (React listens for animationiteration): about 8 a second.
    assert.ok(perSecond < 25, `${perSecond.toFixed(1)} restyles a second`);
    assert.ok(await o.p.evaluate(() => document.getAnimations().some((a) => /spinner-radar/.test(a.animationName))), "the radar runs");
    assert.ok(await o.p.evaluate(() => document.getAnimations().some((a) => /text-shimmer/.test(a.animationName))), "the shimmer runs");
  });
});

test("overlay: drawn at the shortcut before its session; Enter waits for the session, then sends once", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.emit("morse:open", { target: { name: "Spotify" }, capabilities: {}, settings: { effectiveHotkey: "Ctrl+Shift+Space" }, sessionId: null, pending: true });
    const prompt = o.p.getByRole("textbox", { name: "What do you want in Spotify?" });
    await prompt.waitFor();
    assert.ok(await prompt.evaluate((el) => el === document.activeElement), "the prompt has the focus at once");
    assert.ok(!(await prompt.isDisabled()), "it takes typing at once");
    assert.doesNotMatch(await o.text(), /Morse is starting/, "pending isn't offline");
    await o.p.keyboard.type("Add synced lyrics");
    await o.p.keyboard.press("Enter");
    await o.p.getByRole("button", { name: "Stop" }).waitFor();
    assert.equal(await o.last("morse:submit"), undefined, "not sent before there is a session to send it to");
    await o.emit("morse:session", { target: { name: "Spotify", icon: undefined }, capabilities: {}, settings: {}, sessionId: "s1" });
    await o.p.waitForFunction(() => window.__sent.some(([c]) => c === "morse:submit"));
    assert.deepEqual(await o.last("morse:submit"), { text: "Add synced lyrics" });
    await o.p.waitForTimeout(100);
    assert.equal((await o.sent()).filter(([c]) => c === "morse:submit").length, 1, "sent once");
    assert.equal(await o.p.getByRole("button", { name: "Stop" }).count(), 1, "still working on it");

    // Stop before the session: nothing was sent, so nothing is.
    await o.emit("morse:open", { target: { name: "Spotify" }, capabilities: {}, settings: {}, sessionId: null, pending: true });
    await prompt.waitFor();
    await o.p.keyboard.type("Add a timer");
    await o.p.keyboard.press("Enter");
    await o.p.getByRole("button", { name: "Stop" }).click();
    await o.p.getByText("Stopped. Nothing changed.").waitFor();
    await o.emit("morse:session", { target: { name: "Spotify" }, capabilities: {}, settings: {}, sessionId: "s2" });
    await o.p.waitForTimeout(150);
    assert.equal((await o.sent()).filter(([c]) => c === "morse:submit").length, 1, "the stopped request never goes");
    assert.equal((await o.sent()).filter(([c]) => c === "morse:cancel").length, 0, "nothing to cancel in the shell");

    // The session couldn't open: the held request is dropped (the shell says why).
    await o.emit("morse:open", { target: { name: "Spotify" }, capabilities: {}, settings: {}, sessionId: null, pending: true });
    await prompt.waitFor();
    await o.p.keyboard.type("Add a timer");
    await o.p.keyboard.press("Enter");
    await o.emit("morse:session", { sessionId: null });
    await o.p.waitForTimeout(150);
    assert.equal((await o.sent()).filter(([c]) => c === "morse:submit").length, 1);
  });
});

test("overlay: a pointer resting over the app is seen again when the panel grows under it, without moving", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const mods = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, title: `Feature ${i}`, active: true }));
    await open(o);
    await o.emit("morse:mods", { mods });
    const dialog = o.p.getByRole("dialog");
    await dialog.waitFor();
    await o.p.waitForTimeout(400); // settled
    const top = await dialog.evaluate((el) => el.getBoundingClientRect().top);
    const y = Math.max(10, top - 80);
    // The host forwards the pointer as an untrusted mousemove, once: it rests over the app above the panel.
    await o.p.evaluate((y) => document.dispatchEvent(new MouseEvent("mousemove", { clientX: 380, clientY: y, bubbles: true })), y);
    await o.p.waitForTimeout(100);
    assert.notEqual((await o.last("morse:interactive"))?.on, true, "over the app: clicks go through");
    // The features list makes the panel taller, under the still pointer.
    await o.emit("morse:show-mods", { mods });
    await o.p.waitForFunction(() => window.__sent.filter(([c]) => c === "morse:interactive").at(-1)?.[1]?.on === true, null, { timeout: 5000 });
    assert.ok(await dialog.evaluate((el, y) => el.getBoundingClientRect().top < y, y), "the panel is under the pointer now");
    // Back to the bar: it shrinks away from under the pointer, and clicks go through again.
    await o.p.getByRole("button", { name: "Back" }).evaluate((b) => b.click());
    await o.p.waitForFunction(() => window.__sent.filter(([c]) => c === "morse:interactive").at(-1)?.[1]?.on === false, null, { timeout: 5000 });
  });
});

test("overlay: offline, and this app's mods", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { sessionId: null });
    assert.match(await o.text(), /Morse is starting/);
    assert.ok(await o.p.getByRole("textbox").isDisabled());

    await open(o);
    await o.emit("morse:mods", { mods: [{ id: "m1", title: "Synced lyrics", request: "Add synced lyrics", active: true, parts: [{ kind: "backend" }] }] });
    await o.p.getByRole("button", { name: "Features in Spotify" }).click();
    await o.p.getByText("Server", { exact: true }).waitFor();
    assert.doesNotMatch(await o.text(), JARGON);
    await o.p.getByRole("switch", { name: /Synced lyrics/ }).click();
    assert.deepEqual(await o.last("morse:mod"), { action: "toggle", id: "m1" });
    await o.p.getByRole("button", { name: "More for Synced lyrics" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    await o.p.getByRole("alertdialog").waitFor();
    assert.equal((await o.last("morse:size")).height, 640, "the window takes its full height for the dialog");
    await o.p.getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("morse:mod"), { action: "remove", id: "m1" });
    await o.emit("morse:mods", { mods: [] });
    await o.p.getByText("No features in Spotify yet").waitFor();
  });
});

// A 1x1 PNG, as the shell sends an app's icon.
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const SETTINGS = { effectiveHotkey: "Ctrl+Shift+Space", model: "auto", backendMode: "auto", transcription: "auto", startAtLogin: false, loginSet: true };

test("the Morse window: first run, your features by app and the server, settings", async (t) => {
  await withPage(t, "settings", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "settings:ready"));
    await o.emit("settings:state", { ...SETTINGS, loginSet: false });
    // First run, signed out of accounts that are set up: sign in first (or not now).
    await o.p.waitForFunction(() => window.__sent.some(([c, p]) => c === "account:action" && p?.action === "status"));
    await o.emit("account:state", { account: { configured: true, signedIn: false }, offers: null });
    await o.p.getByText("Sign in to Morse").waitFor();
    assert.ok(await o.p.getByRole("button", { name: /^Send code/ }).isDisabled());
    await o.p.getByRole("button", { name: "Not now" }).click();
    await o.p.getByText("Morse is ready").waitFor();
    await o.p.getByRole("switch", { name: "Start Morse when you sign in" }).click();
    assert.deepEqual(await o.last("settings:set"), { startAtLogin: true });
    await o.p.keyboard.press("Tab");
    await o.p.getByRole("button", { name: /^Done/ }).click();
    assert.deepEqual(await o.last("settings:set"), { loginSet: true });

    // The Features page asks the shell, and draws what comes back: your
    // features by app, each with its switch, and what its server part keeps
    // and reaches; server features no feature uses, apart.
    await o.p.getByRole("radio", { name: "Features" }).waitFor();
    assert.deepEqual(await o.last("features:action"), { action: "status" });
    assert.equal(await o.p.getByRole("button", { name: /Pick an app/ }).count(), 0, "no Pick an app: the shortcut, the menu bar icon and the Dock open the bar");
    await o.emit("morse:state", { backend: { running: true, mode: "docker" }, features: [
      { id: "lyrics", title: "Synced lyrics server", app: "Spotify", state: "running", stored: "2 MB", permissions: { hosts: ["lrclib.net"], secrets: [] } },
      { id: "scheduled", title: "Scheduled messages", app: "Slack", state: "disabled", permissions: { hosts: ["slack.com"], secrets: ["SLACK_TOKEN"] } },
    ], mods: [
      { id: "m-lyrics", title: "Synced lyrics", active: true, match: { name: "Spotify" }, find: { say: "Under the album art." }, parts: [{ kind: "backend", feature: "lyrics" }] },
      { id: "m-dark", title: "Darker sidebar", active: false, match: { name: "Slack" }, parts: [{ kind: "web" }] },
      { id: "m-self", title: "Notes button", match: { id: "morse", name: "Morse" }, parts: [] },
      { id: "", title: "no id" }, null,
    ], icons: { spotify: PIXEL, slack: "javascript:alert(1)", morse: "data:text/html;base64,PHNjcmlwdD4=" } });
    await o.p.getByRole("heading", { name: "Spotify" }).waitFor();
    await o.p.getByRole("heading", { name: "Slack" }).waitFor();
    await o.p.getByRole("region", { name: "Features in Morse" }).waitFor();
    // The app's own icon on its group and its features; only an image the shell sent as a data: image.
    assert.ok(await o.p.getByRole("region", { name: "Features in Spotify" }).locator(`img[src="${PIXEL}"]`).count() >= 2, "Spotify's icon on its heading and its feature");
    assert.equal(await o.p.getByRole("region", { name: "Features in Slack" }).locator("img").count(), 0, "not a javascript: URL");
    assert.equal(await o.p.getByRole("region", { name: "Features in Morse" }).locator("img").count(), 0, "not an HTML data: URL");
    assert.match(await o.text(), /Under the album art\./);
    assert.match(await o.text(), /lrclib\.net/, "what its server part reaches, on the feature's row");
    assert.match(await o.text(), /2 MB/);
    assert.equal(await o.p.getByText("no id").count(), 0, "a mod without an id isn't drawn");
    assert.equal(await o.p.getByRole("switch", { name: /Synced lyrics: on/ }).getAttribute("aria-checked"), "true");
    assert.equal(await o.p.getByRole("switch", { name: /Darker sidebar: off/ }).getAttribute("aria-checked"), "false");
    await o.p.getByRole("switch", { name: /Darker sidebar/ }).click();
    assert.deepEqual(await o.last("features:action"), { action: "mod.toggle", id: "m-dark" });
    // The server feature nothing uses: apart, crashed, with what it reaches.
    await o.p.getByRole("heading", { name: "Only on the server" }).waitFor();
    await o.p.getByText("Crashed").waitFor();
    assert.match(await o.text(), /slack\.com/);
    assert.doesNotMatch(await o.text(), JARGON);
    await o.p.getByRole("button", { name: "Stop" }).click();
    assert.deepEqual(await o.last("features:action"), { action: "backend.stop" });
    await o.p.getByRole("button", { name: "More for Scheduled messages" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    await o.p.getByRole("alertdialog", { name: "Remove Scheduled messages?" }).waitFor();
    await o.p.getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("features:action"), { action: "feature.remove", id: "scheduled" });
    // A feature in an app: removed from its app, and the server's data with it.
    await o.p.getByRole("button", { name: "More for Synced lyrics" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    const dialog = o.p.getByRole("alertdialog", { name: "Remove Synced lyrics?" });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /leaves Spotify for good\. What it saved on the server is deleted too\./);
    await o.p.getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("features:action"), { action: "mod.remove", id: "m-lyrics" });
    await o.emit("morse:state", { backend: { running: true }, features: [], mods: [] });
    await o.p.getByText("No features yet").waitFor();

    // Settings: only what's needed. A choice saves, and says so.
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByRole("switch", { name: "Start Morse when you sign in" }).click();
    assert.deepEqual(await o.last("settings:set"), { startAtLogin: false }, "turned on in the welcome above; off here");
    await o.p.getByText("Saved").waitFor();
    assert.equal(await o.p.getByRole("switch", { name: "Reduce motion" }).count(), 0, "Morse follows the computer's reduce motion");
    assert.equal(await o.p.getByText("Run the server with").count(), 0, "the server runs the way that works; Start and Stop are on Features");
    assert.equal(await o.p.getByText("Taken").count(), 0);
    await o.emit("settings:state", { ...SETTINGS, hotkeyTaken: true });
    await o.p.getByText("Taken").waitFor();
    assert.match(await o.text(), /Another app uses this shortcut/);
    // Morse's models are the only builder, and the overlay's menu the only model choice.
    assert.doesNotMatch(await o.text(), /Built by|Claude|Codex|API key/);
    assert.equal(await o.p.getByRole("combobox", { name: "Model" }).count(), 0, "no model choice in Settings");
    // Usage and crash reports: on unless the setting says false; one switch turns them off.
    const sharing = o.p.getByRole("switch", { name: "Share usage and crash reports" });
    assert.equal(await sharing.getAttribute("aria-checked"), "true", "on by default");
    await sharing.click();
    assert.deepEqual(await o.last("settings:set"), { telemetry: false });
  });
});

test("the Morse window says so when the shell doesn't answer about the features", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.getByText("Couldn’t load your features").waitFor({ timeout: 8000 });
    await o.p.getByRole("button", { name: "Try again" }).click();
    assert.equal((await o.sent()).filter(([c, p]) => c === "features:action" && p.action === "status").length, 2);
  });
});

// The Keys page's answers: keys:list from window.__keys, keys:set / keys:remove recorded, and a
// keys:set that fails the way an Electron invoke does (its message behind Electron's prefix).
async function keysStub(o, view) {
  await o.p.evaluate((view) => {
    window.__keys = view;
    window.__answers = {
      "keys:list": () => window.__keys,
      "keys:set": (p) => {
        if (window.__failNext) { const m = window.__failNext; window.__failNext = null; throw new Error(`Error invoking remote method 'keys:set': Error: ${m}`); }
        return { ok: true, name: p.name };
      },
      "keys:remove": (p) => ({ ok: true, revoked: (window.__keys.keys.find((k) => k.name === p.name)?.usedBy || []).map((f) => f.title) }),
    };
  }, view);
}
const PROVIDERS = [
  { id: "openai", label: "OpenAI", name: "openai_api_key", hint: "Starts with sk-" },
  { id: "anthropic", label: "Anthropic", name: "anthropic_api_key", hint: "Starts with sk-ant-" },
];
const KEYS = {
  protection: "keychain",
  providers: PROVIDERS,
  keys: [
    { name: "openai_api_key", provider: "openai", label: "OpenAI key", hint: "…a1b2", addedAt: 1, updatedAt: 1, usedBy: [{ id: "translate", title: "Translate" }, { id: "digest", title: "Digest" }] },
    { name: "weather_api_key", provider: null, label: "weather_api_key", hint: "…9xQz", addedAt: 2, updatedAt: 2, usedBy: [] },
  ],
};

test("the Morse window's keys model: safe to draw, plain error words, who uses a key", async () => {
  const { readKeys, invokeMessage, usedByLine, KEY_NAME } = await import(pathToFileURL(path.join(SRC, "settings", "model.ts")).href);
  assert.equal(invokeMessage(new Error("Error invoking remote method 'keys:set': Error: That name can only use letters, digits, . _ and -."), "x"),
    "That name can only use letters, digits, . _ and -.");
  assert.equal(invokeMessage(new Error("Error invoking remote method 'keys:set': Error: Error: Nested"), "x"), "Nested", "up to the last one");
  assert.equal(invokeMessage(new Error("Plain words."), "x"), "Plain words.");
  assert.equal(invokeMessage(new Error("Error invoking remote method 'keys:set': Error: "), "Try again."), "Try again.", "nothing left: the fallback");
  assert.equal(invokeMessage(null, "Try again."), "Try again.");
  assert.equal(readKeys(null), null);
  assert.equal(readKeys({ keys: "no" }), null);
  const v = readKeys({ protection: "nope", keys: [
    { name: "openai_api_key", provider: "openai", label: "OpenAI key", hint: "…a1b2-and-a-lot-more", value: "sk-SHOULD-NOT-SURVIVE", usedBy: [{ id: "t", title: "Translate" }, null] },
    { name: "Bad Name", label: "x" }, null,
  ], providers: [{ id: "openai", label: "OpenAI", name: "openai_api_key", hint: "Starts with sk-" }, { id: "bad", name: "UPPER" }] });
  assert.equal(v.protection, "file", "anything but keychain is the file");
  assert.equal(v.keys.length, 1);
  assert.equal(v.keys[0].hint.length <= 8, true, "a hint is a few characters, never a whole key");
  assert.ok(!JSON.stringify(v).includes("SHOULD-NOT-SURVIVE"), "a value the shell sent by mistake isn't kept");
  assert.deepEqual(v.keys[0].usedBy, [{ id: "t", title: "Translate" }]);
  assert.deepEqual(v.providers.map((p) => p.id), ["openai"]);
  assert.equal(usedByLine({ usedBy: [] }), "Not used yet");
  assert.equal(usedByLine({ usedBy: [{ title: "A" }] }), "Used by A");
  assert.equal(usedByLine({ usedBy: [{ title: "A" }, { title: "B" }, { title: "C" }] }), "Used by A, B and C");
  for (const ok of ["openai_api_key", "a", "x.y-z_1"]) assert.ok(KEY_NAME.test(ok), ok);
  for (const bad of ["", "Upper", "has space", "a/b", "x".repeat(129)]) assert.ok(!KEY_NAME.test(bad), bad);
});

test("the Morse window's keys: listed by name and last four, added, replaced and removed, never shown back", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await keysStub(o, KEYS);
    await o.p.getByRole("radio", { name: "Keys" }).click();
    const list = o.p.getByRole("group", { name: "Saved keys" });
    await list.waitFor();
    const text = await o.text();
    assert.match(text, /Locked with your system’s keychain/);
    assert.match(text, /OpenAI key/); assert.match(text, /…a1b2/);
    assert.match(text, /Used by Translate and Digest/);
    assert.match(text, /weather_api_key/); assert.match(text, /Not used yet/);

    // Add one for a service: the field is a password field, cleared once saved, and the value is never drawn.
    const secret = "sk-ant-TEST-VALUE-1234567890";
    await o.p.getByRole("combobox", { name: "Service" }).click();
    await o.p.getByRole("option", { name: "Anthropic" }).click();
    await o.p.getByText("Starts with sk-ant-").waitFor();
    const field = o.p.getByLabel("Anthropic key");
    assert.equal(await field.getAttribute("type"), "password");
    assert.equal(await field.getAttribute("autocomplete"), "off");
    await field.fill(secret);
    await o.p.getByRole("button", { name: "Save", exact: true }).click();
    assert.deepEqual(await o.last("keys:set"), { name: "anthropic_api_key", value: secret, provider: "anthropic" });
    await o.p.getByText("Saved.").waitFor();
    assert.equal(await field.inputValue(), "", "the field is cleared once it's saved");
    assert.ok(!(await o.p.content()).includes(secret), "the value is nowhere on the page");

    // Other: a name of its own. A bad name says so before anything is sent; the service's answer shows as it is.
    await o.p.getByRole("combobox", { name: "Service" }).click();
    await o.p.getByRole("option", { name: "Other" }).click();
    await o.p.getByLabel("Key name").fill("Bad Name");
    await o.p.getByText("A name can only use lowercase letters, digits, . _ and -.").waitFor();
    await o.p.getByLabel("Key name").fill("deepl_key");
    await o.p.getByLabel("Key", { exact: true }).fill("dl-123");
    await o.p.evaluate(() => { window.__failNext = "That key is too long."; });
    await o.p.getByRole("button", { name: "Save", exact: true }).click();
    await o.p.getByText("That key is too long.", { exact: true }).waitFor();
    assert.doesNotMatch(await o.text(), /Error invoking remote method/, "no Electron words");
    assert.equal(await o.p.getByLabel("Key", { exact: true }).inputValue(), "dl-123", "kept, to fix and try again");
    await o.p.getByRole("button", { name: "Save", exact: true }).click();
    assert.deepEqual(await o.last("keys:set"), { name: "deepl_key", value: "dl-123", provider: null });

    // Replace: the same name, a new value.
    await o.p.getByRole("button", { name: "More for OpenAI key" }).click();
    await o.p.getByRole("menuitem", { name: "Replace" }).click();
    await o.p.getByText("Replace OpenAI key").first().waitFor();
    await o.p.getByLabel("OpenAI key", { exact: true }).fill("sk-new");
    await o.p.getByRole("button", { name: "Replace", exact: true }).click();
    assert.deepEqual(await o.last("keys:set"), { name: "openai_api_key", value: "sk-new", provider: "openai" });
    await o.p.getByText("Replaced.").waitFor();

    // Remove asks first and says which features lose it.
    await o.p.getByRole("button", { name: "More for OpenAI key" }).click();
    await o.p.getByRole("menuitem", { name: "Remove" }).click();
    await o.p.getByText("Translate, Digest will stop working until you add a key again.").waitFor();
    assert.equal((await o.sent()).filter(([c]) => c === "keys:remove").length, 0, "nothing removed before you say so");
    await o.p.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    assert.deepEqual(await o.last("keys:remove"), { name: "openai_api_key" });
    await o.p.getByText("Removed. Translate, Digest can’t use it now.").waitFor();

    // keys:changed (another window, the overlay) loads the list again.
    const before = (await o.sent()).filter(([c]) => c === "keys:list").length;
    await o.emit("keys:changed");
    await o.p.waitForFunction((n) => window.__sent.filter(([c]) => c === "keys:list").length > n, before);
  });
});

test("the Morse window's keys: none yet, kept only by file permissions, and a list that won't load", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await keysStub(o, { protection: "file", providers: PROVIDERS, keys: [] });
    await o.p.getByRole("radio", { name: "Keys" }).click();
    await o.p.getByText("No keys yet").waitFor();
    const text = await o.text();
    assert.match(text, /Features Morse builds can use your own keys for services like OpenAI\. They stay on this computer\./);
    assert.match(text, /Protected only by your account’s file permissions/);
    assert.doesNotMatch(text, /Locked with/, "it doesn't claim a keychain it hasn't got");
    await o.p.evaluate(() => { window.__answers["keys:list"] = () => { throw new Error("no service"); }; });
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByRole("radio", { name: "Keys" }).click();
    await o.p.getByText("Couldn’t load your keys").waitFor();
    await o.p.evaluate(() => { window.__answers["keys:list"] = () => window.__keys; });
    await o.p.getByRole("button", { name: "Try again" }).click();
    await o.p.getByText("No keys yet").waitFor();
  });
});

test("overlay: a feature that asks for a saved key uses it without a field; only typed keys are sent", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o);
    await o.p.keyboard.type("Translate my messages");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "permission", id: "p9", permission: {
      kind: "feature", feature: "Translate", hosts: ["api.deepl.com"],
      secrets: ["openai_api_key", "deepl_key"], saved: ["openai_api_key"],
      labels: { openai_api_key: "OpenAI key", deepl_key: "DeepL key" },
    } });
    await o.p.getByText("Use your saved OpenAI key").waitFor();
    assert.equal(await o.p.getByLabel("OpenAI key").count(), 0, "no field for a saved key");
    const deepl = o.p.getByLabel("DeepL key");
    assert.equal(await deepl.getAttribute("type"), "password");
    const allow = o.p.getByRole("button", { name: /^Allow/ });
    assert.ok(await allow.isDisabled(), "waits for the key that isn't saved");
    await deepl.fill("dl-xyz");
    await allow.click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p9", grant: true, secrets: { deepl_key: "dl-xyz" } }, "the saved key never passes through the page");

    // Every key saved: nothing to type, Allow at once, no secrets in the answer.
    await o.event({ type: "permission", id: "p10", permission: { kind: "feature", feature: "Digest", secrets: ["openai_api_key"], saved: ["openai_api_key"], labels: { openai_api_key: "OpenAI key" } } });
    await o.p.getByText("Use your saved OpenAI key").waitFor();
    const allow2 = o.p.getByRole("button", { name: /^Allow/ });
    assert.ok(!(await allow2.isDisabled()));
    await allow2.click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p10", grant: true });
  });
});

const OFFERS = { plans: [{ key: "starter", name: "Starter", usd: 10, credits: 1000 }, { key: "pro", name: "Pro", usd: 30, credits: 3000 }], packs: [{ key: "pack-1000", name: "1,000 credits", usd: 10, credits: 1000 }], creditUsd: 0.01 };

test("the Morse window's account: sign in with a code, then credits, packs, plans and sign out", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.getByRole("radio", { name: "Account" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "status" });
    await o.emit("account:state", { account: { configured: true, signedIn: false, balance: 87.4 }, offers: OFFERS });
    await o.p.getByText("New accounts start with free credits", { exact: false }).waitFor();
    await o.p.getByRole("heading", { name: "Sign in" }).waitFor();
    // Signed out, this computer's credits can't run Morse's models: no balance that looks spendable.
    assert.equal(await o.p.getByText("Credits on this computer").count(), 0);
    assert.doesNotMatch(await o.text(), /87 credits/);
    assert.ok(await o.p.getByRole("button", { name: /^Send code/ }).isDisabled());
    await o.p.getByRole("textbox", { name: "Email" }).fill("ada@example.com");
    await o.p.keyboard.press("Enter");
    assert.deepEqual(await o.last("account:action"), { action: "sendCode", email: "ada@example.com" });
    await o.p.getByText("Sent to ada@example.com. Check your email.").waitFor();
    // The server sends one code a minute: the resend waits, and says how long.
    assert.ok(await o.p.getByRole("button", { name: /Send a new code in \d+s/ }).isDisabled());
    // A wrong code says so, in place. The 6th digit signs in by itself (a pasted code needs no
    // press); anything but digits is dropped.
    await o.p.evaluate(() => { const inv = window.morse.invoke; window.morse.invoke = (c, p) => (p?.action === "verify" ? (window.__sent.push([c, p]), Promise.resolve({ error: "That code didn’t work. Check it, or send a new one." })) : inv(c, p)); });
    const verifies = async () => (await o.sent()).filter(([c, p]) => c === "account:action" && p?.action === "verify").length;
    await o.p.getByRole("textbox", { name: "Code" }).fill("123 45");
    assert.equal(await verifies(), 0, "5 digits: not yet");
    await o.p.getByRole("textbox", { name: "Code" }).fill("123 456");
    await o.p.getByText("That code didn’t work.", { exact: false }).waitFor();
    assert.deepEqual(await o.last("account:action"), { action: "verify", email: "ada@example.com", code: "123456" });
    assert.equal(await verifies(), 1, "sent once");
    // Another email: back to the first step.
    await o.p.getByRole("button", { name: "Use another email" }).click();
    await o.p.getByRole("textbox", { name: "Email" }).waitFor();

    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", balance: 46 }, offers: OFFERS });
    await o.p.getByText("46 credits left").waitFor();
    await o.p.getByRole("button", { name: "Buy credits" }).click();
    await o.p.getByRole("menuitem", { name: /1,000 credits/ }).click();
    assert.deepEqual(await o.last("account:action"), { action: "checkout", kind: "pack", key: "pack-1000" });
    await o.p.getByText("Finish in your browser.").waitFor();
    await o.p.getByRole("button", { name: "Choose a plan" }).click();
    await o.p.getByRole("menuitem", { name: /Pro/ }).click();
    assert.deepEqual(await o.last("account:action"), { action: "checkout", kind: "plan", key: "pro" });

    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", plan: "pro", planName: "Pro", renews: "2026-12-27T12:00:00Z", balance: 3046 }, offers: OFFERS });
    await o.p.getByText("Pro plan").waitFor();
    assert.match(await o.text(), /3,000 credits a month, \$30\. Renews Dec 27\./);
    await o.p.getByRole("button", { name: "Manage plan" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "portal" });
    await o.p.getByRole("button", { name: "Sign out" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "signOut" });
    assert.doesNotMatch(await o.text(), JARGON);

    // Not set up (a developer's copy): says so, and keeps showing this computer's credits.
    await o.emit("account:state", { account: { configured: false, signedIn: false, balance: 12 }, offers: OFFERS });
    await o.p.getByText("Accounts aren’t set up", { exact: false }).waitFor();
    await o.p.getByText("Credits on this computer").waitFor();
    assert.match(await o.text(), /12 credits/);
    // The shell can send the window to a page (the overlay's "Add credits").
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.emit("settings:page", { page: "account" });
    // The page asks once it has switched, which can be a moment after the event.
    await o.p.waitForFunction(() => window.__sent.filter(([c]) => c === "account:action").at(-1)?.[1]?.action === "status", null, { timeout: 5000 }).catch(() => {});
    assert.deepEqual(await o.last("account:action"), { action: "status" }, "the page asks again when it opens");
    await o.emit("account:state", { account: { configured: true, signedIn: false, balance: 12 }, offers: OFFERS });
    await o.p.getByText("New accounts start with free credits", { exact: false }).waitFor();
    assert.equal(await o.p.getByText("Credits on this computer").count(), 0);
  });
});

test("sign in with Google: shown only when the server has it on; waits on the browser, with Cancel", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.getByRole("radio", { name: "Account" }).click();
    await o.emit("account:state", { account: { configured: true, signedIn: false, providers: [] }, offers: OFFERS });
    await o.p.getByRole("textbox", { name: "Email" }).waitFor();
    assert.equal(await o.p.getByRole("button", { name: /Continue with/ }).count(), 0, "none on the server: email only");

    // The browser step never ends by itself here: the page waits, and Cancel asks the shell to stop.
    await o.p.evaluate(() => { window.__answers = { "account:action": (p) => (p.action === "provider" ? new Promise((resolve) => { window.__finish = resolve; }) : {}) }; });
    await o.emit("account:state", { account: { configured: true, signedIn: false, providers: ["google", "github", "myspace"] }, offers: OFFERS });
    await o.p.getByRole("button", { name: "Continue with Google" }).waitFor();
    await o.p.getByRole("button", { name: "Continue with GitHub" }).waitFor();
    assert.equal(await o.p.getByRole("button", { name: /myspace/i }).count(), 0, "only providers Morse knows");
    await o.p.getByRole("button", { name: "Continue with Google" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "provider", provider: "google" });
    await o.p.getByText("Finish signing in with Google in your browser.").waitFor();
    await o.p.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(await o.last("account:action"), { action: "providerCancel" });
    // The shell answers the wait with the cancel: back to the choices, no error shown.
    await o.p.evaluate(() => window.__finish({ error: "Sign-in cancelled." }));
    await o.p.getByRole("button", { name: "Continue with Google" }).waitFor();
    assert.doesNotMatch(await o.text(), /cancelled/i);
    // A real failure says so.
    await o.p.getByRole("button", { name: "Continue with GitHub" }).click();
    await o.p.evaluate(() => window.__finish({ error: "The sign-in didn’t go through. Try again." }));
    await o.p.getByText("The sign-in didn’t go through. Try again.").waitFor();
  });
});

test("the account page, after Stripe's page opens: it asks again every few seconds until the payment shows, then stops", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.p.evaluate(() => { window.__answers = { "account:action": (p) => (p.action === "checkout" ? { ok: true, url: "https://checkout.stripe.com/x" } : {}) }; });
    await o.p.getByRole("radio", { name: "Account" }).click();
    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", balance: 46 }, offers: OFFERS });
    await o.p.getByText("46 credits left").waitFor();
    const statuses = async () => (await o.sent()).filter(([c, p]) => c === "account:action" && p?.action === "status").length;
    const before = await statuses();
    await o.p.waitForTimeout(4500);
    assert.equal(await statuses(), before, "no asking while nothing was opened");
    await o.p.getByRole("button", { name: "Buy credits" }).click();
    await o.p.getByRole("menuitem", { name: /1,000 credits/ }).click();
    await o.p.getByText("Finish in your browser.").waitFor();
    await o.p.waitForTimeout(4500);
    assert.ok((await statuses()) > before, "it asks again while the person pays");
    // The webhook landed: the balance changed. The page says so and stops asking.
    await o.emit("account:state", { account: { configured: true, signedIn: true, email: "ada@example.com", balance: 1046 }, offers: OFFERS });
    await o.p.getByText("Updated.").waitFor();
    const after = await statuses();
    await o.p.waitForTimeout(4500);
    assert.equal(await statuses(), after, "and stops once it shows");
  });
});

test("overlay: the model menu is the only model choice: Morse's models only, and a pick saves the model", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const m = (id, label, tier, available = true) => ({ id, provider: "openai", providerName: "OpenAI", label, tier, note: "", available, credits: { input: 5, output: 25 } });
    const catalog = { models: [m("gpt-6.2-sol", "GPT-6.2 Sol", "top"), m("gpt-6-luna", "GPT-6 Luna", "fast"), { ...m("glm-5.3", "GLM 5.3", "top", false), provider: "zai" }], defaultModel: "gpt-6.2-sol" };
    await open(o, { settings: { effectiveHotkey: "Ctrl+Shift+Space", model: "auto", catalog, credits: { balance: 87 } } });
    const trigger = o.p.getByRole("button", { name: "Model" });
    assert.match(await trigger.innerText(), /GPT-6\.2 Sol/, "automatic shows the default model");
    await trigger.click();
    // The menu opens a moment after the click; allInnerTexts doesn't wait for it.
    await o.p.getByRole("menuitemradio").first().waitFor();
    const items = await o.p.getByRole("menuitemradio").allInnerTexts();
    assert.equal(items.length, 3);
    assert.ok(!items.some((x) => /Claude|Codex|agent/i.test(x)), items.join(" | "));
    await o.p.getByRole("menuitemradio", { name: /GPT-6 Luna/ }).click();
    assert.deepEqual(await o.last("settings:set"), { model: "gpt-6-luna" });
  });
});

test("overlay: the composer's foot shows the credits left; pressed, the Account page; nearly out, Buy credits; never a day limit", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const catalog = { models: [{ id: "gpt-6.2-sol", provider: "openai", providerName: "OpenAI", label: "GPT-6.2 Sol", tier: "top", note: "", available: true, credits: { input: 5, output: 25 } }], defaultModel: "gpt-6.2-sol" };
    // An old service may still send a day's usage: the overlay ignores it.
    const settings = (balance) => ({ effectiveHotkey: "Ctrl+Shift+Space", model: "gpt-6.2-sol", catalog, credits: { balance, today: { used: 200, limit: 200, resetsAt: new Date(Date.now() + 3_600_000).toISOString() } } });

    await open(o, { settings: settings(873.6) });
    const left = o.p.getByRole("button", { name: "874 credits left. Buy more" });
    await left.waitFor();
    assert.equal((await left.textContent()).trim(), "874 credits");
    assert.doesNotMatch(await o.text(), /today|reset|limit|% used/i, "credits, not a day limit");
    assert.equal(await o.p.getByRole("meter").count(), 0);
    await left.click();
    assert.deepEqual(await o.last("morse:settings"), { page: "account" });

    // At the line (10), still the count; just under it, nearly out: the way to buy more.
    await open(o, { settings: settings(10) });
    await o.p.getByRole("button", { name: "10 credits left. Buy more" }).waitFor();
    await open(o, { settings: settings(9.99) });
    await o.p.getByRole("button", { name: /credits left/ }).waitFor({ state: "detached" });
    await o.p.getByRole("button", { name: "Buy credits" }).click();
    assert.deepEqual(await o.last("morse:settings"), { page: "account" });
  });
});

test("the Morse window: Morse's version and its update, Restart to update, Check now", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    await o.emit("update:state", { version: "2.0.0", state: "checking", next: null, percent: null, restartPending: false });
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByText("Morse 2.0.0").waitFor();
    await o.p.getByText("Checking…").waitFor();
    await o.emit("update:state", { version: "2.0.0", state: "up-to-date", next: null, percent: null, restartPending: false });
    await o.p.getByText("Up to date").waitFor();
    await o.p.getByRole("button", { name: "Check now" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "update:check"));
    await o.emit("update:state", { version: "2.0.0", state: "downloading", next: "2.0.1", percent: 40, restartPending: false });
    await o.p.getByText("Downloading Morse 2.0.1…").waitFor();
    await o.emit("update:state", { version: "2.0.0", state: "ready", next: "2.0.1", percent: null, restartPending: false });
    await o.p.getByText("Update ready").waitFor();
    await o.p.getByRole("button", { name: "Restart to update" }).click();
    assert.ok((await o.sent()).some(([c]) => c === "update:restart"));
    await o.emit("update:state", { version: "2.0.0", state: "ready", next: "2.0.1", percent: null, restartPending: true });
    await o.p.getByText("Waiting for Morse to finish…").waitFor();
    assert.equal(await o.p.getByRole("button", { name: "Restart to update" }).count(), 0);
    // Waiting (Morse restarts by itself once it isn't working): the person can still restart now.
    await o.p.getByText("Morse 2.0.1 is downloaded. Morse restarts into it by itself as soon as it isn’t working on something.").waitFor();
    const before = (await o.sent()).filter(([c]) => c === "update:restart").length;
    await o.p.getByRole("button", { name: "Restart now" }).click();
    assert.equal((await o.sent()).filter(([c]) => c === "update:restart").length, before + 1);
    const text = await o.text();
    assert.doesNotMatch(text, /!|error|failed/i, "calm words, no errors");
  });
});

test("overlay: out of credits offers Buy credits (the Account page); signed out, the label asks to sign in", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const m = { id: "gpt-6.2-sol", provider: "openai", providerName: "OpenAI", label: "GPT-6.2 Sol", tier: "top", note: "", available: true, credits: { input: 5, output: 25 } };
    await open(o, { settings: { effectiveHotkey: "Ctrl+Shift+Space", catalog: { models: [m], defaultModel: m.id }, credits: { balance: 250, needsSignIn: true } } });
    const signIn = o.p.getByRole("button", { name: "Sign in for free credits" });
    await signIn.waitFor();
    assert.doesNotMatch(await o.text(), /250 credits/, "no balance that can't be spent");
    await signIn.click();
    // Signs in right in the overlay, no trip to the Morse window.
    await o.p.getByRole("heading", { name: "Sign in to Morse" }).waitFor();
    await o.p.getByRole("textbox", { name: "Email" }).fill("ada@example.com");
    await o.p.getByRole("button", { name: /^Send code/ }).click();
    assert.deepEqual(await o.last("account:action"), { action: "sendCode", email: "ada@example.com" });
    await o.p.getByRole("textbox", { name: "Code" }).fill("654321");
    await o.p.getByRole("heading", { name: "Sign in to Morse" }).waitFor({ state: "detached" });
    assert.deepEqual(await o.last("account:action"), { action: "verify", email: "ada@example.com", code: "654321" });

    await o.p.getByRole("textbox").fill("Add a word count");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "error", message: "You're out of credits. Add credits in Morse's settings to keep going.", code: "out_of_credits" });
    await o.p.getByText("You’re out of credits.").waitFor();
    await o.p.getByText("Out of credits", { exact: true }).waitFor();
    assert.doesNotMatch(await o.text(), /today|midnight|limit|usage/i, "credits, never a day limit");
    const add = o.p.getByRole("button", { name: "Buy credits" });
    await add.waitFor();
    assert.equal(await o.p.getByRole("button", { name: "Try again" }).count(), 0, "trying again won't help");
    const before = (await o.sent()).length;
    await add.click();
    assert.deepEqual(await o.last("morse:settings"), { page: "account" });
    assert.ok((await o.sent()).length > before);

    // Any other failure still offers Try again.
    await o.p.keyboard.press("Escape").catch(() => {});
    await open(o);
    await o.p.getByRole("textbox").fill("x");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "error", message: "Something broke." });
    await o.p.getByRole("button", { name: "Try again" }).waitFor();
  });
});

test("overlay: the empty box types ideas for the app; Tab takes the one shown; typing stops it", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, TERMINAL_IDEAS);
    await open(o, { target: { name: "Ghostty" } });
    const box = o.p.getByRole("textbox");
    await box.waitFor();
    await o.p.waitForFunction((idea) => { const p = document.querySelector("textarea")?.placeholder; return !!p && idea.startsWith(p); }, TERMINAL_IDEAS[0], { timeout: 2000, polling: 10 });
    const asks = await ideaAsks(o);
    assert.equal(asks.length, 1, "it asks the shell for ideas once");
    assert.equal(asks[0][1], null, "naming no app: the shell asks for the one the bar is over");
    const seen = new Set();
    for (let i = 0; i < 60 && seen.size < 6; i++) { seen.add(await box.getAttribute("placeholder")); await o.p.waitForTimeout(150); }
    assert.ok(seen.size >= 6, `it types: ${[...seen].join(" | ")}`);
    // Wait for an idea to be typed out whole (it holds 2.4 s), then take it with Tab.
    let shown = "";
    for (let i = 0; i < 100; i++) {
      const a = await box.getAttribute("placeholder");
      await o.p.waitForTimeout(120);
      const b = await box.getAttribute("placeholder");
      if (a === b && b.length > 20 && !/^Add a feature/.test(b)) { shown = b; break; }
    }
    assert.ok(shown, "an idea shows whole");
    assert.ok(TERMINAL_IDEAS.includes(shown), `the shell's idea: ${shown}`);
    await box.press("Tab");
    assert.equal(await box.inputValue(), shown, "Tab puts the idea shown in the box");
    assert.ok(await box.evaluate((el) => el === document.activeElement), "the box keeps the focus");
    // With words in the box, the placeholder stops.
    const p1 = await box.getAttribute("placeholder");
    await o.p.waitForTimeout(500);
    assert.equal(await box.getAttribute("placeholder"), p1, "no typing while there are words in the box");
    await box.fill("");
    await box.press("Shift+Tab");
    assert.equal(await box.inputValue(), "", "Shift+Tab doesn't fill");
  });
});

test("overlay: no ideas from the shell: the usual words stay, and nothing runs while they do", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, []);
    await open(o, { target: { name: "Ghostty" } });
    const box = o.p.getByRole("textbox");
    await box.waitFor();
    const writes = await o.p.evaluate(async () => {
      let n = 0;
      const el = document.querySelector("textarea");
      const mo = new MutationObserver((rs) => { n += rs.length; });
      mo.observe(el, { attributes: true, attributeFilter: ["placeholder"] });
      // A timer that spun (setTimeout(fn, Infinity) runs at once) would starve this one.
      const t0 = performance.now();
      await new Promise((r) => setTimeout(r, 2500));
      mo.disconnect();
      return { n, late: performance.now() - t0 - 2500 };
    });
    assert.equal(writes.n, 0, "the placeholder never changes");
    assert.ok(writes.late < 200, `the page stays idle (a timer ran ${Math.round(writes.late)} ms late)`);
    assert.equal(await box.getAttribute("placeholder"), "Add a feature to Ghostty");
    assert.equal((await ideaAsks(o)).length, 1, "asked once, not again and again");
  });
});

test("overlay: the first idea types as the bar appears, not after a wait", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, TERMINAL_IDEAS);
    // From morse:open to the first idea's first letter in the box.
    const ms = await o.p.evaluate((idea) => new Promise((done) => {
      const t0 = performance.now();
      window.__emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: null, pending: true });
      const look = () => {
        const p = document.querySelector("textarea")?.placeholder;
        if (p && idea.startsWith(p)) return done(performance.now() - t0);
        requestAnimationFrame(look);
      };
      look();
    }), TERMINAL_IDEAS[0]);
    assert.ok(ms < 150, `the first idea's first letter ${Math.round(ms)} ms after the bar opened`);
  });
});

test("overlay: ideas sent with the bar: its first frame types one, and it doesn't ask for them", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, ["Show the server's first idea"]);
    // The frame painted right after morse:open already shows the first letter.
    const first = await o.p.evaluate(() => new Promise((done) => {
      window.__emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: null, pending: true, ideas: { source: "model", ideas: ["Keep every command I ran, searchable", 7, "", "x".repeat(300)] } });
      requestAnimationFrame(() => done(document.querySelector("textarea")?.placeholder));
    }));
    assert.equal(first, "K", "the first idea's first letter in the bar's first frame");
    await o.p.waitForTimeout(300);
    assert.equal((await ideaAsks(o)).length, 0, "nothing to ask for");
    await o.emit("morse:session", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: "s1" });
    await o.p.waitForTimeout(300);
    assert.equal((await ideaAsks(o)).length, 0, "they were the server's already");
  });
});

test("overlay: the list sent with the bar types at once; the server's follow once the session is open", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, ["Show the server's first idea"]);
    await o.emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: null, pending: true, ideas: { source: "list", ideas: ["Show the list's idea", "Show the list's next idea"] } });
    await o.p.getByRole("textbox").waitFor();
    assert.equal((await ideaAsks(o)).length, 0);
    await o.emit("morse:session", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: "s1" });
    await o.p.waitForFunction(() => window.__sent.some(([c]) => c === "morse:ideas"));
    await o.p.waitForFunction(() => document.querySelector("textarea")?.placeholder === "Show the server's first idea", null, { timeout: 12_000, polling: 50 });
    assert.equal((await ideaAsks(o)).length, 1);
  });
});

test("overlay: a bar drawn before its session asks at once; the server's ideas follow the list's once the session is there", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const LIST = { source: "list", ideas: ["Show the list's first idea", "Show the list's second idea"] };
    await answerIdeas(o, LIST, ["Show the server's first idea", "Show the server's second idea"]);
    await o.emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: null, pending: true });
    const box = o.p.getByRole("textbox");
    await box.waitFor();
    await o.p.waitForFunction(() => window.__sent.some(([c]) => c === "morse:ideas"));
    assert.equal((await ideaAsks(o)).length, 1, "it asks while the session opens: the shell answers for the app in front");
    await o.p.waitForTimeout(300);
    assert.equal((await ideaAsks(o)).length, 1, "once");
    await o.emit("morse:session", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: "s1" });
    await o.p.waitForFunction(() => window.__sent.filter(([c]) => c === "morse:ideas").length === 2);
    // The list's first idea finishes; the server's come next, and the list's second never shows.
    const shown = await o.p.evaluate(() => new Promise((done) => {
      const seen = new Set();
      const look = () => {
        const p = document.querySelector("textarea")?.placeholder || "";
        seen.add(p);
        if (p === "Show the server's first idea") return done([...seen]);
        setTimeout(look, 20);
      };
      look();
    }));
    assert.ok(shown.includes("Show the list's first idea"), "the idea on screen wasn't cut short");
    assert.ok(!shown.includes("Show the list's second idea"), "the server's ideas took over after it");
    assert.equal((await ideaAsks(o)).length, 2);
  });
});

test("overlay: a bar drawn before its session, with the server's ideas at once, doesn't ask again when the session comes", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, TERMINAL_IDEAS);
    await o.emit("morse:open", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: null, pending: true });
    await o.p.getByRole("textbox").waitFor();
    await o.p.waitForFunction(() => window.__sent.some(([c]) => c === "morse:ideas"));
    await o.emit("morse:session", { target: { name: "Ghostty" }, capabilities: {}, settings: {}, sessionId: "s1" });
    await o.p.waitForTimeout(400);
    assert.equal((await ideaAsks(o)).length, 1, "the ideas were Morse's server's already");
  });
});

test("overlay: once every idea has had its turn, the bar asks for new ones and types those", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await answerIdeas(o, ["Show the first idea"], ["Show the second idea"]);
    await open(o, { target: { name: "Ghostty" } });
    const box = o.p.getByRole("textbox");
    await box.waitFor();
    // One short idea: its round is over in about 5 s.
    await o.p.waitForFunction(() => document.querySelector("textarea")?.placeholder === "Show the second idea", null, { timeout: 12_000, polling: 50 });
    assert.equal((await ideaAsks(o)).length, 2, "one more ask, at the round's end");
  });
});

test("overlay: a run that adds nothing shows Morse's reply in full, with no tick, and it can be closed", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { target: { name: "Ghostty" } });
    await o.p.getByRole("textbox").fill("Add a timer in top right corner");
    await o.p.keyboard.press("Enter");
    // The words from the real Ghostty run that showed cut off with "…" and a tick.
    const why = "I couldn’t add a live timer to Ghostty’s top-right corner. Morse can place an overlay there, but it can’t update the display every second with the adapters available for Ghostty. I removed the test overlay and left your terminal session untouched.";
    await o.event({ type: "done", summary: why });
    const notice = o.p.getByTestId("reply");
    await notice.waitFor();
    assert.equal((await notice.innerText()).trim(), why);
    const cut = await notice.evaluate((root) => [root, ...root.querySelectorAll("*")].some((el) => {
      const cs = getComputedStyle(el);
      return cs.textOverflow === "ellipsis" || (cs.overflow === "hidden" && el.scrollWidth > el.clientWidth + 1);
    }));
    assert.equal(cut, false, "no part of the reason is cut off");
    assert.equal(await o.p.locator("[data-slot=status-note][data-tone=done]").count(), 0, "no tick on a run that added nothing");
    assert.equal(await notice.locator("svg.lucide-circle-check, svg.lucide-check").count(), 0, "no tick inside it either");
    assert.equal(await notice.getAttribute("role"), "status", "read out politely, not as an alarm");
    await notice.getByRole("button", { name: "Close note" }).click();
    await notice.waitFor({ state: "detached" });
    await o.p.getByRole("textbox").waitFor();
  });
});

test("parts: a timer keeps itself up to date, and starts, pauses and resets without asking the app", async (t) => {
  await withPage(t, "parts", async (o) => {
    await o.emit("morse:parts", { parts: [
      { id: "t1", rect: { x: 20, y: 20, width: 320, height: 56 }, overlay: { anchor: "top-right", elements: [{ type: "timer", key: "stopwatch" }] } },
      { id: "t2", rect: { x: 20, y: 120, width: 320, height: 56 }, overlay: { elements: [
        { type: "timer", key: "tea", mode: "countdown", seconds: 2, autostart: true, label: "Tea" }] } },
      { id: "t3", rect: { x: 20, y: 220, width: 320, height: 56 }, overlay: { elements: [{ type: "timer", key: "now", mode: "clock" }] } },
    ] });
    const shown = (prefix) => o.p.evaluate((p) => document.querySelector(`[role=timer][aria-label^="${p}: "]`)?.textContent, prefix);
    const until = (prefix, text) => o.p.waitForFunction(([p, t]) => document.querySelector(`[role=timer][aria-label^="${p}: "]`)?.textContent === t, [prefix, text], { timeout: 6000 });

    // A stopwatch waits for Start, then counts up by itself.
    await o.p.getByRole("timer", { name: /^Stopwatch: / }).waitFor();
    assert.equal(await shown("Stopwatch"), "0:00");
    assert.ok(await o.p.getByRole("button", { name: "Reset stopwatch" }).isDisabled(), "nothing to reset yet");
    await o.p.getByRole("button", { name: "Start stopwatch" }).click();
    await until("Stopwatch", "0:02");
    await o.p.getByRole("button", { name: "Pause stopwatch" }).click();
    const paused = await shown("Stopwatch");
    await o.p.waitForTimeout(1300);
    assert.equal(await shown("Stopwatch"), paused, "a paused stopwatch stays put");
    await o.p.getByRole("button", { name: "Start stopwatch" }).click();
    await o.p.getByRole("button", { name: "Reset stopwatch" }).click();
    assert.equal(await shown("Stopwatch"), "0:00");
    await o.p.getByRole("button", { name: "Start stopwatch" }).waitFor();

    // A countdown that starts by itself, stops at zero, and starts over from the top.
    await until("Tea", "0:00");
    await o.p.getByRole("button", { name: "Start tea" }).click();
    await until("Tea", "0:02");

    // A clock shows the time of day, with nothing to press.
    assert.match(await shown("Clock"), /\d{1,2}:\d{2}:\d{2}/);
    assert.equal(await o.p.getByRole("button", { name: /clock/i }).count(), 0);

    // It keeps running when the shell sends the parts again (the window moved).
    await o.p.getByRole("button", { name: "Start stopwatch" }).click();
    await until("Stopwatch", "0:01");
    await o.emit("morse:parts", { parts: [
      { id: "t1", rect: { x: 60, y: 20, width: 320, height: 56 }, overlay: { anchor: "top-right", elements: [{ type: "timer", key: "stopwatch" }] } },
    ] });
    await until("Stopwatch", "0:02");

    // Its controls stay in the page: the app is never asked to do anything.
    assert.ok(!(await o.sent()).some(([c]) => c === "parts:click"));
  });
});

test("overlay: a feature that wants to hear the app says so in the prompt, before Allow", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { target: { name: "Spotify" } });
    await o.p.getByRole("textbox").fill("Add lyrics to songs that don't have any");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "permission", id: "p9", permission: { kind: "feature", feature: "Synced lyrics", hosts: [], secrets: [], hear: { app: "Spotify", words: "Hear Spotify's sound while this feature is on" } } });
    await o.p.getByText("Hear Spotify's sound while this feature is on").waitFor();
    assert.match(await o.text(), /The sound itself isn.t kept/);
    await o.p.getByRole("button", { name: /^Allow/ }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "p9", grant: true });
  });
});

test("overlay: macOS Accessibility: Open Settings, then a wait the person can see, and Not now", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await open(o, { target: { name: "Ghostty" } });
    await o.p.getByRole("textbox").fill("Add a tea timer");
    await o.p.keyboard.press("Enter");
    await o.event({ type: "permission", id: "a1", permission: { kind: "accessibility", app: "Ghostty" } });
    await o.p.getByText("Let Morse click in Ghostty?").waitFor();
    assert.match(await o.text(), /macOS asks you once\. Turn on Morse in the list that opens\./);
    const settings = o.p.getByRole("button", { name: /Open Settings/ });
    assert.ok(await settings.evaluate((el) => el === document.activeElement), "Enter opens Settings");
    await o.p.keyboard.press("Enter");
    assert.ok((await o.sent()).some(([c]) => c === "morse:accessibility"));
    await o.p.getByText("Waiting for you to turn on Morse…").waitFor();
    assert.match(await o.text(), /Morse goes on by itself/);
    // The person closed System Settings: Open Settings opens it again.
    await o.p.getByRole("button", { name: /Open Settings/ }).click();
    assert.equal((await o.sent()).filter(([c]) => c === "morse:accessibility").length, 2);
    // The wait ran out: back to the first words.
    await o.emit("morse:accessibility", { state: "off" });
    await o.p.getByText("Waiting for you to turn on Morse…").waitFor({ state: "detached" });
    // The page never says yes itself: the shell does, once it's on.
    assert.ok(!(await o.sent()).some(([c, p]) => c === "morse:answer" && p?.grant === true));
    await o.p.getByRole("button", { name: "Not now" }).click();
    assert.deepEqual(await o.last("morse:answer"), { id: "a1", grant: false });
  });
});

test("the Morse window: on a Mac, one row lets Morse use your apps: Allow, a wait, then On; elsewhere no row", async (t) => {
  await withPage(t, "settings", async (o) => {
    // Sent before the window drew anything: kept, and shown when the welcome is.
    await o.emit("perms:state", { accessibility: "off" });
    await o.emit("settings:state", { ...SETTINGS, loginSet: false });
    await o.emit("account:state", { account: { configured: false, signedIn: false }, offers: null });
    await o.p.getByText("Morse is ready").waitFor();
    await o.p.getByText("Let Morse use your apps").waitFor();
    assert.match(await o.text(), /So Morse can click buttons and read menus\. macOS asks you once\./);
    await o.p.getByRole("button", { name: /^Allow/ }).click();
    assert.equal((await o.sent()).filter(([c]) => c === "perms:allow").length, 1);
    await o.emit("perms:state", { accessibility: "waiting" });
    await o.p.getByText("Turn on Morse in System Settings.").waitFor();
    await o.p.getByRole("button", { name: "Open Settings" }).click();
    assert.equal((await o.sent()).filter(([c]) => c === "perms:allow").length, 2, "opens the list again");
    await o.emit("perms:state", { accessibility: "on" });
    await o.p.getByText("On", { exact: true }).waitFor();
    assert.equal(await o.p.getByRole("button", { name: /^Allow|Open Settings/ }).count(), 0);
    // After the welcome, the same row heads Settings.
    await o.p.getByRole("button", { name: /^Done/ }).click();
    await o.p.getByRole("radio", { name: "Settings" }).click();
    await o.p.getByText("Let Morse use your apps").waitFor();
    // Not a Mac (or not known): no row.
    await o.emit("perms:state", { accessibility: null });
    await o.p.getByText("Let Morse use your apps").waitFor({ state: "detached" });
    await o.emit("perms:state", { accessibility: "sure" });
    assert.equal(await o.p.getByText("Let Morse use your apps").count(), 0, "anything else is no row");
  });
});

test("parts: draws a mod's overlay parts at their rects, reports clicks and where it drew", async (t) => {
  await withPage(t, "parts", async (o) => {
    assert.ok((await o.sent()).some(([c]) => c === "parts:ready"));
    await o.emit("morse:parts", { parts: [
      { id: "p1", rect: { x: 20, y: 400, width: 240, height: 56 }, overlay: { title: "Morse", elements: [
        { type: "button", key: "new-tab", label: "New tab", icon: "plus" }] } },
      { id: "p2", rect: { x: 400, y: 40, width: 260, height: 150 }, overlay: { elements: [
        { type: "panel", key: "e0", title: "Tabs", elements: [{ type: "text", key: "e0.0", text: "Open a tab from here." },
          { type: "toggle", key: "e0.1", label: "Keep it open" }] }] } },
      { id: "broken", rect: null, overlay: { elements: [] } },
    ] });
    const button = o.p.getByRole("button", { name: "New tab" });
    await button.waitFor();
    await o.p.waitForTimeout(800); // the bar rises in (motion)
    const box = await button.boundingBox();
    assert.ok(box.x >= 20 && box.x + box.width <= 260 && box.y >= 400 && box.y + box.height <= 456, JSON.stringify(box));
    assert.match(await o.text(), /Tabs/);
    assert.match(await o.text(), /Open a tab from here/);
    // Where it drew: one rect per part, inside each part's room.
    const shape = await o.last("parts:shape");
    assert.equal(shape.rects.length, 2, JSON.stringify(shape));
    assert.ok(shape.rects.every((r) => r.width > 0 && r.height > 0));
    await button.click();
    assert.deepEqual(await o.last("parts:click"), { id: "p1", key: "new-tab" });
    assert.ok(await button.isDisabled(), "busy while the app does it");
    await o.emit("parts:result", { id: "p1", key: "new-tab", ok: false, error: "No element matching New Tab" });
    await o.p.getByText("No element matching New Tab").waitFor();
    assert.ok(!(await button.isDisabled()), "ready again after the result");
    await o.p.getByRole("switch").click();
    assert.deepEqual(await o.last("parts:click"), { id: "p2", key: "e0.1" });
    await o.emit("morse:parts", { parts: [] });
    // Parts leave with the kit's exit motion, so wait for them to go.
    await o.p.getByRole("button").first().waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    assert.equal(await o.p.getByRole("button").count(), 0, "removed when the shell says so");
  });
});

test("parts: a part is dragged by its surface (never by its buttons), and the page only says when the press starts and ends", async (t) => {
  await withPage(t, "parts", async (o) => {
    await o.emit("morse:parts", { parts: [
      { id: "t1", rect: { x: 20, y: 20, width: 420, height: 56 }, overlay: { elements: [{ type: "timer", key: "tea", mode: "countdown", seconds: 120, label: "Tea" }] } },
    ] });
    await o.p.getByRole("timer", { name: /^Tea: / }).waitFor();
    await o.p.waitForTimeout(800); // the bar rises in (motion)
    const drags = async () => (await o.sent()).filter(([c]) => c === "parts:drag").map(([, p]) => p);

    // On a button: its own press, no drag.
    await o.p.getByRole("button", { name: "Start tea" }).click();
    await o.p.getByRole("button", { name: "Pause tea" }).click();
    assert.deepEqual(await drags(), []);

    // On its words (the label, the time): a drag starts, and ends when it lets go.
    const box = await o.p.getByText("Tea", { exact: true }).boundingBox();
    await o.p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await o.p.mouse.down();
    await o.p.mouse.move(box.x + 60, box.y + 30);
    await o.p.mouse.up();
    assert.deepEqual(await drags(), [{ id: "t1", phase: "start" }, { id: "t1", phase: "end" }], "where it goes is the shell's job, from the OS pointer");
    assert.ok(!(await o.sent()).some(([c]) => c === "parts:click"));
  });
});

test("parts: a stopped countdown's time is set with − and +, a minute at a time, and kept", async (t) => {
  await withPage(t, "parts", async (o) => {
    await o.emit("morse:parts", { parts: [
      { id: "t1", rect: { x: 20, y: 20, width: 480, height: 56 }, overlay: { elements: [{ type: "timer", key: "tea", mode: "countdown", seconds: 120, label: "Tea" }] } },
      { id: "t2", rect: { x: 20, y: 120, width: 480, height: 56 }, overlay: { elements: [{ type: "timer", key: "egg", mode: "countdown", seconds: 30, label: "Egg" }] } },
      { id: "t3", rect: { x: 20, y: 220, width: 480, height: 56 }, overlay: { elements: [{ type: "timer", key: "sw" }] } },
    ] });
    const shown = (prefix) => o.p.evaluate((p) => document.querySelector(`[role=timer][aria-label^="${p}: "]`)?.textContent, prefix);
    const sets = async () => (await o.sent()).filter(([c]) => c === "parts:set").map(([, p]) => p);
    const more = o.p.getByRole("button", { name: "More time on tea" }), less = o.p.getByRole("button", { name: "Less time on tea" });
    await more.waitFor();
    assert.equal(await shown("Tea"), "2:00");
    // Two quick clicks, in the page itself: a busy machine can put more than the
    // 600 ms the clicks settle in between two clicks sent from here.
    await more.evaluate(async (b) => { b.click(); await new Promise(requestAnimationFrame); b.click(); });
    assert.equal(await shown("Tea"), "4:00");
    await o.p.waitForFunction(() => window.__sent.some(([c]) => c === "parts:set"), null, { timeout: 3000 });
    assert.deepEqual(await sets(), [{ id: "t1", key: "tea", seconds: 240 }], "kept once the clicks settle, not on every click");
    await less.click(); await less.click(); await less.click();
    assert.equal(await shown("Tea"), "1:00");
    assert.ok(await less.isDisabled(), "a minute is the shortest");

    // Running: no − and +; Reset goes back to the time chosen.
    await o.p.getByRole("button", { name: "Start tea" }).click();
    assert.equal(await o.p.getByRole("button", { name: "Less time on tea" }).count(), 0);
    await o.p.getByRole("button", { name: "Reset tea" }).click();
    assert.equal(await shown("Tea"), "1:00");

    // Morse made it shorter than a minute: it can go back down to that.
    const eggLess = o.p.getByRole("button", { name: "Less time on egg" });
    assert.ok(await eggLess.isDisabled());
    await o.p.getByRole("button", { name: "More time on egg" }).click();
    assert.equal(await shown("Egg"), "1:00");
    await eggLess.click();
    assert.equal(await shown("Egg"), "0:30");

    // The shell sends the part again with the kept time: it shows that.
    await o.emit("morse:parts", { parts: [
      { id: "t1", rect: { x: 20, y: 20, width: 480, height: 56 }, overlay: { elements: [{ type: "timer", key: "tea", mode: "countdown", seconds: 600, label: "Tea" }] } },
    ] });
    await o.p.waitForFunction(() => document.querySelector('[role=timer][aria-label^="Tea: "]')?.textContent === "10:00", null, { timeout: 3000 });
    // A stopwatch has no time to set.
    assert.equal(await o.p.getByRole("button", { name: /time on stopwatch/ }).count(), 0);
  });
});

// The first shortcut press after Morse starts was ~5x slower than later ones
// (47 vs 9 ms to a painted bar): the bar's code ran for the first time, and
// styles, layout and fonts were worked out for the first time. The overlay now
// draws the bar once, hidden, while it waits. Timed against later opens in the
// same page, so a slow machine slows both.
test("overlay: the first open after loading is about as quick as later ones, and the warm-up leaves nothing behind", async (t) => {
  const ratios = [], times = [];
  for (let run = 0; run < 3; run++) {
    await withPage(t, "overlay", async (o) => {
      // The warm-up starts a second after load, at an idle moment: wait for it
      // to come and go (a fixed wait missed it on a busy Windows runner).
      await o.p.evaluate(() => new Promise((resolve, reject) => {
        let came = false;
        const look = () => { if (document.querySelector("body > [inert]")) came = true; else if (came) { mo.disconnect(); resolve(); } };
        const mo = new MutationObserver(look);
        mo.observe(document.body, { childList: true });
        look();
        setTimeout(() => reject(new Error("the warm-up didn't run within 10 s")), 10_000);
      }));
      assert.equal(await o.p.locator("body > [inert]").count(), 0, "the hidden bar is gone");
      assert.deepEqual((await o.sent()).map(([c]) => c), ["morse:ready"], "the warm-up sends nothing to the shell");
      const openOnce = () => o.p.evaluate(async () => {
        const t0 = performance.now();
        window.__emit("morse:open", { target: { name: "Slack" }, capabilities: {}, settings: { catalog: { models: [{ id: "a", provider: "openai", label: "GPT", tier: "top", available: true, credits: null }], defaultModel: "a" }, credits: { balance: 50 } }, sessionId: "s" });
        window.__emit("morse:mods", { mods: [{ id: "m1", title: "Dark mode" }] });
        // Until the bar is in the page and laid out. Waiting for frames instead
        // measured mostly where the open fell in the 16 ms frame cycle.
        await new Promise((r) => {
          const done = () => { const d = document.querySelector("[role=dialog]"); if (d) { d.getBoundingClientRect(); mo.disconnect(); r(); } };
          const mo = new MutationObserver(done);
          mo.observe(document.body, { childList: true, subtree: true });
          done();
        });
        const ms = performance.now() - t0;
        window.__emit("morse:hide");
        await new Promise((r) => setTimeout(r, 150));
        return ms;
      });
      const first = await openOnce();
      const later = [];
      for (let i = 0; i < 5; i++) later.push(await openOnce());
      const mid = later.sort((a, b) => a - b)[2];
      ratios.push(first / mid);
      times.push(`${first.toFixed(0)}/${mid.toFixed(0)} ms`);
    });
    if (!ratios.length) return;   // skipped: no Chromium
  }
  // Each run in a fresh browser; the middle one of three. Without the warm-up:
  // about 39 ms against 5 ms (8x).
  t.diagnostic(`first/later open: ${times.join(", ")}`);
  const ratio = ratios.sort((a, b) => a - b)[1];
  assert.ok(ratio <= 2, `the first open took ${ratio.toFixed(2)}x as long as later ones (runs: ${ratios.map((r) => r.toFixed(2)).join(", ")}; first/later: ${times.join(", ")})`);
});

// ---------------------------------------------------------------- changes to Morse itself

const selfStyle = (o) => o.p.evaluate(() => [...document.querySelectorAll("style[data-morse-self]")].map((s) => s.textContent).join("\n"));

test("overlay: Morse is first in the app list, marked as Morse itself, and picking it switches to it", async (t) => {
  await withPage(t, "overlay", async (o) => {
    await o.p.evaluate(() => { window.__answers = { "morse:apps": () => ({ apps: [{ pid: 9, name: "Morse", self: true }, { pid: 101, name: "Spotify" }] }) }; });
    await o.emit("morse:open", { target: {}, capabilities: {}, settings: {}, sessionId: null, pick: true });
    const first = o.p.getByRole("menuitem").first();
    await first.waitFor();
    assert.match(await first.innerText(), /Morse[\s\S]*Change Morse itself/);
    assert.equal(await o.p.locator("[data-morse=apps]").count(), 1, "the landmark is on the page");
    await first.click();
    assert.deepEqual(await o.last("morse:switch"), { pid: 9 });
  });
});

test("overlay: a change to Morse adds buttons to the bar and restyles it, never the OK or sign-in screens", async (t) => {
  await withPage(t, "overlay", async (o) => {
    const css = "[data-morse=bar]{outline:3px solid rgb(255, 0, 0)}";
    await o.emit("morse:self", { on: true, css, commands: [{ id: "m:sum", label: "Summarize", request: "summarize this page" }] });
    await open(o);
    await o.emit("morse:mods", { mods: [] });
    for (const m of ["bar", "bar-header", "composer", "commands"]) assert.equal(await o.p.locator(`[data-morse=${m}]`).count(), 1, m);
    assert.equal(await selfStyle(o), css);
    assert.equal(await o.p.locator("[data-morse=bar]").evaluate((el) => getComputedStyle(el).outlineColor), "rgb(255, 0, 0)");
    // The button asks for its request, as if typed.
    await o.p.getByRole("button", { name: "Summarize" }).click();
    assert.deepEqual(await o.last("morse:submit"), { text: "summarize this page" });
    // An OK screen: the CSS comes off, so a change can't hide or restyle it.
    await o.event({ type: "permission", id: "p1", permission: { kind: "feature", feature: "Notes", storage: true, hosts: ["api.example.com"] } });
    await o.p.locator("[data-screen=permission]").waitFor();
    assert.equal(await selfStyle(o), "");
    assert.notEqual(await o.p.locator("[data-morse=bar]").evaluate((el) => getComputedStyle(el).outlineColor), "rgb(255, 0, 0)");
    // Switched off in Settings: nothing of it is left.
    await open(o);
    await o.emit("morse:self", { on: false, css, commands: [{ id: "m:sum", label: "Summarize", request: "x" }] });
    await o.p.locator("[data-screen=bar]").waitFor();
    assert.equal(await selfStyle(o), "");
    assert.equal(await o.p.getByRole("button", { name: "Summarize" }).count(), 0);
    // A request from an item in the Morse window runs only on the bar, ready.
    await o.emit("morse:run", { text: "make it blue" });
    assert.deepEqual(await o.last("morse:submit"), { text: "make it blue" });
  });
});

test("the Morse window: a page a change added runs in its sandboxed frame, reaching only its bridge", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.p.evaluate(() => {
      window.__answers = { "self:bridge": (p) => ({ ok: true, status: 200, body: { n: 3, asked: p.req.path } }) };
    });
    await o.emit("settings:state", SETTINGS);
    const js = `
      const out = (k, v) => { const el = document.createElement("i"); el.id = k; el.textContent = v; document.body.appendChild(el); };
      try { out("parent", String(parent.document.title)); } catch { out("parent", "blocked"); }
      fetch("/settings.html").then(() => out("fetch", "reached"), () => out("fetch", "blocked"));
      out("bridge", typeof window.__sent === "undefined" && typeof morse.backend === "function" ? "kit only" : "leaked");
      morse.backend("notes").get("/list").then((r) => out("got", "got " + r.body.n + " " + r.body.asked));
    `;
    await o.emit("morse:self", { on: true, css: "[data-morse=added]{outline:2px solid rgb(0, 0, 255)}", panels: [{ id: "m1:notes", title: "Notes", html: "<p id=hi>Hello</p>", css: "#hi{color:rgb(1, 2, 3)}", js }] });
    const added = o.p.locator("[data-morse=added]");
    await added.waitFor();
    assert.equal(await added.evaluate((el) => getComputedStyle(el).outlineColor), "rgb(0, 0, 255)");
    await o.p.getByRole("button", { name: "Open" }).click();
    await o.p.locator("[data-morse=panel]").waitFor();
    const f = o.p.frameLocator("iframe[title=Notes]");
    await f.locator("#got").waitFor();
    assert.equal(await f.locator("#hi").evaluate((el) => getComputedStyle(el).color), "rgb(1, 2, 3)");
    assert.equal(await f.locator("#got").innerText(), "got 3 /list");
    assert.equal(await f.locator("#parent").innerText(), "blocked", "no reach into the Morse window");
    assert.equal(await f.locator("#bridge").innerText(), "kit only", "no window.morse bridge in the frame");
    await f.locator("#fetch").waitFor();
    assert.equal(await f.locator("#fetch").innerText(), "blocked", "no network");
    assert.deepEqual(await o.last("self:bridge"), { panel: "m1:notes", req: { op: "backend", feature: "notes", path: "/list", method: "GET" } });
    // The Keys page: the CSS comes off.
    assert.notEqual(await selfStyle(o), "");
    await o.p.getByRole("radio", { name: "Keys" }).click();
    await o.p.waitForFunction(() => !document.querySelector("style[data-morse-self]"));
    // Back on Features, an item can open the page straight away; a page that went away says so.
    await o.emit("settings:page", { page: "panel", id: "m1:gone" });
    await o.p.getByText("This page is gone").waitFor();
    await o.p.getByRole("button", { name: "Features" }).click();
    await added.waitFor();
  });
});

test("the Morse window: its items run or open their page; the Settings page and its Changes to Morse switch are never restyled", async (t) => {
  await withPage(t, "settings", async (o) => {
    await o.emit("settings:state", SETTINGS);
    // A change to Morse that would hide the whole window's controls.
    const css = "[role=switch],[role=radiogroup]{display:none !important}";
    await o.emit("morse:self", { on: true, css, panels: [{ id: "m1:notes", title: "Notes", html: "<p>hi</p>", css: "", js: "" }],
      items: [{ id: "m1:ask", label: "List my notes", request: "never sent to a page" }, { id: "m1:open", label: "Open notes", panel: "m1:notes" }, { id: "m1:lost", label: "Lost page", panel: "m1:gone" }] });
    await o.p.locator("[data-morse=added]").waitFor();
    await o.p.getByRole("button", { name: "Run" }).click();
    assert.deepEqual(await o.last("features:action"), { action: "self.run", id: "m1:ask" }, "the shell runs it by its id");
    assert.ok(await o.p.getByRole("button", { name: "Open" }).nth(1).isDisabled(), "an item whose page is gone can't open it");
    await o.p.getByRole("button", { name: "Open" }).first().click();
    await o.p.locator("[data-morse=panel]").waitFor();
    // The shell's Settings… (the menu bar icon, the bar's gear) lands on Settings, where the CSS comes off.
    await o.emit("settings:page", { page: "settings" });
    await o.p.waitForFunction(() => !document.querySelector("style[data-morse-self]"));
    const sw = o.p.getByRole("switch", { name: "Changes to Morse" });
    await sw.waitFor();
    assert.equal(await sw.getAttribute("aria-checked"), "true");
    await sw.click();
    assert.deepEqual(await o.last("settings:set"), { selfChanges: false });
  });
});

test("parts: an interactive web overlay runs its code in the sandboxed frame, and calls through parts:bridge", async (t) => {
  await withPage(t, "parts", async (o) => {
    await o.p.evaluate(() => { window.__answers = { "parts:bridge": ({ req }) => ({ ok: true, json: { n: 5, path: req.path } }) }; });
    await o.emit("morse:parts", { parts: [{ id: "w1", rect: { x: 20, y: 20, width: 320, height: 200 }, overlay: {
      mode: "web", title: "Palette", interactive: true, html: "<b id=x>waiting</b>", elements: [],
      js: "morse.backend('f').get('/a').then((r) => { document.getElementById('x').textContent = 'got ' + r.json.n + ' ' + r.json.path; });",
    } }] });
    const f = o.p.frameLocator("iframe[title=Palette]");
    await f.locator("text=got 5 /a").waitFor();
    assert.deepEqual(await o.last("parts:bridge"), { id: "w1", req: { op: "backend", feature: "f", path: "/a", method: "GET" } });
    // A press in it asks for the keyboard (interactive), Esc gives it back.
    const focus = (on) => o.p.waitForFunction((on) => window.__sent.filter(([c]) => c === "parts:focus").at(-1)?.[1]?.on === on, on);
    await f.locator("#x").click();
    await focus(true);
    assert.deepEqual(await o.last("parts:focus"), { id: "w1", on: true });
    await f.locator("#x").press("Escape");
    await focus(false);
    assert.deepEqual(await o.last("parts:focus"), { id: "w1", on: false });
  });
});

test("Show me: the preview card gets where the change is; nothing when the agent didn't say", async () => {
  const { initial, reduce } = await import(pathToFileURL(path.join(SRC, "overlay", "model.ts")).href);
  let s = reduce(initial, { type: "open", target: { name: "Chat" }, sessionId: "s1", settings: {} });
  s = reduce(s, { type: "submit", text: "x", now: 0 });
  const mod = { id: "m1", title: "Summary", parts: [{ kind: "web" }], find: { say: "  In the top bar, right of the info button  " } };
  const shown = reduce(s, { type: "event", event: { type: "preview", mod } });
  assert.equal(shown.preview.where, "In the top bar, right of the info button");
  assert.equal(reduce(s, { type: "event", event: { type: "preview", mod: { ...mod, find: undefined } } }).preview.where, undefined);
  // The pulse cue for Morse's own parts isn't a step of the run: the screen stays.
  const after = reduce(shown, { type: "event", event: { type: "locate", overlayIds: ["a"] } });
  assert.equal(after.screen, "preview");
  // Both buttons are there: on the card and on each feature in the list.
  const overlay = readFileSync(path.join(SRC, "overlay", "Overlay.tsx"), "utf8");
  assert.match(overlay, /morse\.send\("morse:show"\)/);
  assert.match(overlay, /morse\.send\("morse:show", \{ modId: m\.id \}\)/);
});
