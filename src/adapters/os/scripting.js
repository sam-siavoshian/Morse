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

export async function runScripting(target, { verb, args = {} } = {}, { platform = target?.platform || process.platform, run = defaultRun } = {}) {
  if (platform === "darwin") {
    if (verb === "dictionary" || verb === "read-dictionary") {
      const appPath = args.path || target?.bundle || target?.exe;
      if (!appPath) return { ok: false, error: "no macOS app bundle path to read scripting dictionary from" };
      const r = await run("sdef", [appPath]);
      if (!r.ok) return { ok: false, error: r.error || "sdef failed" };
      return { ok: true, dictionary: r.stdout.slice(0, 60000), truncated: r.stdout.length > 60000 };
    }

    const lang = String(args.language || "applescript").toLowerCase();
    const isJxa = lang === "jxa" || lang === "javascript";
    let script = args.script;
    if (!script && typeof args.command === "string") {
      const appName = args.app || target?.name || target?.bundleId || "";
      script = isJxa
        ? `var app = Application(${JSON.stringify(appName)}); ${args.command}`
        : `tell application "${escapeAppleScriptString(appName)}"\n${args.command}\nend tell`;
    }
    if (!script) return { ok: false, error: "scripting run needs args.script or args.command" };

    const cliArgs = isJxa ? ["-l", "JavaScript", "-e", script] : ["-e", script];
    const r = await run("osascript", cliArgs);
    return r.ok
      ? { ok: true, output: r.stdout.trim(), ...(r.stderr?.trim() ? { stderr: r.stderr.trim() } : {}) }
      : { ok: false, error: r.error || "osascript failed", stdout: r.stdout };
  }

  if (platform === "win32") {
    const progId = args.progId || args.app || target?.name;
    const body = args.script || (args.command ? `$app = New-Object -ComObject '${String(progId || "").replace(/'/g, "''")}'; ${args.command}` : null);
    if (!body) return { ok: false, error: "COM scripting needs args.script or args.command" };
    const r = await run("powershell", psArgs(body));
    return r.ok
      ? { ok: true, output: r.stdout.trim() }
      : { ok: false, error: r.error || "PowerShell COM scripting failed", stdout: r.stdout };
  }

  return { ok: false, error: `scripting dictionary / COM automation is not available on ${platform}` };
}

export default { runScripting };
