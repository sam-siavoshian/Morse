// morse.program routing, Node side — the runtime, mediated "program" capability
// a SAVED feature's own code may use, through Morse, at runtime.
//
// While the agent builds a feature it can list and open the program's tabs
// (web_pages / web_open / web_program). The feature it leaves behind had no
// equivalent, so a "save my tabs and reopen them later" feature could save tabs
// but not reopen them. This bridge gives a mod's installed web-part code a
// small, allowlisted set of program actions — never a function arbitrary page
// scripts can call.
//
// It is the exact shape of backend-bridge.js, with one extra guarantee. The
// backend bridge gates on "a mod declared this feature" + "a part is on this
// page": any script on such a page can reach a granted feature. That is too
// loose here — a third-party script on a page where a tab feature is installed
// would be able to list the person's other tabs (spy on them). So the program
// capability is tied to a secret CAPABILITY TOKEN that Morse mints in Node and
// injects only into THAT mod's kit code (kit.js hands it to the part body as
// `morse.program`, a closure variable, never a page global). The binding call
// carries the token; the Node side checks it against the grants Morse holds.
//
//   page:  morse.program.tabs.list()   (mod code only — holds the token)
//          -> __morseProgramCall(token, "tabs.list", args)
//          -> __morseProgramBinding(JSON.stringify({ rid, token, action, args }))
//   node:  Runtime.bindingCalled -> check token + action, run through the web
//          adapter's existing program actions (program.js) -> resolve in the
//          SAME execution context the call came from.
//
// A plain website that did not come from this mod has no token, so even though
// __morseProgramCall is a (useless) global, the binding answers it with nothing.
// The capability is read-only about tabs (id/title/url/windowId — never page
// content, cookies, passwords or other sites' data), opens/closes/focuses only,
// and a feature may close only the tabs it opened (tracked per grant).

import { anyDocument } from "./documents.js";

const BINDING = "__morseProgramBinding";

// The allowlist of actions a feature may be granted. Kept here (not in
// program.js) so the capability's surface is one short, auditable list.
export const PROGRAM_ACTIONS = new Set(["tabs.list", "tabs.open", "tabs.close", "tabs.focus"]);

// A single grant never holds more than this many open tabs at once (open forgets
// a tab once it is closed or gone), so a runaway feature can't flood the browser.
const MAX_OPEN = 50;

// The page side: turns a call into a binding call and awaits the answer. Holds
// no token of its own and no privilege — the token is supplied by the caller
// (the mod's kit code), and without a valid one the Node side refuses.
export const PROGRAM_SHIM = `(() => {
  if (globalThis.top !== globalThis || typeof globalThis.__morseProgramCall === "function") return;
  const pending = new Map(); let seq = 0;
  const bind = globalThis.${BINDING};
  Object.defineProperty(globalThis, "__morseProgramCall", { configurable: true, enumerable: false, value: (token, action, args) => {
    return new Promise((resolve, reject) => {
      const rid = ++seq;
      pending.set(rid, { resolve, reject });
      try { bind(JSON.stringify({ rid, token: String(token == null ? "" : token), action: String(action || ""), args: args || {} })); }
      catch (e) { pending.delete(rid); reject(e); }
    });
  } });
  Object.defineProperty(globalThis, "__morseProgramResolve", { configurable: true, enumerable: false, value: (rid, result) => {
    const p = pending.get(rid); if (!p) return; pending.delete(rid);
    if (result && result.error) return p.reject(new Error(result.error));
    p.resolve(result);
  } });
})();`;

// Wire the bridge onto one CDP target session.
//   grants:  token -> { actions:Set, opened:Set<tabId> }, shared across the
//            program's pages (one program, one set of grants; index.js owns it)
//   program: the createProgram(ctx) instance; its `feature` methods run the
//            actual tab operations, reusing program.js's own open/close/list
//   documents: the page's documents (documents.js): which one a call came from,
//            asked once, as the call arrives
//   allow(token, caller): null when the part with that token is on that document,
//            else the reason it may not call. The token is the gate; this keeps
//            one that got out of its page from working in another
// Returns { install, dispose }.
export function createProgramBridge(session, { grants = new Map(), program, documents = anyDocument, allow = () => null } = {}) {
  let disposed = false, offBinding = null, scriptId = null;

  async function run(grant, action, args) {
    switch (action) {
      case "tabs.list":
        return { tabs: await program.feature.listTabs() };
      case "tabs.open": {
        if (grant.opened.size >= MAX_OPEN) return { error: `this feature already has ${MAX_OPEN} tabs open; close some before opening more` };
        // Morse opens through the program's debugging channel, not the page's
        // window.open, so the browser's per-gesture popup limit does not apply:
        // a feature can reopen several saved tabs from one click. If the program
        // itself refuses, the error is passed back to the feature.
        let tab;
        try { tab = await program.feature.openTab(args.url); }
        catch (e) { return { error: e.message || "the program wouldn't open that page" }; }
        grant.opened.add(tab.id);
        return { tab };
      }
      case "tabs.close": {
        const id = String(args.id || "");
        if (!grant.opened.has(id)) return { error: "a feature may close only a tab it opened" };
        const ok = await program.feature.closeTab(id).catch(() => false);
        if (ok) grant.opened.delete(id);
        return { closed: !!ok, id };
      }
      case "tabs.focus": {
        const id = String(args.id || "");
        // Focus is low-risk: a feature may bring forward any tab it can see
        // (every id it has came from tabs.list or tabs.open). It changes nothing.
        const ok = await program.feature.focusTab(id).catch(() => false);
        if (!ok) return { error: "no such tab to focus" };
        return { focused: true, id };
      }
      default:
        return { error: `unknown program action: ${action}` };
    }
  }

  async function answer(req, who) {
    const { token, action, args = {} } = req;
    const grant = token && grants.get(String(token));
    if (!grant) return { error: "This page has no program capability. A mod grants it by declaring `program` on its web part." };
    const refused = allow(token, who);
    if (refused) return { error: refused };
    if (!grant.actions.has(action)) return { error: `This feature wasn't granted the program action "${action}".` };
    if (!PROGRAM_ACTIONS.has(action)) return { error: `unknown program action: ${action}` };
    try { return await run(grant, action, args || {}); }
    catch (e) { return { error: `program action failed: ${e.message}` }; }
  }

  async function onCall({ name, payload, executionContextId }) {
    if (name !== BINDING || disposed) return;
    let req;
    try { req = JSON.parse(payload); } catch { return; }
    if (!req || !Number.isInteger(req.rid)) return;
    const who = await documents.caller(executionContextId);
    if (!who) return; // that document is gone, or it's a frame's: nobody to answer
    const result = await answer(req, who), to = disposed ? null : who.to();
    if (to) await session.send("Runtime.evaluate", {
      expression: `globalThis.__morseProgramResolve && globalThis.__morseProgramResolve(${JSON.stringify(req.rid)}, ${JSON.stringify(result)})`,
      ...to,
      returnByValue: true,
    }).catch(() => {}); // that document is gone; nothing to answer
  }

  return {
    async install() {
      await session.send("Runtime.addBinding", { name: BINDING });
      offBinding = session.on("Runtime.bindingCalled", p => { onCall(p).catch(() => {}); });
      const r = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: PROGRAM_SHIM }).catch(() => null);
      scriptId = r?.identifier || null;
      await session.send("Runtime.evaluate", { expression: PROGRAM_SHIM, returnByValue: true }).catch(() => {});
    },
    // Remove the binding and the new-document shim. The page globals go with the
    // kit's dispose().
    async dispose() {
      disposed = true;
      offBinding?.();
      if (scriptId) await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      await session.send("Runtime.removeBinding", { name: BINDING }).catch(() => {});
    },
  };
}

export { BINDING as PROGRAM_BINDING };
