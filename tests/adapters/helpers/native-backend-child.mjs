// Child process for the live native backend-channel test. Frida keeps the event
// loop alive, so the whole cycle runs here and exits; the parent
// (native-backend-live.test.js) reads the JSON line this prints.
//
// It proves, for real, that native-injected code can reach the Morse Backend
// through Morse:
//   1. start the real Morse Backend (process mode) in a temp MORSE_HOME,
//   2. deploy a tiny feature that stores and returns data (kv + blob),
//   3. spawn a compiled C program and attach the native adapter to it,
//   4. grant the feature to the native session (what src/mods/apply.js does),
//   5. apply a native part whose injected code POSTs then GETs data through
//      morse.backend(feature), and a binary round-trip; assert it round-tripped,
//   6. release the grant (revert) and assert the channel is gone,
//   7. detach and stop the backend; assert nothing persists.
//
// Argument: a compiled, stripped test binary that loops (so the process stays
// alive while we instrument it). MORSE_HOME is set by the parent.
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";
import * as backend from "../../../src/backend/index.js";

const exe = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = (o) => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };

const FEATURE = {
  "feature.json": JSON.stringify({
    id: "nbtest",
    title: "Native backend channel test",
    handler: "handler.js",
    routes: [
      { method: "POST", path: "/kv", handler: "write" },
      { method: "GET", path: "/kv", handler: "read" },
      { method: "POST", path: "/blob", handler: "putBlob" },
      { method: "GET", path: "/blob", handler: "getBlob" },
    ],
  }),
  "handler.js": `
    export async function write(req, res, ctx) { const b = await req.json(); await ctx.kv.set(b.key, b.value); res.json({ stored: b.key }); }
    export async function read(req, res, ctx) { const v = await ctx.kv.get(req.query.key); res.json({ key: req.query.key, value: v ?? null }); }
    export async function putBlob(req, res, ctx) { const bytes = await req.bytes(); await ctx.blob.put("b1", bytes); res.json({ bytes: bytes.length }); }
    export async function getBlob(req, res, ctx) { const buf = await ctx.blob.get("b1"); res.binary(buf || Buffer.alloc(0), "application/octet-stream"); }
  `,
};

// Wait for an emit() from the injected body that matches. Event-driven: it
// listens on the session's "tap" event (and checks taps already collected), so
// the main thread stays idle and Frida's message callbacks are delivered
// promptly — a setTimeout poll loop can starve them.
function waitTap(session, taps, pred, ms = 8000) {
  const seen = taps.find(pred);
  if (seen) return Promise.resolve(seen);
  return new Promise((resolve, reject) => {
    const off = session.on("tap", (e) => { if (e?.data && pred(e.data)) { clearTimeout(timer); off(); resolve(e.data); } });
    const timer = setTimeout(() => { off(); reject(new Error("no matching tap within " + ms + "ms; taps=" + JSON.stringify(taps))); }, ms);
  });
}

try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida missing" });

  // 1. real backend, process mode.
  let ep;
  try { ep = await backend.ensureRunning({ mode: "process" }); }
  catch (e) { done({ skip: "backend would not start: " + e.message }); }

  // 2. deploy the test feature.
  await backend.deployFeature({ files: FEATURE });

  // 3. spawn + attach.
  const target = { id: "t", name: "t", pid: 1, exe, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
  let session;
  try { session = await native.attach(target, { spawn: { program: exe } }); }
  catch (e) { await backend.stop().catch(() => {}); done({ skip: "no frida session: " + e.message }); }

  const taps = [];
  session.on("tap", (e) => { if (e?.data) taps.push(e.data); });
  const errs = [];
  session.on("mod", (e) => { if (e.level === "error") errs.push({ id: e.id, message: e.message }); });

  const out = {};
  try {
    // 4. grant the feature to the native session (what apply.js does on a mod
    //    with a backend part and a native part).
    const release = session.grantBackend("nbtest", { url: ep.url, token: ep.token });

    // 5a. an advanced part whose injected code does the backend round-trip. It
    //     runs at apply time and emits taps with what it saw. It never holds the
    //     url or token — only morse.backend("nbtest").
    const script = `
      (async function () {
        try {
          emit({ phase: "start" });
          var w = await morse.backend("nbtest").post("/kv", { key: "greeting", value: "hello-from-native" });
          emit({ phase: "wrote", ok: w.ok, status: w.status, body: w.body });
          var r = await morse.backend("nbtest").get("/kv?key=greeting");
          emit({ phase: "read", ok: r.ok, status: r.status, value: r.body && r.body.value });
          // binary round-trip
          var bytes = new Uint8Array([1, 2, 3, 250, 255, 0, 7]);
          var pb = await morse.backend("nbtest").post("/blob", bytes.buffer);
          var gb = await morse.backend("nbtest").get("/blob");
          var echoed = (gb.body instanceof Uint8Array) ? Array.prototype.slice.call(gb.body) : gb.body;
          emit({ phase: "blob", put: pb.body, got: echoed, isBytes: gb.body instanceof Uint8Array });
          // a feature this mod did not declare must be refused
          try { await morse.backend("other").get("/x"); emit({ phase: "other", refused: false }); }
          catch (e) { emit({ phase: "other", refused: true, error: String(e.message || e) }); }
        } catch (e) { emit({ phase: "error", error: String(e.message || e) }); }
      })();
      return function () {};
    `;
    const part = await session.apply({ kind: "native", id: "bk", action: { kind: "advanced", script } });

    const wrote = await waitTap(session, taps, (t) => t.phase === "wrote");
    const read = await waitTap(session, taps, (t) => t.phase === "read");
    const blob = await waitTap(session, taps, (t) => t.phase === "blob");
    const other = await waitTap(session, taps, (t) => t.phase === "other");

    out.wrote = wrote.ok === true && wrote.status === 200 && wrote.body && wrote.body.stored === "greeting";
    out.read = read.ok === true && read.value === "hello-from-native";
    out.blobRoundTrip = blob.isBytes === true && JSON.stringify(blob.got) === JSON.stringify([1, 2, 3, 250, 255, 0, 7]) && blob.put && blob.put.bytes === 7;
    out.ungrantedRefused = other.refused === true && /may not use the Morse Backend/.test(other.error || "");

    // Prove the data really reached the backend (read it back through the host
    // manager, not the injected channel).
    const back = await backend.call("nbtest", "/kv?key=greeting");
    out.storedForReal = back.ok && back.body && back.body.value === "hello-from-native";

    // 6. revert: release the grant, then apply a second part that tries to call.
    //    The channel must be gone.
    await session.revert(part.handle);
    release();
    const taps2start = taps.length;
    const part2 = await session.apply({
      kind: "native", id: "bk2",
      action: { kind: "advanced", script: `(async function(){ try { await morse.backend("nbtest").get("/kv?key=greeting"); emit({ phase:"after", reachable:true }); } catch(e){ emit({ phase:"after", reachable:false, error:String(e.message||e) }); } })(); return function(){};` },
    });
    const after = await waitTap(session, taps.slice(taps2start), (t) => t.phase === "after");
    out.channelGoneAfterRevert = after.reachable === false && /may not use the Morse Backend/.test(after.error || "");
    await session.revert(part2.handle);

    out.noInjectedErrors = errs.length === 0;
  } finally {
    await session.detach().catch(() => {});
    // 7. nothing persists: features are shared and left deployed by design, but
    //    this test's feature and backend are torn down with the temp home.
    await backend.stop().catch(() => {});
  }

  done(out);
} catch (e) {
  await backend.stop().catch(() => {});
  done({ error: e.stack || e.message });
}
