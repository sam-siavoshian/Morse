// Child process for the native code test (native-code.test.js): Frida keeps
// the event loop alive, so the cycle runs here, prints one RESULT line and
// exits. Arguments: the stripped tally binary, and the engine ("rea" | "quick").
//
// It does what the agent does, through the agent's own tool handlers: find the
// function behind the "price" command by the string it prints, read it, find
// the function it calls to compute the price, map that into the running
// process, call it, observe it, change what it returns, revert.
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";
import { openCode } from "../../../src/rea/code.js";
import { createToolHandlers } from "../../../src/agent/bridge.js";

const [exe, engine] = process.argv.slice(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = o => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };
const r = { engine };

let session, view;
try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida missing" });
  view = openCode(exe, { engine });
  const target = { id: "tally", name: "tally", pid: 1, exe, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
  try { session = await native.attach(target, { spawn: { program: exe } }); }
  catch (e) { done({ skip: "no frida session: " + e.message }); }

  const out = [];
  session.on("output", e => String(e.data).split("\n").filter(Boolean).forEach(l => out.push(l)));
  const say = async (line, expect) => {
    const n = out.length;
    await session.input(line + "\n");
    for (let i = 0; i < 100 && out.length === n; i++) await sleep(20);
    if (expect) for (let i = 0; i < 100 && !out.slice(n).some(l => expect.test(l)); i++) await sleep(20);
    return out.slice(n).join("\n");
  };
  for (let i = 0; i < 100 && !out.includes("tally ready"); i++) await sleep(20);

  const probes = [];
  const h = createToolHandlers({
    workspace: await fs.mkdtemp(path.join(os.tmpdir(), "morse-ws-")),
    target,
    code: () => view,
    sessions: { native: {
      inspect: q => session.inspect(q),
      hook: async spec => { const res = await session.apply({ kind: "native", target: spec.target, action: spec.action }); probes.push(res.handle); return res; },
    } },
  });

  // 1. The behaviour: "price 1000" prints "price: 900". Find the code that prints it.
  r.before = await say("price 1000", /^price:/);
  const found = await h.native_find_function({ string: "price: " });
  r.found = found.functions.map(f => ({ address: f.address, why: f.why }));
  const cmd = found.functions[0];
  // 2. Read it; the function it calls to compute the price is the one to work on.
  const info = await h.native_function_code({ address: cmd.address, view: "info" });
  const own = (info.callees || []).filter(c => !c.thunk && !c.external && c.address !== cmd.address);
  r.callees = info.callees;
  if (own.length !== 1) done({ ...r, error: "expected exactly one non-library callee" });
  const compute = own[0].address;
  if (engine === "rea") r.pseudocode = (await h.native_function_code({ address: compute, view: "pseudocode" })).text;
  else r.disassembly = (await h.native_function_code({ address: compute, view: "disassembly" }).catch(e => ({ text: "ERR " + e.message }))).text;

  // 3. Map it into the running process.
  const res = await h.native_resolve({ address: compute });
  r.resolved = res;
  const T = res.target;

  // 4. Call it directly: compute(1000, 25).
  const call = await h.native_call({ target: T, retType: "int", argTypes: ["int", "int"], args: [1000, 25] });
  r.called = call.result;

  // 5. Observe it while the command runs; read what it saw.
  const obs = await h.native_hook({ target: T, action: { kind: "observe", onEnter: "emit({ cents: args[0].toInt32(), percent: args[1].toInt32() })", onLeave: "emit({ ret: retval.toInt32() })" } });
  await say("price 2000", /^price:/);
  await sleep(100);
  const ev = await h.native_events({ id: obs.handle.id });
  r.observed = ev.events.map(e => e.data);
  await session.revert(obs.handle);

  // 6. A call on the thread that next runs the command's own function.
  const trig = await h.native_call({ target: T, retType: "int", argTypes: ["int", "int"], args: [500, 50], when: { target: { kind: "offset", module: res.module, offset: "0x" + (BigInt(cmd.address) - BigInt(res.imageBase)).toString(16) } } });
  r.triggerPending = !!trig.pending;
  await say("price 1", /^price:/);
  await sleep(150);
  r.triggered = (await h.native_events({ id: trig.handle.id })).events.map(e => e.data);
  await session.revert(trig.handle);

  // 7. Change the behaviour (the replace part mod_preview would apply), then revert.
  const part = await session.apply({ kind: "native", target: T, action: { kind: "replace", retType: "int", argTypes: ["int", "int"], body: "return args[0];" } });
  r.changed = await say("price 1000", /^price:/);
  await session.revert(part.handle);
  r.restored = await say("price 1000", /^price:/);
  r.words = await say("words a b c", /^words:/);

  for (const p of probes) await session.revert(p).catch(() => {});
  await session.detach();
  await view.close();
  done(r);
} catch (e) {
  try { await session?.detach(); } catch {}
  try { await view?.close(); } catch {}
  done({ ...r, error: e.stack || e.message });
}
