// How Morse Desktop is signed, decided once from the environment, and the
// check that the files a build made really are signed that way.
//
//   signingPlan(env, platform)   what the secrets that are set ask for, and
//                                what is missing from a half-set group
//   node desktop-app/signing.js  after a build: read dist/desktop-app/signing.json
//                                (build.js writes it) and check the .app or .exe
//                                files against it. Exits 1 on any difference.
//
// Why a check: signing is skipped, not failed, when its secrets are missing,
// so an expired or mistyped secret used to publish an unsigned build with
// only a warning in the log. Now a build either matches its plan or fails.
//
// No secret is ever written out: signing.json holds yes/no answers, the Apple
// team ID and the publisher name, which are in the signature anyway.
// docs/dev/releasing.md#what-signing-needs says what each secret is.
//
// The app ships this file too: before installing an update, updater.js asks
// sameSignerProblem() whether the update is signed by the same company as the
// running copy.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const set = (env, k) => typeof env[k] === "string" && env[k].trim() !== "";
// The names in a group that are set, and the ones that are missing.
const group = (env, names) => ({ any: names.some(k => set(env, k)), missing: names.filter(k => !set(env, k)) });

export const APPLE_ID_VARS = ["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"];
export const APPLE_API_VARS = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"];
export const AZURE_VARS = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_SIGNING_ENDPOINT", "AZURE_SIGNING_ACCOUNT", "AZURE_CERT_PROFILE", "AZURE_PUBLISHER_NAME"];

// platform: "mac", "win" or "linux". Only that platform's variables count, so
// an Apple secret in a Windows build is ignored rather than a problem.
export function signingPlan(env = process.env, platform) {
  const problems = [];
  const plan = { platform, mac: { sign: false, notarize: false, teamId: null }, win: { sign: false, via: null, publisher: null }, problems };
  if (platform === "mac") {
    const sign = set(env, "CSC_LINK") || set(env, "CSC_NAME");
    // APPLE_TEAM_ID alone is fine: the check uses it with an API key too.
    const appleId = { ...group(env, APPLE_ID_VARS), any: set(env, "APPLE_ID") || set(env, "APPLE_APP_SPECIFIC_PASSWORD") };
    const apiKey = group(env, APPLE_API_VARS);
    if (appleId.any && appleId.missing.length) problems.push(`Notarizing with an Apple ID needs ${appleId.missing.join(", ")} too.`);
    if (apiKey.any && apiKey.missing.length) problems.push(`Notarizing with an App Store Connect API key needs ${apiKey.missing.join(", ")} too.`);
    const canNotarize = (appleId.any && !appleId.missing.length) || (apiKey.any && !apiKey.missing.length);
    if (canNotarize && !sign) problems.push("Notarizing needs the Developer ID certificate: CSC_LINK (the MAC_CSC_LINK secret) and CSC_KEY_PASSWORD.");
    if (set(env, "CSC_LINK") && !set(env, "CSC_KEY_PASSWORD")) problems.push("CSC_LINK is set without CSC_KEY_PASSWORD, the .p12 file's password.");
    plan.mac = { sign, notarize: sign && canNotarize, teamId: set(env, "APPLE_TEAM_ID") ? env.APPLE_TEAM_ID.trim() : null };
  } else if (platform === "win") {
    const cert = set(env, "WIN_CSC_LINK");
    const azure = group(env, AZURE_VARS);
    if (azure.any && azure.missing.length) problems.push(`Azure Trusted Signing needs ${azure.missing.join(", ")} too.`);
    if (cert && azure.any) problems.push("Both WIN_CSC_LINK and Azure Trusted Signing are set. Keep one.");
    if (cert && !set(env, "WIN_CSC_KEY_PASSWORD")) problems.push("WIN_CSC_LINK is set without WIN_CSC_KEY_PASSWORD, the .pfx file's password.");
    const via = azure.any && !azure.missing.length ? "azure" : cert ? "certificate" : null;
    plan.win = { sign: !!via, via, publisher: set(env, "AZURE_PUBLISHER_NAME") ? env.AZURE_PUBLISHER_NAME.trim() : null };
  }
  return plan;
}

// One line for the build log.
export function describePlan(plan) {
  if (plan.platform === "mac") {
    if (!plan.mac.sign) return "macOS: no Developer ID, so the app is signed ad hoc and macOS asks people to allow it once.";
    return `macOS: signed with the Developer ID${plan.mac.teamId ? ` (team ${plan.mac.teamId})` : ""}, ${plan.mac.notarize ? "and notarized by Apple." : "but not notarized: macOS still warns people. Add the notarization secrets."}`;
  }
  if (plan.platform === "win") {
    if (!plan.win.sign) return "Windows: not signed, so SmartScreen warns people.";
    return `Windows: signed with ${plan.win.via === "azure" ? "Azure Trusted Signing" : "the WIN_CSC_LINK certificate"}${plan.win.publisher ? `, as ${plan.win.publisher}` : ""}.`;
  }
  return "Linux: AppImages aren't signed.";
}

// What signing.json keeps: the plan without the problems.
export function planRecord(plan) {
  return { platform: plan.platform, mac: plan.mac, win: plan.win };
}

// ---------------------------------------------------------------- macOS

// `codesign -d --verbose=4` (it writes to stderr), as the fields the check needs.
export function parseCodesign(text) {
  const lines = String(text).split("\n").map(l => l.trim());
  const field = name => lines.find(l => l.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
  const cd = lines.find(l => l.startsWith("CodeDirectory ")) || "";
  return {
    authority: lines.filter(l => l.startsWith("Authority=")).map(l => l.slice("Authority=".length)),
    teamId: field("TeamIdentifier"),
    adhoc: field("Signature") === "adhoc",
    runtime: /flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i.test(cd),
    timestamp: !!field("Timestamp"),
  };
}

// run(cmd, args) → { code, stdout, stderr }. Returns the problems, [] when all is well.
export function checkMacApp(app, plan, { run, exists = existsSync, log = console.log }) {
  const problems = [];
  const name = path.basename(path.dirname(app)) + "/" + path.basename(app);
  const verify = run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  if (verify.code !== 0) problems.push(`${name}: codesign --verify failed. ${firstLine(verify.stderr)}`);
  // The app and the native picker helper it carries outside app.asar.
  const targets = [[name, app]];
  const helper = path.join(app, "Contents", "Resources", "morse-native-picker");
  if (exists(helper)) targets.push([`${name} native picker`, helper]);
  for (const [label, file] of targets) {
    const sig = parseCodesign(run("codesign", ["-d", "--verbose=4", file]).stderr);
    if (!plan.mac.sign) {
      if (label === name && !sig.adhoc && !sig.authority.length) problems.push(`${label}: has no signature at all. Apple silicon Macs won't open it.`);
      continue;
    }
    const devId = sig.authority.find(a => a.startsWith("Developer ID Application:"));
    if (!devId) problems.push(`${label}: not signed with a Developer ID Application certificate (${sig.adhoc ? "signed ad hoc" : sig.authority[0] || "no authority"}).`);
    if (plan.mac.teamId && sig.teamId !== plan.mac.teamId) problems.push(`${label}: team ${sig.teamId || "not set"}, expected ${plan.mac.teamId} (APPLE_TEAM_ID).`);
    if (!sig.runtime) problems.push(`${label}: the hardened runtime is off. Notarization needs it.`);
    if (!sig.timestamp) problems.push(`${label}: the signature has no secure timestamp. Notarization needs it.`);
    if (devId && label === name) log(`  ${label}: ${devId}`);
  }
  if (plan.mac.notarize) {
    const staple = run("xcrun", ["stapler", "validate", app]);
    if (staple.code !== 0) problems.push(`${name}: no notarization ticket stapled. ${firstLine(staple.stdout || staple.stderr)}`);
    const gk = run("spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
    const out = `${gk.stdout}\n${gk.stderr}`;
    // A Mac with Gatekeeper turned off accepts everything and names no source:
    // there the stapled ticket above is the check.
    if (/override=security disabled/.test(out)) log(`  ${name}: Gatekeeper is off on this Mac; checked the stapled ticket instead.`);
    else if (gk.code !== 0 || !/source=Notarized Developer ID/.test(out)) problems.push(`${name}: Gatekeeper doesn't accept it as notarized. ${firstLine(out)}`);
  }
  return problems;
}

// ---------------------------------------------------------------- Windows

// The CN in a certificate subject: CN="Morse Labs, Inc.", O=... or CN=Morse, O=...
export function cnOf(subject) {
  const m = String(subject || "").match(/(?:^|,\s*)CN=(?:"((?:[^"]|"")*)"|([^,]*))/);
  return m ? (m[1] != null ? m[1].replace(/""/g, '"') : m[2].trim()) : null;
}

// What Get-AuthenticodeSignature says about each file, as JSON. The paths go in
// through an environment variable, so nothing in them is read as PowerShell.
const PS_SIGNATURES = [
  "$ErrorActionPreference = 'Stop'",
  "$out = foreach ($f in ($env:MORSE_SIGNED_FILES -split \"`n\" | Where-Object { $_ })) {",
  "  $s = Get-AuthenticodeSignature -LiteralPath $f",
  "  [ordered]@{ file = $f; status = [string]$s.Status; message = [string]$s.StatusMessage; subject = [string]$s.SignerCertificate.Subject; timestamped = [bool]$s.TimeStamperCertificate }",
  "}",
  "ConvertTo-Json -Compress -InputObject @($out)",
].join("\n");

export function readWinSignatures(files, run) {
  const r = run("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_SIGNATURES], { env: { ...process.env, MORSE_SIGNED_FILES: files.join("\n") } });
  if (r.code !== 0) throw new Error(`Get-AuthenticodeSignature failed: ${firstLine(r.stderr)}`);
  return JSON.parse(r.stdout);
}

export function checkWinSignatures(signatures, plan, { log = console.log } = {}) {
  const problems = [];
  if (!plan.win.sign) return problems;
  for (const s of signatures) {
    const name = path.basename(path.dirname(s.file)) + "/" + path.basename(s.file);
    if (s.status !== "Valid") { problems.push(`${name}: signature ${s.status}. ${s.message || ""}`.trim()); continue; }
    // Trusted Signing certificates last days, not years: without a timestamp
    // the signature stops counting when the certificate expires.
    if (!s.timestamped) problems.push(`${name}: the signature has no timestamp.`);
    const cn = cnOf(s.subject);
    if (plan.win.publisher && cn !== plan.win.publisher) problems.push(`${name}: signed by "${cn}", expected "${plan.win.publisher}" (AZURE_PUBLISHER_NAME).`);
    else log(`  ${name}: signed by ${cn}`);
  }
  return problems;
}

// ---------------------------------------------------------------- updates

// Once this copy is signed by a company, an update must be signed by the same
// one: the same Apple team, or the same name on the Windows certificate. A
// copy that isn't signed (every build before the certificates) takes any
// update that matched SHA256SUMS, so the first signed build still installs.
// current: the running Morse.app or Morse.exe; next: the update's .app or
// installer. Returns null when the update may be installed, or a sentence.
export function sameSignerProblem({ platform, current, next, run = runCmd, log = () => {} }) {
  if (!current) return null;
  if (platform === "darwin") {
    const now = parseCodesign(run("codesign", ["-d", "--verbose=4", current]).stderr);
    const ours = now.authority.find(a => a.startsWith("Developer ID Application:"));
    if (!ours || !now.teamId || now.teamId === "not set") return null;
    const company = ours.slice("Developer ID Application:".length).trim();
    if (run("codesign", ["--verify", "--deep", "--strict", next]).code !== 0) return `The update's signature is broken, so it isn't installed. This copy is signed by ${company}.`;
    const theirs = parseCodesign(run("codesign", ["-d", "--verbose=4", next]).stderr);
    if (theirs.teamId !== now.teamId || !theirs.authority.some(a => a.startsWith("Developer ID Application:"))) return `The update isn't signed by ${company}, so it isn't installed.`;
    return null;
  }
  if (platform === "win32") {
    let now, theirs;
    try { [now, theirs] = readWinSignatures([current, next], run); }
    catch (e) { log(`update: couldn't read the signatures (${e.message}), so the publisher isn't compared`); return null; }
    if (now?.status !== "Valid") return null;
    const company = cnOf(now.subject);
    if (theirs?.status !== "Valid") return `The update isn't signed (${theirs?.status || "unknown"}), so it isn't installed. This copy is signed by ${company}.`;
    if (cnOf(theirs.subject) !== company) return `The update is signed by ${cnOf(theirs.subject)}, not ${company}, so it isn't installed.`;
    return null;
  }
  return null;
}

// ---------------------------------------------------------------- the check

const firstLine = s => String(s || "").trim().split("\n")[0] || "";

// codesign -d answers on stderr and exits 0, so both streams are kept either way.
export function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

export function checkBuild(outDir, { run = runCmd, exists = existsSync, log = console.log } = {}) {
  const file = path.join(outDir, "signing.json");
  if (!existsSync(file)) return { plan: null, problems: [`${file} is missing. Run node desktop-app/build.js first.`] };
  const plan = JSON.parse(readFileSync(file, "utf8"));
  const problems = [];
  if (plan.platform === "mac") {
    const apps = readdirSync(outDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^mac/.test(d.name))
      .flatMap(d => readdirSync(path.join(outDir, d.name)).filter(f => f.endsWith(".app")).map(f => path.join(outDir, d.name, f)));
    if (!apps.length) problems.push(`No .app in ${outDir}.`);
    for (const app of apps) problems.push(...checkMacApp(app, plan, { run, exists, log }));
  } else if (plan.platform === "win") {
    const files = readdirSync(outDir).filter(f => f.endsWith(".exe")).map(f => path.join(outDir, f));
    for (const d of readdirSync(outDir, { withFileTypes: true })) {
      if (d.isDirectory() && /^win.*unpacked$/.test(d.name) && existsSync(path.join(outDir, d.name, "Morse.exe"))) files.push(path.join(outDir, d.name, "Morse.exe"));
    }
    if (!files.length) problems.push(`No .exe in ${outDir}.`);
    else if (plan.win.sign) problems.push(...checkWinSignatures(readWinSignatures(files, run), plan, { log }));
  }
  return { plan, problems };
}

async function main() {
  const outDir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "desktop-app"));
  const { plan, problems } = checkBuild(outDir);
  if (plan) console.log(`· ${describePlan({ ...plan, problems: [] })}`);
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    console.error(`The build isn't signed the way its secrets say (${problems.length} problem${problems.length === 1 ? "" : "s"}).`);
    process.exit(1);
  }
  console.log("· the files are signed the way the secrets say.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e?.stack || e); process.exit(1); });
}
