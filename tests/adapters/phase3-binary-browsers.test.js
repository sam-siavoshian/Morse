import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { EventEmitter } from "node:events";
import { ELECTRON_FUSE_SENTINEL, patchElectronFuses, readElectronFuses, keepDebugSwitches, isShadowEligible, prepareShadowClone } from "../../src/targets/shadow.js";
import { probe as nativeProbe, macRefusal } from "../../src/adapters/native/index.js";
import { computeCapabilities } from "../../src/targets/capabilities.js";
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

  // A real app's wire (OpenCode 2.4.3): RunAsNode off, cookie encryption on,
  // NODE_OPTIONS on, inspect arguments off, asar integrity off, ...
  const fusePayload = Buffer.concat([Buffer.from("hdr"), Buffer.from(ELECTRON_FUSE_SENTINEL, "ascii"), Buffer.from([1, 9]), Buffer.from("011000011"), Buffer.from("tail")]);
  const patched = patchElectronFuses(fusePayload);
  assert.equal(patched.patched, true);
  assert.equal(patched.previous, "0");
  // Only EnableNodeCliInspectArguments (index 3) turns on; cookie encryption (index 1) is left as it was.
  assert.equal(readElectronFuses(patched.buffer).fuses, "011100011");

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

// Real leak (ChatGPT and Antigravity, 2.1.24): every copy stayed in the temp
// folder, registered with macOS, so "open -a ChatGPT" started an old copy
// instead of the app. A new copy of an app first clears its old ones that
// nothing runs from; a copy in use, and other apps' copies, stay.
test("prepareShadowClone clears this app's old copies that nothing runs from, and tells macOS they're gone", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-shadow-sweep-"));
  const cacheDir = path.join(tmp, "cache");
  const origApp = path.join(tmp, "Chat.app");
  await fs.mkdir(path.join(origApp, "Contents", "MacOS"), { recursive: true });
  await fs.writeFile(path.join(origApp, "Contents", "MacOS", "Chat"), "bin");
  const old = (dir, app) => fs.mkdir(path.join(cacheDir, dir, app, "Contents", "MacOS"), { recursive: true });
  await old("aaaaaaaaaaaa-idle", "Chat.app");
  await old("bbbbbbbbbbbb-busy", "Chat.app");
  await old("cccccccccccc-other", "Notes.app");
  const busyExe = path.join(cacheDir, "bbbbbbbbbbbb-busy", "Chat.app", "Contents", "MacOS", "Chat");
  const cmds = [];
  const run = async (file, args) => {
    cmds.push([path.basename(file), ...args]);
    if (file === "cp") await fs.cp(args.at(-2), args.at(-1), { recursive: true });
    // ps names the running copy as macOS does: under /private.
    if (file === "ps") return { stdout: `/sbin/launchd\n/private${busyExe} --type=gpu\n` };
    return { stdout: "", stderr: "" };
  };
  const res = await prepareShadowClone({ exe: path.join(origApp, "Contents", "MacOS", "Chat"), bundle: origApp, version: "2", platform: "darwin" }, { platform: "darwin", cacheDir, run });
  assert.equal(res.ok, true);
  const left = (await fs.readdir(cacheDir)).sort();
  assert.ok(!left.includes("aaaaaaaaaaaa-idle"), "the copy nothing runs from is gone");
  assert.ok(left.includes("bbbbbbbbbbbb-busy"), "a copy that is running stays");
  assert.ok(left.includes("cccccccccccc-other"), "another app's copy stays");
  assert.ok(cmds.some((c) => c[0] === "lsregister" && c[1] === "-u" && c[2] === path.join(cacheDir, "aaaaaaaaaaaa-idle", "Chat.app")), "macOS is told the old copy is gone");
  assert.ok(!cmds.some((c) => c[0] === "lsregister" && String(c[2]).includes("busy")));
  await res.cleanup();
  await fs.rm(tmp, { recursive: true, force: true });
});

// How OpenCode 2.4.3 (Electron) takes the debugging port away at startup, from its app.asar.
const STRIPS_PORT = "let t={packaged:g.isPackaged},n=me(t,process.env.X,g.commandLine.hasSwitch(`remote-debugging-port`)?g.commandLine.getSwitchValue(`remote-debugging-port`):void 0,g.commandLine.hasSwitch(`remote-debugging-pipe`));"
  + "for(let e of[`remote-debugging-port`,`remote-debugging-pipe`,`remote-debugging-address`])g.commandLine.removeSwitch(e);";

test("keepDebugSwitches: an app's own removeSwitch can't take the debugging port away; same length, nothing else changes", () => {
  const far = "x".repeat(400) + "puppeteer.flags.push(`--remote-debugging-port=${port}`); const s = \"remote-debugging-port\";";
  const buf = Buffer.from("HEADER" + STRIPS_PORT + far, "latin1");
  const r = keepDebugSwitches(buf);
  const out = r.buffer.toString("latin1");
  assert.equal(r.buffer.length, buf.length, "the archive's offsets stay right");
  assert.ok(r.patched >= 3);
  // The loop now removes switches no one sets, so the real one stays.
  assert.match(out, /for\(let e of\[`remote-debugging-p0rt`,`remote-debugging-p0pe`,`remote-debugging-addr0ss`\]\)g\.commandLine\.removeSwitch\(e\)/);
  // Code far from any removeSwitch, and names that aren't a whole string, are untouched.
  assert.ok(out.endsWith(far));
  // Only those letters changed.
  let changed = 0; for (let i = 0; i < buf.length; i++) if (buf[i] !== r.buffer[i]) changed++;
  assert.equal(changed, r.patched);
  // An app that never removes the switch: nothing to do.
  assert.equal(keepDebugSwitches(Buffer.from("app.commandLine.appendSwitch(`remote-debugging-port`, 1)")).patched, 0);
});

test("prepareShadowClone keepDebugPort: the copy's app.asar keeps the port, the original is untouched; an app that checks its files is refused", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-shadow-port-"));
  const make = async (name, wire) => {
    const app = path.join(tmp, `${name}.app`);
    const exe = path.join(app, "Contents", "MacOS", name);
    const fw = path.join(app, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
    const asar = path.join(app, "Contents", "Resources", "app.asar");
    for (const f of [exe, fw, asar]) await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(exe, "exe");
    await fs.writeFile(fw, Buffer.concat([Buffer.from(ELECTRON_FUSE_SENTINEL, "ascii"), Buffer.from([1, 9]), Buffer.from(wire)]));
    await fs.writeFile(asar, "HEADER" + STRIPS_PORT + "TAIL");
    return { exe, bundle: app, asar, name, version: "1.0", platform: "darwin" };
  };
  const run = async (file, args) => { if (file === "cp") await fs.cp(args.at(-2), args.at(-1), { recursive: true }); return { stdout: "" }; };
  try {
    const open = await make("Open", "011000011");
    const res = await prepareShadowClone(open, { platform: "darwin", cacheDir: path.join(tmp, "cache"), run, keepDebugPort: true });
    assert.equal(res.ok, true, res.reason);
    assert.ok(res.debugPortKept >= 3);
    const copied = await fs.readFile(path.join(res.shadowBundle, "Contents", "Resources", "app.asar"), "latin1");
    assert.match(copied, /`remote-debugging-p0rt`,`remote-debugging-p0pe`,`remote-debugging-addr0ss`\]\)g\.commandLine\.removeSwitch/);
    assert.equal(await fs.readFile(open.asar, "latin1"), "HEADER" + STRIPS_PORT + "TAIL", "the app on the computer isn't changed");
    await res.cleanup();

    // Asar integrity on (fuse 4): a changed byte would stop it starting, so no copy.
    const checked = await make("Checked", "011010011");
    const no = await prepareShadowClone(checked, { platform: "darwin", cacheDir: path.join(tmp, "cache"), run, keepDebugPort: true });
    assert.equal(no.ok, false);
    assert.match(no.reason, /checks its own files/);
    assert.deepEqual(await fs.readdir(path.join(tmp, "cache")), [], "no half-made copy is left behind");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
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

// What macOS lets in, said before Frida tries (a refused attach only says it failed).
test("native probe on a Mac: a hardened app is offered as a copy; a system app is refused with where to go; others pass", async () => {
  const mac = (signing, over = {}) => ({ name: "Google Chrome", platform: "darwin", kind: "browser", pid: 999999, exe: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", signing, ...over });
  const chrome = await nativeProbe(mac({ signed: true, hardened: true, getTaskAllow: false, sip: false }));
  assert.equal(chrome.ok, false);
  assert.equal(chrome.needsShadowRelaunch, true);
  assert.match(chrome.reason, /^macOS doesn't let other programs into Google Chrome as it's installed\.$/);
  assert.match(chrome.shadowWarning, /a copy it can get into/);
  assert.match(chrome.shadowWarning, /your tabs/);
  assert.deepEqual(chrome.relaunch, { args: ["--restore-last-session"] });
  // Not a browser: no tabs to bring back.
  const editor = macRefusal(mac({ hardened: true, getTaskAllow: false }, { name: "Notion", kind: "native", runtimes: [] }));
  assert.deepEqual(editor.relaunch, { args: [] });
  assert.doesNotMatch(editor.shadowWarning, /tabs/);

  const messages = await nativeProbe(mac({ hardened: true, getTaskAllow: false, sip: true, sipEnabled: true }, { name: "Messages", kind: "native" }));
  assert.equal(messages.ok, false);
  assert.equal(messages.needsShadowRelaunch, undefined, "no copy of a system app");
  assert.match(messages.reason, /macOS protects Messages as part of the system/);

  // Let in: a copy Morse signed, an app without the hardened runtime, SIP turned off, another OS.
  for (const t of [
    mac({ hardened: false, getTaskAllow: true }),
    mac({ hardened: false }),
    mac({ hardened: true, getTaskAllow: false, sip: true, sipEnabled: false }),
    { ...mac({ hardened: true, getTaskAllow: false }), platform: "linux" },
  ]) assert.equal(macRefusal(t), null, JSON.stringify(t));

  // What the app's capabilities say matches.
  assert.match(computeCapabilities({ kind: "browser", format: "macho", platform: "darwin", signing: { hardened: true, getTaskAllow: false } }).native.reason, /reopens it as a copy/);
  assert.match(computeCapabilities({ kind: "native", format: "macho", platform: "darwin", signing: { hardened: true, getTaskAllow: false, sip: true } }).native.reason, /no program gets in/);
});

test("prepareShadowClone on a Mac: the copy loses its download quarantine (Gatekeeper refuses a quarantined copy only Morse signed)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-shadow-q-"));
  const app = path.join(tmp, "Demo.app"), exe = path.join(app, "Contents", "MacOS", "Demo");
  await fs.mkdir(path.dirname(exe), { recursive: true });
  await fs.writeFile(exe, "binary");
  const cmds = [];
  const res = await prepareShadowClone({ exe, bundle: app, platform: "darwin" }, { platform: "darwin", cacheDir: path.join(tmp, "cache"), run: async (file, args) => {
    cmds.push([file, ...args]);
    if (file === "cp") await fs.cp(args.at(-2), args.at(-1), { recursive: true });
    if (file === "xattr") throw new Error("no such xattr");   // nothing to take off: the copy goes on
    return { stdout: "", stderr: "" };
  } });
  assert.equal(res.ok, true);
  const x = cmds.findIndex(([f]) => f === "xattr"), sign = cmds.findIndex(([f]) => f === "codesign");
  assert.deepEqual(cmds[x], ["xattr", "-dr", "com.apple.quarantine", res.shadowPath], "on the copy, never the original");
  assert.ok(x < sign, "before it is signed");
  await res.cleanup();
  await fs.rm(tmp, { recursive: true, force: true });
});
