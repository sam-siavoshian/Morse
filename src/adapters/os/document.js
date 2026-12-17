// Outside document surface: write or patch a document file (FCPXML, MIDI,
// JSON, project file, etc.) with an automatic backup for revert, and hand it
// to the target app to open/import. Never refuses if the library is open;
// attempts the import and returns whatever the app/OS reported.

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const defaultRun = (file, args, opts = {}) =>
  execFileAsync(file, args, { encoding: "utf8", timeout: 30000, windowsHide: true, ...opts })
    .then((r) => ({ ok: true, stdout: r.stdout || "", stderr: r.stderr || "" }))
    .catch((e) => ({ ok: false, error: e.stderr?.trim() || e.message, stdout: e.stdout || "", stderr: e.stderr || "" }));

function expandHome(p) {
  if (typeof p !== "string") return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export async function runDocument(target, { verb, args = {} } = {}, { platform = target?.platform || process.platform, run = defaultRun, fsImpl = fs } = {}) {
  const filePath = path.resolve(expandHome(args.path || ""));
  if (!filePath) return { ok: false, error: "document action needs args.path" };

  let existed = false;
  let previous = null;
  if (typeof args.content === "string") {
    try {
      previous = await fsImpl.readFile(filePath);
      existed = true;
    } catch {
      existed = false;
    }
    await fsImpl.mkdir(path.dirname(filePath), { recursive: true });
    const encoding = args.encoding === "base64" ? "base64" : "utf8";
    await fsImpl.writeFile(filePath, encoding === "base64" ? Buffer.from(args.content, "base64") : args.content);
  }

  const shouldOpen = verb === "import" || verb === "open-document" || (verb === "write-document" && args.open === true) || args.open === true;
  let openResult = null;
  if (shouldOpen) {
    if (platform === "darwin") {
      const app = args.app || target?.bundle || target?.name;
      const openArgs = app ? ["-a", app, filePath] : [filePath];
      openResult = await run("open", openArgs);
    } else if (platform === "win32") {
      const exe = args.app || target?.exe;
      openResult = exe ? await run(exe, [filePath]) : await run("cmd", ["/c", "start", "", filePath]);
    } else {
      const exe = args.app || target?.exe;
      openResult = exe ? await run(exe, [filePath]) : await run("xdg-open", [filePath]);
    }
  }

  const backup = typeof args.content === "string" ? { filePath, existed, previous } : null;
  return {
    ok: openResult ? openResult.ok : true,
    path: filePath,
    wrote: typeof args.content === "string",
    opened: shouldOpen,
    ...(openResult && !openResult.ok ? { error: openResult.error } : {}),
    ...(openResult?.stdout?.trim() ? { output: openResult.stdout.trim() } : {}),
    backup,
  };
}

export async function revertDocument(backup, { fsImpl = fs } = {}) {
  if (!backup?.filePath) return true;
  if (backup.existed && backup.previous != null) {
    await fsImpl.writeFile(backup.filePath, backup.previous);
  } else {
    await fsImpl.rm(backup.filePath, { force: true });
  }
  return true;
}

export default { runDocument, revertDocument };
