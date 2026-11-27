// The client half of Send Later: the code a mod's web part runs inside the
// chat app. It is not loaded by the Morse Backend; it ships here so the two
// halves stay together. A web part uses it like this:
//
//   <this file's source>
//   const sl = startSendLater(m.backend("send-later"), {
//     send: async (conversation, text) => { /* type into the app's composer and press send */ },
//   });
//   m.cleanup(() => sl.stop());
//   // UI: sl.queue({ conversation, text, sendAt }), sl.cancel(id), sl.list(conversation)
//
// `backend` is the adapter's backend handle (morse.backend(id)): call/get/post
// resolve { ok, status, body } and never expose the token to the page. Pushes
// arrive by long-polling the feature's event feed, which works through that
// plain request/response channel.

function startSendLater(backend, app, { pollWaitMs = 25000, retryMs = 2000 } = {}) {
  let stopped = false;
  const handled = new Set();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function deliver(msg) {
    if (!msg || handled.has(msg.id) || msg.status !== "due") return;
    handled.add(msg.id);
    try {
      await app.send(msg.conversation, msg.text, msg);
      await backend.post(`/messages/${msg.id}/sent`, {});
    } catch (e) {
      handled.delete(msg.id); // the backend pushes it again (sweep), or the next start catches up
      if (app.onError) app.onError(e, msg);
    }
  }

  async function loop() {
    // Cursor first, then catch up on anything that fell due while the app was closed.
    let since = "latest";
    for (;;) {
      if (stopped) return;
      const head = await backend.get(`/_morse/events?since=latest`);
      if (head.ok) { since = head.body.next; break; }
      await sleep(retryMs);
    }
    const missed = await backend.get("/due");
    if (missed.ok) for (const m of missed.body.messages) await deliver(m);
    while (!stopped) {
      const r = await backend.get(`/_morse/events?channel=due&since=${since}&wait=${pollWaitMs}`);
      if (!r.ok) { await sleep(retryMs); continue; }
      since = r.body.next;
      for (const ev of r.body.events) await deliver(ev.data);
    }
  }
  const running = loop();

  return {
    async queue({ conversation, text, sendAt, conversationTitle }) {
      const r = await backend.post("/messages", { conversation, text, sendAt, conversationTitle });
      if (!r.ok) throw new Error(r.body?.error || `could not schedule (${r.status})`);
      return r.body;
    },
    async cancel(id) { return (await backend.call(`/messages/${id}`, { method: "DELETE" })).body; },
    async list(conversation) { return (await backend.get(`/messages${conversation ? `?conversation=${encodeURIComponent(conversation)}` : ""}`)).body.messages; },
    stop() { stopped = true; return running; },
  };
}
