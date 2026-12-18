import path from "node:path";
import os from "node:os";
// Schema & validation for outside OS surface parts (`kind: "os"`).
//
//   {
//     kind: "os",
//     surface: "scripting" | "document" | "device" | "ui-action",
//     verb: string,
//     args?: object,
//     undo?: { verb: string, args?: object }
//   }

export const OS_SURFACES = Object.freeze(["scripting", "document", "device", "ui-action"]);

export function validateOsPart(part) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!part || typeof part !== "object") return { ok: false, errors: ["os part is not an object"] };
  if (part.kind !== "os") bad(`os part kind must be "os", got ${JSON.stringify(part.kind)}`);
  if (!OS_SURFACES.includes(part.surface)) bad(`os part surface must be one of ${OS_SURFACES.join(", ")}`);
  if (typeof part.verb !== "string" || !part.verb.trim()) bad("os part needs a non-empty verb");
  if (part.args != null && (typeof part.args !== "object" || Array.isArray(part.args))) bad("os part args must be an object");
  if (part.undo != null && (typeof part.undo !== "object" || typeof part.undo.verb !== "string")) bad("os part undo must be { verb, args? }");

  const a = part.args || {};
  if (part.surface === "document" && ["write", "write-document", "import", "open-document"].includes(part.verb)) {
    if (typeof a.path !== "string" || !a.path.trim()) bad("document os part needs args.path");
    if (["write", "write-document"].includes(part.verb) && typeof a.content !== "string") bad("document write needs args.content (string)");
  }
  if (part.surface === "scripting" && ["run", "send-event", "tell", "invoke-com"].includes(part.verb)) {
    if (typeof a.script !== "string" && typeof a.command !== "string") bad("scripting os part needs args.script or args.command");
  }
  // The person reads a script on a card before it runs: nothing hidden, not endless.
  for (const [k, v] of [["script", a.script], ["command", a.command], ["undo script", part.undo?.args?.script], ["undo command", part.undo?.args?.command]]) {
    if (typeof v === "string" && (v.length > MAX_SCRIPT || HIDDEN.test(v))) bad(`os ${k} must be at most ${MAX_SCRIPT} characters, with no hidden or control characters`);
  }
  if (part.surface === "ui-action" && a.position && a.position.relative === false) bad("ui-action positions are inside the app's window (relative), never anywhere on screen");
  return { ok: errors.length === 0, errors };
}

// Characters the card couldn't show: controls, zero-width and direction marks.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]/;
export const MAX_SCRIPT = 8000;

/**
 * What the person is asked before an os part (or an os_act) runs: a list of
 * cards, each { action, command?, cwd?, path? } for the overlay's host card.
 * Mirrors what scripting.js and document.js really do with the part:
 *   - scripting: any verb but reading the dictionary runs a script (AppleScript,
 *     JXA or PowerShell), shown whole;
 *   - document: content is written to args.path; open/import (or args.open)
 *     hands the file to an app, which can run it.
 * Its undo is asked about too: revert runs it.
 */
export function osAsks(part, target = null, platform = target?.platform || process.platform) {
  const asks = [];
  const one = (surface, verb, args = {}) => {
    if (surface === "scripting") {
      if (verb === "dictionary" || verb === "read-dictionary") return;
      const app = args.app || target?.name || target?.bundleId || "";
      const lang = String(args.language || "applescript").toLowerCase();
      const script = typeof args.script === "string" ? args.script : (typeof args.command === "string" ? args.command : "");
      const how = platform === "win32" ? "PowerShell" : (lang === "jxa" || lang === "javascript") ? "JavaScript for Automation" : "AppleScript";
      asks.push({ action: "run", command: script, cwd: `${how}${typeof args.script !== "string" && app ? `, inside ${app}` : ""}` });
    } else if (surface === "document") {
      const raw = String(args.path || "");
      const p = path.resolve(raw === "~" ? os.homedir() : /^~[\\/]/.test(raw) ? path.join(os.homedir(), raw.slice(2)) : raw);
      if (typeof args.content === "string") asks.push({ action: "write", path: p });
      if (verb === "import" || verb === "open-document" || args.open === true) {
        const app = args.app || target?.bundle || target?.exe || target?.name || "its usual app";
        asks.push({ action: "run", command: `open ${p}`, cwd: `with ${app}` });
      }
    }
  };
  if (!part || typeof part !== "object") return asks;
  one(part.surface, part.verb, part.args || {});
  if (part.undo && typeof part.undo === "object") one(part.surface, part.undo.verb, part.undo.args || {});
  return asks;
}

export default { OS_SURFACES, validateOsPart, osAsks };
