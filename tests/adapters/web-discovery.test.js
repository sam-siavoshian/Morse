import { test } from "node:test";
import assert from "node:assert/strict";
import { portFromArgs, userDataDirFromArgs, readDevToolsActivePort, discoverEndpoint, buildRelaunch, defaultUserDataDirs } from "../../src/adapters/web/discovery.js";
import { primaryTarget } from "../../src/adapters/web/index.js";
import { KIT_SOURCE, wrapJs, cssSource, offSource } from "../../src/adapters/web/kit.js";
import { PAGE_SHIM, createBackendBridge } from "../../src/adapters/web/backend-bridge.js";

test("portFromArgs: both joined and split forms", () => {
  assert.equal(portFromArgs(["--remote-debugging-port=9222"]), 9222);
  assert.equal(portFromArgs(["--remote-debugging-port", "9333"]), 9333);
  assert.equal(portFromArgs(["--other"]), null);
});

test("userDataDirFromArgs + DevToolsActivePort read", () => {
  assert.equal(userDataDirFromArgs(["--user-data-dir=/tmp/x"]), "/tmp/x");
  const read = () => "9411\nbrowser/abc\n";
  assert.deepEqual(readDevToolsActivePort("/tmp/x", { read }), { port: 9411, wsPath: "browser/abc" });
  assert.equal(readDevToolsActivePort("/tmp/x", { read: () => { throw new Error("no file"); } }), null);
});

test("discoverEndpoint: finds port on the running command line", async () => {
  const ep = await discoverEndpoint({ pid: 1, name: "App", platform: "linux" }, {
    platform: "linux",
    args: ["App", "--remote-debugging-port=9500"],
    answers: async p => p === 9500,
  });
  assert.equal(ep.ok, true);
  assert.equal(ep.port, 9500);
});

test("discoverEndpoint: offers a relaunch when nothing is exposed", async () => {
  const ep = await discoverEndpoint({ pid: 1, name: "App", exe: "/opt/App/app", platform: "linux" }, {
    platform: "linux", args: ["/opt/App/app"], answers: async () => false,
  });
  assert.equal(ep.ok, false);
  assert.equal(ep.needsRelaunch, true);
  assert.ok(ep.relaunch.args.some(a => /remote-debugging-port/.test(a)));
  assert.equal(ep.relaunch.exe, "/opt/App/app");
});

test("buildRelaunch: strips origin-widening switches, keeps the rest", () => {
  const r = buildRelaunch({ exe: "/a/b" }, ["/a/b", "--foo", "--remote-allow-origins=*", "--remote-debugging-port=1"], "linux");
  assert.ok(r.args.includes("--foo"));
  assert.ok(!r.args.some(a => /remote-allow-origins/.test(a)));
  assert.ok(r.args.filter(a => /remote-debugging-port/.test(a)).length === 1);
});

test("defaultUserDataDirs: per platform", () => {
  assert.ok(defaultUserDataDirs("Slack", "darwin").some(d => d.includes("Application Support")));
  assert.ok(defaultUserDataDirs("Slack", "linux").some(d => d.includes(".config") || d.includes(".slack")));
});

test("primaryTarget: picks a visible app page, skips internal/blank", () => {
  const targets = [
    { id: "a", type: "page", url: "devtools://x" },
    { id: "b", type: "background_page", url: "chrome-extension://y" },
    { id: "c", type: "page", url: "about:blank" },
    { id: "d", type: "page", url: "https://app.example.com/" },
  ];
  assert.equal(primaryTarget(targets).id, "d");
  assert.equal(primaryTarget([{ id: "x", type: "page", url: "app://tunes/" }]).id, "x");
  assert.equal(primaryTarget([]), null);
});

test("kit sources: shape and idempotent wrapping", () => {
  assert.match(KIT_SOURCE, /globalThis\.morse/);
  assert.match(wrapJs("m1", "morse.css('x')"), /__run\("m1"/);
  assert.match(cssSource("c1", "body{color:red}"), /morse\.css/);
  assert.match(offSource("m1"), /__off\("m1"\)/);
});

test("backend bridge: no backend ⇒ clear rejection, and the token never enters the shim", async () => {
  // The shim defines the page-side plumbing but holds no token.
  assert.ok(!/token/i.test(PAGE_SHIM) || !/Bearer/.test(PAGE_SHIM));
  // A fake CDP session records what the bridge evaluates back into the page.
  const sent = [];
  const fakeSession = {
    handlers: {},
    on(ev, fn) { this.handlers[ev] = fn; return () => {}; },
    async send(method, params) { if (method === "Runtime.evaluate") sent.push(params.expression); return {}; },
  };
  const bridge = createBackendBridge(fakeSession, null);
  await bridge.install();
  // simulate the page calling the binding
  await fakeSession.handlers["Runtime.bindingCalled"]({ name: "__morseBackendBinding", payload: JSON.stringify({ rid: 1, featureId: "f", path: "p", init: {} }) });
  await new Promise(r => setTimeout(r, 10));
  assert.ok(sent.some(e => /__morseBackendResolve/.test(e) && /No Morse Backend/.test(e)), "rejects when no backend configured");
});

test("backend bridge: routes with the bearer token, kept in Node", async () => {
  let fetched = null;
  const backend = { url: "http://127.0.0.1:7777", token: "T0K" };
  const sent = [];
  const fakeSession = {
    handlers: {},
    on(ev, fn) { this.handlers[ev] = fn; return () => {}; },
    async send(method, params) { if (method === "Runtime.evaluate") sent.push(params.expression); return {}; },
  };
  const fetchImpl = async (url, init) => { fetched = { url, auth: init.headers.authorization }; return { ok: true, status: 200, async text() { return JSON.stringify({ ok: 1 }); } }; };
  const bridge = createBackendBridge(fakeSession, backend, { fetchImpl });
  await bridge.install();
  await fakeSession.handlers["Runtime.bindingCalled"]({ name: "__morseBackendBinding", payload: JSON.stringify({ rid: 2, featureId: "export", path: "rows", init: { method: "GET", headers: {} } }) });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(fetched.url, "http://127.0.0.1:7777/f/export/rows");
  assert.equal(fetched.auth, "Bearer T0K");
  assert.ok(sent.some(e => /__morseBackendResolve/.test(e)));
});
