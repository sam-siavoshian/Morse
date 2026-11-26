// Signing and OS-protection facts, per platform, through the injectable host's
// `run` (so fixtures feed codesign/PowerShell output on Linux CI).
//
//   darwin: codesign — signed, hardened runtime, get-task-allow, team id,
//           entitlements; plus SIP for system locations.
//   win32:  Authenticode presence (best-effort via PowerShell).
//   linux:  ELF has no real code signature; null, with a stripped hint left to
//           the binary layer.
//
// Read-only: codesign --display and Get-AuthenticodeSignature only read. Morse
// never strips or re-signs anything.

// Locations protected by System Integrity Protection: read-only, out of scope.
const SIP_RE = /^\/(System|usr\/(?!local)|bin|sbin|Applications\/(Safari|Mail|Messages|FaceTime|Photos|Notes|Reminders|Calendar|Contacts)\.app)/;

export function isSipProtected(exe) {
  return SIP_RE.test(String(exe || ""));
}

// { signed, hardened, sip, getTaskAllow, teamId, entitlements, authority } for
// darwin, { signed, authenticode } for win32, or null for linux.
export function signingFacts(host, { exe, bundle } = {}) {
  const platform = host.platform;
  if (platform === "darwin") return macSigning(host, { exe, bundle });
  if (platform === "win32") return winSigning(host, exe);
  return null;
}

function macSigning(host, { exe, bundle }) {
  const target = bundle || exe;
  const sip = isSipProtected(exe) || isSipProtected(bundle);
  const info = host.run("codesign", ["--display", "--verbose=2", "--entitlements", ":-", target]);
  if (info == null) {
    return { signed: null, hardened: null, sip, getTaskAllow: null, teamId: null, entitlements: null, authority: null, note: "codesign unavailable or path not a signed bundle" };
  }
  const hardened = /flags=\S*runtime/i.test(info) || /\bruntime\b/i.test(info);
  const getTaskAllow = /com\.apple\.security\.get-task-allow\b[^<]*<true/i.test(info) || /get-task-allow\]?\s*=?\s*true/i.test(info);
  const teamId = /\bTeamIdentifier=([A-Z0-9]+)/i.exec(info)?.[1] || null;
  const authority = /\bAuthority=([^\n]+)/i.exec(info)?.[1]?.trim() || null;
  const entitlements = /get-task-allow/i.test(info) ? { getTaskAllow } : null;
  const signed = teamId != null || authority != null || /Signature=/i.test(info);
  return { signed, hardened, sip, getTaskAllow, teamId, entitlements, authority };
}

function winSigning(host, exe) {
  if (!exe) return { signed: null, authenticode: null };
  const out = host.run("powershell", ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-AuthenticodeSignature -LiteralPath '${String(exe).replace(/'/g, "''")}').Status`]);
  if (out == null) return { signed: null, authenticode: null };
  const status = out.trim();
  return { signed: status === "Valid", authenticode: status || null };
}
