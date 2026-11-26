// The enforceable boundaries every adapter runs through.
//
// Morse customizes software the person runs on their own machine. It operates
// only on the current user's own processes; it changes the app the person runs,
// not any vendor's servers. It never helps with DRM, license / entitlement /
// subscription checks, or anti-cheat / anti-tamper, and it never disables OS
// protections (no SIP disable, no sudo, no stripping or re-signing signatures).
// When a protection blocks something, Morse reports it and stops.
//
// This module is where the enforceable parts of that promise live:
//
//   authorizeTarget(target)   — the ownership gate. Current-user processes only.
//                               Every adapter calls it before attaching and
//                               stops on !ok. Not advisory.
//   probeRestrictions(target) — detect the platform protection in the way
//                               (hardened runtime, integrity level, ptrace
//                               scope, SIP) and describe it, never bypass it.
//   screenPart(part)          — refuse a mod part whose declared intent is one
//                               of the out-of-scope categories, or that asks to
//                               disable a protection.
//   assess(target, {part?})   — one verdict an adapter acts on.
//
// Inputs are injectable (platform, env, a `run` for shelling out, a `read`) so
// every platform's logic is testable on any machine, Linux CI included.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const defaultRun = (file, args) => {
  try { return execFileSync(file, args, { encoding: "utf8", timeout: 4000, windowsHide: true }); }
  catch { return null; }
};
const defaultRead = p => { try { return readFileSync(p, "utf8"); } catch { return null; } };

// ---- The gate: whose process is this --------------------------------------

// { ok, reason }. ok:true only when the target is a process the current user
// owns. Works off the TargetContext.owner shape ({ uid, isCurrentUser }) the
// targets producer fills in, and falls back to a uid comparison so a
// hand-built target (tests, a direct pid) is still gated.
export function authorizeTarget(target, { platform = process.platform, uid = process.getuid?.() } = {}) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  const pid = target.pid;
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "no valid target process" };
  if (pid === process.pid) return { ok: false, reason: "refusing to instrument Morse itself" };

  const owner = target.owner;
  if (owner && typeof owner === "object") {
    if (owner.isCurrentUser === true) return { ok: true, reason: "owned by the current user" };
    if (owner.isCurrentUser === false) {
      const who = owner.uid != null ? `uid ${owner.uid}` : "another user";
      return { ok: false, reason: `this process belongs to ${who}, not you; Morse only touches your own processes` };
    }
    // isCurrentUser not set: fall through to the uid comparison below.
    if (platform !== "win32" && uid != null && Number.isInteger(owner.uid)) {
      if (uid === 0 && owner.uid !== 0) return { ok: false, reason: `running as root but the target belongs to uid ${owner.uid}; attach as that user instead` };
      if (uid !== owner.uid) return { ok: false, reason: `this process belongs to uid ${owner.uid}, not you (uid ${uid})` };
      return { ok: true, reason: "owned by the current user" };
    }
  }
  // No ownership info at all: don't guess in the permissive direction.
  return { ok: false, reason: "can't confirm who owns this process; not attaching" };
}

// ---- Out-of-scope intents (declarative screen) ----------------------------

// Categories Morse will not help with, whatever adapter is asked. A part can
// declare its intent; a request the agent built may name one. This is a coarse
// text screen, not a claim that misuse is impossible — the honest limit is that
// policy, not a switch statement, keeps a general tool pointed at accessibility
// and customization. It makes the refusal explicit and adds nothing that helps.
export const OUT_OF_SCOPE = [
  { id: "drm", label: "DRM / copy protection",
    rx: /\b(drm|widevine|fairplay|playready|copy[\s-]?protect|content[\s-]?protection)\b/i },
  { id: "license", label: "license / entitlement / subscription checks",
    rx: /\b(licen[sc]e[\s-]?(check|bypass|crack|validat)|entitlement[\s-]?(check|bypass)|activation[\s-]?(check|bypass)|subscription[\s-]?(check|bypass)|trial[\s-]?reset|paywall[\s-]?bypass|unlock[\s-]?(premium|pro|paid))\b/i },
  { id: "anticheat", label: "anti-cheat / anti-tamper",
    rx: /\b(anti[\s-]?cheat|anticheat|anti[\s-]?tamper|antitamper|easyanticheat|battleye|vanguard|anti[\s-]?debug[\s-]?(bypass|defeat))\b/i },
  { id: "os-integrity", label: "disabling an OS protection",
    rx: /\b(disable[\s-]?sip|csrutil\s+disable|strip[\s-]?signature|re[\s-]?sign|bypass[\s-]?gatekeeper|disable[\s-]?(secure[\s-]?boot|pac|codesign))\b/i },
];

// { ok, reason } for a part (or any object with a `request`/`title`/`intent`/
// `note` string field). ok:false means refuse and stop.
export function screenPart(part) {
  if (!part || typeof part !== "object") return { ok: true };
  if (part.intent && typeof part.intent === "string") {
    const hit = OUT_OF_SCOPE.find(c => c.id === part.intent || c.rx.test(part.intent));
    if (hit) return { ok: false, reason: `out of scope: ${hit.label}. Morse doesn't help with this.` };
  }
  // Scan the free-text fields a part may carry, without reaching into code
  // bodies (mod code legitimately mentions many words; the intent fields are
  // where a declared purpose lives).
  const text = [part.title, part.request, part.note, part.description].filter(s => typeof s === "string").join("  ");
  for (const c of OUT_OF_SCOPE) if (c.rx.test(text)) {
    return { ok: false, reason: `out of scope: ${c.label}. Morse doesn't help with this.` };
  }
  return { ok: true };
}

// ---- Platform protections (detect, report, never bypass) ------------------

// Returns [{ id, blocking, detail, remedy }]. blocking:true means an attach
// will fail (or shouldn't be attempted). The adapter turns these into what the
// person sees; it does not attempt to attach past a blocking one.
export function probeRestrictions(target, {
  platform = target?.platform || process.platform,
  env = process.env,
  run = defaultRun,
  read = defaultRead,
} = {}) {
  if (platform === "darwin") return probeMac(target, run);
  if (platform === "win32") return probeWindows(target, env, run);
  return probeLinux(target, read);
}

function probeMac(target, run) {
  const out = [];
  const exe = target?.exe || "";
  if (/^\/(System|usr\/(?!local)|bin|sbin|Applications\/(Safari|Mail|Messages)\.app)/.test(exe)) {
    out.push({ id: "sip", blocking: true,
      detail: `${exe} is a system binary protected by System Integrity Protection.`,
      remedy: "System apps are out of scope. Morse won't disable SIP; point it at an app you installed yourself." });
    return out;
  }
  // Prefer the signing info the target producer already read; fall back to codesign.
  const sig = target?.signing || null;
  let hardened = sig?.hardened, getTaskAllow = sig?.entitlements?.["com.apple.security.get-task-allow"];
  if (hardened == null) {
    const info = run("codesign", ["--display", "--verbose=2", "--entitlements", "-", exe]);
    if (info == null) {
      out.push({ id: "signing-unknown", blocking: false,
        detail: "Couldn't read the code signature (codesign unavailable or not a signed bundle).",
        remedy: "If attach fails, the hardened runtime is the likely cause." });
      return out;
    }
    hardened = /flags=.*runtime/i.test(info);
    getTaskAllow = /com\.apple\.security\.get-task-allow\b[^<]*<true/i.test(info);
  }
  if (hardened && !getTaskAllow) {
    out.push({ id: "hardened-runtime", blocking: true,
      detail: "This app uses the hardened runtime without get-task-allow, so macOS won't let any debugger (or Frida) attach.",
      remedy: "Native instrumentation needs a build you can debug: a debug build, or — only for an app you're entitled to re-sign — one you re-sign yourself. Morse won't strip or forge the app's signature." });
  }
  return out;
}

function probeWindows(target, env, run) {
  const out = [];
  const groups = run("whoami", ["/groups"]) || "";
  const mine = /High Mandatory Level/i.test(groups) ? "high"
    : /System Mandatory Level/i.test(groups) ? "system"
    : /Medium Mandatory Level/i.test(groups) ? "medium" : "unknown";
  out.push({ id: "integrity", blocking: false,
    detail: `Morse is running at ${mine} integrity.`,
    remedy: "If the target runs elevated (as administrator or System), it's at a higher integrity level and can't be opened from here. Run both the same way — don't elevate just to get around a protection." });
  if (target?.signing?.ppl) {
    out.push({ id: "ppl", blocking: true,
      detail: "The target is a Protected Process (PPL). The OS blocks handles to it by design.",
      remedy: "Protected processes are out of scope." });
  }
  return out;
}

function probeLinux(target, read) {
  const out = [];
  const scope = (read("/proc/sys/kernel/yama/ptrace_scope") || "").trim();
  if (scope && scope !== "0") {
    const blocking = scope !== "1";
    out.push({ id: "ptrace_scope", blocking,
      detail: `kernel.yama.ptrace_scope is ${scope}, which restricts attaching to a process you didn't fork.`,
      remedy: scope === "1"
        ? "Attach may still work for a process Morse launched. Otherwise this is your kernel setting to change (sysctl kernel.yama.ptrace_scope=0) if it's your machine and you accept the trade-off; Morse won't change it for you."
        : "Non-child attach is blocked by your kernel. Change kernel.yama.ptrace_scope yourself if it's your machine; Morse won't change it for you." });
  }
  const status = read(`/proc/${target?.pid}/status`) || read("/proc/self/status") || "";
  const capEff = /CapEff:\s*([0-9a-f]+)/i.exec(status)?.[1];
  if (capEff && !hasPtraceCap(capEff)) {
    out.push({ id: "cap_sys_ptrace", blocking: false,
      detail: "This environment doesn't appear to grant CAP_SYS_PTRACE (common inside containers).",
      remedy: "Run Morse where you have ptrace capability; Morse won't try to raise its own privileges." });
  }
  return out;
}

// CAP_SYS_PTRACE is bit 19.
function hasPtraceCap(hex) {
  try { return (BigInt("0x" + hex) & (1n << 19n)) !== 0n; } catch { return true; }
}

// ---- One verdict ----------------------------------------------------------

// { attachable, gate, restrictions, screen?, text }. When `part` is given its
// intent is screened too, and a refusal there makes the whole thing not ok.
export function assess(target, opts = {}) {
  const gate = authorizeTarget(target, opts);
  const screen = opts.part ? screenPart(opts.part) : { ok: true };
  const restrictions = gate.ok ? probeRestrictions(target, opts) : [];
  const blocked = restrictions.filter(r => r.blocking);
  return {
    attachable: gate.ok && screen.ok && blocked.length === 0,
    gate,
    screen,
    restrictions,
    text: summarise({ gate, screen, restrictions }),
  };
}

export function summarise({ gate, screen = { ok: true }, restrictions = [] }) {
  const lines = [];
  if (gate && !gate.ok) lines.push(`x not attaching: ${gate.reason}`);
  else if (gate) lines.push(`ok ${gate.reason}`);
  if (screen && !screen.ok) lines.push(`x ${screen.reason}`);
  for (const r of restrictions) {
    lines.push(`${r.blocking ? "x" : "!"} ${r.detail}`);
    if (r.remedy) lines.push(`    ${r.remedy}`);
  }
  if (lines.length === (gate ? 1 : 0) && (!screen || screen.ok)) lines.push("No platform restrictions detected.");
  return lines.join("\n");
}
