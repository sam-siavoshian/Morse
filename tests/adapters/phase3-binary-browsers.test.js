import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { EventEmitter } from "node:events";
import { ELECTRON_FUSE_SENTINEL, patchElectronFuses, isShadowEligible, prepareShadowClone } from "../../src/targets/shadow.js";
import { compileWebViewPayload, WEBVIEW_AGENT_SOURCE, WEBVIEW_BACKEND_SHIM } from "../../src/adapters/native/webview.js";
import { METHOD_BRIDGES_SOURCE } from "../../src/adapters/native/bridges.js";
import { parseNmOutput, detectSymbolLanguage, inspectBinaryLocally } from "../../src/rea/local-bin.js";
import { isFirefox, attachBidi } from "../../src/adapters/web/bidi.js";
import { classify, normalizeWhere } from "../../src/adapters/web/pages.js";
import { validatePart } from "../../src/mods/schema.js";

test("shadow.js: refuses SIP, warns on Team-ID entitlements, patches Electron fuse, never modifies original", async () => {
  const sip = isShadowEligible({ exe: "/Applications/Safari.app/Contents/MacOS/Safari", bundle: "/Applications/Safari.app" });
  assert.equal(sip.ok, false);
  assert.match(sip.reason, /SIP/);

  const warn = isShadowEligible({
    exe: "/Applications/Custom.app/Contents/MacOS/Custom",
    bundle: "/Applications/Custom.app",
    signing: { entitlements: { "keychain-access-groups": ["TEAM.app"] } },
  });
  assert.equal(warn.ok, true);
  assert.equal(warn.warnings.length, 1);

  const fusePayload = Buffer.concat([Buffer.from("hdr"), Buffer.from(ELECTRON_FUSE_SENTINEL, "ascii"), Buffer.from([1, 4]), Buffer.from("0011"), Buffer.from("tail")]);
  const patched = patchElectronFuses(fusePayload);
  assert.equal(patched.patched, true);
  assert.equal(patched.previous, "0");
  const idx = patched.buffer.indexOf(ELECTRON_FUSE_SENTINEL) + ELECTRON_FUSE_SENTINEL.length + 2;
  assert.equal(String.fromCharCode(patched.buffer[idx + 1]), "1");

  // Full clone flow on a temp bundle using injected run.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-shadow-test-"));
  const origApp = path.join(tmp, "Demo.app");
  const origExe = path.join(origApp, "Contents", "MacOS", "Demo");
  await fs.mkdir(path.dirname(origExe), { recursive: true });
  await fs.writeFile(origExe, fusePayload);

  const cmds = [];
  const res = await prepareShadowClone(
    { exe: origExe, bundle: origApp, version: "1.0", platform: "darwin" },
    {
      platform: "darwin",
      cacheDir: path.join(tmp, "cache"),
      run: async (file, args) => {
        cmds.push([file, args]);
        if (file === "cp") {
          const src = args[args.length - 2];
          const dst = args[args.length - 1];
          await fs.cp(src, dst, { recursive: true });
        }
        return { stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.fusePatched, true);
  assert.equal(res.resigned, true);
  assert.ok(cmds.some(([f]) => f === "codesign"));
  // Original binary must remain completely untouched!
  assert.deepEqual(await fs.readFile(origExe), fusePayload);
  await res.cleanup();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("native webview and runtime bridges use pure C-ABI and include morse.backend shim", () => {
  const compiled = compileWebViewPayload("wv-1", { js: "window.__ok = 1;" });
  assert.ok(compiled.runSource.includes("window.morse.backend"));
  assert.ok(WEBVIEW_BACKEND_SHIM.includes("morse:backend"));
  assert.match(WEBVIEW_AGENT_SOURCE, /__findLiveWkWebViewsAbi/);
  assert.match(WEBVIEW_AGENT_SOURCE, /evaluateJavaScript:completionHandler:/);
  assert.match(WEBVIEW_AGENT_SOURCE, /__callWebView2Com/);
  assert.match(WEBVIEW_AGENT_SOURCE, /__findLiveWebKitGtkViews/);
  assert.match(METHOD_BRIDGES_SOURCE, /__installJvmCAbi/);
  assert.match(METHOD_BRIDGES_SOURCE, /0x30010200/); // JVMTI_VERSION_1_2
  assert.match(METHOD_BRIDGES_SOURCE, /DOTNET_STARTUP_HOOKS/);
});

test("local-bin.js extracts symbols, detects languages, and demangles Swift/C++", () => {
  const nmText = [
    "0000000100004010 T _$s4Demo5AudioC4playyyF",
    "0000000100004120 T __ZN4Demo6Engine5startEv",
    "0000000100004200 T _main",
  ].join("\n");
  const syms = parseNmOutput(nmText);
  assert.equal(syms.length, 3);
  assert.equal(detectSymbolLanguage(syms[0].name), "swift");
  assert.equal(detectSymbolLanguage(syms[1].name), "cpp");

  const inspected = inspectBinaryLocally("/bin/demo", {
    host: {
      platform: "darwin",
      run(bin) {
        if (bin === "nm") return nmText;
        if (bin === "swift") return "Demo.Audio.play() -> ()\n";
        if (bin === "c++filt") return "Demo::Engine::start()\n";
        return null;
      },
    },
  });
  assert.equal(inspected.tool, "nm");
  assert.equal(inspected.demangledCount, 2);
  assert.equal(inspected.symbols[0].demangled, "Demo.Audio.play() -> ()");
  assert.equal(inspected.symbols[1].demangled, "Demo::Engine::start()");
});

test("Firefox BiDi session, CDP worker/OOPIF classify, and web part.network validation", async () => {
  assert.equal(isFirefox({ bundleId: "org.mozilla.firefox", exe: "/Applications/Firefox.app/Contents/MacOS/firefox" }), true);
  assert.equal(isFirefox({ exe: "/usr/bin/zen-browser" }), true);
  assert.equal(isFirefox({ exe: "/usr/bin/google-chrome" }), false);

  assert.equal(classify({ type: "service_worker", url: "https://app.example/sw.js" }).access, "none");
  assert.equal(classify({ type: "service_worker", url: "https://app.example/sw.js" }, { includeWorkers: true }).access, "write");
  assert.equal(classify({ type: "iframe", url: "https://embed.example/frame" }, { includeWorkers: true }).access, "write");
  assert.deepEqual(normalizeWhere({ targetTypes: ["service_worker", "iframe"] }), { targetTypes: ["service_worker", "iframe"] });

  assert.equal(validatePart({ kind: "web", network: [{ urlPattern: "*api*", status: 200, body: { ok: true } }] }).ok, true);

  // Mock WebDriver BiDi WebSocket
  const sent = [];
  class FakeWS extends EventEmitter {
    constructor() {
      super();
      setTimeout(() => this.emit("open"), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      let result = {};
      if (msg.method === "browsingContext.getTree") result = { contexts: [{ context: "ctx-1", url: "https://example.com" }] };
      else if (msg.method === "script.addPreloadScript") result = { script: "pre-1" };
      else if (msg.method === "network.addIntercept") result = { intercept: "ic-1" };
      else if (msg.method === "script.evaluate") result = { type: "success", result: { value: JSON.stringify({ url: "https://example.com", title: "Ex" }) } };
      setTimeout(() => this.emit("message", JSON.stringify({ type: "success", id: msg.id, result })), 0);
    }
    close() { this.emit("close"); }
  }

  const session = await attachBidi({ id: "org.mozilla.firefox", name: "Firefox" }, {
    endpoint: { wsUrl: "ws://127.0.0.1:9222/session/1" },
    WebSocketImpl: FakeWS,
  });
  const pages = await session.pages();
  assert.equal(pages.current, "ctx-1");
  const { handle } = await session.apply({
    kind: "web",
    css: "body { color: red; }",
    js: "window.__ff = 1;",
    network: [{ urlPattern: "https://api.example/*" }],
  });
  assert.equal(handle.engine, "bidi");
  await session.revert(handle);
  assert.ok(sent.some((m) => m.method === "script.addPreloadScript"));
  assert.ok(sent.some((m) => m.method === "script.removePreloadScript"));
  assert.ok(sent.some((m) => m.method === "network.addIntercept"));
  assert.ok(sent.some((m) => m.method === "network.removeIntercept"));
  await session.detach();
});
