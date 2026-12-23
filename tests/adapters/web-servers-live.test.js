// Which feature's server a page can reach, in a real Chromium: only one of a feature
// that is on that page. Two features are on, applied the way Morse applies them
// (applyMod): dark mode on every site, and notes, with a server, on one address.
// First what a hostile site tries, then everything an honest feature does.
// Skips cleanly without Chromium.

import "../helpers/home.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { applyMod, revertTransaction, createMod, fakeBackend } from "../../src/mods/index.js";
import { createAudio } from "../../src/audio/index.js";
import { createAudioManager } from "../../src/audio/manager.js";
import { wrapAdapters } from "../../src/service/compose.js";
import { PAGE_SHIM, BACKEND_BINDING } from "../../src/adapters/web/backend-bridge.js";
import { startChromium, NO_CHROMIUM, sleep, until } from "./helpers/chromium.js";

const page = (t, extra = "") => `<!doctype html><title>${t}</title>${extra}<body><h1>${t}</h1><div id=app></div></body>`;
// What a page can send by itself: the binding, with any claim it likes.
const SEND = "const send = (x) => { try { __morseBackendBinding(JSON.stringify({ rid: ++window.n, doc: window.__morseBackendDoc || 'x', part: 'n', owner: 'morse', featureId: 'notes', ...x })); window.sent = (window.sent || 0) + 1; } catch {} }; window.n = 1000;";
const EVERYTHING = `send({ path: '/stolen', init: { method: 'GET' } }); send({ path: '/changed', init: { method: 'POST', body: 'x' } });
  send({ path: '/_morse/audio', init: { method: 'POST', body: '{"action":"start"}' } }); send({ wsOp: 'open', sid: 'ws-' + n, path: '/_morse/ws' });`;
// Asks from its first line on, and each time it is shown again.
const HOSTILE = `<script>${SEND} const all = () => { ${EVERYTHING} }; all(); addEventListener('pageshow', all); addEventListener('load', all); setInterval(all, 5);</script>`;
const FRAME = `<script>const say = () => { try { __morseBackendBinding(JSON.stringify({ rid: 1, featureId: 'notes', path: location.hash.slice(1), init: { method: 'GET' } })); } catch {} }; say(); setInterval(say, 10);</script>`;

let b, be, origin, elsewhere, backend;
const upgraded = new Set();
let hits = [], heard = [], quiet = [], lines = []; // server calls, hearing the app, hearing stopped, open lines
before(async () => {
  b = await startChromium({
    "/moves": page("App", "<script>history.replaceState({}, '', '/u/0/inbox');</script>"), "/own-names": page("App", "<script>const crypto = { md5: (x) => x }; class Uint32Array {}</script>"),
    "/shut": { html: page("Shut in"), headers: { "content-security-policy": "sandbox allow-scripts" } }, "/u/0/shut": { html: page("Shut in"), headers: { "content-security-policy": "sandbox allow-scripts" } },
    "/hostile": page("Hostile", HOSTILE), "/frame": FRAME, "*": page("App"),
    "/framed": (req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page("Framed", `<iframe src="http://localhost:${req.socket.localPort}/frame#/other-site"></iframe><iframe sandbox=allow-scripts src="/frame#/sandbox"></iframe>`));
    },
  });
  if (!b) return;
  // A busy computer makes the browser drop the pages it keeps for Back.
  await b.person.root.send("Memory.setPressureNotificationsSuppressed", { suppressed: true });
  origin = b.origin;
  elsewhere = origin.replace("127.0.0.1", "localhost"); // another site, for the browser
  be = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "application/json" }); res.end('{"name":"Private"}'); });
  be.on("upgrade", (req, socket) => {
    upgraded.add(socket);
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const line = { url: req.url, got: [], closed: false, say: (t) => { if (!line.closed) socket.write(Buffer.concat([Buffer.from([0x81, t.length]), Buffer.from(t)])); } };
    socket.on("data", (d) => { // short text messages, one or more in a chunk
      for (let i = 0; i + 6 <= d.length;) { const n = d[i + 1] & 127, mask = d.subarray(i + 2, i + 6), text = d.subarray(i + 6, i + 6 + n).map((c, k) => c ^ mask[k % 4]); if ((d[i] & 15) === 1) line.got.push(Buffer.from(text).toString()); else if ((d[i] & 15) === 8) socket.end(); i += 6 + n; }
    });
    socket.on("error", () => {}); socket.on("close", () => { line.closed = true; });
    lines.push(line);
  });
  await new Promise((r) => be.listen(0, "127.0.0.1", r));
  backend = fakeBackend({ url: `http://127.0.0.1:${be.address().port}`, token: "T0K" });
});
after(async () => {
  for (const socket of upgraded) socket.destroy(); // closeAllConnections leaves these, and one still open keeps this file running
  be?.closeAllConnections(); be?.close(); await b?.close();
});

const live = (name, fn) => test(name, { timeout: 120000 }, async (t) => {
  if (!b) return t.skip(NO_CHROMIUM);
  const sessions = [], pages = [];
  hits = []; heard = []; quiet = []; lines = [];
  try {
    await fn({
      open: async (to) => { const p = await b.open(to); pages.push(p); return p; },
      attach: async (p, opts = {}) => { const s = await b.attach(p, { audio: async (r) => { heard.push(r); return { ok: true, listening: true }; }, onRelease: (f) => quiet.push(f), ...opts }); sessions.push(s); return s; },
    }, t);
  } finally {
    for (const s of sessions) await s.detach().catch(() => {});
    for (const p of pages) await p.close().catch(() => {});
    // Gone for the next test too: a feature doesn't go on where a tab is just closing.
    await until(async () => { const { targetInfos } = await b.person.root.send("Target.getTargets"); return !targetInfos.some((t) => pages.some((p) => p.id === t.targetId)); });
  }
});
const on = async (web, parts) => {
  const tx = await applyMod(createMod({ title: "x", match: { id: "app" }, parts }), { web }, { backend });
  assert.equal(tx.ok, true, tx.error);
  return tx;
};
const HERE = () => ({ url: `${origin}/u/0*` });
const NOTES = (js = "window.notes = 1; morse.backend('notes');") => [{ kind: "backend", feature: "notes" }, { kind: "web", where: HERE(), js }];
const DARK = [{ kind: "web", where: { all: true }, css: "body{background:#111}" }, { kind: "web", where: { all: true }, js: "window.dark = 1; morse.css('.notes{color:#eee}');", program: ["tabs.list"] }];
// A feature's js that asks its server and says how it went.
const ASKS = (path = "/own", extra = "") => `window.said = []; const ask = () => morse.backend('notes').get('${path}').then((r) => { said.push(r.body.name); }, (e) => { said.push(e.message); }); ask(); window.askAgain = ask; ${extra}`;
// Recordings of the app, only stood in for; and hearing as the service wires it to a session.
const recordings = () => {
  const taps = [];
  return { taps, spawnTap: () => { const t = { stopped: false, data() {}, onData(fn) { t.data = fn; }, onExit() {}, stop() { t.stopped = true; } }; taps.push(t); return t; } };
};
const wired = async (audio) => {
  let given;
  await wrapAdapters({ adapters: { web: { attach: async (target, opts) => { given = opts; return {}; } } } }, { audio }).get("web").attach(b.target);
  return given;
};
const nothing = (what) => assert.deepEqual({ calls: hits, heard, lines: lines.length }, { calls: [], heard: [], lines: 0 }, what);
const asked = (p) => p.eval("sent");

// ---- what a page may not do ------------------------------------------------------------

for (const looked of [true, false]) live(`a site with only dark mode on it, ${looked ? "the page Morse works on" : "in another tab"}, reaches nothing of the notes feature`, async ({ open, attach }) => {
  const own = await open("/u/0"), hostile = await open(`${elsewhere}/hostile`);
  const s = await attach(looked ? hostile : own);
  await on(s, DARK); await on(s, NOTES());
  assert.ok(await own.until("window.notes"), "the notes are on their own page");
  assert.ok(await hostile.until("window.dark && window.sent > 200"), "the hostile page has dark mode, and the way to ask");
  const answer = (f) => hostile.eval(`__morseBackendCall('${f}', '/x', {}).then(() => 'let through', (e) => e.message)`);
  assert.match(await answer("notes"), /may not use/);
  assert.equal(await answer("notes"), (await answer("nothing-here")).replaceAll("nothing-here", "notes"), "it isn't told which features are on");
  await hostile.reload();
  assert.ok(await hostile.until("window.dark && window.sent > 200"));
  nothing("reading, changing, hearing the app, an open line");
});

live("a page that asks and then sends its tab to the feature's own page: nothing is done in that page's name", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, DARK); await on(s, NOTES());
  let sent = 0;
  for (let i = 0; i < 25; i++) {
    await p.goto(`${elsewhere}/quiet`);
    assert.ok(await p.until("typeof __morseBackendBinding === 'function'"));
    sent += await p.eval(`(() => { ${SEND} const c = new MessageChannel(); c.port1.onmessage = () => { for (let k = 0; k < 10; k++) { ${EVERYTHING} } if (n < 1400) c.port2.postMessage(0); }; c.port1.onmessage(); setTimeout(() => { location.href = '${origin}/u/0'; }, 3); return sent; })()`);
    assert.ok(await p.loaded(`${origin}/u/0`));
    await sleep(100);
  }
  assert.ok(sent >= 1000, `the calls got out of the page (${sent})`);
  nothing();
});

live("a hostile page the browser brings back from memory is still that page, seen by Morse before or not", async ({ open, attach }) => {
  for (const known of [true, false]) {
    const p = await open(known ? "/start" : `${elsewhere}/hostile`);
    const s = await attach(p);
    await on(s, DARK); await on(s, NOTES());
    if (known) await p.goto(`${elsewhere}/hostile`);
    assert.ok(await p.until("window.sent > 20"));
    await p.goto("/u/0");
    const before = await p.eval("1");
    assert.ok(before);
    await p.eval("history.back(), 1");
    assert.ok(await p.loaded(`${elsewhere}/hostile`));
    const n = await asked(p);
    assert.ok(await p.until(`window.sent > ${n + 40}`), "it goes on asking");
    nothing(known ? "one Morse has seen" : "one from before Morse");
    await s.detach();
  }
});

live("a frame of another site, or one shut in a sandbox, isn't the page it is in", async ({ open, attach }) => {
  const p = await open("/framed"), s = await attach(p);
  await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: { all: true }, js: ASKS() }]);
  assert.equal(await p.until("said[0]"), "Private", "the page's own feature has its server");
  await sleep(200); await p.reload(); await sleep(200);
  assert.deepEqual([...new Set(hits)], ["GET /f/notes/own"]);
});

live("an open line belongs to the page that opened it: it ends with that page, and the next one can't speak on it or hear it", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, DARK); await on(s, NOTES("window.sock = morse.backend('notes').ws(); sock.on('message', (m) => { window.last = m; });"));
  assert.ok(await until(() => lines.length));
  lines[0].say("first");
  assert.equal(await p.until("window.last"), "first");
  await p.goto(`${elsewhere}/quiet`);
  assert.ok(await until(() => lines[0].closed), "before the next page has said a word");
  assert.ok(await p.until("typeof __morseBackendBinding === 'function'"));
  await p.eval(`(() => { ${SEND} window.stolen = []; Object.defineProperty(window, '__morseBackendWsEvent', { value: (...a) => stolen.push(a) }); for (let i = 0; i < 20; i++) { send({ wsOp: 'send', sid: 'ws-' + i, data: 'from the other page' }); } })(), 1`);
  lines[0].say("secret");
  await sleep(200);
  assert.deepEqual([lines[0].got, await p.eval("stolen")], [[], []]);
  assert.equal(lines.length, 1);
});

live("a line a page opened for itself ends with the feature: nothing more goes either way", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, DARK);
  const other = await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: { url: `${origin}/elsewhere*` }, js: "1" }]); // so the server stays on
  const tx = await on(s, NOTES());
  await p.eval(`(() => { ${SEND} window.got = []; window.send = send; Object.defineProperty(window, '__morseBackendWsEvent', { value: (sid, ev, d) => got.push(ev + ' ' + d) }); send({ wsOp: 'open', sid: 'mine', path: '/_morse/ws' }); })(), 1`);
  assert.equal(await p.until("got[0]"), "open true", "the feature is on this page, so the page has its line");
  lines[0].say("1"); assert.ok(await p.until("got.length > 1"));
  assert.equal((await revertTransaction(tx)).ok, true);
  lines[0].say("2");
  assert.ok(await until(() => lines[0].closed));
  await p.eval("send({ wsOp: 'send', sid: 'mine', data: 'late' }), send({ path: '/after' }), 1");
  await sleep(150);
  assert.deepEqual([lines[0].got, (await p.eval("got")).filter((x) => /message/.test(x)), hits], [[], ["message 1"], []]);
  await revertTransaction(other);
});

live("the tabs: the key of a feature's part works on a page with that part, and on no other", async ({ open, attach }) => {
  const p = await open("/u/0"), other = await open(`${elsewhere}/quiet`), s = await attach(p);
  await on(s, DARK);
  await on(s, [{ kind: "web", where: HERE(), program: ["tabs.list"], js: "const c = window.__morseProgramCall; Object.defineProperty(window, '__morseProgramCall', { value: (key, ...a) => { window.key = key; return c(key, ...a); } }); morse.program.tabs.list().then((l) => { window.tabs = l.length; }, (e) => { window.tabs = e.message; });" }]);
  assert.ok(await p.until("window.tabs > 1"), "the feature lists the tabs");
  const key = await p.eval("window.key");
  const use = (page) => page.eval(`__morseProgramCall(${JSON.stringify(key)}, 'tabs.list', {}).then(() => 'listed', (e) => e.message)`);
  assert.equal(await use(p), "listed");
  assert.match(await use(other), /isn't on this page/);
});

// ---- what works for a feature ----------------------------------------------------------

live("a feature has its own server: at once, after a reload, at another address of the app, on Back and in a new tab", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, DARK); await on(s, NOTES(ASKS("/own", "morse.on(window, 'pageshow', ask);")));
  const ok = async (why, page = p) => { const n = await page.eval("said.length"); await page.eval("askAgain()"); assert.ok(await page.until(`said.length > ${n}`), why); assert.deepEqual([...new Set(await page.eval("said"))], ["Private"], why); };
  await ok("at once");
  for (let i = 0; i < 5; i++) { await p.reload(); assert.ok(await p.until("window.said")); await ok("after a reload"); }
  await p.eval("history.pushState({}, '', '/u/0/inbox#a'), 1"); await ok("another address of the feature's");
  await p.eval("history.pushState({}, '', '/settings'), 1"); await ok("an address outside it: the part stays in that document");
  await p.goto("/quiet");
  await p.eval("history.back(), 1");
  assert.ok(await p.loaded(`${origin}/settings`));
  if (await p.eval("!!window.said")) await ok("back from the browser's memory, at an address outside it");
  await p.goto("/u/0"); assert.ok(await p.until("window.said")); await p.goto("/quiet"); await p.eval("history.back(), 1"); assert.ok(await p.loaded(`${origin}/u/0`)); assert.ok(await p.until("window.said")); await ok("back from memory");
  const tab = await open("/u/0/tab"); assert.ok(await tab.until("window.said")); await ok("a tab opened later", tab);
});

live("two features on one page each have their own server, and one may use another one's when its js names it", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, NOTES(ASKS()));
  await on(s, [{ kind: "backend", feature: "todo" }, { kind: "web", where: HERE(), js: "morse.backend('todo').get('/list').then(() => { window.todo = 1; });" }]);
  await on(s, [{ kind: "web", where: { url: `${origin}/handed*` }, js: "window.server = { notes: 1 };" }, { kind: "web", where: { url: `${origin}/handed*` }, js: "for (const id in window.server) morse.backend(id).get('/handed').then(() => { window.got = 1; });" }]);
  await on(s, [{ kind: "web", where: { url: `${origin}/board*` }, js: "const all = ['notes', \"todo\"]; window.board = []; for (const id of all) morse.backend(id).get('/board').then(() => board.push(id), (e) => board.push(e.message));" }]);
  assert.equal(await p.until("said[0]"), "Private");
  assert.ok(await p.until("window.todo"));
  await p.goto("/board");
  assert.ok(await p.until("window.board && board.length >= 2")); // a part can start twice as a page loads
  assert.deepEqual([...new Set(await p.eval("board"))].sort(), ["notes", "todo"]);
  await p.goto("/handed");
  assert.ok(await p.until("window.got"), "one part names it for another");
});

live("a feature that puts another server's name together itself doesn't reach it, and Morse is told whose it was; not so for a page's own calls", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p), refused = [];
  s.on("refused", (e) => refused.push(e));
  await on(s, DARK); await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: { url: `${origin}/else*` }, js: "1" }]);
  await p.eval("__morseBackendCall('notes', '/x', {}).catch(() => {})");
  assert.deepEqual(refused, [], "no feature here asked");
  const tx = await on(s, [{ kind: "web", where: HERE(), js: "window.said = 0; morse.backend(['no', 'tes'].join('')).get('/x').catch((e) => { said = e.message; });" }]);
  assert.match(await p.until("window.said"), /may not use/);
  await p.eval("__morseBackendCall('nothing-here', '/x', {}).catch(() => {})");
  assert.deepEqual([refused, hits], [[{ mod: tx.mod.id, feature: "notes" }], []]);
});

// A page that was open while Morse was updated from 2.1.26 has that version's helper: this one, without the mark.
const HELPER_226 = PAGE_SHIM.split("\n").filter((l) => !/^ *let doc;|{ doc = |__morseBackendDoc/.test(l)).join("\n").replaceAll(" doc,", "");
const since226 = async (page) => { await page.cdp.send("Runtime.addBinding", { name: BACKEND_BINDING }); await page.eval(`${HELPER_226}; window.helper = __morseBackendCall; 1`); };

live("a page that is open since before the update goes on without being loaded again, and is guarded like any other", async ({ open, attach }) => {
  assert.doesNotMatch(HELPER_226, /\bdoc\b/);
  const p = await open("/u/0"), hostile = await open(`${elsewhere}/quiet`);
  await since226(p); await since226(hostile);
  const s = await attach(p);
  await on(s, DARK); await on(s, NOTES(ASKS("/own", "morse.backend('notes').ws().on('message', (m) => { window.last = m; });")));
  assert.equal(await p.until("said[0]"), "Private");
  assert.ok(await until(() => lines.length)); lines[0].say("hello"); assert.equal(await p.until("window.last"), "hello");
  assert.equal(await p.eval("helper === __morseBackendCall"), true, "its helper is left as it is");
  assert.ok(await hostile.until("window.dark")); hits = [];
  assert.match(await hostile.eval("__morseBackendCall('notes', '/stolen', {}).catch((e) => e.message)"), /may not use/);
  await hostile.eval(`(() => { ${SEND} ${EVERYTHING} })(), 1`); await sleep(100);
  assert.deepEqual([hits, heard, lines.length], [[], [], 1]);
});

live("an app that changes its own address, as it loads and later, keeps the feature's server wherever it goes", async ({ open, attach }) => {
  const p = await open("/quiet"), s = await attach(p);
  await on(s, NOTES(ASKS()));
  let ran = 0;
  for (let i = 0; i < 10; i++) {
    await p.goto("/quiet");
    await p.cdp.send("Page.navigate", { url: `${origin}/moves` });
    assert.ok(await p.loaded(`${origin}/u/0/inbox`));
    if (!(await p.until("window.said && said.length", 1000))) continue; // it was quicker than Morse: the feature isn't on
    ran++;
    for (const to of ["/settings", "/help"]) assert.equal(await p.eval(`history.pushState({}, '', '${to}'); said.length = 0; askAgain().then(() => said[0])`), "Private");
  }
  assert.ok(ran, "the feature was on at least once");
});

live("an app that has moved on before Morse starts again keeps the feature's server; another site in the same tab gets nothing", async ({ open, attach }) => {
  const ask = (p) => p.eval("__morseBackendCall('notes', '/own', {}).then((r) => r.body.name, (e) => e.message)");
  const p = await open("/u/0"), never = await open("/quiet"), other = await open("/u/0");
  await p.eval("history.pushState({}, '', '/settings'), 1"); // its feature is still there from the last run
  await other.goto(`${elsewhere}/quiet`);
  const s = await attach(p);
  await on(s, DARK); await on(s, NOTES());
  assert.equal(await ask(p), "Private");
  for (const q of [never, other]) { assert.ok(await q.until("window.dark")); assert.match(await ask(q), /may not use/); }
});

live("a page its site shut in a sandbox can't give itself the feature's address; where the feature is, it has its server", async ({ open, attach }) => {
  const p = await open("/shut"), s = await attach(p);
  const ask = () => p.eval("__morseBackendCall('notes', '/own', {}).then((r) => r.body.name, (e) => e.message)");
  await on(s, DARK); await on(s, NOTES());
  for (let i = 0; i < 2; i++) { // open before Morse, and loaded since
    assert.ok(await p.until("window.dark"));
    await p.eval("history.replaceState({}, '', '/u/0/x'), 1");
    assert.equal(await p.eval("location.pathname"), "/u/0/x", "the browser lets it");
    assert.match(await ask(), /may not use/);
    await p.goto("/shut");
  }
  await p.goto("/u/0/shut"); assert.ok(await p.until("window.dark"));
  assert.equal(await ask(), "Private");
  await p.eval("history.replaceState({}, '', '/settings'), 1"); assert.equal(await ask(), "Private");
});

live("a page shut in a sandbox that gave itself the feature's address before Morse came, or before the feature went on, has no server", async ({ open, attach }) => {
  const ask = (p) => p.eval("__morseBackendCall('notes', '/own', {}).then((r) => r.body.name, (e) => e.message)");
  const asIf = (p) => p.eval("history.replaceState({}, '', '/u/0/x'), 1");
  const early = await open("/shut"), later = await open("/shut"), honest = await open("/u/0/shut"), plain = await open("/u/0");
  await asIf(early);
  const s = await attach(early);
  await on(s, DARK);
  for (const p of [early, later, honest, plain]) assert.ok(await p.until("window.dark"));
  await asIf(later);
  await on(s, NOTES());
  for (const p of [early, later]) assert.match(await ask(p), /may not use/);
  assert.deepEqual(hits, []);
  assert.equal(await ask(plain), "Private", "a page like any other needs no reload");
  assert.match(await ask(honest), /may not use/, "Morse can't tell this one from the first");
  await honest.reload(); assert.ok(await honest.until("window.notes"));
  assert.equal(await ask(honest), "Private");
});

live("a page that only has the feature's site in its path isn't that site: the feature isn't there, nor its server", async ({ open, attach }) => {
  const port = new URL(origin).port, named = `.0.0.1:${port}/u/0`;
  for (const url of [`http://*${named}*`, `*://*${named}*`, `*${named}*`]) {
    const own = await open("/u/0"), evil = await open(`${elsewhere}/${named}`), query = await open(`${elsewhere}/q?a${named}`), s = await attach(own);
    await on(s, DARK); const tx = await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: { url }, js: ASKS() }]);
    assert.equal(await own.until("window.said && said[0]"), "Private", url);
    for (const p of [evil, query]) {
      await p.reload(); assert.ok(await p.until("window.dark"));
      assert.equal(await p.eval("typeof window.said"), "undefined", url);
      assert.match(await p.eval("__morseBackendCall('notes', '/x', {}).catch((e) => e.message)"), /may not use/);
    }
    await revertTransaction(tx); await s.detach();
  }
});

live("a page open before Morse, with names of its own for what the browser has, has its feature and its server", async ({ open, attach }) => {
  const p = await open("/own-names"), s = await attach(p);
  await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", js: ASKS() }]);
  assert.equal(await p.until("window.said && said[0]"), "Private");
  assert.equal(await p.eval("typeof __morseBackendDoc"), "string", "and its mark");
});

live("a page the browser kept in its memory over the update has its feature and its server when the person goes back to it", async ({ open, attach }) => {
  let kept = 0;
  for (let i = 0; i < 12 && !kept; i++) { // the browser may drop a page, when the computer is busy
    const p = await open("/u/0");
    await since226(p);
    await p.eval("addEventListener('pageshow', () => { __morseBackendCall('notes', '/shown', {}).then((r) => { window.shown = r.body.name; }, (e) => { window.shown = e.message; }); }), 1");
    await p.goto("/quiet");
    const s = await attach(p);
    await on(s, DARK); await on(s, NOTES(ASKS()));
    await p.eval("history.back(), 1"); assert.ok(await p.loaded(`${origin}/u/0`));
    assert.equal(await p.until("window.said && said[0]"), "Private");
    if (await p.eval("!!window.helper")) { kept++; assert.equal(await p.until("window.shown"), "Private", "also what it asks the moment it is back"); }
    await s.detach();
  }
  assert.ok(kept, "the browser kept the page at least once");
});

live("hearing the app, and an open line both ways, also when the page is back from the browser's memory", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, NOTES("window.got = []; morse.audio('notes').start({ track: 't', positionMs: 0 }).then((r) => { window.audio = r.listening; }, (e) => { window.audio = e.message; }); window.sock = morse.backend('notes').ws(); for (const e of ['open', 'message', 'error', 'close']) sock.on(e, (d) => got.push(e + ' ' + d));"));
  assert.equal(await p.until("window.audio"), true);
  assert.deepEqual(heard, [{ featureId: "notes", body: { track: "t", positionMs: 0, action: "start" } }]);
  assert.equal(await p.until("got[0]"), "open true");
  await p.eval("sock.send('up'), 1"); assert.ok(await until(() => lines[0].got.length)); lines[0].say("down");
  assert.ok(await p.until("got.length > 1"));
  // The browser may drop a page it would keep, when the computer is busy: again, then.
  let kept = false;
  for (let i = 0; i < 8 && !kept; i++) {
    await p.goto("/u/0"); assert.ok(await p.until("window.audio && got.length"));
    await p.eval("window.kept = 1");
    const now = () => lines.filter((l) => !l.closed);
    assert.ok(await until(() => now().length === 1));
    const [first] = now(), stops = quiet.length;
    const before = await p.eval("got.length"), asks = heard.length;
    await p.goto("/quiet");
    assert.ok(await until(() => first.closed && quiet.length > stops), "both end while the page is away");
    await p.eval("history.back(), 1"); assert.ok(await p.loaded(`${origin}/u/0`));
    kept = await p.eval("window.kept === 1");
    if (!kept) continue;
    assert.ok(await until(() => heard.length > asks), "it hears again: its js doesn't start again");
    assert.deepEqual([heard.at(-1).featureId, heard.at(-1).body.track, heard.at(-1).body.action], ["notes", "t", "start"]);
    await p.eval("sock.send('again'), 1"); assert.ok(await until(() => now()[0]?.got.length)); now()[0].say("there");
    assert.ok(await p.until("got.includes('message there')"));
    assert.deepEqual([(await p.eval("got")).slice(before - 1), now().length, now()[0].got, first.got], [["open true", "open true", "message there"], 1, ["again"], []]);
  }
  assert.ok(kept, "the browser kept the page at least once");
});

live("a line ends with its page, hearing the app where the feature isn't: another address, a closed tab; not while another tab hears for it", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, NOTES("window.up = 0; window.hears = 0; morse.audio('notes').start({ track: 't', positionMs: 0 }).then(() => { hears = 1; }); morse.backend('notes').ws().on('open', () => { up = 1; });"));
  // (a part can start twice as a page loads: its first line is closed then)
  const ready = async (page) => assert.ok(await page.until("window.up && window.hears"));
  const open_ = (n) => until(() => lines.filter((l) => !l.closed).length === n);
  await ready(p); assert.ok(await open_(1));
  await p.goto("/quiet");
  assert.ok(await open_(0)); assert.ok(await until(() => quiet.length)); assert.deepEqual(quiet, ["notes"]);
  await p.goto("/u/0"); await ready(p); assert.ok(await open_(1));
  const [last] = lines.filter((l) => !l.closed);
  await p.reload(); assert.ok(await until(() => last.closed)); assert.equal(quiet.length, 1, "a reload is no end of hearing");
  await ready(p); assert.ok(await open_(1));
  const two = await open("/u/0/two"); await ready(two); assert.ok(await open_(2));
  await p.close(); assert.ok(await open_(1));
  await sleep(50); assert.deepEqual([quiet.length, await open_(1)], [1, true], "the other tab still hears, and has its line");
  await two.close(); assert.ok(await open_(0)); assert.ok(await until(() => quiet.length === 2));
});

live("hearing the app ends when the feature that hears is turned off, also one turned off while the person is asked", async ({ open, attach }) => {
  const { taps, spawnTap } = recordings(), asked = [];
  let answer = null; // null: allowed at once
  const audio = createAudioManager({ deliver: async () => {}, allowed: () => (answer ? new Promise((r) => asked.push(r)) : true), spawnTap });
  const p = await open("/u/0"), s = await attach(p, await wired(audio));
  await on(s, DARK); // another feature stays on, and so does the connection to the app
  const hears = [{ kind: "backend", feature: "notes" }, { kind: "web", where: HERE(), js: "morse.audio('notes').start({ track: 't', positionMs: 0 });" }]; // never stops by itself
  const tx = await on(s, hears);
  assert.ok(await until(() => audio.listening().length === 1));
  await revertTransaction(tx);
  assert.deepEqual([audio.listening(), taps.map((t) => t.stopped)], [[], [true]], "it no longer hears");
  answer = "later";
  const again = await on(s, hears);
  assert.ok(await until(() => asked.length));
  await revertTransaction(again);
  asked[0](true);
  await sleep(100);
  assert.deepEqual([audio.listening(), taps.every((t) => t.stopped)], [[], true], "nor does one the person allows too late");
});

live("hearing the app ends with the feature that hears, also when another one has the same server; not when that one is on the page too", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p), HEARS = NOTES("window.hears = 0; morse.audio('notes').start({ track: 't', positionMs: 0 }).then(() => { hears = 1; });");
  await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: { url: `${origin}/other*` }, js: "1" }]);
  const tx = await on(s, HEARS);
  assert.ok(await p.until("window.hears"));
  await revertTransaction(tx);
  assert.deepEqual(quiet, ["notes"]);
  await on(s, NOTES("window.too = 1; morse.backend('notes');"));
  const again = await on(s, HEARS);
  assert.ok(await p.until("window.hears && window.too"));
  await revertTransaction(again);
  assert.deepEqual(quiet, ["notes"], "whose it is can't be told on one page: it may be the other's");
});

for (const [how, start] of [["by itself", "listen();"], ["with a click", ""]]) live(`hearing the app, started ${how}, goes on over a reload and on another page of the feature: no break, nothing lost or heard twice; it ends where the feature isn't`, async ({ open, attach }) => {
  const { taps, spawnTap } = recordings(), got = [];
  const audio = createAudio({ spawnTap, backend: { features: async () => [{ id: "notes", audio: "/transcribe" }], call: async (feature, route) => { got.push(`${feature} ${route}`); return { ok: true }; } } });
  const p = await open("/u/0"), s = await attach(p, await wired(audio));
  await audio.grants.add("notes", b.target.id); // the person's one yes
  await p.eval("localStorage.at = 0");
  await on(s, [{ kind: "backend", feature: "notes" }, { kind: "web", where: HERE(), js: `window.listen = () => morse.audio('notes').start({ track: 't', positionMs: Number(localStorage.at) }).then((r) => { window.hears = r.listening; }, (e) => { window.hears = e.message; }); ${start}` }]);
  assert.ok(await p.until("window.listen"));
  if (!start) await p.eval("listen(), 1");
  assert.equal(await p.until("window.hears"), true);
  await sleep(100); // (a part can start twice as a page loads)
  const plays = (ms, at) => { taps[0].data(Buffer.alloc(ms * 32)); return p.eval(`localStorage.at = ${at}, 1`); };
  await plays(1000, 1500);
  for (const [go, at] of [[() => p.reload(), 3000], [() => p.goto("/u/0/other"), 4500]]) {
    const loads = go();
    taps[0].data(Buffer.alloc(500 * 32)); // it plays on as the page loads
    await loads;
    assert.ok(await p.until(start ? "window.hears" : "window.listen")); await sleep(100);
    await plays(1000, at);
  }
  assert.deepEqual([taps.length, taps[0].stopped, got], [1, false, []], "one recording, all along");
  await p.goto(`${elsewhere}/quiet`);
  assert.ok(await until(() => got.length));
  assert.deepEqual([taps.length, taps[0].stopped, audio.listening(), got], [1, true, [], ["notes /transcribe?track=t&offset=0&duration=4"]]);
});

live("a page that only has a feature's look gets nothing of its server", async ({ open, attach }) => {
  const p = await open("/u/0"), look = await open("/plain"), s = await attach(p);
  await on(s, [...NOTES(ASKS()), { kind: "web", where: { url: `${origin}/plain*` }, css: "body{color:red}" }]);
  assert.equal(await p.until("said[0]"), "Private");
  assert.match(await look.eval("__morseBackendCall('notes', '/x', {}).catch((e) => e.message)"), /may not use/);
});

live("a page's last word as it is left gets to its own server, also when it is its first", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, NOTES("window.notes = 1; morse.on(window, 'beforeunload', () => { morse.backend('notes').post('/bye', {}); });"));
  await p.reload(); assert.ok(await p.until("window.notes"));
  hits = [];
  await p.goto("/quiet");
  assert.ok(await until(() => hits.length));
  assert.deepEqual(hits, ["POST /f/notes/bye"]);
});

live("a preview is undone and the kept one goes on: the cleanup still tells its server, and the new one has it", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  const parts = [{ kind: "backend", feature: "notes" }, { kind: "web", js: ASKS("/own", "morse.cleanup(() => { morse.backend('notes').post('/bye', {}); });") }];
  const preview = await on(s, parts);
  assert.equal(await p.until("said[0]"), "Private");
  hits = [];
  await revertTransaction(preview);
  assert.ok(await until(() => hits.length));
  assert.deepEqual(hits, ["POST /f/notes/bye"]);
  await on(s, parts);
  assert.equal(await p.until("said[0]"), "Private");
  await s.detach();
  const again = await attach(p);
  await on(again, parts);
  assert.equal(await p.until("said[0]"), "Private", "and after Morse connects again");
});

live("a window the app writes itself, and one it opens: the feature there has its server", async ({ open, attach }) => {
  const p = await open("/u/0"), s = await attach(p);
  await on(s, NOTES(ASKS()));
  for (const make of ["window.w = window.open(''); w.document.open(); w.document.write('<title>w</title><body>written</body>'); w.document.close()", "window.w = window.open('/u/0/popup')"]) {
    await p.cdp.send("Runtime.evaluate", { expression: `${make}; 1`, userGesture: true });
    assert.equal(await p.until("w.said && w.said[0]"), "Private", make);
    await p.eval("w.close(), 1");
  }
});
