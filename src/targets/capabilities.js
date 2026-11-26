// Which adapter can plausibly operate on a target, and the honest reason when
// not. This is the `capabilities` field of a TargetContext:
//
//   { web:{ok,reason}, native:{ok,reason}, ui:{ok,reason} }
//
// The rules encode the boundaries Morse keeps (ARCHITECTURE.md): only the
// current user's own processes; a macOS hardened runtime without the debugging
// entitlement means Frida can't attach; a system app under SIP is read-only;
// another user's process is out of scope. These are *static* plausibility
// verdicts — the adapter's own probe() is the final word at attach time.

const WEB_KINDS = new Set(["electron", "cef", "browser"]);

export function computeCapabilities({ kind, format, signing, owner, platform } = {}) {
  const notMine = owner && owner.isCurrentUser === false;
  if (notMine) {
    const reason = `process is owned by ${owner.uid ?? "another user"}, not you; out of scope`;
    return { web: { ok: false, reason }, native: { ok: false, reason }, ui: { ok: false, reason } };
  }

  return {
    web: webCap({ kind }),
    native: nativeCap({ kind, format, signing, platform }),
    ui: uiCap({ platform }),
  };
}

function webCap({ kind }) {
  if (WEB_KINDS.has(kind)) return { ok: true, reason: "Chromium-family renderer: JS/CSS can be injected over a DevTools channel" };
  if (kind === "webview" || kind === "tauri") {
    return { ok: false, reason: "WebView (WebView2/WKWebView): reachable only if the app enables remote debugging; not guaranteed" };
  }
  return { ok: false, reason: `no Chromium renderer to attach to (kind: ${kind || "unknown"})` };
}

function nativeCap({ kind, format, signing, platform }) {
  if (!format) return { ok: false, reason: "not a recognised native binary (no Mach-O/PE/ELF header)" };
  if (platform === "darwin" && signing) {
    if (signing.sip) return { ok: false, reason: "system app protected by SIP: read-only, out of scope" };
    if (signing.hardened && signing.getTaskAllow === false) {
      return { ok: false, reason: "hardened runtime without get-task-allow: macOS won't let a debugger or Frida attach" };
    }
    if (signing.hardened && signing.getTaskAllow == null) {
      return { ok: true, reason: "hardened runtime; attach depends on the get-task-allow entitlement (confirm at attach)" };
    }
  }
  // A ptrace/integrity-level restriction is a runtime fact the adapter probes;
  // statically the process looks attachable.
  const note = kind === "electron" || kind === "browser" || kind === "cef"
    ? "Frida can hook the native layer beneath the renderer"
    : "Frida can hook, observe and replace functions in this process you own";
  return { ok: true, reason: note };
}

function uiCap({ platform }) {
  const tool = platform === "darwin" ? "macOS Accessibility" : platform === "win32" ? "UI Automation" : "AT-SPI / X11";
  return { ok: true, reason: `${tool} tree + a Morse overlay window work on any app (the fallback path)` };
}
