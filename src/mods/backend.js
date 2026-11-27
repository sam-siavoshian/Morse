// The backend-part interface.
//
// A mod's `backend` part names a feature the Morse Backend hosts (src/backend).
// Applying it doesn't touch the target: it asks the backend manager to make
// sure the feature is deployed and the backend is running, and yields the
// { url, token } the web adapter needs to route that feature's calls.
//
// The manager is passed in, so src/mods has no hard dependency on src/backend:
//
//   backend = {
//     ensureRunning() -> { url, token }
//     deployFeature(idOrDir) -> { id, ok? }   // a folder deploys; an id must already be deployed
//   }

export function assertBackend(backend) {
  if (!backend || typeof backend !== "object") throw new Error("a backend part needs the Morse Backend, and none was given");
  for (const m of ["ensureRunning", "deployFeature"]) {
    if (typeof backend[m] !== "function") throw new Error(`the backend manager is missing ${m}()`);
  }
  return backend;
}

// { feature, endpoint:{ url, token } }, or throws with the reason.
export async function applyBackendPart(part, backend) {
  assertBackend(backend);
  const feature = part.feature;
  const endpoint = await backend.ensureRunning();
  if (!endpoint?.url || !endpoint?.token) throw new Error("the Morse Backend didn't report its address and token");
  // `dir` is where the feature was built (a session's workspace); once that is
  // gone, the feature is still deployed under its id.
  let r;
  try { r = await backend.deployFeature(part.dir || feature); }
  catch (e) { if (!part.dir) throw e; r = await backend.deployFeature(feature); }
  if (r && r.ok === false) throw new Error(`feature "${feature}" isn't available: ${(r.errors || ["not deployed"]).join("; ")}`);
  return { feature, endpoint };
}

// A stand-in backend for tests: knows the features it was told about.
export function fakeBackend({ url = "http://127.0.0.1:0", token = "test-token", features = null } = {}) {
  const deployed = new Set();
  return {
    deployed,
    running: false,
    async ensureRunning() { this.running = true; return { url, token }; },
    async deployFeature(id) {
      if (features && !features.includes(id)) return { ok: false, id, errors: [`no feature "${id}"`] };
      deployed.add(id);
      return { ok: true, id };
    },
  };
}
