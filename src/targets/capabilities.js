// Which adapter can plausibly work on a target, and the reason when not: the
// `capabilities` field of a TargetContext,
//
//   { web:{ok,reason}, native:{ok,reason}, ui:{ok,reason} }
//
// These are static verdicts from what classification saw. Each adapter's own
// probe() decides at attach time; src/adapters/boundaries.js enforces the
// ownership and protection rules. The rules here mirror them so the overlay
// doesn't promise what an adapter will refuse:
//   - a running process that isn't the current user's is out of scope;
//   - ownership that couldn't be read is not assumed;
//   - SIP-protected system apps and hardened apps without get-task-allow
//     can't take native hooks.

const WEB_KINDS = new Set(["electron", "cef", "browser"]);

// owner: null for an app that isn't running (find() by path), else
// { uid, isCurrentUser } where isCurrentUser may be null (unknown).
export function computeCapabilities({ kind, format, signing, owner, platform } = {}) {
  if (owner && owner.isCurrentUser !== true) {
    const reason = owner.isCurrentUser === false
      ? `this process belongs to ${owner.uid ?? "another user"}, not you; out of scope`
      : "couldn't confirm this process is yours, so Morse won't touch it";
    const no = { ok: false, reason };
    return { web: no, native: no, ui: no };
  }
  return { web: webCap(kind), native: nativeCap({ kind, format, signing, platform }), ui: uiCap(platform) };
}

function webCap(kind) {
  if (WEB_KINDS.has(kind)) return { ok: true, reason: "Chromium-family renderer: JS and CSS can go into its pages" };
  if (kind === "webview" || kind === "tauri") {
    return { ok: false, reason: "system WebView: reachable only if the app enables remote debugging" };
  }
  return { ok: false, reason: `no Chromium renderer (kind: ${kind || "unknown"})` };
}

function nativeCap({ kind, format, signing, platform }) {
  if (!format) return { ok: false, reason: "not a Mach-O, PE or ELF binary" };
  if (platform === "darwin" && signing) {
    if (signing.sip) {
      return { ok: false, reason: signing.sipEnabled === false
        ? "a macOS system app: out of scope (SIP is off on this Mac, and Morse still leaves system apps alone)"
        : "system app protected by SIP; out of scope" };
    }
    if (signing.hardened === true && signing.getTaskAllow !== true) {
      return { ok: false, reason: "hardened runtime without get-task-allow: macOS won't let Frida attach" };
    }
    if (signing.hardened == null) {
      return { ok: true, reason: "couldn't read the code signature; attach is confirmed when it's tried" };
    }
  }
  return {
    ok: true,
    reason: WEB_KINDS.has(kind)
      ? "Frida can hook the native layer beneath the renderer"
      : "Frida can hook, observe and replace functions in this process",
  };
}

function uiCap(platform) {
  const tool = platform === "darwin" ? "macOS Accessibility" : platform === "win32" ? "UI Automation" : "AT-SPI";
  return { ok: true, reason: `${tool} and a Morse overlay work on any app` };
}
