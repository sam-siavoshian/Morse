// Classification: given an executable, decide what an app is built on, beyond
// "is it Electron". Produces { kind, runtimes, format, arch, name, version,
// bundle, bundleId, signing }.
//
//   kind ∈ electron | cef | browser | tauri | webview | dotnet | java | qt |
//          flutter | native | unknown
//
// Everything reads through the injectable host, so each platform's logic runs
// against fixture trees on Linux CI. The deep facts (symbols, pseudocode) are
// REA's job; this is the fast, static shape that routes the dossier and decides
// which adapters can plausibly attach.

import { classifyHeader, readFuseWire, FUSE_SENTINEL, HEADER_BYTES } from "./binary.js";
import { readBundle, siblingRuntime, bundleOf } from "./bundle.js";
import { signingFacts } from "./signing.js";

const BROWSER_IDS = new Set([
  "com.google.Chrome", "org.chromium.Chromium", "com.microsoft.edgemac",
  "com.brave.Browser", "company.thebrowser.Browser", "com.vivaldi.Vivaldi",
  "com.operasoftware.Opera",
]);
const BROWSER_EXE = /^(google-?chrome(-stable)?|chromium(-browser)?|msedge|microsoft-edge(-stable)?|brave(-browser)?|vivaldi(-stable)?|opera|chrome|arc)(\.exe)?$/i;

// classify(exe, { host }) → the static shape. `host` is injectable (fixtures).
export function classify(exe, { host } = {}) {
  if (!host) throw new Error("classify requires a host (createHost)");
  const pp = host.pp;
  exe = String(exe || "");

  // 1. The binary header (format, arch). On macOS the runnable binary lives in
  //    the bundle; classify the bundle's exe when given a bundle path.
  const bundle = host.platform === "darwin" ? bundleOf(exe) : null;
  let meta = bundle ? readBundle(host, bundle) : null;
  const binaryPath = meta?.exe || exe;
  const head = host.read?.length ? readHead(host, binaryPath) : null;
  const header = classifyHeader(head) || { format: null, arch: null };

  // 2. Runtime evidence around the binary.
  const ev = runtimeEvidence(host, { exe, binaryPath, bundle, meta });

  // 3. Decide the kind and runtimes.
  const { kind, runtimes } = decide({ host, exe, binaryPath, bundle, meta, header, ev });

  const name = meta?.name
    || ev.productName
    || pp.basename(bundle || binaryPath).replace(/\.(app|exe)$/i, "");
  const version = meta?.version || ev.version || null;

  return {
    kind,
    runtimes,
    format: header.format,
    arch: header.arch,
    bits: header.bits ?? null,
    name,
    version,
    bundle: bundle || null,
    bundleId: meta?.bundleId || null,
    signing: signingFacts(host, { exe: binaryPath, bundle }),
    exe: binaryPath,
  };
}

function readHead(host, p) {
  try { return host.readRange(p, 0, HEADER_BYTES); } catch { return null; }
}

// What sits next to the binary, across platforms.
function runtimeEvidence(host, { exe, binaryPath, bundle, meta }) {
  const pp = host.pp;
  const out = { electron: null, cef: false, chromium: false, qt: false, dotnet: false, java: false, flutter: false, webview2: false, swift: false, productName: null, version: null, frameworks: [] };

  if (bundle && meta) {
    out.frameworks = meta.frameworks || [];
    if (meta.electron) out.electron = meta.electron;
    const fw = meta.frameworks || [];
    if (fw.includes("Chromium Embedded Framework.framework")) out.cef = true;
    if (fw.some(f => /(Chrome|Chromium|Edge|Brave Browser|Vivaldi|Opera) Framework\.framework$/.test(f))) out.chromium = true;
    if (fw.some(f => /^libswift\w+\.dylib$/.test(f))) out.swift = true;
    if (fw.some(f => /^Qt\w+\.framework$/.test(f))) out.qt = true;
    if (fw.includes("FlutterMacOS.framework") || fw.includes("App.framework")) out.flutter = true;
    if (meta.plist?.productName) out.productName = meta.plist.productName;
  } else if (binaryPath) {
    const s = siblingRuntime(host, binaryPath);
    if (s.runtime === "electron") { out.electron = s.electron || "unknown"; out.version = s.version; out.productName = s.productName; }
    else if (s.runtime === "cef") out.cef = true;
    else if (s.runtime === "chromium") out.chromium = true;
    else if (s.runtime === "qt") out.qt = true;
    else if (s.runtime === "dotnet") out.dotnet = true;
    const dir = pp.dirname(binaryPath);
    const sib = host.readdir(dir);
    if (sib.includes("WebView2Loader.dll")) out.webview2 = true;
    if (sib.some(f => /^(flutter_windows\.dll|libflutter_linux_gtk\.so|flutter_assets)$/i.test(f)) || host.isDir(pp.join(dir, "data", "flutter_assets"))) out.flutter = true;
    if (sib.some(f => /^(libjvm\.so|jvm\.dll)$/i.test(f)) || host.exists(pp.join(dir, "jre")) || host.isDir(pp.join(dir, "lib", "server"))) out.java = true;
  }
  return out;
}

function decide({ host, exe, binaryPath, bundle, meta, header, ev }) {
  const pp = host.pp;
  const base = pp.basename(binaryPath || exe).replace(/\.exe$/i, "");
  const isBrowser = BROWSER_IDS.has(meta?.bundleId) || BROWSER_EXE.test(base) || (ev.chromium && /chrom|brave|edge|vivaldi|opera|arc/i.test(meta?.name || base));

  // Electron is first: an Electron browser is still an Electron app for Morse.
  if (ev.electron) {
    const runtimes = [{ type: "electron", version: ev.electron === "unknown" ? null : ev.electron }, { type: "chromium" }, { type: "node" }];
    return { kind: "electron", runtimes };
  }
  if (isBrowser) return { kind: "browser", runtimes: [{ type: "chromium" }] };
  if (ev.cef) return { kind: "cef", runtimes: [{ type: "cef" }, { type: "chromium" }] };
  if (ev.chromium) return { kind: "browser", runtimes: [{ type: "chromium" }] };
  if (ev.webview2) return { kind: "webview", runtimes: [{ type: "webview2" }] };
  if (ev.flutter) return { kind: "flutter", runtimes: [{ type: "flutter" }, { type: "dart" }] };
  if (ev.dotnet || isManagedPe(host, binaryPath, header)) return { kind: "dotnet", runtimes: [{ type: "dotnet" }] };
  if (ev.java || /^javaw?$/i.test(base)) return { kind: "java", runtimes: [{ type: "jvm" }] };
  if (ev.qt) return { kind: "qt", runtimes: [{ type: "qt" }, nativeRuntime(header)].filter(Boolean) };

  // A native app: Swift/ObjC on macOS, otherwise plain native.
  if (header.format) {
    const runtimes = [];
    if (ev.swift) runtimes.push({ type: "swift" });
    const nr = nativeRuntime(header);
    if (nr) runtimes.push(nr);
    return { kind: "native", runtimes };
  }
  return { kind: "unknown", runtimes: [] };
}

function nativeRuntime(header) {
  if (header.format === "macho") return { type: "objc/c++" };
  if (header.format === "pe") return { type: "native-win" };
  if (header.format === "elf") return { type: "native-elf" };
  return null;
}

// A managed (.NET) PE carries a COM descriptor (CLI header) in data directory
// index 14 of its optional header. Light parse of the first bytes we read.
function isManagedPe(host, exe, header) {
  if (header.format !== "pe") return false;
  try {
    const buf = host.readRange(exe, 0, 0x400);
    if (!buf || buf.length < 0x40) return false;
    const peOff = buf.readUInt32LE(0x3c);
    if (peOff + 0xf8 > buf.length || buf[peOff] !== 0x50 || buf[peOff + 1] !== 0x45) return false;
    const optMagic = buf.readUInt16LE(peOff + 24);
    const dirBase = peOff + 24 + (optMagic === 0x20b ? 112 : 96); // PE32+ vs PE32
    const comRva = dirBase + 14 * 8 <= buf.length ? buf.readUInt32LE(dirBase + 14 * 8) : 0;
    return comRva !== 0;
  } catch { return false; }
}
