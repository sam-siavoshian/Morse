// App metadata and embedded-runtime detection from an executable path, through
// the injectable host. Given the exe (or a .app bundle), it finds the bundle/
// install dir, the display name and version, and what frameworks sit next to
// the binary (Electron, CEF, a Chromium browser, Qt, .NET, ...). The format/
// arch facts come from the Mach-O/PE/ELF header in binary.js; this adds the
// filesystem evidence around the binary.
//

import { parsePlistBuffer } from "./plist.js";

export const ASAR_HEADER_MAX = 64 * 1024 * 1024;

// The .app bundle a path belongs to (…/Slack.app/Contents/MacOS/Slack → the
// .app), or null.
export function bundleOf(p) {
  return /^(.*?\.app)(\/|$)/.exec(String(p || ""))?.[1] || null;
}

// One top-level file out of an asar archive, read through its header without
// unpacking anything. Returns a Buffer, or null.
export function readAsarFile(host, asar, name, maxBytes = 1 << 20) {
  try {
    const sizes = host.readRange(asar, 0, 16);
    if (!sizes || sizes.length < 16) return null;
    const headerSize = sizes.readUInt32LE(4);
    const jsonSize = sizes.readUInt32LE(12);
    if (jsonSize > ASAR_HEADER_MAX || jsonSize > headerSize) return null;
    const f = JSON.parse(host.readRange(asar, 16, jsonSize).toString("utf8")).files?.[name];
    if (!f || f.unpacked || !(Number(f.size) <= maxBytes)) return null;
    const buf = host.readRange(asar, 8 + headerSize + Number(f.offset), Number(f.size));
    return buf && buf.length === Number(f.size) ? buf : null;
  } catch { return null; }
}

// An Electron app's display name and version from its package.json.
// `resources` is the dir holding app/ or the asar.
export function appPackage(host, { resources, asarName = "app.asar" }) {
  const pp = host.pp;
  const text = (host.read(pp.join(resources, "app", "package.json")) || readAsarFile(host, pp.join(resources, asarName), "package.json"))?.toString("utf8");
  let product = null;
  try { product = JSON.parse(host.read(pp.join(resources, "app", "product.json"))?.toString("utf8")); } catch {}
  try {
    const p = JSON.parse(text);
    const name = [p.productName, product?.nameLong, p.desktopName?.replace(/\.desktop$/, ""), p.name]
      .find(s => typeof s === "string" && s.trim() && !/^electron$/i.test(s));
    return { name: name || null, version: typeof p.version === "string" ? p.version : null };
  } catch { return { name: null, version: null }; }
}

// Does resources/ hold an Electron app (packed or unpacked)?
function hasAsarApp(host, resources) {
  return host.exists(host.pp.join(resources, "app.asar")) || host.exists(host.pp.join(resources, "app", "package.json"));
}

// Read a macOS .app bundle: name, bundleId, version, exe, embedded frameworks.
export function readBundle(host, bundle) {
  const pp = host.pp;
  const info = parsePlistBuffer(host.read(pp.join(bundle, "Contents", "Info.plist"))) || {};
  const fwDir = pp.join(bundle, "Contents", "Frameworks");
  const frameworks = host.readdir(fwDir);
  const base = pp.basename(bundle, ".app");
  const exeName = info.CFBundleExecutable || base;
  const resources = pp.join(bundle, "Contents", "Resources");
  const macOS = pp.join(bundle, "Contents", "MacOS");

  let electron = null;
  if (frameworks.includes("Electron Framework.framework")) {
    const e = ["Resources/Info.plist", "Versions/A/Resources/Info.plist", "Versions/Current/Resources/Info.plist"]
      .map(rel => parsePlistBuffer(host.read(pp.join(fwDir, "Electron Framework.framework", rel))))
      .find(Boolean);
    electron = e?.CFBundleVersion || e?.CFBundleShortVersionString || "unknown";
  }
  const pkg = electron || hasAsarApp(host, resources) ? appPackage(host, { resources }) : {};
  return {
    bundle,
    name: info.CFBundleDisplayName || info.CFBundleName || pkg.name || base,
    bundleId: info.CFBundleIdentifier || null,
    version: info.CFBundleShortVersionString || info.CFBundleVersion || pkg.version || null,
    exe: pp.join(macOS, exeName),
    frameworks,
    plist: info,
    electron,
  };
}

// For a Windows/Linux install, the runtime evidence sitting next to the exe.
//   { runtime: "electron"|"cef"|"chromium"|"qt"|"dotnet"|null, electron?, version?, productName? }
export function siblingRuntime(host, exe) {
  const pp = host.pp;
  const dir = pp.dirname(exe);
  const has = f => host.exists(pp.join(dir, f));
  const resources = pp.join(dir, "resources");
  if (["app.asar", "electron.asar", pp.join("app", "package.json")].some(f => host.exists(pp.join(resources, f)))) {
    const v = host.read(pp.join(dir, "version"))?.toString().trim();
    const pkg = appPackage(host, { resources });
    return {
      runtime: "electron",
      electron: v && /^\d+\.\d+/.test(v) ? v.replace(/^v/, "") : null,
      ...(pkg.version && { version: pkg.version }),
      ...(pkg.name && { productName: pkg.name }),
    };
  }
  if (has("libcef.so") || has("libcef.dll") || has("Chromium Embedded Framework.framework")) return { runtime: "cef" };
  if (has("chrome_100_percent.pak") || has("chrome.dll")) return { runtime: "chromium" };
  // Qt ships its own shared libraries next to the app.
  const siblings = host.readdir(dir);
  if (siblings.some(f => /^(libQt\d|Qt\d)(Core|Widgets|Gui)/i.test(f))) return { runtime: "qt" };
  // A .NET app ships a <name>.runtimeconfig.json and often a host .dll.
  const stem = pp.basename(exe).replace(/\.exe$/i, "");
  if (host.exists(pp.join(dir, `${stem}.runtimeconfig.json`)) || host.exists(pp.join(dir, `${stem}.dll`)) && siblings.some(f => /^(coreclr|clrjit|hostfxr|hostpolicy)\./i.test(f))) {
    return { runtime: "dotnet" };
  }
  return { runtime: null };
}
