// A part's code runs once in a page, also when its source comes twice while the page is
// still loading (as a new-document script, and again when the page has moved on).
import "../helpers/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { KIT_SOURCE, runNowSource, onNewDocumentSource, offSource, DISPOSE_SOURCE } from "../../src/adapters/web/kit.js";
import { startChromium, until, sleep, NO_CHROMIUM } from "./helpers/chromium.js";

// A window with as much of a page as the kit needs. page(): the document it shows from now on.
function fakeWindow(href = "https://a.test/") {
  const events = () => { let l = []; return { l: () => l, clear: () => { l = []; }, on: (type, fn) => l.push([type, fn]), off: (type, fn) => { l = l.filter((x) => x[1] !== fn); } }; };
  const win = events(), runs = [];
  const w = vm.createContext({ runs, location: { href }, addEventListener: win.on, removeEventListener: win.off });
  vm.runInContext("globalThis.top = globalThis", w);
  let doc;
  const page = (at, readyState = "loading") => {
    doc = events();
    w.location.href = at;
    w.document = { readyState, addEventListener: doc.on, styles: 0, createElement() { return { setAttribute() {}, remove() {} }; }, documentElement: { append() { w.document.styles++; } } };
  };
  page(href);
  return {
    w, runs, page,
    send: (source) => vm.runInContext(source, w),
    wipe: () => doc.clear(),
    parsed() { w.document.readyState = "interactive"; for (const l of [win, doc]) for (const [type, fn] of l.l()) if (type === "DOMContentLoaded") { l.off(type, fn); fn(); } },
  };
}
const js = { kind: "js", js: "runs.push(location.href);" };
const source = onNewDocumentSource("p", js);

test("a part's source that comes twice while the page loads runs once", () => {
  const f = fakeWindow();
  f.send(source); f.send(source);
  assert.equal(f.runs.length, 0, "not before the page is there");
  f.parsed();
  assert.equal(f.runs.length, 1);
  f.send(source);
  assert.equal(f.runs.length, 1, "nor once more afterwards");
  f.page("https://a.test/next"); f.send(KIT_SOURCE); f.send(source); f.parsed();
  assert.deepEqual(f.runs, ["https://a.test/", "https://a.test/next"], "the next page has it too");
});

test("a part taken off while it waits for the page doesn't run, and one put on again runs once", () => {
  for (const off of [offSource("p"), DISPOSE_SOURCE]) {
    const f = fakeWindow();
    f.send(source); f.send(source); f.send(off); f.parsed();
    assert.equal(f.runs.length, 0);
  }
  for (const again of [source, runNowSource("p", js)]) {
    const f = fakeWindow();
    f.send(source); f.send(offSource("p")); f.send(again); f.send(source); f.parsed();
    assert.equal(f.runs.length, 1);
  }
});

test("a window's empty first page, and the one that takes its place, each have the part once", () => {
  for (const between of [0, 1, 2]) {
    const f = fakeWindow("about:blank");
    f.w.document.readyState = "complete";
    f.send(source);
    f.page("https://a.test/");
    for (let i = 0; i < between; i++) f.send(source);
    f.parsed();
    assert.deepEqual(f.runs, ["about:blank", "https://a.test/"], `${between} more`);
  }
});

test("a page that clears its listeners while it loads still gets the part", () => {
  const f = fakeWindow();
  f.send(source); f.wipe(); f.send(source); f.parsed();
  assert.equal(f.runs.length, 1);
});

test("code that throws isn't run a second time in the same page, and styles go in once", async () => {
  const f = fakeWindow(), bad = onNewDocumentSource("p", { kind: "js", js: "runs.push(1); throw new Error('no');" });
  f.send(bad); f.send(bad); f.parsed(); f.send(bad);
  assert.equal(f.runs.length, 1);
  assert.equal(f.send(runNowSource("p", js)).ok, true, "put on anew it runs");
  const g = fakeWindow(), css = onNewDocumentSource("p", { kind: "css", css: "p{}" });
  g.send(css); g.send(css); g.parsed(); g.send(css);
  assert.equal(g.w.document.styles, 1);
  // A first version that fails late doesn't take the one that followed it along.
  const h = fakeWindow();
  h.w.wait = new Promise((_, no) => { h.fail = no; });
  const first = h.send(runNowSource("p", { kind: "js", js: "return wait;" }));
  h.send(runNowSource("p", js));
  h.fail(new Error("late"));
  assert.equal((await first).ok, false);
  assert.deepEqual([...h.send("__morseKit.ids()")], ["p"]);
});

test("in a real browser: 200 pages, quick and slow ones, have the feature once each", { timeout: 120000 }, async (t) => {
  const b = await startChromium({
    "/": "<!doctype html><title>site</title>",
    "*": (q, r) => {
      const wait = Number(new URL(q.url, "http://x").searchParams.get("wait"));
      r.writeHead(200, { "content-type": "text/html" }); r.write(`<!doctype html><title>page</title><p>${"x".repeat(2000)}</p>`);
      setTimeout(() => r.end("<i id=end></i>"), wait);
    },
  });
  if (!b) return t.skip(NO_CHROMIUM);
  let s;
  try {
    const page = await b.open("/");
    s = await b.attach(page);
    const on = await s.apply({ kind: "web", js: "document.documentElement.dataset.runs = Number(document.documentElement.dataset.runs || 0) + 1;" });
    const runs = () => page.eval("Number(document.documentElement.dataset.runs || 0)");
    assert.equal(await runs(), 1);
    const odd = [];
    for (let i = 0; i < 200; i++) {
      await page.goto(`/p?n=${i}&wait=${[0, 5, 20, 60][i % 4]}`);
      await until(runs, 2000);
      const n = await runs();
      if (n !== 1) odd.push(`page ${i}: ${n}`);
    }
    assert.deepEqual(odd, []);
    // Taken off while a page is still loading: it doesn't come after all.
    const going = page.goto("/p?n=last&wait=600");
    await until(() => page.eval("location.search.includes('last') && document.readyState === 'loading'"), 3000);
    await s.revert(on.handle);
    assert.equal(await page.eval("document.readyState"), "loading");
    await going; await sleep(100);
    assert.equal(await runs(), 0);
  } finally {
    await s?.detach().catch(() => {});
    await b.close();
  }
});
