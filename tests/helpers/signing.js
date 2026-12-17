// Real macOS code signing for tests: a throwaway certificate (made by
// app/scripts/new-mac-certificate.sh, as the real one is) and small app
// bundles signed with it by app/scripts/sign-mac.cjs, as a release is.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const signMac = createRequire(import.meta.url)(path.join(ROOT, "app", "scripts", "sign-mac.cjs"));

function has(cmd) {
  try { execFileSync("/bin/sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; }
}

// Why real signing can't run here, or false.
export const cannotSign = process.platform !== "darwin" ? "macOS only"
  : !has("openssl") ? "openssl isn't installed"
  : false;

// A new certificate in `dir`: { p12, password }.
export function makeCertificate(dir, name = "Morse Test Signing") {
  execFileSync("/bin/sh", [path.join(ROOT, "app", "scripts", "new-mac-certificate.sh"), dir, name, "2"], { stdio: "ignore" });
  return {
    p12: readFileSync(path.join(dir, "morse-mac-signing.p12")),
    password: readFileSync(path.join(dir, "morse-mac-signing.password"), "utf8"),
  };
}

// A minimal Morse.app that codesign accepts: a real executable, an
// Info.plist with Morse's bundle id, and its version inside. host: shaped
// like the Tauri build instead, with the stage in Resources and a helper app
// (code inside code, as the audio helper is) that has to be signed too.
export function makeApp(dir, version, { host = false } = {}) {
  const app = path.join(dir, "Morse.app");
  mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  const exe = path.join(app, "Contents", "MacOS", "Morse");
  copyFileSync("/usr/bin/true", exe);
  // /usr/bin/true is signed by Apple; the stand-in starts unsigned.
  execFileSync("/usr/bin/codesign", ["--remove-signature", exe]);
  writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.morse.desktop</string>
<key>CFBundleExecutable</key><string>Morse</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`);
  // In Resources: codesign refuses loose files in Contents.
  mkdirSync(path.join(app, "Contents", "Resources"));
  writeFileSync(path.join(app, "Contents", "Resources", "version.txt"), version);
  if (host) {
    mkdirSync(path.join(app, "Contents", "Resources", "app"), { recursive: true });
    writeFileSync(path.join(app, "Contents", "Resources", "app", "main.js"), "// the shell\n");
    const helper = path.join(app, "Contents", "Resources", "native", "morse-audio-tap", "build", "Morse Audio.app");
    mkdirSync(path.join(helper, "Contents", "MacOS"), { recursive: true });
    copyFileSync("/usr/bin/true", path.join(helper, "Contents", "MacOS", "morse-audio-tap"));
    execFileSync("/usr/bin/codesign", ["--remove-signature", path.join(helper, "Contents", "MacOS", "morse-audio-tap")]);
    writeFileSync(path.join(helper, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.morse.audio-tap</string>
<key>CFBundleExecutable</key><string>morse-audio-tap</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`);
  }
  return app;
}

export const versionOf = (app) => readFileSync(path.join(app, "Contents", "Resources", "version.txt"), "utf8");

// Sign `app` the way a release is signed.
export const signApp = (app, cert) => signMac.signWithOwnCertificate(app, cert);
