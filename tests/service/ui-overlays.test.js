import { home } from "../helpers/home.js";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createAttachments } from "../../src/service/attach.js";

void home;

// A ui adapter whose session shows overlays and runs clicks, as src/adapters/ui does.
function fakeUi() {
  const sessions = [];
  return {
    sessions,
    async probe() { return { ok: true }; },
    async attach(target) {
      const em = new EventEmitter();
      const s = {
        target, clicked: [],
        show(id) { em.emit("overlay", { id, visible: true, overlay: { elements: [] }, bounds: { x: 0, y: 0, width: 10, height: 10 }, region: { x: 1, y: 1, width: 5, height: 5 } }); },
        hide(id) { em.emit("overlay", { id, visible: false }); },
        async click(id, key) { s.clicked.push([id, key]); em.emit("click", { id, key, ok: true, ran: 1 }); return { ok: true, ran: 1 }; },
        async detach() { em.emit("detached", { reason: "requested" }); },
        on(ev, fn) { em.on(ev, fn); return () => em.off(ev, fn); },
      };
      sessions.push(s);
      return s;
    },
  };
}

test("attachments: every ui overlay reaches the shell, whoever applied it; clicks go to the session that owns it", async () => {
  const ui = fakeUi();
  const drawn = [], clicks = [];
  const pool = createAttachments({ comp: { adapters: { get: (n) => (n === "ui" ? ui : null) } }, onOverlay: (p) => drawn.push(p), onClick: (c) => clicks.push(c) });
  const chrome = { id: "chromium", pid: 7 }, calc = { id: "galculator", pid: 9 };
  const a = await pool.acquire(chrome, "ui");
  const a2 = await pool.acquire(chrome, "ui");   // the watcher, sharing it
  const b = await pool.acquire(calc, "ui");
  assert.equal(a.session, a2.session);
  a.session.show("o1");
  b.session.show("o2");
  assert.deepEqual(drawn.map((d) => [d.id, d.targetId, d.pid, d.visible]), [["o1", "chromium", 7, true], ["o2", "galculator", 9, true]]);
  assert.deepEqual(pool.overlays().map((o) => o.id).sort(), ["o1", "o2"], "what's on screen, for a shell that (re)connects");

  assert.deepEqual(await pool.click("o2", "go"), { ok: true, ran: 1 });
  assert.deepEqual(b.session.clicked, [["o2", "go"]]);
  assert.deepEqual(a.session.clicked, []);
  assert.deepEqual(clicks, [{ targetId: "galculator", id: "o2", key: "go", ok: true, ran: 1 }]);
  await assert.rejects(pool.click("nope", "go"), (e) => e.code === "gone");

  a.session.hide("o1");
  assert.deepEqual(pool.overlays().map((o) => o.id), ["o2"]);
  await b.release();   // last one out detaches: its overlays leave the screen
  assert.deepEqual(drawn.at(-1), { targetId: "galculator", pid: 9, id: "o2", visible: false });
  assert.deepEqual(pool.overlays(), []);
  await a.release(); await a2.release();
});
