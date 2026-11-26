// classify() and capabilities against fixture app trees for each platform.
import { test } from "node:test";
import assert from "node:assert/strict";

import { classify } from "../../src/targets/index.js";
import { psScript } from "../../src/shared/powershell.js";
import { computeCapabilities } from "../../src/targets/capabilities.js";
import {
  makeHost, plistXml, elf, pe, asar, macho,
  macElectronBundle, macNotesApp, macNativeApp, winNativeApp, winDotnetApp, winElectronApp, linuxElfApp,
} from "./helpers.js";

const mine = { uid: 501, isCurrentUser: true };

// A codesign stand-in that records how it was called.
function codesign(report) {
  const calls = [];
  const run = (file, args, opts) => { calls.push({ file, args, opts }); return file === "codesign" ? report : null; };
  return { run, calls };
}

test("macOS Electron bundle: kind, versions, the bundle's own binary", () => {
  const host = makeHost({ platform: "darwin", files: macElectronBundle() });
  const c = classify("/Applications/Tunes.app/Contents/MacOS/Tunes", { host });
  assert.equal(c.kind, "electron");
  assert.equal(c.name, "Tunes");
  assert.equal(c.version, "1.4.2");
  assert.equal(c.bundle, "/Applications/Tunes.app");
  assert.equal(c.bundleId, "com.example.tunes");
  assert.equal(c.exe, "/Applications/Tunes.app/Contents/MacOS/Tunes");
  assert.equal(c.format, "macho");
  assert.equal(c.arch, "arm64");
  assert.deepEqual(c.runtimes, [{ type: "electron", version: "30.0.1" }, { type: "chromium" }, { type: "node" }]);
});

test("macOS signing reads codesign's stderr report even when it exits non-zero", () => {
  const { run, calls } = codesign("CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nIdentifier=com.example.swifty\nTeamIdentifier=ABC123\n");
  const host = makeHost({ platform: "darwin", files: macNativeApp(), run });
  const c = classify("/Applications/Swifty.app", { host });
  assert.equal(calls[0].opts?.all, true, "codesign must be run with stderr captured");
  assert.equal(calls[0].args.at(-1), "/Applications/Swifty.app");
  assert.equal(c.kind, "native");
  assert.equal(c.arch, "x64");
  assert.equal(c.signing.hardened, true);
  assert.equal(c.signing.getTaskAllow, false);
  const caps = computeCapabilities({ ...c, owner: mine, platform: "darwin" });
  assert.equal(caps.native.ok, false);
  assert.match(caps.native.reason, /get-task-allow/);
  assert.equal(caps.ui.ok, true);
});

test("macOS hardened app WITH get-task-allow stays natively attachable", () => {
  const { run } = codesign("CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nIdentifier=x\n" + plistXml({ "com.apple.security.get-task-allow": true }));
  const host = makeHost({ platform: "darwin", files: macNativeApp(), run });
  const c = classify("/Applications/Swifty.app", { host });
  assert.equal(c.signing.entitlements["com.apple.security.get-task-allow"], true);
  assert.equal(computeCapabilities({ ...c, owner: mine, platform: "darwin" }).native.ok, true);
});

test("a SIP-protected system app is a UI target only", () => {
  const { run } = codesign("CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nIdentifier=com.apple.Notes\n");
  const host = makeHost({ platform: "darwin", files: macNotesApp(), run });
  const c = classify("/System/Applications/Notes.app", { host });
  assert.equal(c.signing.sip, true);
  const caps = computeCapabilities({ ...c, owner: mine, platform: "darwin" });
  assert.deepEqual([caps.web.ok, caps.native.ok, caps.ui.ok], [false, false, true]);
  assert.match(caps.native.reason, /SIP/);
});

// Seen on GitHub's macOS runners: SIP is off. A system app stays out of scope,
// and Morse says what is actually true.
test("a system app on a Mac with SIP off: still out of scope, and not called SIP-protected", () => {
  const cs = "CodeDirectory v=20500 size=1 flags=0x0(none) hashes=1\nIdentifier=com.apple.Notes\n";
  for (const [status, enabled] of [["System Integrity Protection status: disabled.\n", false], ["System Integrity Protection status: enabled.\n", true], [null, null]]) {
    const run = (f) => (f === "codesign" ? cs : f === "csrutil" ? status : null);
    const c = classify("/System/Applications/Notes.app", { host: makeHost({ platform: "darwin", files: macNotesApp(), run }) });
    assert.equal(c.signing.sip, true);
    assert.equal(c.signing.sipEnabled, enabled);
    const caps = computeCapabilities({ ...c, owner: mine, platform: "darwin" });
    assert.equal(caps.native.ok, false);
    assert.match(caps.native.reason, enabled === false ? /SIP is off on this Mac/ : /protected by SIP/);
  }
});

test("Windows: native PE, managed PE (.NET Framework, no runtimeconfig), Electron", () => {
  let host = makeHost({ platform: "win32", files: winNativeApp() });
  let c = classify("C:\\Program Files\\Widget\\Widget.exe", { host });
  assert.deepEqual([c.kind, c.format, c.arch, c.name], ["native", "pe", "x64", "Widget"]);

  host = makeHost({ platform: "win32", files: winDotnetApp() });
  c = classify("C:\\Program Files\\Managed\\Managed.exe", { host });
  assert.equal(c.kind, "dotnet", "the CLR header alone identifies a .NET Framework app");

  const dir = "C:\\Users\\tester\\AppData\\Local\\Chat\\app-2.0.0";
  host = makeHost({ platform: "win32", files: winElectronApp(dir) });
  c = classify(`${dir}\\Chat.exe`, { host });
  assert.equal(c.kind, "electron");
  assert.equal(c.name, "Chat", "productName from the packed package.json");
  assert.equal(c.version, "2.0.0");
});

test("Windows signing: Authenticode status", () => {
  const host = makeHost({ platform: "win32", files: winNativeApp(), run: (f, a) => (f === "powershell" && /Get-AuthenticodeSignature/.test(psScript(a)) ? "Valid\r\n" : null) });
  assert.deepEqual(classify("C:\\Program Files\\Widget\\Widget.exe", { host }).signing, { signed: true, authenticode: "Valid" });
});

test("Linux: ELF app, Electron app from its asar, Chromium browser by name", () => {
  let host = makeHost({ files: linuxElfApp() });
  let c = classify("/opt/widget/widget", { host });
  assert.deepEqual([c.kind, c.format, c.arch, c.signing], ["native", "elf", "x64", null]);

  host = makeHost({ files: {
    "/opt/Obsidian/obsidian": elf(),
    "/opt/Obsidian/resources/app.asar": asar({ "package.json": JSON.stringify({ productName: "Obsidian", version: "1.5.3" }) }),
  } });
  c = classify("/opt/Obsidian/obsidian", { host });
  assert.deepEqual([c.kind, c.name, c.version], ["electron", "Obsidian", "1.5.3"]);

  host = makeHost({ files: { "/usr/lib/chromium/chromium": elf() } });
  assert.equal(classify("/usr/lib/chromium/chromium", { host }).kind, "browser");
});

test("something that isn't a binary is unknown with no signing call", () => {
  const { run, calls } = codesign("x");
  const host = makeHost({ platform: "darwin", files: { "/usr/local/bin/tool.sh": "#!/bin/sh\necho hi\n" }, run });
  const c = classify("/usr/local/bin/tool.sh", { host });
  assert.deepEqual([c.kind, c.format, c.signing], ["unknown", null, null]);
  assert.equal(calls.length, 0);
});

test("capabilities: another user's process, or an owner Morse couldn't read, gets nothing", () => {
  const other = computeCapabilities({ kind: "electron", format: "macho", signing: {}, owner: { uid: 0, isCurrentUser: false }, platform: "darwin" });
  assert.deepEqual([other.web.ok, other.native.ok, other.ui.ok], [false, false, false]);
  assert.match(other.web.reason, /belongs to 0/);
  const unknown = computeCapabilities({ kind: "electron", format: "elf", signing: null, owner: { uid: null, isCurrentUser: null }, platform: "linux" });
  assert.deepEqual([unknown.web.ok, unknown.native.ok, unknown.ui.ok], [false, false, false]);
  assert.match(unknown.native.reason, /couldn't confirm/);
});

test("capabilities: web only for Chromium-family kinds; not-running apps are judged statically", () => {
  assert.equal(computeCapabilities({ kind: "electron", format: "elf", owner: mine, platform: "linux" }).web.ok, true);
  assert.equal(computeCapabilities({ kind: "native", format: "elf", owner: mine, platform: "linux" }).web.ok, false);
  assert.equal(computeCapabilities({ kind: "webview", format: "pe", owner: null, platform: "win32" }).web.ok, false);
  assert.equal(computeCapabilities({ kind: "native", format: "elf", owner: null, platform: "linux" }).native.ok, true);
  assert.equal(computeCapabilities({ kind: "unknown", format: null, owner: mine, platform: "linux" }).native.ok, false);
});

// Seen on a real Mac: Playwright's Chromium is "Google Chrome for Testing.app",
// whose framework is "Google Chrome for Testing Framework.framework".
test("macOS Chromium builds by bundle id or framework name: Chrome for Testing, a renamed build", () => {
  const app = (root, name, id) => ({
    [`${root}/Contents/Info.plist`]: plistXml({ CFBundleName: name, CFBundleIdentifier: id, CFBundleShortVersionString: "153.0", CFBundleExecutable: name }),
    [`${root}/Contents/MacOS/${name}`]: macho(),
    [`${root}/Contents/Frameworks/${name} Framework.framework/Resources/Info.plist`]: plistXml({ CFBundleVersion: "153.0" }),
  });
  const cft = "/Users/me/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app";
  let host = makeHost({ platform: "darwin", files: app(cft, "Google Chrome for Testing", "com.google.chrome.for.testing"), run: () => null });
  assert.equal(classify(cft, { host }).kind, "browser");
  const renamed = "/Applications/Inhouse.app";
  host = makeHost({ platform: "darwin", files: app(renamed, "Google Chrome for Testing", "com.example.inhouse"), run: () => null });
  assert.equal(classify(renamed, { host }).kind, "browser", "the framework alone says Chromium");
});
