// The adapter registry: three write paths behind one interface (ARCHITECTURE.md).
//
//   web    — JS/CSS in a Chromium-family renderer; the richest surface when the
//            app has one.
//   native — Frida in the process itself; native apps, or deeper changes.
//   ui     — the accessibility tree, window capture and overlay parts; the
//            fallback when neither of the others can attach.
//   self   — Morse itself: its pages' look, its bar, its menu, pages of its own.
//
// The service picks adapters by name (adapters[name]); adaptersFor() reports
// what each one says about a target, in preference order.

import * as web from "./web/index.js";
import * as native from "./native/index.js";
import * as ui from "./ui/index.js";
import * as os from "./os/index.js";
import * as audio from "./audio/index.js";
import * as system from "./system/index.js";
import * as pty from "./pty/index.js";
import * as network from "./network/index.js";
import * as video from "./video/index.js";
import * as gpu from "./gpu/index.js";
import * as self from "./self/index.js";

export const adapters = { web, native, ui, os, audio, system, pty, network, video, gpu, self };
export const ORDER = ["web", "native", "ui"];

// [{ name, ok, reason, needsRelaunch?, relaunch? }] in preference order.
export async function adaptersFor(target, opts = {}) {
  return Promise.all(ORDER.map(async name => {
    try { return { name, ...(await adapters[name].probe(target, opts[name] || {})) }; }
    catch (e) { return { name, ok: false, reason: e.message }; }
  }));
}

export { web, native, ui, os, audio, system, pty, network, video, gpu, self };
