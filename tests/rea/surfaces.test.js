import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSurfaceMap, summarizeSurfaces } from "../../src/rea/surfaces.js";
import { computeCapabilities, summarizeCapabilities } from "../../src/targets/capabilities.js";
import { buildBriefing } from "../../src/agent/briefing.js";
import { briefingContext } from "../../src/agent/instructions.js";

function fakeHost(files = {}, dirs = {}) {
  return {
    exists: (p) => p in files || p in dirs,
    readText: (p) => (typeof files[p] === "string" ? files[p] : null),
    readdir: (d) => dirs[d] || [],
    pp: {
      join: (...xs) => xs.filter(Boolean).join("/").replace(/\/+/g, "/"),
      dirname: (p) => p.slice(0, p.lastIndexOf("/")),
    },
  };
}

test("surfaces: detects macOS creative app scripting, document types, MIDI/audio, nibs, and ObjC", () => {
  const bundle = "/Applications/Studio.app";
  const plist = `<?xml version="1.0"?><plist><dict>
    <key>NSAppleScriptEnabled</key><true/>
    <key>OSAScriptingDefinition</key><string>Studio.sdef</string>
    <key>CFBundleDocumentTypes</key><array><dict>
      <key>CFBundleTypeExtensions</key><array><string>fcpxml</string><string>mid</string></array>
    </dict></array>
  </dict></plist>`;
  const host = fakeHost(
    { [`${bundle}/Contents/Info.plist`]: plist },
    { [`${bundle}/Contents/Resources`]: ["Studio.sdef", "MainMenu.nib"] },
  );
  const target = {
    id: "com.example.studio", name: "Logic Studio", kind: "native", format: "macho", platform: "darwin",
    exe: `${bundle}/Contents/MacOS/Studio`, bundle, runtimes: [{ type: "swift" }],
  };
  const dossier = {
    native: { libraries: ["CoreAudio", "CoreMIDI"], classes: ["NSDocument", "MainView"], exports: { names: [] }, imports: { names: [] } },
    evidence: [{ id: "ev_1" }],
  };
  const surfaces = buildSurfaceMap({ target, dossier, host });
  const kinds = new Set(surfaces.map((s) => s.kind));
  for (const k of ["runtime:objc", "runtime:swift", "audio-out", "scripting", "document", "device", "ui-action"]) {
    assert.ok(kinds.has(k), `missing surface kind ${k}`);
  }
  const doc = surfaces.find((s) => s.kind === "document");
  assert.deepEqual(doc.where.extensions, ["fcpxml", "mid"]);
  const script = surfaces.find((s) => s.kind === "scripting");
  assert.equal(script.where.dictionary, "Studio.sdef");
  assert.equal(script.reach, "outside");
  const ui = surfaces.find((s) => s.kind === "ui-action");
  assert.deepEqual(ui.where.nibs, ["MainMenu.nib"]);
  assert.match(summarizeSurfaces(surfaces), /inside:.*runtime:objc/);
  assert.match(summarizeSurfaces(surfaces), /outside:.*scripting/);
});

test("surfaces: detects JVM, Qt, Flutter/Dart, CLR, and system WebView engines", () => {
  const jvm = buildSurfaceMap({ target: { kind: "java", platform: "linux", exe: "/opt/app/bin/app" }, dossier: { native: { libraries: ["libjvm.so"] } } });
  assert.ok(jvm.some((s) => s.kind === "runtime:jvm" && s.reach === "inside"));

  const qt = buildSurfaceMap({ target: { kind: "qt", platform: "linux", exe: "/opt/qt/app" }, dossier: { native: { libraries: ["libQt6Widgets.so"] } } });
  assert.ok(qt.some((s) => s.kind === "runtime:qt" && s.reach === "inside"));

  const dart = buildSurfaceMap({ target: { kind: "flutter", platform: "linux", exe: "/opt/fl/app" }, dossier: { native: { libraries: ["libapp.so"] } } });
  assert.ok(dart.some((s) => s.kind === "runtime:dart" && s.where.module === "libapp"));

  const clr = buildSurfaceMap({ target: { kind: "dotnet", platform: "win32", exe: "C:/App/App.exe" }, dossier: { dotnet: { path: "C:/App/App.dll", runtime: "coreclr" } } });
  assert.ok(clr.some((s) => s.kind === "runtime:clr" && s.where.assembly === "C:/App/App.dll"));

  const tauri = buildSurfaceMap({ target: { kind: "tauri", platform: "linux", exe: "/opt/t/app" }, dossier: { native: { libraries: ["libwebkit2gtk-4.1.so"] } } });
  const wv = tauri.find((s) => s.kind === "webview");
  assert.ok(wv && wv.where.engine === "webkit2gtk" && wv.verbs.includes("inject-script"));
});

test("capabilities summarizes surface map and never cancels outside work when inside list is empty", () => {
  const surfaces = [{ id: "surface:document:0", kind: "document", reach: "outside", where: {}, verbs: ["open-document"], evidence: [] }];
  const caps = computeCapabilities({ kind: "native", format: "macho", platform: "darwin", signing: { hardened: true, getTaskAllow: false }, surfaces });
  assert.equal(caps.native.ok, true);
  assert.equal(caps.os.ok, true);
  assert.equal(caps.audio.ok, true);
  assert.deepEqual(caps.surfaces.inside, []);
  assert.deepEqual(caps.surfaces.outside, ["document"]);

  const withWv = summarizeCapabilities(computeCapabilities({ kind: "native", format: "elf", platform: "linux" }), [
    { id: "surface:webview:0", kind: "webview", reach: "inside", where: { engine: "webkit2gtk" }, verbs: ["inject-script"], evidence: [] },
  ]);
  assert.equal(withWv.web.ok, true);
});

test("briefing and briefingContext preserve surface map safely", () => {
  const raw = {
    target: { name: "Studio", kind: "native", format: "macho", platform: "darwin", capabilities: computeCapabilities({ kind: "native", format: "macho", platform: "darwin" }) },
    dossier: {
      summary: "Studio native app",
      surfaces: [
        { id: "surface:runtime:objc:0", kind: "runtime:objc", reach: "inside", verbs: ["observe", "replace"] },
        { id: "surface:scripting:0", kind: "scripting", reach: "outside", verbs: ["send-event"] },
      ],
    },
  };
  const clean = briefingContext(raw);
  assert.equal(clean.dossier.surfaces.length, 2);
  assert.equal(clean.dossier.surfaces[0].kind, "runtime:objc");
  const text = buildBriefing(clean);
  assert.match(text, /Surfaces mapped for this app/);
  assert.match(text, /\[inside\] runtime:objc: observe, replace/);
  assert.match(text, /\[outside\] scripting: send-event/);
});
