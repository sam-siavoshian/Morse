// A stand-in for window.morse (app/preload.cjs in Electron, app/host/inject.js
// in the native host) for rendering the built pages in a plain browser. Same
// API: platform, on, send, invoke. It records what the page sends and answers
// invokes from `answers`, a map the driver passes in (channel -> value). The
// driver plays the shell with window.__morse.emit(channel, payload).
//
// Loaded with Playwright's page.addInitScript(stub, answers): it must stay one
// self-contained function (no imports, no outer names).

export function stub(answers) {
  const listeners = {};
  const sent = [];
  const state = { answers: answers || {}, account: null };
  const emit = (channel, payload) => (listeners[channel] || []).slice().forEach((fn) => fn(payload));
  window.__morse = {
    sent,
    emit,
    /** Change what an invoke on `channel` answers. */
    answer: (channel, value) => { state.answers[channel] = value; },
    /** The Account page's view, sent back on account:state after each action (as main.js does). */
    account: (view) => { state.account = view; },
  };
  window.morse = {
    platform: "darwin",
    on(channel, fn) {
      (listeners[channel] ||= []).push(fn);
      return () => { listeners[channel] = (listeners[channel] || []).filter((f) => f !== fn); };
    },
    send(channel, payload) { sent.push([channel, payload ?? null]); },
    invoke(channel, payload) {
      sent.push([channel, payload ?? null]);
      if (channel === "account:action") {
        setTimeout(() => state.account && emit("account:state", state.account), 50);
        return Promise.resolve(payload?.action === "sendCode" ? { ok: true, email: payload.email } : { ok: true });
      }
      if (channel === "settings:set") return Promise.resolve({ ...(state.answers["settings:set"] || {}), ...payload });
      if (channel in state.answers) return Promise.resolve(state.answers[channel]);
      return Promise.resolve({ ok: true });
    },
  };
}
