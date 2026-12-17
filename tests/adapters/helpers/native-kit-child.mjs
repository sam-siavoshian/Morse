// Child process for the native kit test (native-kit.test.js): Frida keeps the
// event loop alive, so the cycle runs here, prints one RESULT line and exits.
// Argument: the evloop binary. Through the agent's own tool handlers it
// observes the exported command handler with the kit (cstr, call, str, state),
// reads hook hits and errors back, runs code on the main thread, and lets the
// app die to see the crash reported.
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";
import { createToolHandlers } from "../../../src/agent/bridge.js";

const [exe] = process.argv.slice(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = o => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };
const r = {};
const safe = async (fn) => { try { return await fn(); } catch (e) { return { error: e.message }; } };

let session;
try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida missing" });
  const target = { id: "evloop", name: "evloop", pid: 1, exe, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
  try { session = await native.attach(target, { spawn: { program: exe } }); }
  catch (e) { done({ skip: "no frida session: " + e.message }); }
  const out = [];
  const ui = [];
  session.on("ui", e => ui.push(e));
  session.on("output", e => String(e.data).split("\n").filter(Boolean).forEach(l => out.push(l)));
  for (let i = 0; i < 100 && !out.includes("evloop ready"); i++) await sleep(20);
  const say = async (line) => { const n = out.length; await session.input(line + "\n"); for (let i = 0; i < 100 && out.length === n; i++) await sleep(20); await sleep(150); return out.slice(n).join("\n"); };

  const h = createToolHandlers({
    workspace: await fs.mkdtemp(path.join(os.tmpdir(), "morse-ws-")),
    target, nativeSettleMs: 50,
    sessions: { native: { inspect: q => session.inspect(q), hook: spec => session.apply({ kind: "native", target: spec.target, action: spec.action }) } },
  });
  const handler = { kind: "export", symbol: "on_command" };

  // The kit inside an observe hook: read the argument, call a library function
  // by export name, keep state across calls, share `this` between enter and leave.
  const hook = await h.native_hook({ target: handler, action: { kind: "observe",
    onEnter: "this.s = morse.cstr(args[0]); morse.state.n = (morse.state.n || 0) + 1;",
    onLeave: "emit({ s: this.s, ret: retval.toInt32(), n: morse.state.n, len: Number(morse.call('strlen', 'size_t', ['pointer'], morse.str(this.s + '!'))), nul: morse.cstr(ptr(0)) }); morse.overlay.set('count', 'commands: ' + morse.state.n);" } });
  r.hookId = hook.handle.id;
  r.before = await h.native_events({ id: hook.handle.id });
  r.said = [await say("hello"), await say("hi")];
  r.after = await h.native_events({ id: hook.handle.id });
  r.ui = ui.slice();

  // A body that throws is counted and shown, and the app keeps running.
  const bad = await h.native_hook({ target: handler, action: { kind: "observe", onEnter: "throw new Error('boom ' + morse.cstr(args[0]))" } });
  r.badSaid = await say("abc");
  r.bad = (await h.native_inspect({ what: "hooks" })).hooks.find(x => x.id === bad.handle.id);

  // A body that doesn't compile is refused with which body and why.
  r.syntax = await safe(() => h.native_hook({ target: handler, action: { kind: "observe", onEnter: "emit({" } }));

  // An advanced script that forgets its cleanup says how to end it.
  r.noCleanup = await safe(() => session.apply({ kind: "native", action: { kind: "advanced", script: "emit({ x: 1 });" } }));

  // morse.main runs on the app's main thread (its pid on Linux), from an advanced script on Morse's thread.
  await session.apply({ kind: "native", action: { kind: "advanced", script: "const here = Process.getCurrentThreadId(); morse.main(() => Process.getCurrentThreadId()).then(t => emit({ main: t, pid: Process.id, here }), e => emit({ error: e.message })); return () => {};" } });
  await sleep(800);
  r.main = (await h.native_events({})).events.filter(e => e.type === "tap" && e.data && "main" in e.data).map(e => e.data);

  // The app dies (its handler's first bytes become an invalid instruction, as a
  // bad patch would leave them), and the next native step says the app stopped
  // and why, instead of Frida's bare "script is destroyed".
  await session.apply({ kind: "native", target: handler, action: { kind: "advanced", script: "Memory.patchCode(address, 2, c => { c.writeU8(0x0f); c.add(1).writeU8(0x0b); }); return () => {};" } });
  await session.input("boom\n").catch(() => {});
  await sleep(1500);
  r.afterCrash = await safe(() => h.native_events({}));
  r.crash = await safe(() => h.native_hook({ target: handler, action: { kind: "observe", onEnter: "emit({})" } }));
  done(r);
} catch (e) {
  done({ ...r, error: e.stack || e.message });
} finally {
  try { await session?.detach(); } catch {}
}
