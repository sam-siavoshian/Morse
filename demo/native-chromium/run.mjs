// Chromium as just another binary, through Morse's general native path: no
// browser-specific code. REA finds the function behind "new tab" in the stripped
// binary, an observe hook confirms it on a real Ctrl+T, Morse calls it to open a
// tab, then a replace part makes Ctrl+T do nothing, and revert restores it.
//
// Run it (Linux, X display, xdotool, Frida; as a normal user so Chromium's sandbox
// stays on):
//   CHROME=/path/to/chrome DISPLAY=:99 node demo/native-chromium/run.mjs
// A local debugging port is used only to count tabs for the printout.
// The run recorded in the PR took about a minute on a 15 GB machine.
import { execFileSync } from "node:child_process";
import * as native from "../../src/adapters/native/index.js";
import { createToolHandlers } from "../../src/agent/bridge.js";
import { closeAllCode } from "../../src/rea/code.js";

const exe = process.env.CHROME;
if (!exe) { console.error("Set CHROME to a Chromium binary."); process.exit(2); }
const DISPLAY = process.env.DISPLAY || ":99";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1) + "s", ...a);
const pages = async () => { try { const r = await fetch("http://127.0.0.1:9333/json/list"); return (await r.json()).filter(p => p.type === "page").length; } catch (e) { return "?" + e.message; } };
const key = combo => { const w = execFileSync("xdotool", ["search", "--onlyvisible", "--class", "chrom"], { env: { ...process.env, DISPLAY } }).toString().trim().split("\n").pop(); execFileSync("xdotool", ["windowactivate", "--sync", w], { env: { ...process.env, DISPLAY } }); execFileSync("xdotool", ["key", "--window", w, "--clearmodifiers", combo], { env: { ...process.env, DISPLAY } }); };

const target = { id: "chromium", name: "Chromium", pid: 1, exe, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
const s = await native.attach(target, { spawn: { program: exe, stdio: "inherit", env: { DISPLAY, HOME: process.env.HOME || "/tmp" }, argv: [exe, "--user-data-dir=/tmp/morse-chr-prof", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=9333", "--password-store=basic", "about:blank"] } });
log("spawned pid", s.pid);
const probes = [];
const h = createToolHandlers({ workspace: "/tmp", target, sessions: { native: { inspect: q => s.inspect(q), hook: async spec => { const r = await s.apply({ kind: "native", target: spec.target, action: spec.action }); probes.push(r.handle); return r; } } } });
try {
  for (let i = 0; i < 60 && typeof (await pages()) !== "number"; i++) await sleep(500);
  await sleep(3000);
  log("pages at start", await pages());

  const found = await h.native_find_function({ string: "NewTab" });
  log("find", found.engine, found.functions.slice(0, 3).map(f => f.address + " " + f.why.string + " @" + f.why.at).join(" | "));
  const cands = found.functions.filter(f => f.why.string === "NewTab").slice(0, 3);
  const hooks = [];
  for (const f of cands) {
    const res = await h.native_resolve({ address: f.address });
    const hk = await h.native_hook({ target: res.target, action: { kind: "observe", onEnter: "emit({ a0: args[0].toString(), a1: args[1].toInt32(), tid: Process.getCurrentThreadId() })" } });
    hooks.push({ f: f.address, target: res.target, handle: hk.handle });
    log("observe", f.address, "->", res.runtime);
  }
  log("Ctrl+T");
  key("ctrl+t");
  await sleep(2500);
  const ev = await h.native_events({});
  const taps = ev.events.filter(e => e.type === "tap");
  log("events", JSON.stringify(taps.map(e => ({ id: e.id, data: e.data }))));
  log("pages after Ctrl+T", await pages());
  const fired = hooks.find(x => taps.some(e => e.id === x.handle.id));
  if (!fired) throw new Error("no candidate fired on Ctrl+T");
  const tap = taps.find(e => e.id === fired.handle.id).data;
  log("NewTab is", fired.f, "browser", tap.a0, "source", tap.a1, "on thread", tap.tid, "(pid", s.pid + ")");
  for (const x of hooks) await s.revert(x.handle);

  // Call it ourselves, on the UI thread.
  const before = await pages();
  const c = await h.native_call({ target: fired.target, retType: "void", argTypes: ["pointer", "int"], args: [tap.a0, tap.a1], thread: "main" });
  log("native_call", JSON.stringify(c));
  await sleep(2500);
  const evc = await h.native_events({ id: c.handle.id });
  log("call events", JSON.stringify(evc.events.map(e => e.data || e.message)));
  log("pages", before, "->", await pages());

  // Change what it does: Ctrl+T opens nothing while the part is applied.
  const part = await s.apply({ kind: "native", target: fired.target, action: { kind: "replace", retType: "void", argTypes: ["pointer", "int"], body: "log('new tab blocked, source ' + args[1]);" } });
  let n0 = await pages(); key("ctrl+t"); await sleep(2000);
  log("replaced: pages", n0, "->", await pages());
  await s.revert(part.handle);
  n0 = await pages(); key("ctrl+t"); await sleep(2000);
  log("reverted: pages", n0, "->", await pages());
} catch (e) { log("ERROR", e.stack || e.message); }
for (const p of probes) await s.revert(p).catch(() => {});
await s.detach();
await closeAllCode();
log("done");
process.exit(0);
