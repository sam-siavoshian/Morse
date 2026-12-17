// Signs the Mac app (the Tauri build of app/host) before the zip, the dmg and
// the update archive are made, so all three carry this signature.
// app/scripts/release.mjs calls signMac() on each Morse.app it builds.
//
// Morse's own certificate (no Apple account needed). An ad-hoc signature (what
// an unsigned build gets) is tied to one exact build, so after every update
// macOS sees a new app and forgets the permissions people gave Morse
// (Accessibility, Screen Recording). Signed with the same certificate every
// time, each version is the same app to macOS ("identifier app.morse.desktop
// and certificate leaf = H…"), and an update is installed only when it's
// signed by it too: the Electron builds (2.0.8 and earlier) check that before
// they install the zip latest-mac.yml names (tests/app/migration.test.js runs
// their check, frozen, against this app).
//
// MORSE_MAC_SIGN_P12       the certificate and key, a .p12 (base64, or a path)
// MORSE_MAC_SIGN_PASSWORD  its password
// Made once by app/scripts/new-mac-certificate.sh; see docs/dev/releasing.md.
//
// Or an Apple Developer ID instead: CSC_LINK (the Developer ID Application
// .p12, base64 or a path) and CSC_KEY_PASSWORD. Then the signature carries
// Apple's timestamp, and with APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and
// APPLE_TEAM_ID the app is notarized and stapled. Moving to it changes the
// app's designated requirement: Macs on a build signed with Morse's own
// certificate then refuse the update (docs/dev/releasing.md).
//
// The identity is imported into a keychain made for this build and deleted
// after it. Every piece of code inside the app is signed first, innermost
// first (the audio helper, Morse Audio.app, and any other Mach-O file), then
// the app itself, with the hardened runtime and app/host/entitlements.plist.
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ENTITLEMENTS = path.join(__dirname, "..", "host", "entitlements.plist");

// Which certificate signs this build: { kind: "morse" | "developer-id", p12, password },
// or { skip: reason }.
function signingIdentity(env, platform = process.platform) {
  if (platform !== "darwin") return { skip: "not a Mac build" };
  if ((env.CSC_LINK || "").trim()) {
    if (!env.CSC_KEY_PASSWORD) throw new Error("CSC_LINK is set but CSC_KEY_PASSWORD isn't");
    return { kind: "developer-id", p12: env.CSC_LINK, password: env.CSC_KEY_PASSWORD };
  }
  if (!(env.MORSE_MAC_SIGN_P12 || "").trim()) return { skip: "MORSE_MAC_SIGN_P12 isn't set: the app keeps an ad-hoc signature" };
  if (!env.MORSE_MAC_SIGN_PASSWORD) throw new Error("MORSE_MAC_SIGN_P12 is set but MORSE_MAC_SIGN_PASSWORD isn't");
  return { kind: "morse", p12: env.MORSE_MAC_SIGN_P12, password: env.MORSE_MAC_SIGN_PASSWORD };
}

// Why this build isn't signed, or null when it is (kept for the release log and tests).
function skipReason(env, platform) {
  return signingIdentity(env, platform).skip || null;
}

// The .p12's bytes, from base64 (a secret) or a path (by hand).
function p12Bytes(value) {
  const v = value.trim();
  if (!/^[A-Za-z0-9+/=\s]+$/.test(v) && fs.existsSync(v)) return fs.readFileSync(v);
  const bytes = Buffer.from(v, "base64");
  if (bytes.length < 100) throw new Error("the signing certificate is neither a .p12 file nor one in base64");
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

// Mach-O magic numbers (thin and fat, either byte order). A fat header's
// count of architectures tells it apart from a Java class file (also CAFEBABE).
function isMachO(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const b = Buffer.alloc(8);
    if (fs.readSync(fd, b, 0, 8, 0) < 8) return false;
    const magic = b.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return true;
    if (magic === 0xcafebabe || magic === 0xbebafeca) return b.readUInt32BE(4) > 0 && b.readUInt32BE(4) < 30;
    return false;
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const BUNDLE = /\.(app|framework|bundle|xpc|appex|plugin|dylib-bundle)$/;

// What has to be signed inside `app`, innermost first: Mach-O files and
// nested bundles, deepest first, never the app's own executable (signing the
// app signs it). Symlinks are skipped (a framework's Versions/Current).
function nestedCode(app) {
  const main = path.join(app, "Contents", "MacOS");
  const found = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { walk(abs); if (BUNDLE.test(name)) found.push(abs); continue; }
      if (path.dirname(abs) === main && name === mainExecutable(app)) continue;
      if (isMachO(abs)) found.push(abs);
    }
  };
  walk(path.join(app, "Contents"));
  const depth = (p) => p.split(path.sep).length;
  return found.sort((a, b) => depth(b) - depth(a) || a.localeCompare(b));
}

function mainExecutable(app) {
  const plist = fs.readFileSync(path.join(app, "Contents", "Info.plist"), "utf8");
  const m = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
  return m ? m[1] : path.basename(app, ".app");
}

// codesign every piece of `app`, innermost first, then the app.
function codesignAll({ app, identity, keychain, entitlements = ENTITLEMENTS, timestamp = false, run = execFileSync, log = () => {} }) {
  const base = ["--force", "--sign", identity, "--keychain", keychain, "--options", "runtime", timestamp ? "--timestamp" : "--timestamp=none"];
  for (const code of nestedCode(app)) {
    log(`signing ${path.relative(app, code)}`);
    run("/usr/bin/codesign", [...base, "--entitlements", entitlements, code], { stdio: ["ignore", "ignore", "pipe"] });
  }
  run("/usr/bin/codesign", [...base, "--entitlements", entitlements, app], { stdio: ["ignore", "ignore", "pipe"] });
}

// Sign `app` with the identity in the .p12. Fails (and so fails the build)
// rather than leave the app ad-hoc signed when a signature was asked for.
// which: how the certificate is named in an error ("MORSE_MAC_SIGN_P12", "CSC_LINK").
async function signWithOwnCertificate(app, { p12, password, which = "MORSE_MAC_SIGN_P12", timestamp = false, entitlements = ENTITLEMENTS, run = execFileSync, sign = codesignAll, log = () => {} }) {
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
    security(["import", p12File, "-k", keychain, "-P", password, "-T", "/usr/bin/codesign"], `import ${which} (is ${which === "CSC_LINK" ? "CSC_KEY_PASSWORD" : "MORSE_MAC_SIGN_PASSWORD"} right?)`);
    // Lets codesign use the key without asking (there's no one to ask on CI).
    security(["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychain], "let codesign use the key");
    // codesign looks only in the keychains on the search list, even with
    // --keychain on some macOS versions (GitHub's Mac runners: "no identity
    // found"). Put this one first for the build; it comes off the list below.
    const listed = keychainsIn(security(["list-keychains", "-d", "user"], "read the keychain search list"));
    security(["list-keychains", "-d", "user", "-s", keychain, ...listed.filter((k) => k !== keychain)], "add the signing keychain to the search list");
    const ids = identities(security(["find-identity", "-p", "codesigning", keychain], "read the signing identity"));
    if (ids.length !== 1) throw new Error(`the signing certificate must hold exactly one code signing identity, it has ${ids.length}`);
    log(`signing ${path.basename(app)} with certificate ${ids[0]}`);
    // Extended attributes (Finder info, provenance) make codesign refuse a bundle.
    run("/usr/bin/xattr", ["-cr", app], { stdio: "ignore" });
    try { await sign({ app, identity: ids[0], keychain, entitlements, timestamp, run, log }); }
    catch (e) { throw new Error(`couldn't sign ${path.basename(app)}: ${String(e.stderr || e.message || e).trim().split("\n").pop()}`); }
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

// The arguments for notarizing a zip of the app (xcrun notarytool), or null
// when the Apple ID settings aren't all there.
function notarizeArgs(zip, env) {
  if (!(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID)) return null;
  return ["notarytool", "submit", zip, "--apple-id", env.APPLE_ID, "--password", env.APPLE_APP_SPECIFIC_PASSWORD, "--team-id", env.APPLE_TEAM_ID, "--wait"];
}

// Sign the built app as the environment says. Returns what was done:
// "morse" | "developer-id" | "ad-hoc".
async function signMac(app, env = process.env, { log = (m) => console.log(`  • ${m}`), run = execFileSync } = {}) {
  const id = signingIdentity(env);
  if (id.skip) {
    log(`not signing with a certificate: ${id.skip}`);
    run("/usr/bin/xattr", ["-cr", app], { stdio: "ignore" });
    // Still signed ad-hoc as a whole, so the bundle is valid and the audio
    // helper inside it is sealed (the linker signs only the main binary).
    run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--options", "runtime", "--entitlements", ENTITLEMENTS, app], { stdio: ["ignore", "ignore", "pipe"] });
    return "ad-hoc";
  }
  await signWithOwnCertificate(app, { p12: p12Bytes(id.p12), password: id.password, which: id.kind === "developer-id" ? "CSC_LINK" : "MORSE_MAC_SIGN_P12", timestamp: id.kind === "developer-id", run, log });
  if (id.kind === "developer-id") {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "morse-notarize-"));
    try {
      const zip = path.join(work, "Morse.zip");
      const args = notarizeArgs(zip, env);
      if (args) {
        run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
        log("notarizing (this waits for Apple)");
        try { run("/usr/bin/xcrun", args, { stdio: ["ignore", "pipe", "pipe"] }); }
        catch (e) { throw new Error(`notarization failed: ${String(e.stdout || e.stderr || e.message).trim().split("\n").slice(-3).join(" ")}`); }
        run("/usr/bin/xcrun", ["stapler", "staple", app], { stdio: ["ignore", "ignore", "pipe"] });
      } else log("APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD or APPLE_TEAM_ID isn't set: signed with the Developer ID, not notarized");
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  return id.kind;
}

module.exports = { signMac, signingIdentity, skipReason, p12Bytes, identities, keychainsIn, isMachO, nestedCode, codesignAll, notarizeArgs, signWithOwnCertificate, ENTITLEMENTS };
