// What a feature's own code may reach, enforced inside its worker thread.
//
// A worker thread is a crash and memory boundary, not a security one: without
// this, a handler could `import "node:fs"` and read the server's token or
// another feature's data, `import "node:child_process"` and run programs, or
// call the global fetch and reach any host, whatever its feature.json says.
// lockDown() runs in the worker just before the handler module loads (the
// globals may already be blocked by prepareLockDown(), in a spare worker):
//
//  - Imports (ESM and require) may name only the feature's own files and the
//    pure built-in modules in ALLOWED_BUILTINS. Files, the network, processes,
//    threads, the inspector and native add-ons are refused, so a feature's
//    only way out is ctx (kv, blob, db, jobs, push, fetch to its declared hosts,
//    its declared secrets, transcribe), which the parent checks against the
//    manifest.
//  - The globals that reach the network or the OS (fetch, WebSocket,
//    process.binding, process.dlopen, process.getBuiltinModule for a refused
//    module, process.kill) throw with a message that points at ctx.
//
// This is a wall inside one Node process, so it is not as strong as the
// Docker mode's container; it closes the plain routes out. Docker remains the
// stronger wall (docs/dev/security.md).

import module from "node:module";
import path from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const ALLOWED_BUILTINS = new Set([
  "assert", "assert/strict", "buffer", "crypto", "events", "path", "path/posix", "path/win32",
  "process", "querystring", "string_decoder", "stream", "stream/promises", "stream/web",
  "timers", "timers/promises", "url", "util", "util/types", "zlib", "async_hooks",
  "diagnostics_channel", "perf_hooks", "punycode",
]);

const WAY = {
  fs: "ctx.blob, ctx.kv or ctx.db", "fs/promises": "ctx.blob, ctx.kv or ctx.db", sqlite: "ctx.db",
  http: "ctx.fetch", https: "ctx.fetch", http2: "ctx.fetch", net: "ctx.fetch", tls: "ctx.fetch", dns: "ctx.fetch", dgram: "ctx.fetch",
  child_process: "a route or a job", worker_threads: "a job",
};

export class SandboxError extends Error {}

function refuse(what, way) {
  return new SandboxError(`A Morse Backend feature can't use ${what}${way ? `; use ${way}` : ""}. Only the feature's own files and Morse's ctx are reachable.`);
}

// May code under `root` (one folder URL, or several) load this resolved URL?
export function allowedUrl(url, root) {
  const u = String(url);
  if (u.startsWith("node:")) return ALLOWED_BUILTINS.has(u.slice(5));
  if (module.isBuiltin?.(u)) return ALLOWED_BUILTINS.has(u);
  return [].concat(root).some((r) => u.startsWith(r));
}

let prepared = false;
let root = null; // the feature's folder as file URLs, once locked; until then imports are not checked

// Everything that doesn't depend on which feature runs here: the globals are
// blocked and the import hook is in place, ready for lockDown to switch on.
// A spare worker does this while it waits for a feature (defining the
// globals takes ~15 ms in a fresh thread), so a deploy doesn't wait for it.
// The worker's own code uses none of the blocked globals.
export function prepareLockDown() {
  if (prepared) return;
  prepared = true;

  module.registerHooks({
    resolve(specifier, context, next) {
      let r;
      try { r = next(specifier, context); }
      catch (e) {
        // Nothing is there (Windows has no /etc/hostname), but a path that
        // leaves the folder is refused for that, not reported as missing.
        if (root != null && context.parentURL && /^(\.{1,2}\/|\/|file:)/.test(specifier)) {
          let url = null;
          try { url = new URL(specifier, context.parentURL).href; } catch {}
          if (url && !allowedUrl(url, root)) throw refuse(`"${specifier}" (outside its folder)`);
        }
        throw e;
      }
      if (root != null && !allowedUrl(r.url, root)) {
        const name = String(r.url).replace(/^node:/, "");
        throw refuse(module.isBuiltin?.(name) ? `"node:${name}"` : `"${specifier}" (outside its folder)`, WAY[name]);
      }
      return r;
    },
  });

  const blocked = (what, way) => function blockedGlobal() { throw refuse(what, way); };
  const define = (obj, key, value) => {
    try { Object.defineProperty(obj, key, { value, writable: false, configurable: false, enumerable: false }); } catch {}
  };
  // The module loader is the wall: once the hook above is in, feature code (a
  // CommonJS file reaches it as module.constructor) can't add a hook that runs
  // before it, or swap the functions that resolve and load a module.
  define(module, "registerHooks", blocked("module.registerHooks"));
  define(module, "register", blocked("module.register"));
  for (const key of ["_load", "_resolveFilename", "_findPath", "_resolveLookupPaths", "_nodeModulePaths", "_initPaths", "runMain", "wrap", "_preloadModules", "createRequire", "syncBuiltinESMExports"]) {
    if (key in module) { const v = module[key]; define(module, key, typeof v === "function" ? v : v); }
  }
  if (module._extensions) { Object.freeze(module._extensions); define(module, "_extensions", module._extensions); }
  if (module.prototype) {
    for (const key of ["require", "_compile", "load"]) { const v = module.prototype[key]; if (typeof v === "function") define(module.prototype, key, v); }
  }
  define(globalThis, "fetch", blocked("the global fetch", "ctx.fetch (it reaches the hosts in permissions.hosts)"));
  define(globalThis, "WebSocket", blocked("WebSocket", "ctx.fetch"));
  define(globalThis, "EventSource", blocked("EventSource", "ctx.fetch"));
  define(process, "binding", blocked("process.binding"));
  define(process, "_linkedBinding", blocked("process._linkedBinding"));
  define(process, "dlopen", blocked("native add-ons"));
  define(process, "kill", blocked("process.kill"));
  // The whole process's environment (the server's token and keys) and files anywhere:
  define(process, "report", undefined);
  define(process, "loadEnvFile", blocked("process.loadEnvFile"));
  define(process, "execve", blocked("process.execve"));
  define(process, "setSourceMapsEnabled", blocked("process.setSourceMapsEnabled"));
  const getBuiltin = process.getBuiltinModule?.bind(process);
  if (getBuiltin) {
    define(process, "getBuiltinModule", (id) => {
      const name = String(id).replace(/^node:/, "");
      if (!ALLOWED_BUILTINS.has(name)) throw refuse(`"node:${name}"`, WAY[name]);
      return getBuiltin(id);
    });
  }
}

// From here on, imports may name only files under `dir` and ALLOWED_BUILTINS.
export function lockDown({ dir }) {
  prepareLockDown();
  if (root != null) return;
  // Node resolves imports through links (on macOS the temp folder /var is a
  // link to /private/var), so the folder is allowed by its real path too.
  const given = path.resolve(dir);
  let real = given;
  try { real = realpathSync(given); } catch {}
  root = [...new Set([given, real])].map((d) => pathToFileURL(d + path.sep).href);
}
