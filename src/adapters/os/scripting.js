// Outside scripting surface: Apple Events (osascript AppleScript / JXA + sdef
// dictionary reading on macOS) and COM automation (PowerShell on Windows).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { psArgs } from "../../shared/powershell.js";

const execFileAsync = promisify(execFile);

const defaultRun = (file, args, opts = {}) =>
  execFileAsync(file, args, { encoding: "utf8", timeout: 30000, maxBuffer: 16 << 20, windowsHide: true, ...opts })
    .then((r) => ({ ok: true, stdout: r.stdout || "", stderr: r.stderr || "" }))
    .catch((e) => ({ ok: false, error: e.stderr?.trim() || e.message, stdout: e.stdout || "", stderr: e.stderr || "" }));

function escapeAppleScriptString(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Exactly what a scripting part runs: { how, text } (the whole script, wrapper
 * included), or null when it runs none (reading a macOS app's dictionary).
 * The person's card (osAsks) and runScripting both use this, so the card shows
 * what really runs.
 */
export function resolveScript(target, verb, args = {}, platform = target?.platform || process.platform) {
  const dictionary = verb === "dictionary" || verb === "read-dictionary";
  if (platform === "darwin") {
    if (dictionary) return null;
    const lang = String(args.language || "applescript").toLowerCase();
    const isJxa = lang === "jxa" || lang === "javascript";
    let script = typeof args.script === "string" ? args.script : null;
    if (!script && typeof args.command === "string") {
      const appName = args.app || target?.name || target?.bundleId || "";
      script = isJxa
        ? `var app = Application(${JSON.stringify(appName)}); ${args.command}`
        : `tell application "${escapeAppleScriptString(appName)}"\n${args.command}\nend tell`;
    }
    return script ? { how: isJxa ? "JavaScript for Automation" : "AppleScript", isJxa, text: script } : null;
  }
  if (platform === "win32") {
    if (dictionary) return null; // no dictionary on Windows: runs nothing
    const progId = args.progId || args.app || target?.name;
    const body = typeof args.script === "string" ? args.script : (typeof args.command === "string" ? `$app = New-Object -ComObject '${String(progId || "").replace(/'/g, "''")}'; ${args.command}` : null);
    return body ? { how: "PowerShell", text: body } : null;
  }
  return null;
}

export async function runScripting(target, { verb, args = {} } = {}, { platform = target?.platform || process.platform, run = defaultRun } = {}) {
  if (platform === "darwin") {
    if (verb === "dictionary" || verb === "read-dictionary") {
      const appPath = args.path || target?.bundle || target?.exe;
      if (!appPath) return { ok: false, error: "no macOS app bundle path to read scripting dictionary from" };
      const r = await run("sdef", [appPath]);
      if (!r.ok) return { ok: false, error: r.error || "sdef failed" };
      return { ok: true, dictionary: r.stdout.slice(0, 60000), truncated: r.stdout.length > 60000 };
    }

    const resolved = resolveScript(target, verb, args, platform);
    if (!resolved) return { ok: false, error: "scripting run needs args.script or args.command" };
    const cliArgs = resolved.isJxa ? ["-l", "JavaScript", "-e", resolved.text] : ["-e", resolved.text];
    const r = await run("osascript", cliArgs);
    return r.ok
      ? { ok: true, output: r.stdout.trim(), ...(r.stderr?.trim() ? { stderr: r.stderr.trim() } : {}) }
      : { ok: false, error: r.error || "osascript failed", stdout: r.stdout };
  }

  if (platform === "win32") {
    if (verb === "dictionary" || verb === "read-dictionary") return { ok: false, error: "there's no scripting dictionary to read on Windows" };
    const resolved = resolveScript(target, verb, args, platform);
    if (!resolved) return { ok: false, error: "COM scripting needs args.script or args.command" };
    const r = await run("powershell", psArgs(resolved.text));
    return r.ok
      ? { ok: true, output: r.stdout.trim() }
      : { ok: false, error: r.error || "PowerShell COM scripting failed", stdout: r.stdout };
  }

  return { ok: false, error: `scripting dictionary / COM automation is not available on ${platform}` };
}

export default { runScripting };
