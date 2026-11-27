// The adapter registry: three write paths behind one interface (ARCHITECTURE.md).
//
//   web    — JS/CSS in a Chromium-family renderer; the richest surface when the
//            app has one.
//   native — Frida in the process itself; native apps, or deeper changes.
//   ui     — the accessibility tree, window capture and overlay parts; the
//            fallback when neither of the others can attach.
//
// Every adapter's probe and attach run the ownership gate in boundaries.js.
// The service picks adapters by name (adapters[name]); adaptersFor() reports
// what each one says about a target, in preference order.

import * as web from "./web/index.js";
import * as native from "./native/index.js";
import * as ui from "./ui/index.js";

export const adapters = { web, native, ui };
export const ORDER = ["web", "native", "ui"];

// [{ name, ok, reason, needsRelaunch?, relaunch? }] in preference order.
export async function adaptersFor(target, opts = {}) {
  return Promise.all(ORDER.map(async name => {
    try { return { name, ...(await adapters[name].probe(target, opts[name] || {})) }; }
    catch (e) { return { name, ok: false, reason: e.message }; }
  }));
}

export { web, native, ui };
