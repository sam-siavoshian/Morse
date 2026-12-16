// Signing the Mac app with Morse's own certificate (app/scripts/sign-mac.cjs):
// when it signs, reading the certificate, and a real signature made with a
// certificate from app/scripts/new-mac-certificate.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cannotSign, makeApp, makeCertificate, signApp, signMac } from "../helpers/signing.js";

const { afterPack, skipReason, p12Bytes, identities, keychainsIn, signWithOwnCertificate } = signMac;
const temp = () => mkdtempSync(path.join(os.tmpdir(), "morse-sign-test-"));
const P12 = { MORSE_MAC_SIGN_P12: Buffer.alloc(200, 1).toString("base64"), MORSE_MAC_SIGN_PASSWORD: "pw" };

test("signs only Mac builds that have Morse's certificate and no Developer ID", () => {
  assert.equal(skipReason(P12, "darwin"), null);
  assert.match(skipReason(P12, "linux"), /not a Mac build/);
  assert.match(skipReason(P12, "win32"), /not a Mac build/);
  assert.match(skipReason({}, "darwin"), /MORSE_MAC_SIGN_P12 isn't set/);
  assert.match(skipReason({ MORSE_MAC_SIGN_P12: "  " }, "darwin"), /MORSE_MAC_SIGN_P12 isn't set/);
  assert.match(skipReason({ ...P12, CSC_LINK: "dev-id.p12" }, "darwin"), /CSC_LINK is set/);
  assert.throws(() => skipReason({ MORSE_MAC_SIGN_P12: P12.MORSE_MAC_SIGN_P12 }, "darwin"), /MORSE_MAC_SIGN_PASSWORD isn't/);
});

test("the certificate comes as base64 (a secret) or a path (by hand)", () => {
  const dir = temp();
  try {
    const bytes = Buffer.alloc(300, 7);
    assert.deepEqual(p12Bytes(bytes.toString("base64")), bytes);
    assert.deepEqual(p12Bytes(`\n${bytes.toString("base64").replace(/(.{64})/g, "$1\n")}\n`), bytes, "base64 with line breaks, as `base64` writes it");
    const file = path.join(dir, "id.p12");
    writeFileSync(file, bytes);
    assert.deepEqual(p12Bytes(file), bytes);
    assert.throws(() => p12Bytes("bm90IGEgcDEy"), /neither a .p12 file nor one in base64/);
    assert.throws(() => p12Bytes(path.join(dir, "missing.p12")), /neither/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reads each signing identity once from security's listing", () => {
  const listing = `
Policy: Code Signing
  Matching identities
  1) 0F5476CA9956BA30A7C985CC0F733A39E0295870 "Morse Code Signing" (CSSMERR_TP_NOT_TRUSTED)
     1 identities found

  Valid identities only
     0 valid identities found
`;
  assert.deepEqual(identities(listing), ["0F5476CA9956BA30A7C985CC0F733A39E0295870"]);
  assert.deepEqual(identities("     0 identities found\n"), []);
  assert.deepEqual(identities(`  1) ${"A".repeat(40)} "x"\n  2) ${"B".repeat(40)} "y"\n  1) ${"A".repeat(40)} "x"\n`), ["A".repeat(40), "B".repeat(40)]);
});

test("afterPack leaves other builds alone (signing /nowhere would throw)", async () => {
  const context = { electronPlatformName: "linux", appOutDir: "/nowhere", packager: { appInfo: { productFilename: "Morse" } } };
  await afterPack(context, { ...P12 });
  await afterPack({ ...context, electronPlatformName: "darwin" }, {});
  await afterPack({ ...context, electronPlatformName: "darwin" }, { ...P12, CSC_LINK: "x" });
  await assert.rejects(afterPack({ ...context, electronPlatformName: "darwin" }, { ...P12 }), "with the certificate it does sign");
});

test("a wrong password fails the build, and the error doesn't show the passwords", { skip: cannotSign }, async () => {
  const dir = temp();
  try {
    const cert = makeCertificate(dir);
    const app = makeApp(dir, "2.0.5");
    const wrong = "not-the-password-0123456789";
    const err = await signWithOwnCertificate(app, { p12: cert.p12, password: wrong }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, /couldn't import MORSE_MAC_SIGN_P12 \(is MORSE_MAC_SIGN_PASSWORD right\?\)/);
    assert.ok(!err.message.includes(wrong) && !err.message.includes(cert.password));
    assert.ok(!execFileSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).includes("morse-sign"), "the build's keychain is gone");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reads the keychain search list security prints, one quoted path a line", () => {
  const listing = '    "/Users/me/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"\n';
  assert.deepEqual(keychainsIn(listing), ["/Users/me/Library/Keychains/login.keychain-db", "/Library/Keychains/System.keychain"]);
  assert.deepEqual(keychainsIn(""), []);
  assert.deepEqual(keychainsIn('    "/a b/with space.keychain-db"\n  junk\n'), ["/a b/with space.keychain-db"]);
});

// codesign on GitHub's Mac runners finds an identity only in a keychain on the
// search list ("no identity found"). The build adds its keychain there, and the
// person's own list comes back exactly as it was.
test("signing puts its keychain on the search list, then gives the old list back", async () => {
  const calls = [];
  const before = '    "/Users/me/Library/Keychains/login.keychain-db"\n';
  const run = (cmd, args) => {
    calls.push(args);
    if (args[0] === "list-keychains" && !args.includes("-s")) return before;
    if (args[0] === "find-identity") return `  1) ${"C".repeat(40)} "Morse"\n`;
    return "";
  };
  let listAtSign = null;
  const sign = async () => { listAtSign = calls.filter((a) => a[0] === "list-keychains" && a.includes("-s")).at(-1); };
  await signWithOwnCertificate("/nowhere/Morse.app", { p12: Buffer.alloc(200, 1), password: "pw", run, sign });
  const sets = calls.filter((a) => a[0] === "list-keychains" && a.includes("-s"));
  assert.equal(sets.length, 2);
  assert.match(listAtSign.at(-2), /morse-sign\.keychain-db$/, "the build's keychain comes first while signing");
  assert.equal(listAtSign.at(-1), "/Users/me/Library/Keychains/login.keychain-db", "the person's keychains stay on the list");
  assert.deepEqual(sets[1], ["list-keychains", "-d", "user", "-s", "/Users/me/Library/Keychains/login.keychain-db"], "the old list comes back");
  assert.ok(calls.indexOf(sets[1]) < calls.findIndex((a) => a[0] === "delete-keychain"), "the list is put back before the keychain is deleted");
});

test("the old search list comes back when signing fails too", async () => {
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    if (args[0] === "list-keychains" && !args.includes("-s")) return '    "/k/login.keychain-db"\n';
    if (args[0] === "find-identity") return `  1) ${"C".repeat(40)} "Morse"\n`;
    return "";
  };
  await assert.rejects(signWithOwnCertificate("/nowhere/Morse.app", { p12: Buffer.alloc(200, 1), password: "pw", run, sign: async () => { throw new Error("codesign said no"); } }), /codesign said no/);
  assert.deepEqual(calls.filter((a) => a[0] === "list-keychains" && a.includes("-s")).at(-1), ["list-keychains", "-d", "user", "-s", "/k/login.keychain-db"]);
});

test("signs with the certificate: hardened runtime, Morse's bundle id, pinned to the certificate", { skip: cannotSign }, async () => {
  const dir = temp();
  try {
    const cert = makeCertificate(dir);
    const app = makeApp(dir, "2.0.5");
    await signApp(app, cert);
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    const info = spawnSync("/usr/bin/codesign", ["-dvv", app], { encoding: "utf8" }).stderr; // codesign -d writes to stderr
    assert.match(info, /Identifier=app\.morse\.desktop/);
    assert.match(info, /flags=0x10000\(runtime\)/);
    assert.match(info, /Authority=Morse Test Signing/);
    const req = execFileSync("/usr/bin/codesign", ["-d", "-r-", app], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    assert.match(req, /^designated => identifier "app\.morse\.desktop" and certificate leaf = H"[0-9a-f]{40}"$/m);
    assert.ok(!execFileSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).includes("morse-sign"), "the build's keychain is gone");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
