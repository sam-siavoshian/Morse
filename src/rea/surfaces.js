// Surface map: every place a write can land on a target app, both inside the
// process (when attach succeeds) and outside it (when macOS or another OS lock
// holds). Built from TargetContext + REA dossier + bundle/host inspection.
//
// Each entry has the shape:
//   {
//     id:       stable string id ("surface:<kind>:<n>")
//     kind:     one of SURFACE_KINDS
//     reach:    "inside" | "outside"
//     where:    { ... }  // runtime, engine, module, file, extensions, dictionary, etc.
//     verbs:    string[] // operations this surface accepts
//     evidence: string[] // REA evidence ids or file paths supporting this entry
//   }

export const SURFACE_KINDS = Object.freeze([
  "runtime:objc",
  "runtime:swift",
  "runtime:jvm",
  "runtime:clr",
  "runtime:qt",
  "runtime:dart",
  "webview",
  "audio-out",
  "audio-in",
  "scripting",
  "document",
  "device",
  "ui-action",
]);

function readText(host, filePath) {
  if (!host || !filePath) return null;
  try {
    if (typeof host.readText === "function") return host.readText(filePath);
    if (typeof host.readFile === "function") {
      const buf = host.readFile(filePath);
      return buf ? Buffer.from(buf).toString("utf8") : null;
    }
  } catch { /* ignore unreadable host files */ }
  return null;
}

function listDir(host, dirPath) {
  if (!host || !dirPath) return [];
  try {
    if (typeof host.readdir === "function") return host.readdir(dirPath) || [];
    if (typeof host.list === "function") return host.list(dirPath) || [];
  } catch { /* ignore */ }
  return [];
}

function hasPath(host, p) {
  if (!host || !p) return false;
  try { return !!host.exists?.(p); } catch { return false; }
}

// Minimal XML plist key extraction (matches keys inside macOS Info.plist without
// spawning plutil). Handles booleans, strings, and CFBundleTypeExtensions arrays.
function parsePlistSignals(xml) {
  if (typeof xml !== "string" || !xml) return { scriptable: false, sdef: null, extensions: [] };
  const scriptable = /<key>\s*NSAppleScriptEnabled\s*<\/key>\s*(<true\s*\/>|<string>\s*(YES|true|1)\s*<\/string>)/i.test(xml);
  const sdefMatch = xml.match(/<key>\s*OSAScriptingDefinition\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i);
  const sdef = sdefMatch ? sdefMatch[1].trim() : null;
  const extensions = new Set();
  for (const m of xml.matchAll(/<key>\s*CFBundleTypeExtensions\s*<\/key>\s*<array>([\s\S]*?)<\/array>/gi)) {
    for (const s of m[1].matchAll(/<string>\s*([^<]+?)\s*<\/string>/gi)) {
      const ext = s[1].trim().replace(/^\./, "").toLowerCase();
      if (ext && ext !== "*" && ext !== "****") extensions.add(ext);
    }
  }
  return { scriptable: scriptable || !!sdef, sdef, extensions: [...extensions] };
}

function joinPath(host, ...parts) {
  if (host?.pp?.join) return host.pp.join(...parts);
  return parts.filter(Boolean).join("/").replace(/\/+/g, "/");
}

function dirnamePath(host, p) {
  if (!p) return "";
  if (host?.pp?.dirname) return host.pp.dirname(p);
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : "";
}

/**
 * Derive the list of writable surfaces for a target from its classification,
 * REA dossier data, and optional host filesystem.
 */
export function buildSurfaceMap({ target = {}, dossier = null, host = null } = {}) {
  const surfaces = [];
  const counts = Object.create(null);
  const add = (kind, reach, where, verbs, evidence = []) => {
    const n = counts[kind] || 0;
    counts[kind] = n + 1;
    surfaces.push({
      id: `surface:${kind}:${n}`,
      kind,
      reach,
      where: where || {},
      verbs: [...verbs],
      evidence: [...new Set((evidence || []).filter(Boolean).map(String))],
    });
  };

  const kind = String(target.kind || "").toLowerCase();
  const platform = target.platform || process.platform;
  const runtimes = Array.isArray(target.runtimes) ? target.runtimes : [];
  const rtTypes = new Set(runtimes.map((r) => String(typeof r === "string" ? r : r?.type || "").toLowerCase()).filter(Boolean));
  const native = dossier?.native || null;
  const libs = Array.isArray(native?.libraries) ? native.libraries : [];
  const imports = Array.isArray(native?.imports?.names) ? native.imports.names : [];
  const exportsList = Array.isArray(native?.exports?.names) ? native.exports.names : [];
  const classes = Array.isArray(native?.classes) ? native.classes : [];
  const allSyms = [...libs, ...imports, ...exportsList];
  const hasSym = (re) => allSyms.some((s) => re.test(s));
  const evIds = Array.isArray(dossier?.evidence) ? dossier.evidence.map((e) => e?.id).filter(Boolean).slice(0, 4) : [];

  const exeDir = target.exe ? dirnamePath(host, target.exe) : "";
  const resourcesDir = target.bundle ? joinPath(host, target.bundle, "Contents", "Resources") : "";
  const resources = resourcesDir ? listDir(host, resourcesDir) : [];

  // ---- Inside: runtime method surfaces ----

  if (classes.length > 0 || (platform === "darwin" && target.format === "macho") || hasSym(/libobjc/i)) {
    add(
      "runtime:objc",
      "inside",
      {
        runtime: "objc",
        ...(classes.length ? { classCount: classes.length, sampleClasses: classes.slice(0, 8) } : {}),
      },
      ["observe", "replace", "call"],
      evIds,
    );
  }

  if (rtTypes.has("swift") || hasSym(/libswiftCore|swift_allocObject/i)) {
    add("runtime:swift", "inside", { runtime: "swift" }, ["observe", "replace", "call"], evIds);
  }

  const exeDirEntries = exeDir ? listDir(host, exeDir) : [];
  const jars = [...exeDirEntries, ...resources].filter((f) => /\.jar$/i.test(String(f)));
  if (kind === "java" || rtTypes.has("jvm") || rtTypes.has("java") || hasSym(/libjvm|jvm\.dll|JNI_CreateJavaVM/i) || jars.length > 0) {
    add(
      "runtime:jvm",
      "inside",
      { runtime: "jvm", ...(jars.length ? { jars: jars.slice(0, 12) } : {}) },
      ["observe", "replace", "call"],
      evIds,
    );
  }

  if (kind === "dotnet" || dossier?.dotnet || rtTypes.has("dotnet") || hasSym(/coreclr|libmonosgen|mono-2\.0|mscoree/i)) {
    add(
      "runtime:clr",
      "inside",
      {
        runtime: "clr",
        ...(dossier?.dotnet?.path ? { assembly: dossier.dotnet.path } : {}),
        ...(dossier?.dotnet?.runtime ? { family: dossier.dotnet.runtime } : {}),
      },
      ["observe", "replace", "call"],
      evIds,
    );
  }

  if (kind === "qt" || rtTypes.has("qt") || hasSym(/Qt[56]?Core|Qt[56]?Widgets|libQt|QMetaObject/i)) {
    add("runtime:qt", "inside", { runtime: "qt" }, ["observe", "replace", "call"], evIds);
  }

  const hasAppSo = exeDir && (hasPath(host, joinPath(host, exeDir, "lib", "libapp.so")) || hasPath(host, joinPath(host, exeDir, "libapp.so")));
  const hasAppFw = target.bundle && hasPath(host, joinPath(host, target.bundle, "Contents", "Frameworks", "App.framework"));
  if (kind === "flutter" || rtTypes.has("flutter") || rtTypes.has("dart") || hasSym(/libapp\.so|flutter_windows|FlutterMacOS/i) || hasAppSo || hasAppFw) {
    const mod = hasAppSo ? "libapp.so" : hasAppFw ? "App" : "libapp";
    add("runtime:dart", "inside", { runtime: "dart", module: mod }, ["observe", "replace", "call"], evIds);
  }

  // ---- Inside: system web view script APIs ----

  const webviewEngine =
    hasSym(/WebView2Loader|ICoreWebView2|EmbeddedBrowserWebView/i) ? "webview2"
      : hasSym(/WKWebView|WebKit\.framework/i) || classes.some((c) => /WKWebView/i.test(c)) ? "wkwebview"
        : hasSym(/libwebkit2gtk|webkit_web_view/i) ? "webkit2gtk"
          : (kind === "webview" || kind === "tauri")
            ? (platform === "win32" ? "webview2" : platform === "darwin" ? "wkwebview" : "webkit2gtk")
            : null;
  if (webviewEngine) {
    const api = webviewEngine === "webview2"
      ? "ICoreWebView2.ExecuteScript"
      : webviewEngine === "wkwebview"
        ? "WKUserContentController.addUserScript / WKWebView.evaluateJavaScript"
        : "webkit_web_view_evaluate_javascript";
    add("webview", "inside", { engine: webviewEngine, api }, ["inject-script", "inject-css"], evIds);
  }

  // ---- Audio output (inside render hook + outside tap/loopback filter) ----

  const hasAudioOut =
    hasSym(/CoreAudio|AudioToolbox|AudioUnit|AVFAudio|AudioObject|WASAPI|IAudioRenderClient|mmdevapi|libpulse|libpipewire|libasound|snd_pcm/i)
    || /(spotify|music|itunes|logic|ableton|garageband|vlc|audacity|zoom|discord|slack|teams|chrome|firefox|safari|quicktime)/i.test(String(target.name || ""));
  if (hasAudioOut) {
    const api = platform === "darwin" ? "CoreAudio" : platform === "win32" ? "WASAPI" : "PipeWire/PulseAudio";
    add("audio-out", "inside", { api, hook: platform === "darwin" ? "AudioUnitRender" : platform === "win32" ? "IAudioRenderClient::ReleaseBuffer" : "pa_stream_write" }, ["filter-audio"], evIds);
    add("audio-out", "outside", { api: platform === "darwin" ? "CoreAudio process tap (mute+replay)" : platform === "win32" ? "WASAPI loopback" : "PipeWire/PulseAudio sink-input" }, ["filter-audio", "mute-and-replay"], evIds);
  }

  // ---- Outside: scripting dictionary (Apple Events / COM) ----

  const infoPlistPath = target.bundle ? joinPath(host, target.bundle, "Contents", "Info.plist") : null;
  const infoPlistXml = infoPlistPath ? readText(host, infoPlistPath) : null;
  const plist = parsePlistSignals(infoPlistXml);
  const sdefFiles = resources.filter((f) => /\.sdef$/i.test(String(f)));
  if (platform === "darwin" && (plist.scriptable || sdefFiles.length > 0)) {
    const dict = plist.sdef || sdefFiles[0] || null;
    add(
      "scripting",
      "outside",
      { transport: "apple-events", ...(dict ? { dictionary: dict } : {}), app: target.name || target.bundleId || null },
      ["send-event", "read-dictionary", "run-script"],
      dict ? [joinPath(host, resourcesDir, dict)] : (infoPlistPath ? [infoPlistPath] : []),
    );
  } else if (platform === "win32" && (hasSym(/oleaut32|IDispatch|CLSIDFromProgID/i) || target.exe)) {
    add("scripting", "outside", { transport: "com", app: target.name || null }, ["send-event", "invoke-com"], evIds);
  }

  // ---- Outside: document types the app imports / opens ----

  if (plist.extensions.length > 0) {
    add(
      "document",
      "outside",
      { extensions: plist.extensions.slice(0, 32), app: target.bundle || target.name || null },
      ["write-document", "open-document"],
      infoPlistPath ? [infoPlistPath] : [],
    );
  } else if (target.exe) {
    add(
      "document",
      "outside",
      { app: target.bundle || target.exe },
      ["write-document", "open-document"],
      [],
    );
  }

  // ---- Outside: virtual MIDI / virtual audio input devices ----

  const hasMidi = hasSym(/CoreMIDI|MIDIClient|winmm|libasound|snd_seq/i)
    || /(logic|garageband|ableton|fl studio|reaper|cubase|pro tools|mainstage|synth|midi)/i.test(String(target.name || ""));
  const hasMic = hasSym(/AVCapture|CoreAudio|AudioUnit|mmdevapi|libpulse|libpipewire/i)
    || /(zoom|meet|teams|discord|slack|facetime|skype|obs|quicktime|voice|podcast|logic|garageband|audacity)/i.test(String(target.name || ""));
  if (hasMidi || hasMic) {
    const verbs = [];
    if (hasMidi) verbs.push("virtual-midi");
    if (hasMic) verbs.push("virtual-mic");
    add("device", "outside", { midi: hasMidi, mic: hasMic, platform }, verbs, evIds);
  }

  // ---- Outside: UI accessibility & unnamed controls (nib identifiers / positions) ----

  const nibs = resources.filter((f) => /\.(nib|storyboardc)$/i.test(String(f)));
  add(
    "ui-action",
    "outside",
    {
      transport: platform === "darwin" ? "accessibility" : platform === "win32" ? "uia" : "at-spi",
      selectors: ["path", "identifier", "position"],
      ...(nibs.length ? { nibs: nibs.slice(0, 16) } : {}),
    },
    ["press", "setValue", "focus", "type", "key", "click-position"],
    nibs.slice(0, 4).map((f) => joinPath(host, resourcesDir, f)),
  );

  return surfaces;
}

/** One-line summary of the surface map for dossier.summary and capabilities. */
export function summarizeSurfaces(surfaces) {
  if (!Array.isArray(surfaces) || !surfaces.length) return "";
  const inside = [...new Set(surfaces.filter((s) => s.reach === "inside").map((s) => s.kind))];
  const outside = [...new Set(surfaces.filter((s) => s.reach === "outside").map((s) => s.kind))];
  const parts = [];
  if (inside.length) parts.push(`inside: ${inside.join(", ")}`);
  if (outside.length) parts.push(`outside: ${outside.join(", ")}`);
  return parts.join("; ");
}

export default { SURFACE_KINDS, buildSurfaceMap, summarizeSurfaces };
