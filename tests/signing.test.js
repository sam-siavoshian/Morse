// Signing Morse Desktop: which secrets ask for what (signingPlan), the check
// that the built files are signed that way, and the workflows and docs that
// carry the secrets. desktop-app/signing.js, docs/dev/releasing.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signingPlan, describePlan, planRecord, parseCodesign, checkMacApp, cnOf, checkWinSignatures, checkBuild, sameSignerProblem, AZURE_VARS } from "../desktop-app/signing.js";
import { builderConfig } from "../desktop-app/builder.config.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAC_KEY = { CSC_LINK: "cDEy", CSC_KEY_PASSWORD: "pw", APPLE_API_KEY: "/tmp/AuthKey.p8", APPLE_API_KEY_ID: "ABC123", APPLE_API_ISSUER: "00000000-0000-0000-0000-000000000000", APPLE_TEAM_ID: "TEAM123456" };
const AZURE = { AZURE_TENANT_ID: "t", AZURE_CLIENT_ID: "c", AZURE_CLIENT_SECRET: "s", AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net", AZURE_SIGNING_ACCOUNT: "morse", AZURE_CERT_PROFILE: "public", AZURE_PUBLISHER_NAME: "Morse Labs, Inc." };

// ---------------------------------------------------------------- the plan

test("no secrets: nothing signed, nothing missing", () => {
  for (const platform of ["mac", "win", "linux"]) {
    const plan = signingPlan({}, platform);
    assert.deepEqual(plan.problems, []);
    assert.equal(plan.mac.sign || plan.win.sign, false);
  }
  assert.match(describePlan(signingPlan({}, "mac")), /ad hoc/);
  assert.match(describePlan(signingPlan({}, "win")), /not signed/);
});

test("macOS: the Developer ID signs; an API key or an Apple ID notarizes", () => {
  const key = signingPlan(MAC_KEY, "mac");
  assert.deepEqual(key.problems, []);
  assert.deepEqual(key.mac, { sign: true, notarize: true, teamId: "TEAM123456" });
  const appleId = signingPlan({ CSC_LINK: "x", CSC_KEY_PASSWORD: "pw", APPLE_ID: "a@b.c", APPLE_APP_SPECIFIC_PASSWORD: "p", APPLE_TEAM_ID: "T" }, "mac");
  assert.equal(appleId.mac.notarize, true);
  const signOnly = signingPlan({ CSC_LINK: "x", CSC_KEY_PASSWORD: "pw" }, "mac");
  assert.deepEqual(signOnly.problems, []);
  assert.deepEqual(signOnly.mac, { sign: true, notarize: false, teamId: null });
  assert.match(describePlan(signOnly), /not notarized/);
  // An empty or blank secret is no secret.
  assert.equal(signingPlan({ CSC_LINK: "  " }, "mac").mac.sign, false);
});

test("macOS: a half-set group stops the build and names what is missing", () => {
  const noIssuer = signingPlan({ ...MAC_KEY, APPLE_API_ISSUER: "" }, "mac");
  assert.equal(noIssuer.problems.length, 1);
  assert.match(noIssuer.problems[0], /APPLE_API_ISSUER/);
  assert.match(signingPlan({ CSC_LINK: "x", CSC_KEY_PASSWORD: "pw", APPLE_ID: "a@b.c" }, "mac").problems.join(" "), /APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID/);
  assert.match(signingPlan({ APPLE_API_KEY: "k", APPLE_API_KEY_ID: "i", APPLE_API_ISSUER: "s" }, "mac").problems.join(" "), /Developer ID certificate/);
  assert.match(signingPlan({ CSC_LINK: "x" }, "mac").problems.join(" "), /CSC_KEY_PASSWORD/);
  // APPLE_TEAM_ID alone is not a half-set Apple ID.
  assert.deepEqual(signingPlan({ CSC_LINK: "x", CSC_KEY_PASSWORD: "pw", APPLE_TEAM_ID: "T" }, "mac").problems, []);
});

test("Windows: Azure Trusted Signing needs all of its secrets, the company name included", () => {
  const azure = signingPlan(AZURE, "win");
  assert.deepEqual(azure.problems, []);
  assert.deepEqual(azure.win, { sign: true, via: "azure", publisher: "Morse Labs, Inc." });
  assert.match(describePlan(azure), /Azure Trusted Signing, as Morse Labs, Inc\./);
  for (const k of AZURE_VARS) {
    const plan = signingPlan({ ...AZURE, [k]: "" }, "win");
    assert.equal(plan.win.sign, false, `no ${k}: not signed`);
    assert.match(plan.problems.join(" "), new RegExp(k), `no ${k}: named`);
  }
  assert.match(signingPlan({ ...AZURE, WIN_CSC_LINK: "x", WIN_CSC_KEY_PASSWORD: "p" }, "win").problems.join(" "), /Keep one/);
  const pfx = signingPlan({ WIN_CSC_LINK: "x", WIN_CSC_KEY_PASSWORD: "p" }, "win");
  assert.deepEqual(pfx.problems, []);
  assert.equal(pfx.win.via, "certificate");
  assert.match(signingPlan({ WIN_CSC_LINK: "x" }, "win").problems.join(" "), /WIN_CSC_KEY_PASSWORD/);
});

test("each platform reads only its own secrets", () => {
  const all = { ...MAC_KEY, ...AZURE, APPLE_ID: "half-set" };
  assert.equal(signingPlan(all, "win").win.sign, true);
  assert.deepEqual(signingPlan(all, "win").problems, [], "a broken Apple group doesn't stop the Windows build");
  assert.equal(signingPlan(all, "mac").win.sign, false);
  assert.deepEqual(signingPlan(all, "linux").problems, []);
});

test("signing.json holds yes/no answers, the team and the publisher, never a secret", () => {
  const text = JSON.stringify(planRecord(signingPlan({ ...MAC_KEY, ...AZURE }, "mac"))) + JSON.stringify(planRecord(signingPlan({ ...MAC_KEY, ...AZURE }, "win")));
  for (const secret of ["cDEy", "pw", "/tmp/AuthKey.p8", "ABC123", AZURE.AZURE_CLIENT_SECRET + '"', AZURE.AZURE_SIGNING_ENDPOINT]) assert.ok(!text.includes(secret), `no ${secret}`);
  assert.ok(text.includes("TEAM123456") && text.includes("Morse Labs, Inc."));
});

test("builder.config.js signs the way the plan says", () => {
  const base = { stage: "/s", out: "/o", res: "/r", electronVersion: "45.0.0" };
  const none = builderConfig({ ...base, env: {} });
  assert.equal(none.mac.identity, null);
  assert.equal(none.mac.notarize, false);
  assert.equal(none.mac.hardenedRuntime, false);
  assert.equal(none.electronFuses.resetAdHocDarwinSignature, true);
  assert.equal(none.win.azureSignOptions, undefined);
  const signed = builderConfig({ ...base, env: { ...MAC_KEY, ...AZURE } });
  assert.equal(signed.mac.identity, undefined, "electron-builder picks the Developer ID from CSC_LINK");
  assert.equal(signed.mac.notarize, true);
  assert.equal(signed.mac.hardenedRuntime, true);
  assert.equal(signed.electronFuses.resetAdHocDarwinSignature, false);
  assert.deepEqual(signed.win.azureSignOptions, { publisherName: "Morse Labs, Inc.", endpoint: AZURE.AZURE_SIGNING_ENDPOINT, codeSigningAccountName: "morse", certificateProfileName: "public" });
  assert.equal(builderConfig({ ...base, env: { ...AZURE, AZURE_CERT_PROFILE: "" } }).win.azureSignOptions, undefined, "half-set Azure: no signing (build.js stops first)");
});

// ---------------------------------------------------------------- macOS check

const DEVID = `Executable=/x/Morse.app/Contents/MacOS/Morse
Identifier=dev.morse.desktop
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=28+7 location=embedded
Signature size=9000
Authority=Developer ID Application: Morse Labs, Inc. (TEAM123456)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=27 Nov 2026 at 10:00:00
TeamIdentifier=TEAM123456
Runtime Version=14.0.0`;
const ADHOC = `Executable=/x/Morse.app/Contents/MacOS/Morse
Identifier=Morse
CodeDirectory v=20400 size=1234 flags=0x20002(adhoc,linker-signed) hashes=28+7 location=embedded
Signature=adhoc
TeamIdentifier=not set`;

test("parseCodesign reads the Developer ID, the team, the hardened runtime and the timestamp", () => {
  assert.deepEqual(parseCodesign(DEVID), { authority: ["Developer ID Application: Morse Labs, Inc. (TEAM123456)", "Developer ID Certification Authority", "Apple Root CA"], teamId: "TEAM123456", adhoc: false, runtime: true, timestamp: true });
  const a = parseCodesign(ADHOC);
  assert.equal(a.adhoc, true);
  assert.equal(a.runtime, false);
  assert.deepEqual(a.authority, []);
});

// A fake Mac: answers for each command, by its first argument.
function fakeMac({ app = DEVID, helper = DEVID, verify = 0, staple = 0, spctl = { code: 0, stderr: "Morse.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Morse Labs, Inc. (TEAM123456)" } } = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "codesign" && args[0] === "--verify") return { code: verify, stdout: "", stderr: verify ? "a sealed resource is missing or invalid" : "valid on disk" };
    if (cmd === "codesign" && args[0] === "-d") return { code: 0, stdout: "", stderr: args.at(-1).endsWith("morse-native-picker") ? helper : app };
    if (cmd === "xcrun") return { code: staple, stdout: staple ? "Morse.app does not have a ticket stapled to it." : "The validate action worked!", stderr: "" };
    if (cmd === "spctl") return { stdout: "", ...spctl };
    throw new Error(`unexpected ${cmd}`);
  };
  return { run, calls, exists: () => true, log: () => {} };
}
const APP = "/out/mac-arm64/Morse.app";
const SIGNED = { platform: "mac", mac: { sign: true, notarize: true, teamId: "TEAM123456" }, win: {} };

test("macOS check: a notarized Developer ID app with a signed helper passes", () => {
  const f = fakeMac();
  assert.deepEqual(checkMacApp(APP, SIGNED, f), []);
  assert.ok(f.calls.some(c => c[0] === "codesign" && c.at(-1) === `${APP}/Contents/Resources/morse-native-picker`), "the native picker helper is checked too");
  assert.ok(f.calls.some(c => c[0] === "xcrun" && c[1] === "stapler" && c[2] === "validate"));
});

test("macOS check: an ad hoc app, a wrong team, no hardened runtime or an unsigned helper fail", () => {
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ app: ADHOC })).join("\n"), /not signed with a Developer ID Application certificate \(signed ad hoc\)/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ app: DEVID.replace(/TEAM123456/g, "OTHER00000") })).join("\n"), /team OTHER00000, expected TEAM123456/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ app: DEVID.replace("flags=0x10000(runtime)", "flags=0x0(none)") })).join("\n"), /hardened runtime is off/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ app: DEVID.replace(/^Timestamp=.*$/m, "") })).join("\n"), /no secure timestamp/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ helper: ADHOC })).join("\n"), /native picker: not signed with a Developer ID/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ verify: 3 })).join("\n"), /codesign --verify failed/);
});

test("macOS check: notarization means a stapled ticket and Gatekeeper's yes", () => {
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ staple: 65 })).join("\n"), /no notarization ticket stapled/);
  assert.match(checkMacApp(APP, SIGNED, fakeMac({ spctl: { code: 3, stderr: "Morse.app: rejected\nsource=Unnotarized Developer ID" } })).join("\n"), /Gatekeeper doesn't accept it/);
  // A Mac with Gatekeeper turned off accepts everything: the stapled ticket is the check there.
  assert.deepEqual(checkMacApp(APP, SIGNED, fakeMac({ spctl: { code: 0, stderr: "Morse.app: accepted\noverride=security disabled" } })), []);
  // Signed but not notarized: no ticket is asked for.
  const f = fakeMac({ staple: 65 });
  assert.deepEqual(checkMacApp(APP, { ...SIGNED, mac: { ...SIGNED.mac, notarize: false } }, f), []);
  assert.ok(!f.calls.some(c => c[0] === "xcrun" || c[0] === "spctl"));
});

test("macOS check without secrets: ad hoc is right, no signature at all is not", () => {
  const unsigned = { platform: "mac", mac: { sign: false, notarize: false, teamId: null }, win: {} };
  assert.deepEqual(checkMacApp(APP, unsigned, fakeMac({ app: ADHOC, helper: ADHOC })), []);
  assert.match(checkMacApp(APP, unsigned, fakeMac({ app: "Executable=/x\nIdentifier=Morse" })).join("\n"), /no signature at all/);
});

// ---------------------------------------------------------------- Windows check

test("cnOf reads the certificate's name, quoted or not", () => {
  assert.equal(cnOf('CN="Morse Labs, Inc.", O="Morse Labs, Inc.", L=San Francisco, S=California, C=US'), "Morse Labs, Inc.");
  assert.equal(cnOf("CN=Morse Labs LLC, O=Morse Labs LLC, C=US"), "Morse Labs LLC");
  assert.equal(cnOf('CN="Say ""hi"" Inc", C=US'), 'Say "hi" Inc');
  assert.equal(cnOf(""), null);
});

const WIN = { platform: "win", mac: {}, win: { sign: true, via: "azure", publisher: "Morse Labs, Inc." } };
const sig = (over = {}) => ({ file: "C:\\out\\Morse-Setup-0.3.4.exe", status: "Valid", message: "Signature verified.", subject: 'CN="Morse Labs, Inc.", O="Morse Labs, Inc.", C=US', timestamped: true, ...over });

test("Windows check: valid, timestamped and in the company's name passes; anything else fails", () => {
  const quiet = { log: () => {} };
  assert.deepEqual(checkWinSignatures([sig(), sig({ file: "C:\\out\\win-unpacked\\Morse.exe" })], WIN, quiet), []);
  assert.match(checkWinSignatures([sig({ status: "NotSigned", message: "The file is not digitally signed." })], WIN, quiet).join("\n"), /signature NotSigned/);
  assert.match(checkWinSignatures([sig({ status: "HashMismatch" })], WIN, quiet).join("\n"), /HashMismatch/);
  assert.match(checkWinSignatures([sig({ timestamped: false })], WIN, quiet).join("\n"), /no timestamp/);
  assert.match(checkWinSignatures([sig({ subject: "CN=Somebody Else, C=US" })], WIN, quiet).join("\n"), /signed by "Somebody Else", expected "Morse Labs, Inc\."/);
  assert.deepEqual(checkWinSignatures([sig({ status: "NotSigned" })], { ...WIN, win: { sign: false } }, quiet), [], "no secrets: unsigned is expected");
});

test("checkBuild finds the apps and installers electron-builder made, and needs signing.json", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "morse-signing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.match(checkBuild(dir).problems[0], /signing\.json is missing/);
  // macOS: mac/ and mac-arm64/
  for (const d of ["mac", "mac-arm64"]) mkdirSync(path.join(dir, d, "Morse.app"), { recursive: true });
  writeFileSync(path.join(dir, "signing.json"), JSON.stringify(SIGNED));
  const f = fakeMac();
  assert.deepEqual(checkBuild(dir, f).problems, []);
  assert.deepEqual([...new Set(f.calls.filter(c => c[1] === "--verify").map(c => c.at(-1)))].sort(), [path.join(dir, "mac", "Morse.app"), path.join(dir, "mac-arm64", "Morse.app")].sort());
  // Windows: the installers and both unpacked Morse.exe, through one PowerShell call.
  const win = mkdtempSync(path.join(os.tmpdir(), "morse-signing-win-"));
  t.after(() => rmSync(win, { recursive: true, force: true }));
  for (const d of ["win-unpacked", "win-arm64-unpacked"]) { mkdirSync(path.join(win, d)); writeFileSync(path.join(win, d, "Morse.exe"), ""); }
  for (const f of ["Morse-Setup-0.3.4.exe", "Morse-Setup-0.3.4-arm64.exe"]) writeFileSync(path.join(win, f), "");
  writeFileSync(path.join(win, "signing.json"), JSON.stringify(WIN));
  let asked = null;
  const run = (cmd, args, opts) => {
    assert.equal(cmd, "powershell");
    asked = opts.env.MORSE_SIGNED_FILES.split("\n");
    return { code: 0, stdout: JSON.stringify(asked.map(file => sig({ file }))), stderr: "" };
  };
  assert.deepEqual(checkBuild(win, { run, log: () => {} }).problems, []);
  assert.equal(asked.length, 4);
  assert.ok(asked.includes(path.join(win, "win-arm64-unpacked", "Morse.exe")));
  // Unsigned Windows build: nothing to ask PowerShell.
  writeFileSync(path.join(win, "signing.json"), JSON.stringify(planRecord(signingPlan({}, "win"))));
  assert.deepEqual(checkBuild(win, { run: () => { throw new Error("not called"); } }).problems, []);
});

// ---------------------------------------------------------------- workflows and docs

const workflow = name => readFileSync(path.join(root, ".github", "workflows", name), "utf8");
const SECRET_NAMES = ["MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER", "APPLE_TEAM_ID", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD", ...AZURE_VARS];

test("both desktop workflows pass every signing secret, each only to its own platform, and check the build", () => {
  for (const name of ["preview.yml", "release-desktop.yml"]) {
    const yml = workflow(name);
    const jobs = yml.slice(yml.indexOf("\njobs:"));
    const build = name === "preview.yml" ? jobs.slice(jobs.indexOf("\n  desktop:"), jobs.indexOf("\n  smoke:")) : jobs.slice(0, jobs.indexOf("\n  release:"));
    for (const s of SECRET_NAMES) assert.ok(build.includes(`secrets.${s} `), `${name} passes ${s}`);
    for (const [line, secret] of build.matchAll(/^.*secrets\.(\w+).*$/gm)) {
      const os = /^(MAC_|APPLE_)/.test(secret) ? "macOS" : "Windows";
      assert.ok(line.includes(`runner.os == '${os}' && secrets.${secret} || ''`), `${name}: ${secret} reaches only the ${os} job:\n${line}`);
    }
    // The check runs after the build and before anything is uploaded.
    const buildAt = build.indexOf("node desktop-app/build.js"), checkAt = build.indexOf("run: node desktop-app/signing.js"), uploadAt = build.indexOf("actions/upload-artifact");
    assert.ok(buildAt > 0 && checkAt > buildAt && uploadAt > checkAt, `${name}: build, then the signing check, then upload`);
    // The .p8 becomes a file only for the build, and its contents never reach the build as APPLE_API_KEY.
    assert.match(build, /export APPLE_API_KEY="\$RUNNER_TEMP\/AuthKey\.p8"/);
    assert.match(build, /unset APPLE_API_KEY_P8/);
    assert.match(build, /rm -f "\$RUNNER_TEMP\/AuthKey\.p8"/);
  }
});

test("the preview notes drop the unsigned steps for a platform once it's signed", () => {
  const yml = workflow("preview.yml");
  const release = yml.slice(yml.indexOf("\n  release:"));
  assert.match(release, /MAC_NOTARIZED: \$\{\{ secrets\.MAC_CSC_LINK != '' && \(secrets\.APPLE_ID != '' \|\| secrets\.APPLE_API_KEY_P8 != ''\) \}\}/);
  assert.match(release, /WIN_SIGNED: \$\{\{ secrets\.WIN_CSC_LINK != '' \|\| secrets\.AZURE_TENANT_ID != '' \}\}/);
  assert.doesNotMatch(release, /secrets\.\w+ \|\|  *''/, "the release job sees whether secrets are set, never their values");
});

test("docs/dev/releasing.md names every signing secret the workflows pass", () => {
  const doc = readFileSync(path.join(root, "docs", "dev", "releasing.md"), "utf8");
  const section = doc.slice(doc.indexOf("### What signing needs"), doc.indexOf("### The release workflow"));
  for (const s of SECRET_NAMES) assert.ok(section.includes(`\`${s}\``), `releasing.md explains ${s}`);
  assert.ok(section.includes("node desktop-app/signing.js"));
});

// ---------------------------------------------------------------- updates: the same company

test("macOS update: a signed copy takes only an update from its own Apple team", () => {
  const OTHER = DEVID.replace(/TEAM123456/g, "OTHER00000").replace("Morse Labs, Inc.", "Somebody Else");
  const mac = ({ current, next, verify = 0 }) => (cmd, args) => {
    if (args[0] === "--verify") return { code: verify, stdout: "", stderr: "" };
    const file = args.at(-1);
    const text = file === "/Applications/Morse.app" ? current : next;
    return text == null ? { code: 1, stdout: "", stderr: `${file}: code object is not signed at all` } : { code: 0, stdout: "", stderr: text };
  };
  const ask = o => sameSignerProblem({ platform: "darwin", current: "/Applications/Morse.app", next: "/tmp/new/Morse.app", run: mac(o) });
  assert.equal(ask({ current: DEVID, next: DEVID }), null);
  assert.match(ask({ current: DEVID, next: OTHER }), /isn't signed by Morse Labs, Inc\. \(TEAM123456\)/);
  assert.match(ask({ current: DEVID, next: ADHOC }), /isn't signed by/);
  assert.match(ask({ current: DEVID, next: DEVID, verify: 1 }), /signature is broken/);
  // Today's copies aren't signed: the first signed build (or any build) installs.
  assert.equal(ask({ current: ADHOC, next: DEVID }), null);
  assert.equal(ask({ current: null, next: OTHER }), null);
  assert.equal(sameSignerProblem({ platform: "darwin", current: null, next: "/x", run: () => { throw new Error("not called"); } }), null, "not inside a .app: nothing to compare");
});

test("Windows update: a signed copy takes only an installer in the same company's name", () => {
  const win = (now, next) => (cmd, args, opts) => {
    assert.equal(cmd, "powershell");
    const [a, b] = opts.env.MORSE_SIGNED_FILES.split("\n");
    return { code: 0, stdout: JSON.stringify([sig({ file: a, ...now }), sig({ file: b, ...next })]), stderr: "" };
  };
  const ask = (now, next) => sameSignerProblem({ platform: "win32", current: "C:\\Morse\\Morse.exe", next: "C:\\updates\\Morse-Setup.exe", run: win(now, next) });
  assert.equal(ask({}, {}), null);
  assert.match(ask({}, { subject: "CN=Somebody Else, C=US" }), /signed by Somebody Else, not Morse Labs, Inc\./);
  assert.match(ask({}, { status: "NotSigned" }), /isn't signed \(NotSigned\)/);
  assert.match(ask({}, { status: "HashMismatch" }), /HashMismatch/);
  assert.equal(ask({ status: "NotSigned" }, { status: "NotSigned" }), null, "an unsigned copy takes any update that matched SHA256SUMS");
  // PowerShell itself failing doesn't strand the copy; the log says so.
  const logs = [];
  assert.equal(sameSignerProblem({ platform: "win32", current: "a", next: "b", run: () => ({ code: 1, stdout: "", stderr: "boom" }), log: m => logs.push(m) }), null);
  assert.match(logs[0], /publisher isn't compared/);
  assert.equal(sameSignerProblem({ platform: "linux", current: "/a", next: "/b", run: () => { throw new Error("not called"); } }), null);
});

test("preview.yml: MORSE_UPDATES_URL goes into build.json, https only", () => {
  const yml = workflow("preview.yml");
  assert.match(yml, /UPDATES: \$\{\{ vars\.MORSE_UPDATES_URL \}\}/);
  assert.match(yml, /https:\/\/\*\) echo "build.json moves installed copies/);
  assert.match(yml, /\{updates: \$updates\}/);
});
