import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { validateNativePart, TARGET_KINDS, METHOD_RUNTIMES, ACTION_KINDS } from "../../src/adapters/native/schema.js";
import { AGENT_SOURCE } from "../../src/adapters/native/agent.js";
import { compileWebViewPayload } from "../../src/adapters/native/webview.js";
import { validatePart, adapterForPart } from "../../src/mods/schema.js";

test("native schema: accepts method targets for objc, swift, jvm, qt, dart, and clr", () => {
  assert.ok(TARGET_KINDS.includes("method"));
  for (const rt of ["objc", "swift", "jvm", "clr", "qt", "dart"]) assert.ok(METHOD_RUNTIMES.includes(rt));
  assert.ok(ACTION_KINDS.includes("webview"));

  // ObjC observe
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "objc", class: "NSApplication", method: "- sendEvent:" },
    action: { kind: "observe", onEnter: "emit({ hit: true });" },
  }).ok, true);

  // JVM replace (no native retType/argTypes required for managed methods)
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "jvm", class: "com.example.App", method: "compute", signature: "int,int" },
    action: { kind: "replace", body: "return orig(args[0], args[1]) + 1;" },
  }).ok, true);

  // Qt slot call
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "qt", class: "MainWindow", method: "onSaveClicked" },
    action: { kind: "call", args: [] },
  }).ok, true);

  // Dart AOT offset
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "dart", module: "libapp.so", offset: "0x12340" },
    action: { kind: "observe", onEnter: "log('dart hit');" },
  }).ok, true);

  // CLR method
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "clr", module: "Assembly-CSharp", class: "Game.Player", method: "TakeDamage" },
    action: { kind: "observe", onEnter: "emit({ dmg: args[1].toInt32() });" },
  }).ok, true);
});

test("native schema: rejects malformed method targets", () => {
  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "python", class: "Foo", method: "bar" },
    action: { kind: "observe", onEnter: "log(1)" },
  }).ok, false);

  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "jvm", method: "run" },
    action: { kind: "observe", onEnter: "log(1)" },
  }).ok, false);

  assert.equal(validateNativePart({
    kind: "native",
    target: { kind: "method", runtime: "dart" },
    action: { kind: "observe", onEnter: "log(1)" },
  }).ok, false);
});

test("webview part: validates and routes web part with via:'webview' to the native adapter", () => {
  const part = { kind: "web", via: "webview", engine: "webkit2gtk", css: "body { background: #111; }", js: "morse.css('p{color:red}');" };
  const v = validatePart(part);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(v.adapter, "native");
  assert.equal(adapterForPart(part), "native");

  assert.equal(validatePart({ kind: "web", via: "bogus", css: "a{}" }).ok, false);
  assert.equal(validateNativePart({ kind: "native", action: { kind: "webview", engine: "wkwebview", js: "morse.el('div')" } }).ok, true);
  assert.equal(validateNativePart({ kind: "native", action: { kind: "webview" } }).ok, false);

  const compiled = compileWebViewPayload("wv-1", { css: "body{color:red}", js: "morse.el('span', {}, 'hi')" });
  assert.match(compiled.runSource, /__morseKit|morse/);
  assert.match(compiled.offSource, /wv-1/);
});

test("AGENT_SOURCE with method bridges and webview support parses as valid JavaScript", () => {
  // Parse (without executing) to verify zero syntax errors in the Frida agent bundle.
  assert.doesNotThrow(() => new vm.Script(AGENT_SOURCE));
  assert.match(AGENT_SOURCE, /function installMethod\(/);
  assert.match(AGENT_SOURCE, /function installWebView\(/);
  assert.match(AGENT_SOURCE, /__resolveObjcImp/);
  assert.match(AGENT_SOURCE, /__installJvmMethod/);
  assert.match(AGENT_SOURCE, /__resolveQtAddress/);
  assert.match(AGENT_SOURCE, /__resolveDartAddress/);
  assert.match(AGENT_SOURCE, /__resolveClrAddress/);
  assert.match(AGENT_SOURCE, /__installWebKitGtk/);
  assert.match(AGENT_SOURCE, /__installWkWebView/);
  assert.match(AGENT_SOURCE, /__installWebView2/);
});
