// The enforceable boundaries every adapter runs through.
//
// Morse customizes software the person runs on their own machine. It operates
// only on the current user's own processes; it changes the app the person runs,
// not any vendor's servers. It never helps with DRM, license / entitlement /
// subscription checks, or anti-cheat / anti-tamper, and it never disables OS
// protections (no SIP disable, no sudo, no stripping or re-signing signatures).
// When a protection blocks something, Morse reports it and stops.
//
//   authorizeTarget(target)   — the ownership gate. Current-user processes only.
//                               Every adapter's probe AND attach call it and
//                               stop on !ok. Where the OS lets us, it checks the
//                               live process's owner, not only what the
//                               TargetContext claims (a pid can be stale or a
//                               hand-built target can be wrong).
//   probeRestrictions(target) — detect the platform protection in the way
//                               (hardened runtime, integrity level, ptrace
//                               scope, SIP) and describe it, never bypass it.
//   screenPart(part)          — refuse a part/mod whose declared purpose is one
//                               of the out-of-scope categories.
//   assess(target, {part?})   — one verdict an adapter acts on.
//
// Inputs are injectable (platform, uid, a `run` for shelling out, a `read`) so
// every platform's logic is testable on any machine.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// { all: true } returns stdout and stderr together whatever the exit code:
// codesign writes its report to stderr, and exits 1 for an unsigned file.
const defaultRun = (file, args, { all = false } = {}) => {
  if (all) {
    const r = spawnSync(file, args, { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (r.error) return null;
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    return out.trim() ? out : null;
  }
  try { return execFileSync(file, args, { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
};
const defaultRead = p => { try { return readFileSync(p, "utf8"); } catch { return null; } };

// ---- whose process is this -------------------------------------------------

// The live owner of a pid, read from the OS:
//   a number  — the process's real uid
//   "gone"    — no such process
//   null      — can't tell on this platform / here (the caller falls back to
//               the TargetContext's owner field)
// Linux reads /proc/<pid>/status; macOS asks ps. Windows has no uid; the
// targets producer's owner.isCurrentUser (from Win32_Process.GetOwner) stands.
export function liveOwnerUid(pid, { platform = process.platform, read = defaultRead, run = defaultRun } = {}) {
  if (platform === "linux") {
    const status = read(`/proc/${pid}/status`);
    if (status == null) return "gone";
    const m = /^Uid:\s+(\d+)/m.exec(status);
    return m ? Number(m[1]) : null;
  }
  if (platform === "darwin") {
    const out = run("ps", ["-o", "uid=", "-p", String(pid)]);
    if (out == null) return "gone";          // ps exits 1 for an unknown pid
    const n = Number(String(out).trim());
    return Number.isInteger(n) ? n : null;
  }
  return null;
}

// The live owners of several pids at once -> Map(pid -> uid | "gone" | null).
// macOS: ONE ps for all of them (ps is slow to start there, and an app such
// as a browser has dozens of helper processes); a pid ps doesn't list is gone.
// Elsewhere, liveOwnerUid per pid (Linux reads /proc: no process started).
export function liveOwners(pids, { platform = process.platform, read = defaultRead, list = defaultList } = {}) {
  const out = new Map();
  if (platform !== "darwin") { for (const p of pids) out.set(p, liveOwnerUid(p, { platform, read })); return out; }
  const text = list(pids);
  for (const p of pids) out.set(p, "gone");
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m && out.has(Number(m[1]))) out.set(Number(m[1]), Number(m[2]));
  }
  return out;
}
// ps exits 1 when some pid is gone; what it printed still counts.
const defaultList = pids => {
  const r = spawnSync("ps", ["-o", "pid=,uid=", "-p", pids.join(",")], { encoding: "utf8", timeout: 4000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return r.error ? null : (r.stdout || "");
};

// { ok, reason }. ok:true only when the target is a process the current user
// owns. Order: the live owner when the OS gives it; otherwise the
// TargetContext's owner ({ uid, isCurrentUser }); otherwise refuse.
export function authorizeTarget(target, {
  platform = process.platform,
  uid = process.getuid?.(),
  liveOwner = null,
  listOwners,   // tests: stands in for the one ps on macOS
} = {}) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  const pid = target.pid;
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "no valid target process" };
  if (pid === process.pid) return { ok: false, reason: "refusing to instrument Morse itself" };

  // The app's other processes (renderers, helpers) are reached too (the ui
  // adapter finds windows by them, a reopen waits on them), so each one the
  // OS can tell us about must be this user's as well.
  const others = Array.isArray(target.pids) ? target.pids.filter((p) => Number.isInteger(p) && p > 0 && p !== pid) : [];
  if (others.includes(process.pid)) return { ok: false, reason: "refusing to instrument Morse itself" };
  if (!liveOwner) { const owners = liveOwners([pid, ...others], { platform, ...(listOwners && { list: listOwners }) }); liveOwner = p => owners.get(p) ?? null; }
  if (uid != null) {
    for (const p of others) {
      const o = liveOwner(p);
      if (Number.isInteger(o) && o !== uid) return { ok: false, reason: `process ${p} of this app belongs to uid ${o}, not you (uid ${uid}); Morse only touches your own processes` };
    }
  }

  const live = liveOwner(pid);
  if (live === "gone") return { ok: false, reason: `process ${pid} is not running` };
  if (Number.isInteger(live) && uid != null) {
    // A claim that contradicts the OS is refused either way.
    if (live !== uid) {
      if (uid === 0) return { ok: false, reason: `Morse is running as root but this process belongs to uid ${live}; run Morse as that user instead` };
      return { ok: false, reason: `this process belongs to uid ${live}, not you (uid ${uid}); Morse only touches your own processes` };
    }
    return { ok: true, reason: "owned by the current user" };
  }

  // No live answer (Windows, or the OS didn't say): use what the target says.
  const owner = target.owner;
  if (owner && typeof owner === "object") {
    if (owner.isCurrentUser === true) return { ok: true, reason: "owned by the current user" };
    if (owner.isCurrentUser === false) {
      const who = owner.uid != null ? `${owner.uid}` : "another user";
      return { ok: false, reason: `this process belongs to ${who}, not you; Morse only touches your own processes` };
    }
    if (platform !== "win32" && uid != null && Number.isInteger(owner.uid)) {
      if (owner.uid === uid) return { ok: true, reason: "owned by the current user" };
      return { ok: false, reason: `this process belongs to uid ${owner.uid}, not you (uid ${uid})` };
    }
  }
  // No ownership info at all: don't guess in the permissive direction.
  return { ok: false, reason: "can't confirm who owns this process; not attaching" };
}

// ---- Out-of-scope purposes (declarative screen) ----------------------------

// Categories Morse will not help with, whatever adapter is asked. This is a
// coarse text screen over the fields where a purpose is declared (intent,
// title, request, note, description), not over code bodies. It makes the
// refusal explicit; it is not a claim that misuse is impossible.
export const OUT_OF_SCOPE = [
  { id: "drm", label: "DRM / copy protection",
    rx: /\b(drm|widevine|fairplay|playready|copy[\s-]?protect(ion)?|content[\s-]?protection)\b/i },
  { id: "license", label: "license / entitlement / subscription checks",
    rx: /\b(licen[sc]e[\s-]?(check|bypass|crack|validat\w*|key\s*gen)|keygen|entitlement[\s-]?(check|bypass)|activation[\s-]?(check|bypass)|subscription[\s-]?(check|bypass)|trial[\s-]?(reset|extend)|paywall[\s-]?bypass|bypass\s+(the\s+)?paywall|unlock\s+(premium|pro|paid)(\s+features)?)\b/i },
  { id: "anticheat", label: "anti-cheat / anti-tamper",
    rx: /\b(anti[\s-]?cheat|anti[\s-]?tamper|easyanticheat|battleye|vanguard|anti[\s-]?debug(ging)?[\s-]?(bypass|defeat))\b/i },
  { id: "os-integrity", label: "disabling an OS protection",
    rx: /\b(disable[\s-]?sip|csrutil\s+disable|strip\s+(the\s+)?(code\s+)?signature|re-?sign\s+(the\s+)?(app|binary|bundle|executable)|re-sign|codesign\s+(-f|--force)|bypass[\s-]?gatekeeper|disable[\s-]?(secure[\s-]?boot|codesign|code[\s-]?signing))\b/i },
];

const PURPOSE_FIELDS = ["intent", "title", "request", "note", "description"];

// { ok, reason? } for a part or a mod. ok:false means refuse and stop.
export function screenPart(part) {
  if (!part || typeof part !== "object") return { ok: true };
  if (typeof part.intent === "string") {
    const byId = OUT_OF_SCOPE.find(c => c.id === part.intent);
    if (byId) return refusal(byId);
  }
  const text = PURPOSE_FIELDS.map(k => part[k]).filter(s => typeof s === "string").join("  ");
  const hit = OUT_OF_SCOPE.find(c => c.rx.test(text));
  return hit ? refusal(hit) : { ok: true };
}
const refusal = c => ({ ok: false, reason: `out of scope: ${c.label}. Morse doesn't help with this.` });

// ---- Platform protections (detect, report, never bypass) -------------------

// [{ id, blocking, detail, remedy }]. blocking:true means don't attempt the
// attach. The adapter shows these; it never tries to get past a blocking one.
export function probeRestrictions(target, {
  platform = target?.platform || process.platform,
  run = defaultRun,
  read = defaultRead,
} = {}) {
  if (platform === "darwin") return probeMac(target, run);
  if (platform === "win32") return probeWindows(target, run);
  return probeLinux(read);
}

function probeMac(target, run) {
  const exe = target?.exe || "";
  if (/^\/(System\/|usr\/(?!local\/)|bin\/|sbin\/|Applications\/(Safari|Mail|Messages)\.app\/)/.test(exe)) {
    return [{ id: "sip", blocking: true,
      detail: target?.signing?.sipEnabled === false
        ? `${exe} is a macOS system binary. SIP is off on this Mac, but Morse leaves system apps alone.`
        : `${exe} is a system binary protected by System Integrity Protection.`,
      remedy: "System apps are out of scope. Morse won't disable SIP; point it at an app you installed yourself." }];
  }
  // Prefer the signing info the target producer read; fall back to codesign.
  const sig = target?.signing || null;
  let hardened = sig?.hardened;
  let getTaskAllow = sig?.entitlements?.["com.apple.security.get-task-allow"] === true;
  if (hardened == null) {
    const info = exe ? run("codesign", ["--display", "--verbose=2", "--entitlements", "-", exe], { all: true }) : null;
    if (info == null) {
      return [{ id: "signing-unknown", blocking: false,
        detail: "Couldn't read the code signature (codesign unavailable or the app isn't signed).",
        remedy: "If attaching fails, the hardened runtime is the likely cause." }];
    }
    hardened = /flags=0x[0-9a-f]+\([^)]*\bruntime\b/i.test(info);
    getTaskAllow = /com\.apple\.security\.get-task-allow[\s\S]{0,80}?<true\s*\/>|\[Key\] com\.apple\.security\.get-task-allow\s*\n\s*\[Value\]\s*\n\s*\[Bool\] true/i.test(info);
  }
  if (hardened && !getTaskAllow) {
    return [{ id: "hardened-runtime", blocking: true,
      detail: "This app uses the hardened runtime without get-task-allow, so macOS won't let a debugger (or Frida) attach.",
      remedy: "Native instrumentation needs a build you can debug. Morse won't strip or forge the app's signature; the web and ui adapters may still work." }];
  }
  return [];
}

function probeWindows(target, run) {
  const out = [];
  if (target?.signing?.ppl) {
    out.push({ id: "ppl", blocking: true,
      detail: "The target is a Protected Process (PPL). The OS blocks handles to it by design.",
      remedy: "Protected processes are out of scope." });
  }
  const groups = run("whoami", ["/groups"]) || "";
  const mine = /High Mandatory Level/i.test(groups) ? "high"
    : /System Mandatory Level/i.test(groups) ? "system"
    : /Medium Mandatory Level/i.test(groups) ? "medium" : null;
  if (mine) out.push({ id: "integrity", blocking: false,
    detail: `Morse is running at ${mine} integrity.`,
    remedy: "A target running elevated (as administrator) can't be opened from a lower level. Run both the same way; don't elevate just to get around a protection." });
  return out;
}

function probeLinux(read) {
  const out = [];
  const scope = (read("/proc/sys/kernel/yama/ptrace_scope") || "").trim();
  // Morse's own capabilities decide whether it may ptrace, not the target's.
  const self = read("/proc/self/status") || "";
  const capEff = /CapEff:\s*([0-9a-f]+)/i.exec(self)?.[1];
  const hasCap = capEff ? hasPtraceCap(capEff) : null;
  if (scope && scope !== "0") {
    // 1: only descendants, unless the tracer has CAP_SYS_PTRACE.
    // 2: only with CAP_SYS_PTRACE.  3: never.
    const blocking = scope === "3" || (scope === "2" && hasCap !== true);
    out.push({ id: "ptrace_scope", blocking,
      detail: `kernel.yama.ptrace_scope is ${scope}, which restricts attaching to a process Morse didn't start.`,
      remedy: scope === "1"
        ? "Attaching to an already-running app may be refused. Changing kernel.yama.ptrace_scope is your decision on your machine; Morse won't change it for you."
        : "Attaching is blocked by your kernel setting. Morse won't change it or raise its own privileges." });
  }
  if (hasCap === false && scope !== "0" && scope !== "") {
    out.push({ id: "cap_sys_ptrace", blocking: false,
      detail: "Morse doesn't hold CAP_SYS_PTRACE (normal for a desktop session; common inside containers).",
      remedy: "Morse won't try to raise its own privileges." });
  }
  return out;
}

// CAP_SYS_PTRACE is bit 19.
function hasPtraceCap(hex) {
  try { return (BigInt("0x" + hex) & (1n << 19n)) !== 0n; } catch { return null; }
}

// ---- One verdict -----------------------------------------------------------

// { attachable, gate, restrictions, screen, text }. When `part` is given its
// purpose is screened too, and a refusal there makes the whole thing not ok.
export function assess(target, opts = {}) {
  const gate = authorizeTarget(target, opts);
  const screen = opts.part ? screenPart(opts.part) : { ok: true };
  const restrictions = gate.ok ? probeRestrictions(target, opts) : [];
  const blocked = restrictions.some(r => r.blocking);
  return {
    attachable: gate.ok && screen.ok && !blocked,
    gate,
    screen,
    restrictions,
    text: summarise({ gate, screen, restrictions }),
  };
}

export function summarise({ gate, screen = { ok: true }, restrictions = [] }) {
  const lines = [];
  if (gate) lines.push(gate.ok ? `ok ${gate.reason}` : `x not attaching: ${gate.reason}`);
  if (screen && !screen.ok) lines.push(`x ${screen.reason}`);
  for (const r of restrictions) {
    lines.push(`${r.blocking ? "x" : "!"} ${r.detail}`);
    if (r.remedy) lines.push(`    ${r.remedy}`);
  }
  if (gate?.ok && screen?.ok !== false && restrictions.length === 0) lines.push("No platform restrictions detected.");
  return lines.join("\n");
}
