// Signs the Mac app with Morse's own certificate when there's no Apple
// Developer ID. electron-builder's afterPack hook: it runs before the dmg and
// the zip are made, so both carry this signature.
//
// Why: an ad-hoc signature (what an unsigned build gets) is tied to one exact
// build, so after every update macOS sees a new app and forgets the
// permissions people gave Morse (Accessibility, Screen Recording). Signed with
// the same certificate every time, each version is the same app to macOS
// ("identifier app.morse.desktop and certificate leaf = H…"), and
// app/mac-updater.js only installs an update that is signed by it too.
//
// MORSE_MAC_SIGN_P12       the certificate and key, a .p12 (base64, or a path)
// MORSE_MAC_SIGN_PASSWORD  its password
// Made once by app/scripts/new-mac-certificate.sh; see docs/dev/releasing.md.
//
// electron-builder signs only with a certificate macOS trusts (a Developer
// ID). This one is self-signed, so it's signed here with @electron/osx-sign
// (the signer electron-builder uses), from a keychain made for this build and
// deleted after it. With CSC_LINK set (a Developer ID), electron-builder signs
// instead and this does nothing.
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ENTITLEMENTS = path.join(__dirname, "..", "build", "entitlements.mac.plist");

// Why this build is or isn't signed here: null to sign, or the reason not to.
function skipReason(env, platform) {
  if (platform !== "darwin") return "not a Mac build";
  if ((env.CSC_LINK || "").trim()) return "CSC_LINK is set: electron-builder signs with the Developer ID";
  if (!(env.MORSE_MAC_SIGN_P12 || "").trim()) return "MORSE_MAC_SIGN_P12 isn't set: the app keeps an ad-hoc signature";
  if (!env.MORSE_MAC_SIGN_PASSWORD) throw new Error("MORSE_MAC_SIGN_P12 is set but MORSE_MAC_SIGN_PASSWORD isn't");
  return null;
}

// The .p12's bytes, from base64 (a secret) or a path (by hand).
function p12Bytes(value) {
  const v = value.trim();
  if (!/^[A-Za-z0-9+/=\s]+$/.test(v) && fs.existsSync(v)) return fs.readFileSync(v);
  const bytes = Buffer.from(v, "base64");
  if (bytes.length < 100) throw new Error("MORSE_MAC_SIGN_P12 is neither a .p12 file nor one in base64");
  return bytes;
}

// The SHA-1 of each code signing identity `security find-identity` lists.
function identities(listing) {
  return [...new Set([...String(listing).matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"/gm)].map((m) => m[1]))];
}

// A signing keychain this script made: <tmp>/morse-sign-XXXXXX/morse-sign.keychain-db.
const LEFTOVER = /[\\/]morse-sign-[^\\/]+[\\/]morse-sign\.keychain-db$/;

// The keychain paths `security list-keychains` prints, one quoted path a line.
function keychainsIn(listing) {
  return String(listing).split("\n").map((l) => l.trim()).filter((l) => l.length > 1 && l.startsWith('"') && l.endsWith('"')).map((l) => l.slice(1, -1));
}

// The signer electron-builder uses, so the result matches what a Developer ID
// build gets apart from the certificate.
function osxSign() {
  const builderLib = require.resolve("app-builder-lib", { paths: [path.join(__dirname, "..")] });
  return require(require.resolve("@electron/osx-sign", { paths: [builderLib] })).signAsync;
}

// Sign `app` with the identity in the .p12. Fails (and so fails the build)
// rather than leave the app ad-hoc signed when a signature was asked for.
async function signWithOwnCertificate(app, { p12, password, run = execFileSync, sign = osxSign(), log = () => {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morse-sign-"));
  const keychain = path.join(dir, "morse-sign.keychain-db");
  const keychainPassword = randomBytes(24).toString("hex");
  const p12File = path.join(dir, "identity.p12");
  fs.writeFileSync(p12File, p12, { mode: 0o600 });
  const security = (args, what) => {
    try { return run("/usr/bin/security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    // The message names the step, never the command: it holds the passwords.
    catch (e) { throw new Error(`couldn't ${what}: ${String(e.stderr || "").trim() || "security failed"}`); }
  };
  try {
    security(["create-keychain", "-p", keychainPassword, keychain], "make a keychain for signing");
    security(["set-keychain-settings", keychain], "keep the signing keychain unlocked"); // no auto-lock mid-build
    security(["unlock-keychain", "-p", keychainPassword, keychain], "unlock the signing keychain");
    security(["import", p12File, "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"], "import MORSE_MAC_SIGN_P12 (is MORSE_MAC_SIGN_PASSWORD right?)");
    // Lets codesign use the key without asking (there's no one to ask on CI).
    security(["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychain], "let codesign use the key");
    // codesign looks only in the keychains on the search list, even with
    // --keychain on some macOS versions (GitHub's Mac runners: "no identity
    // found"). Put this one first for the build; it comes off the list below.
    const listed = keychainsIn(security(["list-keychains", "-d", "user"], "read the keychain search list"));
    security(["list-keychains", "-d", "user", "-s", keychain, ...listed.filter((k) => k !== keychain)], "add the signing keychain to the search list");
    const ids = identities(security(["find-identity", "-p", "codesigning", keychain], "read the signing identity"));
    if (ids.length !== 1) throw new Error(`MORSE_MAC_SIGN_P12 must hold exactly one code signing identity, it has ${ids.length}`);
    log(`signing ${path.basename(app)} with Morse's certificate ${ids[0]}`);
    await sign({
      app, platform: "darwin", type: "distribution",
      identity: ids[0],
      identityValidation: false, // self-signed: macOS doesn't call it valid, codesign signs with it anyway
      keychain,
      preAutoEntitlements: false,
      // The same hardened runtime and entitlements as a Developer ID build.
      // No timestamp: Apple's timestamp server is for Apple certificates.
      optionsForFile: () => ({ hardenedRuntime: true, entitlements: ENTITLEMENTS, timestamp: "none" }),
    });
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: ["ignore", "ignore", "pipe"] });
  } finally {
    // delete-keychain also takes it off the search list.
    try { run("/usr/bin/security", ["delete-keychain", keychain], { stdio: "ignore" }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    // Then the list as it is now, not as it was: another program may have
    // changed it meanwhile. Only this keychain comes off, and any signing
    // keychain a stopped build left behind (its folder is gone).
    try {
      const now = keychainsIn(run("/usr/bin/security", ["list-keychains", "-d", "user"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
      const keep = now.filter((k) => k !== keychain && !(LEFTOVER.test(k) && !fs.existsSync(k)));
      if (keep.length !== now.length) run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...keep], { stdio: "ignore" });
    } catch (e) { log(`couldn't take the signing keychain off the keychain search list: ${e.message}`); }
  }
}

async function afterPack(context, env = process.env) {
  const reason = skipReason(env, context.electronPlatformName);
  if (reason) {
    if (context.electronPlatformName === "darwin") console.log(`  • not signing with Morse's certificate: ${reason}`);
    return;
  }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  await signWithOwnCertificate(app, {
    p12: p12Bytes(env.MORSE_MAC_SIGN_P12),
    password: env.MORSE_MAC_SIGN_PASSWORD,
    log: (m) => console.log(`  • ${m}`),
  });
}

module.exports = { afterPack, skipReason, p12Bytes, identities, keychainsIn, signWithOwnCertificate, ENTITLEMENTS };
