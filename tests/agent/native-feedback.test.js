// What the agent is told after it puts native code into an app: whether each
// hook ran (hits, errors), and — plainly — when the app died. Real native runs
// (demo/e2e-native) failed because agents never saw whether their hook ran,
// and because an app their code had crashed only produced "script is
// destroyed" or "process N is not running".
import { tempDir } from "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolHandlers, nativeCheck, appLibraries } from "../../src/agent/bridge.js";

const workspace = tempDir("morse-ws-");
const T = { kind: "export", symbol: "on_save" };

function app({ hooks = [], dead = () => false, modules = [] } = {}) {
  const calls = [];
  const native = {
    inspect: async (q) => {
      calls.push(q.what);
      if (dead()) throw new Error("the native adapter is detached");
      if (q.what === "hooks") return { hooks };
      if (q.what === "events") return { events: [{ seq: 1, type: "tap", id: "n1", data: { hit: 1 } }], next: 1 };
      if (q.what === "modules") return modules;
      return {};
    },
    hook: async () => { if (dead()) throw new Error("Script is destroyed"); return { handle: { id: "n1" } }; },
  };
  return { native, calls };
}

test("mod_preview with a native part reports each hook's hits, or the hooks that threw", async () => {
  const { native } = app({ hooks: [{ id: "n1", kind: "observe", hits: 0, errors: 0, lastError: null }] });
  const mods = { preview: async (parts) => ({ handle: "p1", applied: true, parts: parts.length }) };
  const h = createToolHandlers({ workspace, sessions: { native }, mods, nativeSettleMs: 0 });
  const r = await h.mod_preview({ parts: [{ kind: "native", target: T, action: { kind: "observe", onEnter: "emit({hit:1})" } }] });
  assert.equal(r.handle, "p1");
  assert.deepEqual(r.native.hooks.map((x) => [x.id, x.hits]), [["n1", 0]]);
  assert.match(r.native.note, /make the app do the thing \(ui_act[\s\S]*hits still 0 means the hook is on a function that path doesn't call/);

  const broken = app({ hooks: [{ id: "n1", kind: "observe", hits: 3, errors: 3, lastError: "onLeave: x is not defined" }] });
  const r2 = await createToolHandlers({ workspace, sessions: { native: broken.native }, mods, nativeSettleMs: 0 })
    .mod_preview({ parts: [{ kind: "native", target: T, action: { kind: "observe", onLeave: "x" } }] });
  assert.match(r2.native.note, /1 hook\(s\) threw: n1: onLeave: x is not defined/);

  // No native part: no check, the preview's own answer.
  const web = await createToolHandlers({ workspace, sessions: { native }, mods, nativeSettleMs: 0 }).mod_preview({ parts: [{ kind: "web", css: "a{}" }] });
  assert.deepEqual(web, { handle: "p1", applied: true, parts: 1 });
});

test("an app that dies after a native change is reported as a crash, with what to do next", async () => {
  let dead = false;
  const { native } = app({ dead: () => dead });
  const mods = { preview: async () => { dead = true; return { handle: "p1", applied: true }; } };
  const h = createToolHandlers({ workspace, sessions: { native }, mods, nativeSettleMs: 0 });
  const r = await h.mod_preview({ parts: [{ kind: "native", target: T, action: { kind: "advanced", script: "return () => {}" } }] });
  assert.equal(r.native.crashed, true);
  assert.match(r.native.warning, /The app stopped right after this change \(the native adapter is detached\)/);
  assert.match(r.native.warning, /calling UI functions off the app's main thread[\s\S]*morse\.main\(fn\)[\s\S]*Ask the person to reopen the app \(ask_user\); Morse follows the new process/);

  // A step that fails because the app is gone says so instead of "Script is destroyed".
  await assert.rejects(h.native_hook({ target: T, action: { kind: "observe", onEnter: "emit({})" } }), /Script is destroyed\. The app stopped right after this change/);
  await assert.rejects(h.native_call({ target: T }), /The app stopped right after this change/);

  // native_events keeps the last events and says the app is gone.
  const ev = await createToolHandlers({ workspace, sessions: { native: { inspect: async (q) => { if (q.what === "events") return { events: [{ seq: 9 }], next: 9 }; throw new Error("process 42 is not running"); } } } }).native_events({});
  assert.equal(ev.crashed, true);
  assert.deepEqual(ev.events, [{ seq: 9 }]);
  assert.match(ev.warning, /no longer running \(process 42 is not running\)/);
});

test("native_events carries each hook's hits; a filter by id filters them too", async () => {
  const { native } = app({ hooks: [{ id: "n1", hits: 2, errors: 0 }, { id: "n2", hits: 0, errors: 0 }] });
  const h = createToolHandlers({ workspace, sessions: { native } });
  assert.deepEqual((await h.native_events({})).hooks.map((x) => x.id), ["n1", "n2"]);
  assert.deepEqual((await h.native_events({ id: "n2" })).hooks, [{ id: "n2", hits: 0, errors: 0 }]);
});

test("nativeCheck: nothing to say without a native session or when it errs for another reason", async () => {
  assert.equal(await nativeCheck({}, { waitMs: 0 }), null);
  assert.equal(await nativeCheck({ sessions: { native: { inspect: async () => { throw new Error("bad query"); } } } }, { waitMs: 0 }), null);
});

test("native_find_function that finds nothing in a launcher points at the app's own libraries", async () => {
  const modules = [
    { name: "mousepad", path: "/usr/bin/mousepad" },
    { name: "libmousepad.so.0", path: "/usr/lib/x86_64-linux-gnu/libmousepad.so.0" },
    { name: "libgtk-3.so.0", path: "/usr/lib/x86_64-linux-gnu/libgtk-3.so.0" },
  ];
  const { native } = app({ modules });
  const view = { find: async () => ({ engine: "rea", functions: [] }) };
  const h = createToolHandlers({ workspace, target: { name: "mousepad", exe: "/usr/bin/mousepad" }, code: () => view, sessions: { native } });
  const r = await h.native_find_function({ name: "save" });
  assert.match(r.hint, /This app's own code may be in libmousepad\.so\.0: search again with module/);
  assert.deepEqual(await appLibraries({ target: { exe: "/usr/bin/mousepad" } }, () => native), [{ name: "libmousepad.so.0", path: "/usr/lib/x86_64-linux-gnu/libmousepad.so.0" }]);
  // Found something: no hint.
  const h2 = createToolHandlers({ workspace, target: { exe: "/usr/bin/mousepad" }, code: () => ({ find: async () => ({ functions: [{ address: "0x1" }] }) }), sessions: { native } });
  assert.equal((await h2.native_find_function({ name: "save" })).hint, undefined);
});

test("the dossier tool sees a pass that finished after the run started", async () => {
  let d = null;
  const h = createToolHandlers({ workspace, dossier: null, currentDossier: () => d });
  assert.match((await h.dossier({})).note, /may still be building one\)\. Don't wait for it/);
  d = { summary: "galculator — native", native: { candidates: [] } };
  assert.deepEqual(await h.dossier({}), { summary: "galculator — native" });
});

// After native code goes in, Morse waited a fixed 1.5 s before looking at the
// hooks, on every native preview. It now looks every 100 ms and is done once a
// hook has thrown, or every hook has run and the app is still up 250 ms later.
test("nativeCheck: done early once the hooks have run, or one threw; waits the full time when none has run", async () => {
  const deps = (hooks) => ({ sessions: { native: { inspect: async () => ({ hooks: hooks() }) } } });
  // The four checks share nothing: they run at the same time, each timed from its own start.
  const timed = async (check) => { const t = Date.now(); const out = await check(); return [out, Date.now() - t]; };
  let alive = true;
  const [[ran, ranMs], [threw, threwMs], [idle, idleMs], crashed] = await Promise.all([
    timed(() => nativeCheck(deps(() => [{ id: "a", hits: 2, errors: 0 }]), { waitMs: 1500 })),
    timed(() => nativeCheck(deps(() => [{ id: "a", hits: 1, errors: 1, lastError: "boom" }]), { waitMs: 1500 })),
    timed(() => nativeCheck(deps(() => [{ id: "a", hits: 0, errors: 0 }]), { waitMs: 600 })),
    (() => {
      setTimeout(() => { alive = false; }, 200);
      return nativeCheck({ sessions: { native: { inspect: async () => { if (!alive) throw new Error("process has terminated"); return { hooks: [{ id: "a", hits: 0, errors: 0 }] }; } } } }, { waitMs: 1500 });
    })(),
  ]);
  assert.equal(ran.hooks[0].hits, 2);
  assert.ok(ranMs < 900, `hooks that ran: done in ${ranMs} ms, not 1500`);

  assert.match(threw.note, /a: boom/);
  assert.ok(threwMs < 500, "a hook that threw is reported at once");

  assert.ok(idleMs >= 550, "a hook that hasn't run yet: the whole wait, so a late crash is still seen");
  assert.match(idle.note, /Installed/);

  assert.equal(crashed.crashed, true, "a crash during the wait is still caught");
});
