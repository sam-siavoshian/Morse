// Child process for the live native-adapter test. Frida keeps the event loop
// alive (its reactor thread never lets Node exit on its own), so the live cycle
// runs here and calls process.exit — the parent test (native-live.test.js)
// spawns this, reads the JSON line it prints, and asserts. Argument: the path to
// a compiled, stripped test binary whose compute_total(int,int) returns base*qty.
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";

const SIG = "f3 0f 1e fa 89 7c 24 f8 89 74 24 fc 8b 44 24 f8 8b 54 24 fc 0f af c2 c3";
const exe = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = o => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };

try {
  if (!(await loadFrida())) done({ skip: "frida missing" });
  const target = { id: "t", name: "t", pid: 1, exe, platform: "linux", arch: "x64", format: "elf", kind: "native", owner: { uid: process.getuid?.(), isCurrentUser: true } };
  const probe = await native.probe(target);
  let session;
  try { session = await native.attach(target, { spawn: { program: exe } }); }
  catch (e) { done({ skip: "no frida session: " + e.message }); }

  const out = [];
  session.on("output", e => String(e.data).split("\n").filter(Boolean).forEach(l => out.push(l)));
  let observed = 0; session.on("mod", e => { if (e.level === "info") observed++; });
  const tail = () => out.slice(-8).join("\n");

  const mods = await session.inspect({ what: "modules" });
  const mod = mods[0].name;

  const obs = await session.apply({ kind: "native", target: { kind: "signature", module: mod, pattern: SIG }, action: { kind: "observe", onEnter: "log('c')" } });
  await sleep(500);
  await session.revert(obs.handle);

  // advanced: a caller-supplied instrumentation script that returns a cleanup.
  let taps = 0; session.on("tap", () => { taps++; });
  const adv = await session.apply({ kind: "native", target: { kind: "offset", module: mod, offset: "0x0" }, action: { kind: "advanced", script: "var n=0; var iv=setInterval(function(){ emit({ tick: ++n }); }, 80); return function(){ clearInterval(iv); };" } });
  await sleep(400);
  const advFired = taps > 0;
  await session.revert(adv.handle);
  const tapsAtRevert = taps; await sleep(300);
  const advStopped = taps === tapsAtRevert;

  const rep = await session.apply({ kind: "native", target: { kind: "signature", module: mod, pattern: SIG }, action: { kind: "replace", retType: "int", argTypes: ["int", "int"], body: "var b=args[0],q=args[1],t=b*q;if(q>=3)t=Math.floor(t*0.8);return t;" } });
  out.length = 0; await sleep(900);
  const afterReplace = tail();

  await session.revert(rep.handle);
  out.length = 0; await sleep(900);
  const afterRevert = tail();

  await session.detach();
  done({
    probeOk: probe.ok,
    modules: mods.length,
    observed,
    advFired,
    advStopped,
    discounted: /qty=3 total=\$45/.test(afterReplace),
    restored: /qty=3 total=\$57/.test(afterRevert) && !/qty=3 total=\$45/.test(afterRevert),
  });
} catch (e) { done({ error: e.message }); }
