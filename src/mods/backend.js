// The backend-part interface.
//
// A mod's `backend` part only references a feature id — the feature itself
// (feature.json + handler) is deployed and hosted by the Morse Backend, which
// lives in another engineer's area (src/backend). Applying a backend part does
// NOT reach into a target; it asks the backend manager to make sure the feature
// is deployed and the backend is running, and yields the { url, token } the web
// adapter needs to route morse.backend() calls.
//
// This module defines the small interface the caller passes in, so src/mods has
// no hard dependency on src/backend. Any object with these methods works:
//
//   backend = {
//     ensureRunning() -> { url, token }         // start if needed; return endpoint
//     deployFeature(idOrDir) -> { id }          // hot-load a feature (idempotent)
//     status?() -> { running, url?, features? }
//   }
//
// applyBackendPart returns what the web parts of the same mod need: the endpoint
// and token to hand to the web adapter at attach time.

export function assertBackend(backend) {
  if (!backend || typeof backend !== "object") throw new Error("a backend part needs a backend manager passed to applyMod (see src/mods/backend.js)");
  for (const m of ["ensureRunning", "deployFeature"]) {
    if (typeof backend[m] !== "function") throw new Error(`backend manager is missing ${m}()`);
  }
  return backend;
}

// Apply one backend part. Returns { feature, endpoint:{url,token} }.
export async function applyBackendPart(part, backend) {
  assertBackend(backend);
  const feature = part.feature;
  if (!feature) throw new Error("backend part has no feature id");
  // Deploy the feature (idempotent) and make sure the backend is up.
  await backend.deployFeature(part.dir || feature);
  const endpoint = await backend.ensureRunning();
  if (!endpoint || !endpoint.url || !endpoint.token) throw new Error("backend.ensureRunning() must return { url, token }");
  return { feature, endpoint };
}

// A no-op/fake backend for tests and for mods with no backend parts.
export function fakeBackend({ url = "http://127.0.0.1:0", token = "test-token", onDeploy = null } = {}) {
  const deployed = new Set();
  return {
    deployed,
    async ensureRunning() { this.running = true; return { url, token }; },
    async deployFeature(id) { deployed.add(typeof id === "string" ? id : id?.id || "?"); return { id: typeof id === "string" ? id : id?.id }; },
    async status() { return { running: !!this.running, url, features: [...deployed] }; },
    async stop() { this.running = false; },
  };
}
