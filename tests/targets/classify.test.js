// Classification + capabilities against fixture app trees for every platform,
// on Linux CI. Proves the injectable host lets macOS/Windows logic run here.
import { test } from "node:test";
import assert from "node:assert/strict";

import { classify } from "../../src/targets/index.js";
import { computeCapabilities } from "../../src/targets/capabilities.js";
import {
  makeHost, macElectronBundle, macNativeApp, macCatalystApp,
  winNativeApp, winDotnetApp, linuxElfApp,
} from "./helpers.js";

test("macOS Electron bundle → electron, chromium+node runtimes, version from plist", () => {
  const host = makeHost({ platform: "darwin", files: macElectronBundle() });
  const c = classify("/Applications/Tunes.app", { host });
  assert.equal(c.kind, "electron");
  assert.equal(c.name, "Tunes");
  assert.equal(c.version, "1.4.2");
  assert.equal(c.bundleId, "com.example.tunes");
  assert.equal(c.format, "macho");
  assert.equal(c.arch, "arm64");
  assert.ok(c.runtimes.some(r => r.type === "electron"));
  assert.ok(c.runtimes.some(r => r.type === "node"));
});

test("native macOS app under SIP → native, read-only capability", () => {
  const host = makeHost({
    platform: "darwin", files: macNativeApp(),
    // codesign reports hardened runtime, no get-task-allow.
    run: (f) => f === "codesign" ? "Executable=/System/Applications/Notes.app\nflags=0x10000(runtime)\nTeamIdentifier=APPLE\nAuthority=Apple" : null,
  });
  const c = classify("/System/Applications/Notes.app", { host });
  assert.equal(c.kind, "native");
  assert.equal(c.signing.sip, true);
  assert.equal(c.signing.hardened, true);
  const caps = computeCapabilities({ kind: c.kind, format: c.format, signing: c.signing, owner: { isCurrentUser: true }, platform: "darwin" });
  assert.equal(caps.web.ok, false);
  assert.equal(caps.native.ok, false);
  assert.match(caps.native.reason, /SIP/);
  assert.equal(caps.ui.ok, true);
});

test("Mac Catalyst/Swift app → native with swift runtime", () => {
  const host = makeHost({ platform: "darwin", files: macCatalystApp() });
  const c = classify("/Applications/Swifty.app", { host });
  assert.equal(c.kind, "native");
  assert.ok(c.runtimes.some(r => r.type === "swift"), "expected a swift runtime");
});

test("macOS hardened runtime without get-task-allow blocks native attach", () => {
  const host = makeHost({
    platform: "darwin", files: macCatalystApp(),
    run: () => "flags=0x10000(runtime)\nTeamIdentifier=ABC123",
  });
  const c = classify("/Applications/Swifty.app", { host });
  assert.equal(c.signing.hardened, true);
  assert.equal(c.signing.getTaskAllow, false);
  const caps = computeCapabilities({ kind: "native", format: c.format, signing: c.signing, owner: { isCurrentUser: true }, platform: "darwin" });
  assert.equal(caps.native.ok, false);
  assert.match(caps.native.reason, /get-task-allow/);
});

test("Windows native PE app → native, pe/x86_64", () => {
  const host = makeHost({ platform: "win32", files: winNativeApp() });
  const c = classify("C:\\Program Files\\Widget\\Widget.exe", { host });
  assert.equal(c.kind, "native");
  assert.equal(c.format, "pe");
  assert.equal(c.arch, "x86_64");
});

test("Windows .NET app → dotnet (managed PE + runtimeconfig)", () => {
  const host = makeHost({ platform: "win32", files: winDotnetApp() });
  const c = classify("C:\\Program Files\\Managed\\Managed.exe", { host });
  assert.equal(c.kind, "dotnet");
  assert.ok(c.runtimes.some(r => r.type === "dotnet"));
});

test("Linux ELF app → native, elf/x86_64", () => {
  const host = makeHost({ platform: "linux", files: linuxElfApp() });
  const c = classify("/opt/widget/widget", { host });
  assert.equal(c.kind, "native");
  assert.equal(c.format, "elf");
});

test("another user's process zeroes every capability", () => {
  const caps = computeCapabilities({ kind: "electron", format: "macho", signing: {}, owner: { isCurrentUser: false, uid: "root" }, platform: "darwin" });
  assert.equal(caps.web.ok, false);
  assert.equal(caps.native.ok, false);
  assert.equal(caps.ui.ok, false);
  assert.match(caps.web.reason, /out of scope/);
});

test("electron app is web-attachable; plain native is not", () => {
  assert.equal(computeCapabilities({ kind: "electron", format: "macho", signing: {}, platform: "darwin" }).web.ok, true);
  assert.equal(computeCapabilities({ kind: "native", format: "elf", signing: null, platform: "linux" }).web.ok, false);
});
