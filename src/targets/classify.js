// Classification: given an executable or a .app bundle, what the app is built
// on. Produces
//   { kind, runtimes, format, arch, bits, name, version, bundle, bundleId,
//     signing, exe }
//   kind ∈ electron | cef | browser | webview | dotnet | java | qt | flutter |
//          native | unknown
//
// It reads the binary header and the files around the binary, through the
// injectable host. It is the fast, static shape that routes the dossier and
// the capabilities; the deep facts are REA's job. ("tauri" is part of the
// contract's vocabulary but isn't told apart from a plain native app here:
// a Tauri binary links the system WebView, which leaves no sibling files.)

import { classifyHeader, isManagedPe, HEADER_BYTES } from "./binary.js";
import { readBundle, siblingRuntime, bundleOf } from "./bundle.js";
import { signingFacts } from "./signing.js";

const BROWSER_IDS = new Set([
  "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
  "com.google.chrome.for.testing", "org.chromium.Chromium", "com.microsoft.edgemac",
  "com.brave.Browser", "company.thebrowser.Browser", "com.vivaldi.Vivaldi",
  "com.operasoftware.Opera",
]);
const BROWSER_EXE = /^(google-?chrome(-stable|-beta|-unstable)?|chrome|chromium(-browser)?|msedge|microsoft-edge(-stable|-beta|-dev)?|brave(-browser)?|vivaldi(-bin|-stable)?|opera|arc)$/i;
const FIREFOX_IDS = new Set([
  "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "org.mozilla.nightly",
  "app.zen-browser.zen", "io.gitlab.librewolf-community.librewolf",
]);
const FIREFOX_EXE = /^(firefox(-esr|-bin|-nightly|-developer-edition)?|zen(-browser|-bin)?|librewolf)$/i;

export function classify(exe, { host } = {}) {
  if (!host) throw new Error("classify needs a host (createHost)");
  const pp = host.pp;
  exe = String(exe || "");

  // On macOS the runnable binary lives inside the bundle.
  const bundle = host.platform === "darwin" ? bundleOf(exe) : null;
  const meta = bundle ? readBundle(host, bundle) : null;
  const binaryPath = meta?.exe || exe;
  const head = host.readRange(binaryPath, 0, HEADER_BYTES);
  const header = classifyHeader(head);

  const ev = evidence(host, { binaryPath, meta });
  const { kind, runtimes } = decide({ pp, binaryPath, meta, header, head, ev });

  return {
    kind,
    runtimes,
    format: header.format,
    arch: header.arch,
    bits: header.bits,
    name: meta?.name || ev.productName || pp.basename(bundle || binaryPath).replace(/\.(app|exe)$/i, ""),
    version: meta?.version || ev.version || null,
    bundle,
    bundleId: meta?.bundleId || null,
    signing: header.format || bundle ? signingFacts(host, { exe: binaryPath, bundle }) : null,
    exe: binaryPath,
  };
}

// The runtime evidence around the binary.
function evidence(host, { binaryPath, meta }) {
  const pp = host.pp;
  const ev = { electron: null, cef: false, chromium: false, qt: false, dotnet: false, java: false, flutter: false, webview2: false, swift: false, productName: null, version: null };
  if (meta) {
    const fw = meta.frameworks;
    ev.electron = meta.electron;
    ev.cef = fw.includes("Chromium Embedded Framework.framework");
    // "Google Chrome Framework", "Google Chrome for Testing Framework",
    // "Microsoft Edge Framework", "Chromium Framework", …
    ev.chromium = fw.some(f => /^(Google Chrome|Chromium|Microsoft Edge|Brave Browser|Vivaldi|Opera)\b[\w .-]* Framework\.framework$/.test(f) || /(Chrome|Chromium|Edge|Brave Browser|Vivaldi|Opera) Framework\.framework$/.test(f));
    // Only apps built for macOS < 10.14.4 embed the Swift runtime; newer Swift
    // apps link the OS copy and are indistinguishable here.
    ev.swift = fw.some(f => /^libswift\w+\.dylib$/.test(f));
    ev.qt = fw.some(f => /^Qt\w+\.framework$/.test(f));
    ev.flutter = fw.includes("FlutterMacOS.framework");
    return ev;
  }
  if (!binaryPath) return ev;
  const s = siblingRuntime(host, binaryPath);
  if (s.runtime === "electron") Object.assign(ev, { electron: s.electron || "unknown", version: s.version || null, productName: s.productName || null });
  else if (s.runtime) ev[s.runtime] = true;
  const dir = pp.dirname(binaryPath);
  const sib = host.readdir(dir);
  ev.webview2 = sib.includes("WebView2Loader.dll");
  ev.flutter = sib.some(f => /^(flutter_windows\.dll|libflutter_linux_gtk\.so)$/i.test(f)) || host.isDir(pp.join(dir, "data", "flutter_assets"));
  ev.java = sib.some(f => /^(libjvm\.so|jvm\.dll)$/i.test(f)) || host.isDir(pp.join(dir, "jre")) || host.isDir(pp.join(dir, "lib", "server"));
  return ev;
}

function decide({ pp, binaryPath, meta, header, head, ev }) {
  const base = pp.basename(binaryPath).replace(/\.exe$/i, "");
  // Electron first: for Morse an Electron app is Electron even if it browses.
  if (ev.electron) {
    return { kind: "electron", runtimes: [{ type: "electron", version: ev.electron === "unknown" ? null : ev.electron }, { type: "chromium" }, { type: "node" }] };
  }
  if (BROWSER_IDS.has(meta?.bundleId) || BROWSER_EXE.test(base)) return { kind: "browser", runtimes: [{ type: "chromium" }] };
  if (FIREFOX_IDS.has(meta?.bundleId) || FIREFOX_EXE.test(base)) return { kind: "browser", runtimes: [{ type: "gecko" }, { type: "bidi" }] };
  if (ev.cef) return { kind: "cef", runtimes: [{ type: "cef" }, { type: "chromium" }] };
  // Chromium's own files next to the binary but no app.asar: a Chromium build
  // (or NW.js-style shell); the web adapter treats it as a browser.
  if (ev.chromium) return { kind: "browser", runtimes: [{ type: "chromium" }] };
  if (ev.webview2) return { kind: "webview", runtimes: [{ type: "webview2" }] };
  if (ev.flutter) return { kind: "flutter", runtimes: [{ type: "flutter" }, { type: "dart" }] };
  if (ev.dotnet || (header.format === "pe" && isManagedPe(head))) return { kind: "dotnet", runtimes: [{ type: "dotnet" }] };
  if (ev.java || /^javaw?$/i.test(base)) return { kind: "java", runtimes: [{ type: "jvm" }] };
  const nr = nativeRuntime(header.format);
  if (ev.qt) return { kind: "qt", runtimes: [{ type: "qt" }, nr].filter(Boolean) };
  if (header.format) return { kind: "native", runtimes: [ev.swift && { type: "swift" }, nr].filter(Boolean) };
  return { kind: "unknown", runtimes: [] };
}

function nativeRuntime(format) {
  return { macho: { type: "objc/c++" }, pe: { type: "native-win" }, elf: { type: "native-elf" } }[format] || null;
}
