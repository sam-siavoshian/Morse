// Which document of a page made a call (backend-bridge.js, program-bridge.js),
// and when that document goes.
//
// A tab goes from one site to another while calls are still on their way to
// Morse, and the address the browser gives for the tab can be the next page's
// by then. So a call is judged by what the page's own session has said up to
// that moment, which comes in the order it happened: the browser's word of where
// the tab is now is never asked for a call.
//
//   navigation:                contexts cleared, navigated, the new context, its calls
//   back from the browser's    contexts cleared, the context it had, its calls, navigated
//   memory (back/forward):
//   a window's first, empty    navigated (or opened, for document.write), with the
//   document replaced:         context it had
//
// A call names its context only by a number, and every process counts from 1: the
// next document can have the same one. So each document also has a mark of its own
// (backend-bridge.js PAGE_SHIM), which its calls carry. Where a number was there
// before, Morse asks the document it takes the call for: a call that came late has
// another one's mark.
// (A page that is open since 2.1.26 has that version's helper, and no mark, until it
// is loaded again: its calls carry none.)
//
// Only the main world of the page itself counts: a frame in it, whose site can be
// another one, and an extension's script have contexts of their own.

const KEPT = 12; // documents remembered: the browser can bring the last few back as they were

// For a bridge that isn't told whose calls it gets: every context there, by its id.
const ANY = {};
export const anyDocument = {
  watch() {},
  now: () => ANY,
  caller: (contextId) => ({ doc: ANY, here: () => true, sure: async () => true, to: () => (contextId != null ? { contextId } : {}) }),
};

// The addresses one app can give its page by itself share this; null: none.
const site = (url) => { try { const u = new URL(url); return u.protocol === "file:" ? u.protocol + u.pathname : u.host ? `${u.protocol}//${u.host}` : null; } catch { return null; } };

// Are these two addresses one app's? Without a site (an app's own scheme with no host,
// about:, data:) only the same address is, up to its #.
export const sameApp = (a, b) => { const bare = (u) => String(u || "").replace(/#.*$/s, ""); return site(a) ? site(a) === site(b) : bare(a) === bare(b); };

// at(doc, addresses): told each time a document's address is known, or another one.
export function createDocuments(session, { at: told = () => {} } = {}) {
  const contexts = new Map(); // context id -> { id, unique, frame, sole, mark }, those there now
  const known = new Map();    // unique context id -> document
  // { frame, loader, url, before: addresses it may have had before Morse came, on: the parts that ran in it (index.js),
  //   shut: its site shut it in a sandbox, and it can still give itself any address there: only the one it came with counts,
  //   came: that one, or none when it was there before Morse and could have changed it already }
  let doc = null, seen = 0;
  let top = 0;                // the highest context id so far: each one above it is nobody else's (sole)
  let last = null;            // the one before
  let watcher = null;         // { left(doc, forGood), back(doc), now(doc, last) }
  const settled = [];         // told when the document of a context that is there already is known

  const settle = () => { for (const fn of settled.splice(0)) fn(); };
  const remember = (c) => {
    if (!c.unique || c.frame !== doc.frame) return;
    known.delete(c.unique); known.set(c.unique, doc);
    if (known.size <= KEPT) return;
    const [oldest, old] = known.entries().next().value;
    known.delete(oldest);
    watcher?.left(old, true);
  };
  function leave(forGood) {
    const old = doc;
    doc = null;
    if (old) { last = old; watcher?.left(old, forGood); }
  }
  function arrived(frame, sure = true) {
    seen++;
    const url = frame.url + (frame.urlFragment || "");
    if (doc?.loader === frame.loaderId) return moved(url); // back from memory
    leave(true);
    const shut = frame.securityOrigin === "://" && /^https?:/i.test(url);
    doc = { frame: frame.id, loader: frame.loaderId, url, before: [], on: new WeakSet(), shut, came: shut && !sure ? [] : [url] };
    for (const c of contexts.values()) remember(c);
    told(doc, doc.came);
    watcher?.now(doc, last);
    settle();
  }
  // Inside a document the browser never goes to another site: that is a late word about
  // the one before. (A window's empty first document has none, and takes its opener's.)
  function moved(url) {
    const at = (u) => (/^file:/i.test(u) ? "file:" : site(u));
    if (doc.shut || (at(doc.url) && at(url) !== at(doc.url))) return;
    doc.url = url;
    told(doc, [url]);
  }
  // The document that is there before the first navigation Morse hears of.
  async function look() {
    const at = seen;
    const r = await session.send("Page.getFrameTree").catch(() => null);
    if (at !== seen || !r?.frameTree) return;
    arrived(r.frameTree.frame, false);
    // An app can have moved on since its features went on, before Morse started again.
    // What its tab showed of the same site counts: it could go back there by itself.
    const mine = doc, home = !mine.shut && site(mine.url);
    const h = home && await session.send("Page.getNavigationHistory", {}, { timeoutMs: 1000 }).catch(() => null);
    if (!h?.entries) return;
    mine.before = h.entries.map((e) => e.url).filter((url) => site(url) === home);
    told(mine, mine.before);
  }

  const to = (c) => (c.unique ? { uniqueContextId: c.unique } : contexts.get(c.id) === c ? { contextId: c.id } : null);
  // -> its mark, undefined when it has none, null when it is gone. Asked once, as soon
  // as the document is there: a page may make its only call as it is left, when there
  // is nobody to ask any more.
  function markOf(c) {
    return c.mark ??= (async () => {
      const at = to(c);
      const r = at && await session.send("Runtime.evaluate", { expression: "globalThis.__morseBackendDoc", ...at, returnByValue: true }).catch(() => null);
      const mark = r?.result ? r.result.value : null;
      if (typeof mark !== "string") c.mark = null; // asked again at the next call
      return mark;
    })();
  }

  const gone = () => { seen++; contexts.clear(); leave(true); watcher?.now(null, last); };
  session.on("close", gone);
  session.on("Inspector.targetCrashed", gone);
  session.on("Runtime.executionContextsCleared", () => { seen++; contexts.clear(); leave(false); });
  session.on("Runtime.executionContextDestroyed", ({ executionContextId }) => { contexts.delete(executionContextId); });
  session.on("Runtime.executionContextCreated", ({ context: { id, uniqueId: unique, auxData } }) => {
    const sole = id > top;
    if (sole) top = id;
    if (!auxData?.isDefault) return;
    const c = { id, unique, frame: auxData.frameId, sole, mark: null };
    contexts.set(id, c);
    const back = doc ? null : known.get(unique);
    if (back) { seen++; doc = back; }
    if (doc) remember(c); else look();
    if (watcher && !sole && (!doc || c.frame === doc.frame)) markOf(c);
    if (back) { watcher?.back(back); watcher?.now(back, last); settle(); }
  });
  session.on("Page.frameNavigated", ({ frame, type }) => { if (frame && !frame.parentId) arrived(frame, type !== "BackForwardCacheRestore"); });
  session.on("Page.navigatedWithinDocument", ({ frameId, url }) => { if (doc?.frame === frameId) moved(url); });
  session.on("Page.documentOpened", ({ frame }) => { if (frame && doc?.frame === frame.id) moved(frame.url); });

  return {
    look,
    now: () => doc,
    // Where code runs in the document with this loader id and in no other (for
    // Runtime.evaluate), or null when it isn't the page's any more.
    inside(loader) {
      const c = doc && doc.loader === loader ? [...contexts.values()].find((c) => c.frame === doc.frame) : null;
      return c ? to(c) : null;
    },
    // left(doc, forGood): the page is another document now, or none.
    // back(doc): the browser brought back one that hadn't left for good.
    // now(doc, last): this one is there now, or none (null): it crashed, or was closed.
    watch(w) { watcher = w; },
    // The document a call came from, or null: one that is gone, or no page's own. A
    // promise of it for a page from before Morse that the browser brought back: it can
    // call before the browser says which one it is.
    //   here():     it is still the page's document
    //   sure(mark): the call that carries this mark is its own
    //   to():       where to answer, for Runtime.evaluate, or null
    caller(contextId) {
      const c = contexts.get(contextId);
      const whose = () => {
        const mine = doc;
        if (contexts.get(contextId) !== c || c.frame !== mine.frame) return null;
        return { doc: mine, here: () => doc === mine, sure: async (mark) => c.sole || (mark !== null && mark === await markOf(c)), to: () => to(c) };
      };
      return !c ? null : doc ? whose() : new Promise((r) => settled.push(() => r(whose())));
    },
  };
}
