import { test } from "node:test";
import assert from "node:assert/strict";
import {
  portFromCommandLine, userDataDirFromCommandLine, readDevToolsActivePort, discoverEndpoint,
  buildRelaunch, defaultUserDataDirs, pickFreePort, linuxArgv, splitTitle, windowsArgv, darwinArgv,
} from "../../src/adapters/web/discovery.js";
import { primaryTarget, isChromium } from "../../src/adapters/web/index.js";
import { runNowSource, onNewDocumentSource, offSource } from "../../src/adapters/web/kit.js";
import { createBackendBridge, featureUrl, BACKEND_BINDING } from "../../src/adapters/web/backend-bridge.js";
import { createDocuments } from "../../src/adapters/web/documents.js";
import { namesServer, buildsNames } from "../../src/adapters/web/index.js";

test("portFromCommandLine: joined and split forms; 0 is not a usable port", () => {
  assert.equal(portFromCommandLine("/opt/App/app --remote-debugging-port=9222 --x"), 9222);
  assert.equal(portFromCommandLine("app --remote-debugging-port 9333"), 9333);
  assert.equal(portFromCommandLine("app --remote-debugging-port=0"), null);
  assert.equal(portFromCommandLine("app --remote-debugging-portx=1"), null);
  assert.equal(portFromCommandLine("app --other"), null);
});

test("userDataDirFromCommandLine: unquoted paths with spaces run to the next switch", () => {
  assert.equal(userDataDirFromCommandLine("app --user-data-dir=/tmp/x --foo"), "/tmp/x");
  assert.equal(userDataDirFromCommandLine("/Applications/Foo.app/Contents/MacOS/Foo --user-data-dir=/Users/me/Library/Application Support/Foo --flag"), "/Users/me/Library/Application Support/Foo");
  assert.equal(userDataDirFromCommandLine('app --user-data-dir="C:\\Users\\me\\App Data" --x'), "C:\\Users\\me\\App Data");
  assert.equal(userDataDirFromCommandLine("app"), null);
});

test("readDevToolsActivePort", () => {
  assert.deepEqual(readDevToolsActivePort("/tmp/x", { read: () => "9411\n/devtools/browser/abc\n" }), { port: 9411, wsPath: "/devtools/browser/abc" });
  assert.equal(readDevToolsActivePort("/tmp/x", { read: () => { throw new Error("no file"); } }), null);
});

const target = { pid: 4242, name: "App", exe: "/opt/App/app", platform: "linux" };

test("discoverEndpoint: a port on the command line counts only when it answers", async () => {
  const ok = await discoverEndpoint(target, {
    argv: ["/opt/App/app", "--remote-debugging-port=9500"], dirs: [],
    version: async p => (p === 9500 ? { wsUrl: "ws://127.0.0.1:9500/devtools/browser/u" } : null),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.port, 9500);
  assert.equal(ok.wsUrl, "ws://127.0.0.1:9500/devtools/browser/u");

  const dead = await discoverEndpoint(target, { argv: ["/opt/App/app", "--remote-debugging-port=9500"], dirs: [], version: async () => null, relaunchPort: 9555 });
  assert.equal(dead.ok, false);
  assert.equal(dead.needsRelaunch, true);
});

test("discoverEndpoint: a stale DevToolsActivePort (another browser now on that port) is not used", async () => {
  const read = () => "9600\n/devtools/browser/OLD\n";
  const opts = { argv: ["/opt/App/app"], dirs: ["/home/me/.config/App"], read, relaunchPort: 9555 };
  const stale = await discoverEndpoint(target, { ...opts, version: async () => ({ wsUrl: "ws://127.0.0.1:9600/devtools/browser/NEW" }) });
  assert.equal(stale.ok, false, "wsPath mismatch means it isn't this app's endpoint");
  const live = await discoverEndpoint(target, { ...opts, version: async () => ({ wsUrl: "ws://127.0.0.1:9600/devtools/browser/OLD" }) });
  assert.equal(live.ok, true);
  assert.equal(live.port, 9600);
});

test("relaunch plan: exact argv on Linux, our port added, debugging/origin switches dropped", async () => {
  const ep = await discoverEndpoint(target, {
    argv: ["/opt/App/app", "/opt/App/resources/app.asar", "--foo", "--remote-allow-origins=*", "--remote-debugging-port=1"],
    dirs: [], version: async () => null, relaunchPort: 9555,
  });
  assert.equal(ep.relaunch.exe, "/opt/App/app");
  assert.deepEqual(ep.relaunch.args, ["/opt/App/resources/app.asar", "--foo", "--remote-debugging-port=9555"]);

  // From a bare command line string (no argv), only switches are carried over.
  const mac = buildRelaunch({ exe: "/Applications/Foo.app/Contents/MacOS/Foo" }, { cmd: "/Applications/Foo.app/Contents/MacOS/Foo --lang=en --remote-debugging-pipe", port: 9001 });
  assert.deepEqual(mac.args, ["--lang=en", "--remote-debugging-port=9001"]);
});

// Chromium rewrites its process title on Linux: /proc/<pid>/cmdline is then
// one space-joined string. Read as one argument, a relaunch lost every switch
// (seen for real: the reopened browser had no --no-sandbox or --user-data-dir
// and exited at once).
test("linuxArgv: a rewritten process title is split back into the app's arguments", () => {
  const files = new Set(["/opt/chromium/chrome", "/home/a b/profile", "/home/a b"]);
  const exists = (p) => files.has(p);
  const title = "/opt/chromium/chrome --no-sandbox --user-data-dir=/home/a b/profile --window-size=1500,920 http://127.0.0.1:8080/ https://example.com/x";
  const argv = linuxArgv(4242, () => Buffer.from(title + "\0"), exists);
  assert.deepEqual(argv, ["/opt/chromium/chrome", "--no-sandbox", "--user-data-dir=/home/a b/profile", "--window-size=1500,920", "http://127.0.0.1:8080/", "https://example.com/x"]);
  // An exact argv (NUL-separated) is kept as it is.
  assert.deepEqual(linuxArgv(4242, () => Buffer.from("/opt/My App/app\0--x\0"), exists), ["/opt/My App/app", "--x"]);
  // An executable path with a space in it.
  assert.deepEqual(splitTitle("/opt/My App/app --flag=1 file.txt", (p) => p === "/opt/My App/app"), ["/opt/My App/app", "--flag=1", "file.txt"]);
  // And the relaunch plan built from it keeps every switch.
  const plan = buildRelaunch({ exe: "/opt/chromium/chrome" }, { argv, port: 9333 });
  assert.deepEqual(plan.args, [...argv.slice(1), "--remote-debugging-port=9333"]);
});

// macOS: ps joins the arguments with spaces. Taking only the --switches lost
// the page the browser was opened with, so the reopened browser came back on
// its new-tab page (seen on the macOS runner: the e2e reopen test found no
// http page). The line is split back like a rewritten Linux title.
test("discoverEndpoint on macOS: the relaunch keeps the page and file arguments, not just the switches", async () => {
  const exe = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const files = new Set(["/Users/A B", "/Users/A B/notes.html", "/var/T/profile"]);
  const cmd = `${exe} --headless=new --user-data-dir=/var/T/profile /Users/A B/notes.html http://127.0.0.1:5000/ --remote-debugging-port=0`;
  const r = await discoverEndpoint({ pid: 9, exe, name: "Google Chrome for Testing", platform: "darwin" },
    { platform: "darwin", commandLine: cmd, exists: (p) => files.has(p), version: async () => null, dirs: [], relaunchPort: 9555 });
  assert.equal(r.relaunch.exe, exe);
  assert.deepEqual(r.relaunch.args, ["--headless=new", "--user-data-dir=/var/T/profile", "/Users/A B/notes.html", "http://127.0.0.1:5000/", "--remote-debugging-port=9555"]);
  // Relative names are never joined (their folder, the current one, always exists).
  assert.deepEqual(darwinArgv("/bin/app a.txt b.txt", "/bin/app", (p) => p === "."), ["/bin/app", "a.txt", "b.txt"]);
  assert.equal(darwinArgv(""), null);
});

test("pickFreePort gives a bindable loopback port", async () => {
  const p = await pickFreePort();
  assert.ok(Number.isInteger(p) && p > 0);
});

test("defaultUserDataDirs: per platform", () => {
  assert.ok(defaultUserDataDirs("Slack", "darwin", { home: "/Users/me" }).includes("/Users/me/Library/Application Support/Slack"));
  assert.ok(defaultUserDataDirs("Slack", "linux", { home: "/home/me", env: {} }).includes("/home/me/.config/Slack"));
  assert.ok(defaultUserDataDirs("Slack", "win32", { home: "C:\\Users\\me", env: {} }).includes("C:\\Users\\me\\AppData\\Roaming\\Slack"));
  assert.deepEqual(defaultUserDataDirs(null, "linux"), []);
});

test("isChromium: WebKit-based Tauri off Windows has no CDP; WebView2 on Windows does", () => {
  assert.equal(isChromium({ kind: "electron" }), true);
  assert.equal(isChromium({ kind: "browser", runtimes: [{ type: "chromium" }] }), true);
  assert.equal(isChromium({ kind: "tauri", platform: "darwin" }), false);
  assert.equal(isChromium({ kind: "tauri", platform: "linux" }), false);
  assert.equal(isChromium({ kind: "webview", runtimes: [{ type: "webview2" }], platform: "win32" }), true);
  assert.equal(isChromium({ kind: "native" }), false);
});

test("primaryTarget: the page the window shows; skips internal/blank", () => {
  const targets = [
    { id: "a", type: "page", url: "devtools://x", title: "DevTools" },
    { id: "b", type: "background_page", url: "chrome-extension://y" },
    { id: "c", type: "page", url: "about:blank" },
    { id: "d", type: "page", url: "https://one.example/", title: "One" },
    { id: "e", type: "page", url: "https://two.example/", title: "Two" },
  ];
  assert.equal(primaryTarget(targets).id, "d");
  assert.equal(primaryTarget(targets, { windowTitle: "Two - Google Chrome" }).id, "e", "the active tab's title is in the window title");
  assert.equal(primaryTarget([{ id: "x", type: "page", url: "app://tunes/" }]).id, "x");
  assert.equal(primaryTarget([]), null);
});

test("kit sources: new-document runs are top-frame only; ids are quoted safely", () => {
  assert.match(onNewDocumentSource("p1", { kind: "css", css: "x" }), /^if \(globalThis\.top === globalThis\)/);
  assert.match(onNewDocumentSource("p1", { kind: "js", js: "1" }), /whenReady/);
  const tricky = 'a"); alert(1); ("';
  assert.ok(runNowSource(tricky, { kind: "css", css: "</style>" }).includes(JSON.stringify(tricky)));
  assert.match(offSource("m1"), /off\("m1"\)/);
});

test("featureUrl: only paths under /f/<feature>/ on the backend's origin", () => {
  const base = "http://127.0.0.1:7777";
  assert.equal(featureUrl(base, "export", "rows?x=1"), "http://127.0.0.1:7777/f/export/rows?x=1");
  assert.equal(featureUrl(base, "export", "/a/b"), "http://127.0.0.1:7777/f/export/a/b");
  assert.equal(featureUrl(base, "export", "//evil/x"), "http://127.0.0.1:7777/f/export/evil/x", "leading slashes are feature-relative, not protocol-relative");
  for (const bad of ["../../features/x", "a/../../../features", "%2e%2e/features", "..%2Ffeatures", "http://evil/x", "..\\..\\features"]) {
    assert.throws(() => featureUrl(base, "export", bad), /isn't allowed/, bad);
  }
  assert.throws(() => featureUrl(base, "../x", "y"), /not a feature id/);
});

// A fetch Response stand-in.
function reply(body, type = "application/json", status = 200) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return { ok: status < 400, status, headers: new Headers({ "content-type": type }), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
}

function fakeSession() {
  return {
    handlers: {}, sent: [],
    on(ev, fn) { this.handlers[ev] = fn; return () => { delete this.handlers[ev]; }; },
    async send(method, params) { this.sent.push({ method, params }); return method === "Page.addScriptToEvaluateOnNewDocument" ? { identifier: "7" } : {}; },
    async call(payload, executionContextId = 3) {
      const answers = () => this.sent.filter(s => s.method === "Runtime.evaluate" && /__morseBackendResolve\(/.test(s.params.expression));
      const before = answers().length;
      this.handlers["Runtime.bindingCalled"]({ name: BACKEND_BINDING, payload: JSON.stringify(payload), executionContextId });
      for (let i = 0; i < 200 && answers().length === before; i++) await new Promise(r => setTimeout(r, 5));
      const e = answers().pop();
      return { result: JSON.parse(/__morseBackendResolve\(\d+, (.*)\)$/s.exec(e.params.expression)[1]), contextId: e.params.contextId };
    },
  };
}

test("backend bridge: refuses features no mod declared; grant/release; no endpoint ⇒ clear error", async () => {
  const s = fakeSession();
  let fetched = 0;
  const bridge = createBackendBridge(s, { fetchImpl: async () => { fetched++; return reply("{}"); } });
  await bridge.install();
  assert.match((await s.call({ rid: 1, featureId: "f", path: "x" })).result.error, /may not use/);
  const release = bridge.grant("f");
  assert.match((await s.call({ rid: 2, featureId: "f", path: "x" })).result.error, /No Morse Backend/);
  release();
  assert.deepEqual(bridge.allowed(), []);
  assert.equal(fetched, 0);
});

test("backend bridge: token added in Node, page's auth headers dropped, answer goes to the calling context", async () => {
  const s = fakeSession();
  let got = null;
  const fetchImpl = async (url, init) => { got = { url, init }; return reply(JSON.stringify({ ok: 1 })); };
  const bridge = createBackendBridge(s, { endpoint: { url: "http://127.0.0.1:7777", token: "T0K" }, fetchImpl });
  await bridge.install();
  const r1 = bridge.grant("export"), r2 = bridge.grant("export");
  const { result, contextId } = await s.call({ rid: 5, featureId: "export", path: "rows", init: { method: "post", headers: { Authorization: "Bearer page", Cookie: "c", "x-a": "1" }, body: "{}" } }, 9);
  assert.equal(got.url, "http://127.0.0.1:7777/f/export/rows");
  assert.equal(got.init.method, "POST");
  assert.deepEqual(got.init.headers, { "x-a": "1", authorization: "Bearer T0K" });
  assert.deepEqual(result, { ok: true, status: 200, contentType: "application/json", body: { ok: 1 } });
  assert.equal(contextId, 9);
  r1();
  assert.deepEqual(bridge.allowed(), ["export"], "still granted by the second holder");
  r2();
  assert.deepEqual(bridge.allowed(), []);
  await bridge.dispose();
  assert.ok(s.sent.some(x => x.method === "Page.removeScriptToEvaluateOnNewDocument" && x.params.identifier === "7"));
  assert.ok(s.sent.some(x => x.method === "Runtime.removeBinding"));
});

test("backend bridge: query strings reach the feature (long-poll feed); bytes cross both ways", async () => {
  const s = fakeSession();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/_morse/events")) return reply(JSON.stringify({ events: [], next: 3 }));
    return reply(Buffer.from([0, 1, 2, 255]), "audio/mpeg");
  };
  const bridge = createBackendBridge(s, { endpoint: { url: "http://127.0.0.1:7777", token: "T" }, fetchImpl });
  await bridge.install();
  bridge.grant("lyrics");
  const feed = await s.call({ rid: 1, featureId: "lyrics", path: "/_morse/events?since=2&wait=25000&channel=a%2Fb" });
  assert.equal(calls[0].url, "http://127.0.0.1:7777/f/lyrics/_morse/events?since=2&wait=25000&channel=a%2Fb");
  assert.deepEqual(feed.result.body, { events: [], next: 3 });
  const up = await s.call({ rid: 2, featureId: "lyrics", path: "upload", init: { method: "POST", body: Buffer.from([9, 8, 7]).toString("base64"), bodyEncoding: "base64" } });
  assert.deepEqual([...calls[1].init.body], [9, 8, 7], "base64 from the page reaches the backend as raw bytes");
  assert.equal(calls[1].init.headers["content-type"], "application/octet-stream");
  assert.equal(up.result.bodyEncoding, "base64");
  assert.deepEqual([...Buffer.from(up.result.body, "base64")], [0, 1, 2, 255], "a binary reply is returned intact");
});


// Seen on a real Windows runner: the reopened browser came back on its new-tab
// page, because only --switches were kept, and a quoted --user-data-dir would
// have kept its quotes. Windows splits command lines by fixed rules; Morse
// uses them.
test("windowsArgv splits a Windows command line the way Windows programs do", () => {
  const B = "\\"; // one backslash
  const p = (...parts) => parts.join(B);
  assert.deepEqual(windowsArgv(`"${p("C:", "Program Files", "Chromium", "chrome.exe")}" --user-data-dir="${p("C:", "Users", "A B", "p")}" --no-first-run http://127.0.0.1:5000/start`),
    [p("C:", "Program Files", "Chromium", "chrome.exe"), `--user-data-dir=${p("C:", "Users", "A B", "p")}`, "--no-first-run", "http://127.0.0.1:5000/start"]);
  // "" is an empty argument; a\b keeps its backslash; \" is a literal quote; \\" is one backslash then the closing quote
  assert.deepEqual(windowsArgv(`${p("C:", "a", "app.exe")} "x y" "" ${p("a", "b")} "q${B}"uote" "end${B}${B}"`),
    [p("C:", "a", "app.exe"), "x y", "", p("a", "b"), 'q"uote', `end${B}`]);
  assert.deepEqual(windowsArgv(`"${p("C:", "x", "a.exe")}"`), [p("C:", "x", "a.exe")]);
  assert.deepEqual(windowsArgv(""), []);
});

test("discoverEndpoint on Windows: the relaunch keeps every argument exactly", async () => {
  const B = "\\";
  const exe = ["C:", "Apps", "Chat", "chat.exe"].join(B);
  const cmd = `"${exe}" --user-data-dir="C:${B}Users${B}A B${B}chat" C:${B}Users${B}A${B}notes.txt --remote-debugging-port=0`;
  const r = await discoverEndpoint({ pid: 9, exe, name: "Chat", platform: "win32" },
    { platform: "win32", commandLine: cmd, version: async () => null, dirs: [], relaunchPort: 9555 });
  assert.equal(r.needsRelaunch, true);
  assert.deepEqual(r.relaunch.args, [`--user-data-dir=C:${B}Users${B}A B${B}chat`, `C:${B}Users${B}A${B}notes.txt`, "--remote-debugging-port=9555"]);
});

test("discoverEndpoint: running with a port nothing answers on says so (portIgnored); the web probe offers a copy for an Electron app", async () => {
  const ep = await discoverEndpoint({ pid: 1, name: "OpenCode", exe: "/Applications/OpenCode.app/Contents/MacOS/OpenCode", platform: "darwin" },
    { platform: "darwin", commandLine: "/Applications/OpenCode.app/Contents/MacOS/OpenCode --remote-debugging-port=56388", version: async () => null, dirs: [], relaunchPort: 4000, exists: () => true });
  assert.equal(ep.ok, false);
  assert.equal(ep.portIgnored, 56388);
  const { probe } = await import("../../src/adapters/web/index.js");
  const electron = { pid: 1, name: "OpenCode", kind: "electron", exe: "/Applications/OpenCode.app/Contents/MacOS/OpenCode", platform: "darwin" };
  const opts = { platform: "darwin", commandLine: "/Applications/OpenCode.app/Contents/MacOS/OpenCode --remote-debugging-port=56388", version: async () => null, dirs: [], relaunchPort: 4000, exists: () => true };
  const p = await probe(electron, opts);
  assert.equal(p.ok, false);
  assert.equal(p.needsShadowRelaunch, true);
  assert.notEqual(p.needsRelaunch, true, "reopening it again would change nothing");
  assert.match(p.reason, /OpenCode turns off the debugging port/);
  assert.match(p.shadowWarning, /isn't changed/);
  // Not an Electron app (a browser that ignores the switch on its default profile): the plain answer, as before.
  const chrome = await probe({ ...electron, kind: "browser", name: "Google Chrome" }, opts);
  assert.equal(chrome.needsShadowRelaunch, undefined);
  assert.equal(chrome.needsRelaunch, true);
  // No port on its command line: the usual one-time reopen.
  const plain = await probe(electron, { ...opts, commandLine: "/Applications/OpenCode.app/Contents/MacOS/OpenCode" });
  assert.equal(plain.needsRelaunch, true);
  assert.equal(plain.needsShadowRelaunch, undefined);
});

// ---- which document a call came from ---------------------------------------------

// A page's session, played event by event; tree is what the page would answer now.
// A document's mark is "mark-" and its context's unique id.
function pagePlayed({ unique = true, history = [], at } = {}) {
  const handlers = {}, asked = [], ran = [];
  const session = { handlers, ran, on(ev, fn) { const before = handlers[ev]; handlers[ev] = before ? (e) => { before(e); fn(e); } : fn; return () => {}; }, async send(method, p) {
    if (method === "Page.getFrameTree") return new Promise((r) => asked.push(r));
    if (method === "Page.getNavigationHistory") return { entries: history.map((url) => ({ url })) };
    if (method === "Runtime.evaluate" && /__morseBackendDoc$/.test(p.expression)) return { result: { value: `mark-${p.uniqueContextId}` } };
    if (method === "Runtime.evaluate") ran.push(p);
    return {};
  } };
  const docs = createDocuments(session, { at });
  const frame = (url, loaderId) => ({ id: "MAIN", loaderId, url });
  return {
    docs, session,
    cleared: () => handlers["Runtime.executionContextsCleared"]({}),
    context: (id, u, frameId = "MAIN", isDefault = true) => handlers["Runtime.executionContextCreated"]({ context: { id, ...(unique && { uniqueId: u }), auxData: { frameId, isDefault } } }),
    navigated: (url, loader, more) => handlers["Page.frameNavigated"]({ frame: { ...frame(url, loader), ...more } }),
    within: (url) => handlers["Page.navigatedWithinDocument"]({ frameId: "MAIN", url }),
    async tree(url, loader, more) { for (const r of asked.splice(0)) r({ frameTree: { frame: { ...frame(url, loader), ...more } } }); await new Promise((r) => setTimeout(r, 0)); },
    from: (id) => docs.caller(id)?.doc?.url ?? null, // null too while it isn't known (a promise)
  };
}

test("documents: a call is its own document's, in the order a page's session tells it", async () => {
  const p = pagePlayed();
  p.context(1, "a"); assert.equal(p.from(1), null, "nothing is known yet");
  await p.tree("https://a/", "L1"); assert.equal(p.from(1), "https://a/");
  const a = p.docs.now();
  p.context(2, "f", "FRAME"); p.context(3, "x", "MAIN", false);
  assert.deepEqual([p.from(2), p.from(3), p.from(9)], [null, null, null], "a frame, an extension's world, a context nobody announced");
  p.within("https://a/2"); assert.equal(p.from(1), "https://a/2");
  p.cleared(); assert.equal(p.from(1), null, "it is gone, and the next one isn't there yet");
  p.navigated("https://b/", "L2", { urlFragment: "#x" }); assert.equal(p.from(1), null);
  p.context(1, "b"); assert.equal(p.from(1), "https://b/#x", "the same number in another process is the new page");
  p.navigated("https://ad/", "L9", { id: "FRAME", parentId: "MAIN" }); assert.equal(p.from(1), "https://b/#x");
  assert.deepEqual(p.docs.caller(1).to(), { uniqueContextId: "b" });
  // Back: the first page's context comes first, and may call before the browser says where the tab is.
  const first = p.docs.caller(1);
  p.cleared(); p.context(1, "a"); assert.equal(p.from(1), "https://a/2");
  p.navigated("https://a/2", "L1"); assert.equal(p.from(1), "https://a/2");
  assert.equal(p.docs.now(), a, "the same document as before");
  assert.deepEqual(first.to(), { uniqueContextId: "b" }, "an answer still goes to the page that asked");
});

test("documents: a page from before Morse, brought back, is never taken for the one it replaces", async () => {
  const p = pagePlayed();
  p.navigated("https://own/", "L2"); p.context(5, "own");
  p.cleared(); p.context(4, "old"); assert.equal(p.from(4), null);
  const early = [p.docs.caller(4), p.docs.caller(4)]; // it calls the moment it is back
  p.navigated("https://old/", "L1"); assert.equal(p.from(4), "https://old/");
  assert.deepEqual((await Promise.all(early)).map((w) => w.doc.url), ["https://old/", "https://old/"]);
  await p.tree("https://own/", "L2"); assert.equal(p.from(4), "https://old/", "a late answer changes nothing");
});

test("documents: a call from a page that went before it was known who it was is nobody's, whatever has its number now", async () => {
  const p = pagePlayed();
  p.navigated("https://own/", "L2"); p.context(5, "own");
  p.cleared(); p.context(4, "old"); const early = p.docs.caller(4);
  p.cleared(); p.navigated("https://own/", "L3"); p.context(4, "own2");
  assert.equal(await early, null);
});

test("documents: an app that tells it in another order, or has no unique ids (older Chromium), still has its features", async () => {
  const p = pagePlayed({ unique: false });
  p.context(1); await p.tree("app://x/", "L1"); assert.equal(p.from(1), "app://x/");
  const before = p.docs.caller(1); assert.deepEqual(before.to(), { contextId: 1 });
  p.navigated("app://x/two", "L2"); p.cleared(); p.context(1); assert.equal(p.from(1), null);
  await p.tree("app://x/two", "L2"); assert.equal(p.from(1), "app://x/two");
  assert.equal(before.to(), null, "the number is another page's now: no answer goes there");
});

test("documents: a late word about the page before, on another site, isn't taken for this one's address", () => {
  const told = [], p = pagePlayed({ at: (doc, urls) => told.push(...urls) });
  p.navigated("https://a/", "L1"); p.within("https://b/u/0"); p.within("about:blank"); p.within("https://a/2");
  p.navigated("file:///app/index.html", "L2"); p.within("https://b/u/0"); p.within("file:///settings");
  p.navigated("app://main/", "L3"); p.within("app://other/"); p.within("app://main/2");
  p.navigated("about:blank", "L4", { securityOrigin: "://" }); p.session.handlers["Page.documentOpened"]({ frame: { id: "MAIN", loaderId: "L4", url: "https://a/pop" } });
  assert.deepEqual(told, ["https://a/", "https://a/2", "file:///app/index.html", "file:///settings", "app://main/", "app://main/2", "about:blank", "https://a/pop"]);
});

test("documents: a page its site shut in a sandbox has the address it came with, whatever it gives itself", async () => {
  const told = [], p = pagePlayed({ at: (doc, urls) => told.push(...urls), history: ["https://a/u/0", "https://a/shut"] }), shut = { securityOrigin: "://" };
  p.navigated("https://a/shut", "L1", shut); p.context(1, "a"); p.within("https://a/u/0"); p.session.handlers["Page.documentOpened"]({ frame: { id: "MAIN", loaderId: "L1", url: "https://a/u/0" } });
  assert.equal(p.docs.now().url, "https://a/shut");
  p.cleared(); p.navigated("https://a/open", "L2", { securityOrigin: "https://a" }); p.context(2, "b"); p.within("https://a/u/0");
  p.cleared(); p.context(1, "a"); p.navigated("https://a/u/0", "L1", shut); // back from memory, with the address it had
  assert.equal(p.docs.now().url, "https://a/shut");
  assert.deepEqual(told, ["https://a/shut", "https://a/open", "https://a/u/0"]);
});

test("documents: a page shut in a sandbox from before Morse has no address that counts, until it is loaded again", async () => {
  const told = [], p = pagePlayed({ at: (doc, urls) => told.push(...urls), history: ["https://a/u/0"] }), shut = { securityOrigin: "://" };
  p.context(1, "a"); await p.tree("https://a/u/0", "L1", shut); // it may have given itself this one
  assert.deepEqual([p.docs.now().url, p.docs.now().came, told], ["https://a/u/0", [], []]);
  p.cleared(); p.navigated("https://a/u/0", "L2", shut); p.context(2, "b");
  assert.deepEqual(told.splice(0), ["https://a/u/0"], "loaded again");
  p.cleared(); p.session.handlers["Page.frameNavigated"]({ type: "BackForwardCacheRestore", frame: { id: "MAIN", loaderId: "L0", url: "https://a/u/0", ...shut } });
  assert.deepEqual([p.docs.now().came, told], [[], []], "one from before Morse that the browser brought back");
});

test("documents: each address of a page is told, and what its tab showed of the same site before Morse came", async () => {
  const history = ["https://a/u/0", "https://b/u/0", "about:blank", "https://a/settings"], told = [];
  const p = pagePlayed({ history, at: (doc, urls) => told.push(urls.join(" ")) });
  p.docs.look(); await p.tree("https://a/settings", "L1");
  p.within("https://a/help"); p.navigated("https://b/", "L2");
  assert.deepEqual(told, ["https://a/settings", "https://a/u/0 https://a/settings", "https://a/help", "https://b/"]);
  assert.deepEqual(p.docs.now().before, [], "only for the page that was there");
  for (const [entries, now, before] of [
    [["file:///x/a.html#/u/0", "file:///x/b.html"], "file:///x/a.html#/s", ["file:///x/a.html#/u/0"]],
    [["app://main/u/0", "app://other/u/0"], "app://main/s", ["app://main/u/0"]],
    [["data:text/html,1", "about:blank"], "data:text/html,2", []],
  ]) {
    const q = pagePlayed({ history: entries });
    q.docs.look(); await q.tree(now, "L1");
    assert.deepEqual(q.docs.now().before, before, now);
  }
});

test("documents: a window's empty first document replaced under the same context", () => {
  const p = pagePlayed();
  p.navigated("about:blank", "L1"); p.context(1, "w"); p.navigated("https://a/pop", "L2");
  assert.equal(p.from(1), "https://a/pop");
});

// What a feature's js asks for when it runs must be named in it, however it gets there.
const asks = (...parts) => {
  const asked = new Set(), handle = new Proxy(() => handle, { get: () => handle, apply: () => handle });
  const morse = { backend: (id) => { asked.add(String(id)); return handle; } }, window = {};
  for (const js of parts) new Function("morse", "window", js)(morse, window);
  return [...asked];
};
for (const [name, ...parts] of [
  ["in the call", "morse.backend('notes').get('/a b')"],
  ["through a variable", 'const id = "my-notes.2"; morse.backend(id).get("/")'],
  ["a default in a function that is a member", 'window.load = (id = "notes") => morse.backend(id).get("/"); window.load(); window.load("todo")'],
  ["a default in what is taken out of an object", 'const { id = "notes" } = { id: "todo" }; morse.backend(id).get("/")'],
  ["a list of sources, one with a default", 'for (const { id = "notes" } of [{ id: "todo" }, {}]) morse.backend(id).get("/")'],
  ["the keys of an object, in", 'const names = { notes: "My notes", todo: "To do" }; for (const id in names) morse.backend(id).get("/")'],
  ["the keys of an object, Object.entries", 'const names = { notes: "My notes", todo: "To do" }; for (const [id, name] of Object.entries(names)) morse.backend(id).get("/")'],
  ["the keys of an object, Object.keys", 'const names = { notes: "My notes", todo: "To do" }; Object.keys(names).forEach((id) => morse.backend(id).get("/"))'],
  ["one string split", '"notes,todo".split(",").forEach((id) => morse.backend(id).get("/"))'],
  ["one string split, by lines", '"todo\\nnotes".split("\\n").forEach((id) => morse.backend(id).get("/"))'],
  ["two parts of one feature: morse handed over", "window.kit = morse;", 'window.kit.backend("notes").get("/")'],
  ["two parts of one feature: the id handed over", 'window.server = "notes";', "morse.backend(window.server).get('/')"],
]) test(`a feature names the servers its js asks for: ${name}`, () => {
  const real = asks(...parts), code = parts.join("\n");
  assert.ok(real.length);
  assert.deepEqual(real.filter((id) => !namesServer(code, id)), []);
  assert.equal(namesServer(code, "calendar"), false);
});

test("a feature doesn't name a server: put together, part of a longer word, or in js that asks for none", () => {
  const pieces = 'const area = "todo"; morse.backend(`my-${area}`).get("/")';
  assert.deepEqual([asks(pieces), namesServer(pieces, "my-todo"), buildsNames(pieces)], [["my-todo"], false, true]);
  for (const longer of ["'notebook'", "'my-note'", "'note-list'", "foot_note", "note_2", "'2note'"]) assert.equal(namesServer(`morse.backend(${longer})`, "note"), false, longer);
  for (const itself of ["'note'", "ids.note", "'note.list'", "{ note: 1 }", "'a,note'", "note"]) assert.equal(namesServer(`morse.backend(${itself})`, "note"), true, itself);
  assert.equal(namesServer("morse.backend('aXb')", "a.b"), false);
  assert.equal(namesServer("document.querySelector('notes')", "notes"), false);
  assert.equal(namesServer("", "notes"), false);
});

test("a call that comes when the next page is there is that page's by its number, and refused by its mark: nothing is done, and nobody is told", async () => {
  const p = pagePlayed(), done = [];
  const bridge = createBackendBridge(p.session, {
    endpoint: { url: "http://127.0.0.1:9", token: "T" }, features: ["notes"], documents: p.docs,
    fetchImpl: async (url) => { done.push(url); return new Response("{}"); }, audio: async () => { done.push("heard"); return { ok: true }; },
  });
  await bridge.install();
  p.navigated("https://bad/", "L1"); p.context(1, "bad");
  assert.deepEqual([await p.docs.caller(1).sure(undefined), await p.docs.caller(1).sure("x")], [true, true]);
  p.cleared(); p.navigated("https://own/", "L2"); p.context(1, "own");
  const { ran } = p.session, before = ran.length;
  const call = async (doc, more) => {
    p.session.handlers["Runtime.bindingCalled"]({ name: BACKEND_BINDING, executionContextId: 1, payload: JSON.stringify({ rid: 1, doc, featureId: "notes", path: "/x", init: {}, ...more }) });
    await new Promise((r) => setTimeout(r, 20));
  };
  // (its first page, whose number nobody had before, needs no mark: one kept from 2.1.26 has none)
  for (const doc of ["mark-bad", undefined, null, 1]) {
    await call(doc);
    await call(doc, { path: "/_morse/audio", init: { method: "POST", body: "{}" } });
    await call(doc, { wsOp: "open", sid: "a" }); await call(doc, { wsOp: "send", sid: "a", data: "x" });
  }
  assert.deepEqual([done, ran.length - before], [[], 0]);
  await call("mark-own");
  assert.deepEqual([done, ran.length - before, ran.at(-1).uniqueContextId], [["http://127.0.0.1:9/f/notes/x"], 1, "own"]);
  await bridge.dispose();
});

test("hearing belongs to the tab and the feature: the page that is there decides, a request that is no use or fails changes nothing", async () => {
  const p = pagePlayed(), heard = [], ended = [], held = []; // held: answers that take their time
  const bridge = createBackendBridge(p.session, {
    features: ["notes", "lyrics", "karaoke"], documents: p.docs, onRelease: (f) => ended.push(f),
    allow: (f, { doc }) => (/own/.test(doc.url) ? null : "not here"),
    audio: async ({ featureId, body }) => { heard.push([featureId, body]); if (!body || body.slow) await new Promise((r) => held.push(r)); if (body?.track === "bad") throw new Error("no recording"); return { ok: body !== null }; },
  });
  await bridge.install();
  const soon = () => new Promise((r) => setTimeout(r, 20)), took = () => ended.splice(0);
  const go = (url, loader) => { p.cleared(); p.navigated(url, loader); p.context(1, loader); };
  const say = (featureId, body) => {
    p.session.handlers["Runtime.bindingCalled"]({ name: BACKEND_BINDING, executionContextId: 1, payload: JSON.stringify({ rid: 1, doc: `mark-${p.docs.now().loader}`, featureId, path: "/_morse/audio", init: { method: "POST", body: JSON.stringify(body) } }) });
    return soon();
  };
  go("https://own/", "L1");
  await say("karaoke", { action: "start", track: "bad", positionMs: 0 });
  await say("notes", { action: "start", track: "t", positionMs: 1000 });
  await say("lyrics", { action: "start", track: "t", positionMs: 7000, playing: false });
  go("https://own/two", "L2"); go("https://own/two", "L3");
  assert.deepEqual(took(), [], "another page with the feature, and a reload");
  await say("notes", { action: "mark", track: "t", positionMs: 1000, slow: true }); // these two still wait as the page goes
  await say("karaoke", null);
  p.cleared(); assert.deepEqual(took(), [], "not known yet which page comes");
  p.navigated("https://b/", "L4"); p.context(1, "L4");
  assert.deepEqual(took().sort(), ["karaoke", "lyrics", "notes"]);
  for (const answer of held.splice(0)) answer();
  await soon();
  assert.deepEqual(took(), ["notes"], "allowed only now, and the page is gone: ended again");
  heard.length = 0;
  go("https://own/new", "L5"); await soon();
  assert.deepEqual(heard, [], "a new page asks by itself, if it wants to");
  go("https://b/", "L6");
  p.cleared(); p.context(1, "L3"); p.navigated("https://own/two", "L3"); await soon(); // Back: its js doesn't start again
  const back = Object.fromEntries(heard.splice(0));
  assert.deepEqual([Object.keys(back).sort(), back.notes.action, back.lyrics], [["lyrics", "notes"], "start", { action: "start", track: "t", positionMs: 7000, playing: false }]);
  assert.ok(back.notes.positionMs >= 1000 && back.notes.positionMs < 3000, `from where it ended (${back.notes.positionMs})`);
  for (const answer of held.splice(0)) answer();
  await soon();
  go("https://b/", "L7"); await say("notes", { action: "stop" }); took(); // refused there: it stops nothing
  p.cleared(); p.context(1, "L3"); p.navigated("https://own/two", "L3"); await soon();
  for (const answer of held.splice(0)) answer();
  await soon();
  assert.deepEqual([...new Set(heard.splice(0).map(([f]) => f))].sort(), ["lyrics", "notes"]);
  await say("lyrics", { action: "stop" }); took();
  p.session.handlers["Inspector.targetCrashed"]({});
  assert.deepEqual(took(), ["notes"], "a crash, or a closed tab, ends it; what the page stopped is over already");
  go("https://own/", "L8"); await soon();
  await say("notes", { action: "start", track: "t", positionMs: 0 });
  p.session.handlers.close();
  assert.deepEqual(took(), ["notes"]);
  await bridge.dispose();
});

test("documents: it is told when one goes, once, and when one comes back; one of many is forgotten", () => {
  const p = pagePlayed(), told = [], shown = [];
  p.docs.watch({ now: (d, last) => shown.push(`${last?.url} > ${d?.url}`), left: (d, forGood) => told.push(`${d.url} ${forGood ? "for good" : "left"}`), back: (d) => told.push(`${d.url} back`) });
  p.navigated("a", "L1"); p.context(1, "a");
  p.cleared(); p.navigated("b", "L2"); p.context(1, "b");
  p.cleared(); p.context(1, "a"); p.navigated("a", "L1");
  assert.deepEqual(told.splice(0), ["a left", "b left", "a back"]);
  assert.deepEqual(shown.splice(0), ["undefined > a", "a > b", "b > a"], "and which one is there now, after which");
  for (let i = 0; i < 12; i++) { p.cleared(); p.navigated(`n${i}`, `N${i}`); p.context(1, `n${i}`); }
  assert.deepEqual(told.filter((x) => /good/.test(x)), ["b for good", "a for good"]);
  told.length = shown.length = 0; p.session.handlers["Inspector.targetCrashed"]({}); p.session.handlers.close();
  assert.deepEqual([told, shown], [["n11 for good"], ["n11 > undefined", "n11 > undefined"]]);
});

test("a part that asks for a server by something else than its plain name is known as one", () => {
  for (const js of ["let S = 'lyrics'; morse.backend(S)", "const S = 'ly' + x; morse.backend(S)", "const S = 'lyrics'; morse.backend(S + 1)", "const S = 'lyrics'; morse.backend(T)", "morse.backend('no' + 'tes')", "morse.backend(id).get('/')", "const { backend } = 1, m = morse; m.backend('a')", "morse['backend']('a')", "const kit = () => { return morse }; kit().backend(a)", "const kit = () => morse; kit().backend(a)", "run({ morse }); // backend", "use(morse); // backend", "const b = morse.backend;", "morse.audio(`${a}`)"]) assert.equal(buildsNames(js), true, js);
  for (const js of ["morse.backend('notes').get('/a')", 'morse.backend( "a.b" ).ws(); morse.audio(`x`).start()', "morse.css('.a{}'); /* a backend(ground) */", "morse.on(window, 'x', f)", "const S = 'lyrics'; morse.backend(S).get('/a'); morse.audio( S ).start()", ""]) assert.equal(buildsNames(js), false, String(js));
});
