// Child process for the live native-adapter test. Frida keeps the event loop
// alive, so the live cycle runs here and exits; the parent test
// (native-live.test.js) reads the JSON line this prints. Argument: a compiled,
// stripped test binary whose compute_total(int,int) returns base*qty, printed
// every 120ms.
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";

// compute_total's bytes at -O1 on x86-64, with an IDA-style single-? wildcard
// (the adapter normalises it for Frida).
const SIG = "f3 0f 1e fa 89 7c 24 f8 89 74 24 fc 8b 44 24 f8 8b 54 24 fc 0f af c2 c3";
const exe = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = o => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };

try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida missing" });
  const target = { id: "t", name: "t", pid: 1, exe, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
  let session;
  try { session = await native.attach(target, { spawn: { program: exe } }); }
  catch (e) { done({ skip: "no frida session: " + e.message }); }
  const pid = session.pid;

  const out = [];
  session.on("output", e => String(e.data).split("\n").filter(Boolean).forEach(l => out.push(l)));
  const infos = {};
  session.on("mod", e => { if (e.level === "info") infos[e.id] = (infos[e.id] || 0) + 1; });
  let detachedEvents = 0; session.on("detached", () => { detachedEvents++; });
  const tail = () => out.slice(-8).join("\n");

  const mods = await session.inspect({ what: "modules" });
  const main = mods[0];
  const magic = (await session.inspect({ what: "read", address: main.base, length: 4 })).hex;

  // signature target (with an IDA-style "?" wildcard), observe, revert: stops firing
  const sig = SIG.split(" ").map((b, i) => (i === 5 ? "?" : b)).join(" ");
  const obs = await session.apply({ kind: "native", id: "obs", target: { kind: "signature", module: main.name, pattern: sig }, action: { kind: "observe", onEnter: "log('c')" } });
  await sleep(500);
  await session.revert(obs.handle);
  const obsAtRevert = infos.obs || 0; await sleep(400);
  const observeStopped = (infos.obs || 0) === obsAtRevert;

  // export target, by global lookup and by module
  const libc = mods.find(m => /^libc[.-]/.test(m.name));
  const ex1 = await session.apply({ kind: "native", id: "ex1", target: { kind: "export", symbol: "usleep" }, action: { kind: "observe", onEnter: "log('u')" } });
  const ex2 = libc ? await session.apply({ kind: "native", id: "ex2", target: { kind: "export", module: libc.name, symbol: "usleep" }, action: { kind: "observe", onEnter: "log('u')" } }) : null;
  await sleep(400);
  const exportFired = (infos.ex1 || 0) > 0 && (!libc || (infos.ex2 || 0) > 0);
  await session.revert(ex1.handle); if (ex2) await session.revert(ex2.handle);
  let missingExport = null;
  try { await session.apply({ kind: "native", target: { kind: "export", symbol: "no_such_symbol_xyz" }, action: { kind: "observe", onEnter: "1" } }); }
  catch (e) { missingExport = e.message; }

  // advanced: returns its own cleanup
  let taps = 0; session.on("tap", () => { taps++; });
  const adv = await session.apply({ kind: "native", action: { kind: "advanced", script: "var n=0; var iv=setInterval(function(){ emit({ tick: ++n }); }, 80); return function(){ clearInterval(iv); };" } });
  await sleep(400);
  const advFired = taps > 0;
  await session.revert(adv.handle);
  const tapsAtRevert = taps; await sleep(300);
  const advStopped = taps === tapsAtRevert;

  // replace changes behaviour; revert restores it
  const rep = await session.apply({ kind: "native", target: { kind: "signature", module: main.name, pattern: SIG }, action: { kind: "replace", retType: "int", argTypes: ["int", "int"], body: "var b=args[0],q=args[1],t=b*q;if(q>=3)t=Math.floor(t*0.8);return t;" } });
  out.length = 0; await sleep(900);
  const afterReplace = tail();
  await session.revert(rep.handle);
  out.length = 0; await sleep(900);
  const afterRevert = tail();

  // a hook left in place at detach is reverted by detach; the spawned process ends
  await session.apply({ kind: "native", target: { kind: "signature", module: main.name, pattern: SIG }, action: { kind: "replace", retType: "int", argTypes: ["int", "int"], body: "return 0;" } });
  await session.detach();
  await session.detach();
  await sleep(300);
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }

  done({
    modules: mods.length,
    magic,
    observed: infos.obs || 0,
    observeStopped,
    exportFired,
    missingExport,
    advFired,
    advStopped,
    discounted: /qty=3 total=\$45/.test(afterReplace),
    restored: /qty=3 total=\$57/.test(afterRevert) && !/qty=3 total=\$45/.test(afterRevert),
    detachedEvents,
    spawnedEnded: !alive,
  });
} catch (e) { done({ error: e.stack || e.message }); }
