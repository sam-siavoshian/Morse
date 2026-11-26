// Signing and OS-protection facts, through the host's `run` (so fixtures feed
// codesign / PowerShell output on Linux CI).
//
//   darwin: { signed, hardened, sip, getTaskAllow, teamId, authority,
//             entitlements }  from `codesign --display`
//   win32:  { signed, authenticode }  from Get-AuthenticodeSignature
//   linux:  null (ELF carries no OS-enforced code signature)
//
// `entitlements` is keyed by the real entitlement names, e.g.
// { "com.apple.security.get-task-allow": true } — src/adapters/boundaries.js
// reads it that way. Read-only: Morse never strips or re-signs anything.

import { parsePlist } from "./plist.js";
import { psArgs } from "../shared/powershell.js";

// Locations protected by System Integrity Protection.
const SIP_RE = /^\/(System|usr(?!\/local(\/|$))|bin|sbin|Applications\/(Safari|Mail|Messages|FaceTime|Photos|Notes|Reminders|Calendar|Contacts)\.app)(\/|$)/;

export function isSipProtected(p) {
  return SIP_RE.test(String(p || ""));
}

export function signingFacts(host, { exe, bundle } = {}) {
  if (host.platform === "darwin") return macSigning(host, { exe, bundle });
  if (host.platform === "win32") return winSigning(host, exe);
  return null;
}

// codesign prints the signature report on stderr and the entitlements plist
// on stdout, and exits 1 for an unsigned file, so both streams are read
// whatever the exit code.
//   sip:        the app is in a SIP-protected location (a system app)
//   sipEnabled: whether SIP is on on this Mac (csrutil), null when unknown.
//               Seen for real: GitHub's macOS runners run with SIP off. Morse
//               leaves system apps alone either way; this keeps what it says
//               about them true.
function macSigning(host, { exe, bundle }) {
  const sip = isSipProtected(exe) || isSipProtected(bundle);
  const out = host.run("codesign", ["--display", "--verbose=2", "--entitlements", ":-", bundle || exe], { all: true });
  return { sip, ...(sip && { sipEnabled: sipStatus(host) }), ...parseCodesign(out) };
}

const sipCache = new WeakMap();
function sipStatus(host) {
  if (!sipCache.has(host)) sipCache.set(host, parseCsrutil(host.run("csrutil", ["status"], { all: true })));
  return sipCache.get(host);
}

// `csrutil status` → true (enabled, also "enabled (Custom Configuration)"), false, or null.
export function parseCsrutil(out) {
  const m = /System Integrity Protection status:\s*(enabled|disabled)/i.exec(String(out ?? ""));
  return m ? m[1].toLowerCase() === "enabled" : null;
}

// codesign output → { signed, hardened, getTaskAllow, teamId, authority,
// entitlements }. null facts mean "couldn't tell".
export function parseCodesign(out) {
  const unknown = { signed: null, hardened: null, getTaskAllow: null, teamId: null, authority: null, entitlements: null };
  if (out == null) return { ...unknown, note: "codesign unavailable" };
  const text = String(out);
  if (/code object is not signed at all/i.test(text)) {
    return { ...unknown, signed: false, hardened: false, getTaskAllow: false };
  }
  const flags = /^CodeDirectory\b.*\bflags=0x[0-9a-f]+\(([^)]*)\)/im.exec(text);
  if (!flags && !/^(Identifier|Authority|TeamIdentifier)=/m.test(text)) {
    return { ...unknown, note: "codesign gave no signature report" };
  }
  const xml = /<\?xml[\s\S]*?<\/plist>/.exec(text)?.[0];
  const entitlements = xml ? parsePlist(xml) : {};
  // Older codesign prints entitlements as "[Key] …\n[Value]\n[Bool] true".
  for (const m of text.matchAll(/\[Key\]\s*(\S+)\s*\n\s*\[Value\]\s*\n\s*\[Bool\]\s*(true|false)/g)) entitlements[m[1]] = m[2] === "true";
  const team = /^TeamIdentifier=(.+)$/m.exec(text)?.[1]?.trim();
  return {
    signed: true,
    hardened: flags ? /(^|,)\s*runtime\s*(,|$)/.test(flags[1]) : null,
    getTaskAllow: entitlements["com.apple.security.get-task-allow"] === true,
    teamId: team && team !== "not set" ? team : null,
    authority: /^Authority=(.+)$/m.exec(text)?.[1]?.trim() || null,
    entitlements,
  };
}

function winSigning(host, exe) {
  if (!exe) return { signed: null, authenticode: null };
  const out = host.run("powershell", psArgs(
    `(Get-AuthenticodeSignature -LiteralPath '${String(exe).replace(/'/g, "''")}').Status`), { timeout: 10000 });
  const status = out == null ? "" : out.trim();
  if (!status) return { signed: null, authenticode: null };
  return { signed: status === "Valid", authenticode: status };
}
