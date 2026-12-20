// Child process for the in-window view test (native-view-live.test.js): Frida
// keeps the event loop alive, so the cycle runs here and prints one RESULT
// line. Arguments: the pid of the running GTK test app (fixtures/gtk-notes.c),
// and a file to write a screenshot cue to (the parent takes the picture).
import * as native from "../../../src/adapters/native/index.js";
import { loadFrida } from "../../../src/adapters/native/session.js";
import { promises as fs } from "node:fs";

const [pid, cue] = [Number(process.argv[2]), process.argv[3]];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const done = (o) => { process.stdout.write("RESULT " + JSON.stringify(o) + "\n"); process.exit(0); };
const names = (t, out = []) => { if (t?.name) out.push(t.name); for (const c of t?.children || []) names(c, out); return out; };
const find = (t, name) => { if (t?.name === name) return t; for (const c of t?.children || []) { const h = find(c, name); if (h) return h; } return null; };
// The parent takes a screenshot when cued, and says when it has.
async function shot(name) { await fs.writeFile(cue, name); for (let i = 0; i < 100; i++) { await sleep(50); if ((await fs.readFile(cue, "utf8")) === "done") return; } }

try {
  if (!(await loadFrida({ install: false }))) done({ skip: "frida missing" });
  const target = { id: "gtk-notes", name: "Notes", pid, platform: "linux", kind: "native", owner: { isCurrentUser: true } };
  let session;
  try { session = await native.attach(target, {}); }
  catch (e) { done({ skip: "no frida session: " + e.message }); }
  const r = {};
  const taps = [];
  session.on("tap", (e) => taps.push(e));
  session.on("mod", (e) => { if (e.level === "error") (r.errors ||= []).push(e.message || e.text || JSON.stringify(e)); });

  // 1. The app's own widget tree, to pick a spot.
  const before = await session.inspect({ what: "widgets" });
  r.toolkit = before.toolkit;
  r.title = before.window?.title;
  r.toolbar = find(before.window?.tree, "toolbar");
  await shot("before");

  // 2. A view in the toolbar, after the app's own "Archive" button: a field,
  // a button that calls the app's own function and writes back to a label.
  const part = {
    kind: "native", id: "quick",
    action: {
      kind: "view",
      anchor: { type: "GtkButton", label: "Archive" }, place: "after",
      elements: [
        { type: "entry", id: "count", placeholder: "How many", text: "3" },
        { type: "button", id: "save", label: "Archive all", onClick: "return view.get('count').then(function (v) { var total = morse.call('app_archive', 'int', ['int'], parseInt(v, 10)); return view.set('status', 'Archived ' + v + ' (' + total + ' so far)'); });" },
        { type: "label", id: "status", text: "Nothing archived yet" },
      ],
      js: "view.set('save', 'Archive all');",
    },
  };
  const applied = await session.apply(part);
  r.applied = applied.result;
  await sleep(200);
  const during = await session.inspect({ what: "widgets" });
  r.toolbarDuring = find(during.window?.tree, "toolbar");
  await shot("during");

  // 3. A click, as GTK would deliver it.
  process.kill(pid, "SIGUSR1");
  await sleep(600);
  const after = await session.inspect({ what: "widgets" });
  r.statusAfter = find(after.window?.tree, "morse-quick-status")?.label;
  r.taps = taps.map((t) => t.data);
  r.errorsBeforeBad = r.errors || [];
  await shot("after");

  // 4. Revert: gone from the app.
  await session.revert(applied.handle);
  const reverted = await session.inspect({ what: "widgets" });
  r.namesAfterRevert = names(reverted.window?.tree).filter((n) => n.startsWith("morse-"));

  // 5. Bad anchors fail with the reason, and leave nothing.
  try { await session.apply({ kind: "native", id: "bad", action: { kind: "view", anchor: { label: "Nope" }, elements: [{ type: "label", text: "x" }] } }); r.badApplied = true; }
  catch (e) { r.badError = e.message; }
  r.namesAfterBad = names((await session.inspect({ what: "widgets" })).window?.tree).filter((n) => n.startsWith("morse-"));

  // 6. Detach with a view in place takes it out first.
  await session.apply({ ...part, id: "again" });
  await session.detach();
  done(r);
} catch (e) { done({ error: e.stack || e.message }); }
