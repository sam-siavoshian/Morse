// Outside OS adapter: writes without entering the target process when macOS's
// hardened runtime or another OS lock holds.
//
// Surfaces:
//   - scripting:  Apple Events (osascript AppleScript/JXA + sdef) or Windows COM
//   - document:   write/patch & open/import a file the app accepts (FCPXML, MIDI…)
//   - device:     virtual MIDI source (CoreMIDI/ALSA/WinMM) & virtual mic
//   - ui-action:  unnamed controls by identifier or window-relative position

import { EventEmitter } from "node:events";
import { validateOsPart } from "./schema.js";
import { runScripting } from "./scripting.js";
import { runDocument, revertDocument } from "./document.js";
import { runDevice } from "./device.js";
import { readTree, findByIdentifier, nodeAtPosition, performAction, clickAtPosition, windowBounds } from "../ui/ax.js";

export const name = "os";

export async function probe(target) {
  if (!target || typeof target !== "object") return { ok: false, reason: "no target" };
  return { ok: true, reason: "outside OS surfaces (scripting, document import, virtual MIDI/mic, unnamed controls) are available" };
}

export async function attach(target, opts = {}) {
  const platform = opts.platform || target?.platform || process.platform;
  const run = opts.run;
  const fsImpl = opts.fsImpl;
  const emitter = new EventEmitter();
  const applied = new Map();
  let seq = 0;

  async function runUiAction(spec) {
    const a = spec.args || {};
    const kind = a.kind || spec.verb || "press";
    const env = { platform, ...(opts.axRun ? { run: opts.axRun } : {}), ...(opts.helper ? { helper: opts.helper } : {}), ...(opts.aside ? { aside: opts.aside } : {}) };

    if (a.identifier) {
      const t = await readTree(target, env);
      if (!t.ok) return { ok: false, error: t.reason };
      const node = findByIdentifier(t.tree, a.identifier);
      if (!node) return { ok: false, error: `no control with identifier ${JSON.stringify(a.identifier)}` };
      const r = await performAction(target, { kind, path: node.path, value: a.value, axAction: a.axAction, expect: { role: node.role, name: node.name } }, env);
      return r.ok ? { ok: true, path: node.path, identifier: a.identifier } : { ok: false, error: r.reason };
    }

    if (a.position && typeof a.position.x === "number" && typeof a.position.y === "number") {
      // Try AX node at that position first; if unnamed/canvas, click directly at coordinates.
      const b = await windowBounds(target, env);
      const screenPos = b.ok && a.position.relative !== false
        ? { x: b.bounds.x + a.position.x, y: b.bounds.y + a.position.y }
        : { x: a.position.x, y: a.position.y };
      const t = await readTree(target, env);
      if (t.ok) {
        const hit = nodeAtPosition(t.tree, screenPos);
        if (hit && kind !== "click-position") {
          const r = await performAction(target, { kind: kind === "click" ? "press" : kind, path: hit.path, value: a.value, axAction: a.axAction }, env);
          if (r.ok) return { ok: true, path: hit.path, position: screenPos };
        }
      }
      const c = await clickAtPosition(target, a.position, env);
      return c.ok ? { ok: true, position: c.position } : { ok: false, error: c.reason };
    }

    return { ok: false, error: "ui-action needs args.identifier or args.position { x, y }" };
  }

  async function execute(part) {
    const { surface, verb, args = {} } = part;
    const env = { platform, ...(run ? { run } : {}), ...(fsImpl ? { fsImpl } : {}) };
    if (surface === "scripting") return runScripting(target, { verb, args }, env);
    if (surface === "document") return runDocument(target, { verb, args }, env);
    if (surface === "device") return runDevice(target, { verb, args }, env);
    if (surface === "ui-action") return runUiAction({ verb, args });
    return { ok: false, error: `unknown os surface: ${surface}` };
  }

  return {
    name,
    target,

    async inspect() {
      return { platform, applied: [...applied.keys()] };
    },

    async act(spec) {
      return this.apply({ kind: "os", ...spec });
    },

    async apply(part) {
      const v = validateOsPart(part);
      if (!v.ok) throw new Error(`invalid os part: ${v.errors.join("; ")}`);
      const id = typeof part.id === "string" && part.id ? part.id : `os-${++seq}-${Date.now().toString(36)}`;
      const res = await execute(part);
      if (!res.ok) throw new Error(res.error || `os ${part.surface}/${part.verb} failed`);
      applied.set(id, { part, res });
      const { backup, revert, ...publicRes } = res;
      return { handle: { adapter: name, id }, ...publicRes };
    },

    async revert(handle) {
      const id = handle?.id;
      const entry = id ? applied.get(id) : null;
      if (!entry) return false;
      applied.delete(id);
      if (entry.res?.backup) await revertDocument(entry.res.backup, { ...(fsImpl ? { fsImpl } : {}) });
      if (typeof entry.res?.revert === "function") await entry.res.revert();
      if (entry.part?.undo) {
        await execute({ surface: entry.part.surface, verb: entry.part.undo.verb, args: entry.part.undo.args || {} }).catch(() => {});
      }
      return true;
    },

    async detach() {
      for (const id of [...applied.keys()].reverse()) {
        await this.revert({ id }).catch(() => {});
      }
      emitter.emit("detached", { reason: "detached" });
      emitter.removeAllListeners();
    },

    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn); },
  };
}

export default { name, probe, attach };
