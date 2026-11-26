// The web adapter's page rules: which pages a part may reach, which pages are
// out of bounds, and what code is refused. Pure; no browser needed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, normalizeWhere, reachesNewPages, matches, urlMatches, globToRegExp, screenCode, resolvePageRef, primaryTarget } from "../../src/adapters/web/pages.js";
import { onNewDocumentSource } from "../../src/adapters/web/kit.js";
import { createProgram, PERMISSIONS } from "../../src/adapters/web/program.js";

test("classify: websites, the program's own pages, and the ones Morse won't touch", () => {
  const c = url => classify({ type: "page", url });
  assert.deepEqual([c("https://a.example/").kind, c("https://a.example/").access], ["page", "write"]);
  for (const u of ["chrome://settings/", "chrome://new-tab-page/", "chrome://history/", "chrome://downloads/", "edge://favorites/", "brave://newtab/"]) {
    assert.deepEqual([c(u).kind, c(u).access], ["internal", "write"], u);
  }
  for (const u of ["chrome://password-manager/passwords", "chrome://settings/passwords", "chrome://settings/autofill", "chrome://settings/payments", "chrome://settings/content/all", "edge://wallet/", "brave://wallet/"]) {
    assert.equal(c(u).access, "none", u);
    assert.match(c(u).why, /passwords/);
  }
  for (const u of ["chrome://settings/security", "chrome://settings/privacy", "chrome://settings/content/camera", "chrome://flags/", "chrome://policy/", "chrome://extensions/", "chrome://certificate-manager/"]) {
    assert.equal(c(u).access, "read", u);
  }
  assert.equal(c("chrome://settings/appearance").access, "write", "the rest of settings can be changed");
  assert.equal(c("chrome://settings/securityx").access, "write", "matches whole path segments only");
  assert.equal(classify({ type: "page", url: "devtools://devtools/x" }).access, "none");
  assert.equal(classify({ type: "service_worker", url: "https://a/" }).access, "none");
  assert.equal(classify({ type: "webview", url: "https://a/" }).kind, "webview");
});

test("where: one page, URL patterns, a window, everything; old informational labels mean the current page", () => {
  assert.equal(normalizeWhere(undefined), null);
  assert.equal(normalizeWhere("the sidebar"), null, "a v2 mod's informational where");
  assert.deepEqual(normalizeWhere("chrome://settings*"), { url: ["chrome://settings*"] });
  assert.deepEqual(normalizeWhere({ url: ["a*", "", 3], window: 7, page: "", all: true }), { url: ["a*"], window: 7, all: true });
  assert.equal(reachesNewPages({ page: "T" }), false);
  assert.equal(reachesNewPages({ url: ["x"] }), true);
  const page = { id: "T1" };
  assert.equal(matches(null, page, { current: "T1" }), true);
  assert.equal(matches(null, page, { current: "T2" }), false);
  assert.equal(matches({ page: "T1" }, page), true);
  assert.equal(matches({ window: 3 }, page, { windowOf: () => 3 }), true);
  assert.equal(matches({ window: 3 }, page, { windowOf: () => 4 }), false);
  assert.equal(urlMatches({ url: ["chrome://settings*"] }, "chrome://settings/appearance"), true);
  assert.equal(urlMatches({ url: ["https://*.example.com/*"] }, "https://mail.example.com/inbox"), true);
  assert.equal(urlMatches({ url: ["https://*.example.com/*"] }, "https://example.org/"), false);
  assert.equal(globToRegExp("a.b(c)*").test("a.b(c)zz"), true);
  assert.equal(globToRegExp("a.b").test("aXb"), false, "dots are literal");
});

test("page refs: an id or a URL pattern; the default page is a website, not an internal page", () => {
  const pages = [{ id: "A", type: "page", url: "chrome://new-tab-page/" }, { id: "B", type: "page", url: "chrome://settings/" }, { id: "C", type: "page", url: "https://x.example/" }];
  assert.equal(resolvePageRef("B", pages).id, "B");
  assert.equal(resolvePageRef("chrome://settings", pages).id, "B");
  assert.equal(resolvePageRef("https://*.example/*", pages).id, "C");
  assert.equal(resolvePageRef("nope", pages), null);
  assert.equal(primaryTarget(pages).id, "C");
});

test("code that reads secrets or drives the program's settings API is refused", () => {
  for (const code of ["return document.cookie", "document . cookie.split(';')", "await cookieStore.getAll()", "navigator.credentials.get({password:true})", "chrome.passwordsPrivate.getSavedPasswordList()"]) {
    assert.equal(screenCode(code, { internal: false }).ok, false, code);
  }
  assert.match(screenCode("chrome.send('setPref', [])", { internal: true }).reason, /privileged settings API/);
  assert.equal(screenCode("chrome.settingsPrivate.setPref('x', 1)", { internal: true }).ok, false);
  assert.equal(screenCode("chrome.send('x')", { internal: false }).ok, true, "a website's own `chrome.send` is its business");
  assert.equal(screenCode("morse.css('body{}'); const cookies = 3;", { internal: true }).ok, true);
});

test("new-document source: guarded by URL and the out-of-bounds pages; idempotent; follows a blank window's next document", () => {
  const src = onNewDocumentSource("p", { kind: "css", css: "x" }, { url: "^https://a/.*$", block: "^chrome://password-manager" });
  assert.match(src, /^if \(globalThis\.top === globalThis\)/);
  assert.match(src, /__morseKit\.has\("p"\)/);
  assert.match(src, /new RegExp\("\^https:\/\/a\/\.\*\$", "i"\)\.test\(location\.href\)/);
  assert.match(src, /!new RegExp\("\^chrome:\/\/password-manager", "i"\)/);
  assert.match(src, /location\.href === "about:blank"\) addEventListener\("DOMContentLoaded"/);
  assert.doesNotThrow(() => new Function(src));
});

test("program actions: undo handles, refusals, and only safe site permissions", async () => {
  const sent = [];
  const live = new Set(["T1"]);
  let bounds = { left: 0, top: 0, width: 800, height: 600, windowState: "normal" };
  const root = {
    async send(method, params) {
      sent.push([method, params]);
      if (method === "Target.createTarget") { live.add("NEW"); return { targetId: "NEW" }; }
      if (method === "Target.closeTarget") { live.delete(params.targetId); return { success: true }; }
      if (method === "Target.getTargets") return { targetInfos: [...live].map(targetId => ({ targetId })) };
      if (method === "Browser.getWindowBounds") return { bounds };
      if (method === "Browser.setWindowBounds") { bounds = { ...bounds, ...params.bounds }; return {}; }
      return {};
    },
  };
  const nav = [];
  const prog = createProgram({
    root,
    pages: () => [{ id: "T1", url: "https://a/" }],
    page: ref => { if (ref !== "T1") throw new Error("no page"); return { id: "T1", url: "https://a/" }; },
    windowOf: async () => ({ windowId: 9, bounds }),
    sessionFor: async () => ({ send: async (m, p) => { nav.push([m, p]); return {}; } }),
    waitForPage: async () => ({}),
  });
  const opened = await prog.act({ kind: "open", url: "https://b/" });
  assert.equal(sent.find(([m]) => m === "Target.createTarget")[1].url, "about:blank", "opened blank, then sent to the address");
  assert.deepEqual(nav[0], ["Page.navigate", { url: "https://b/" }]);
  assert.equal(await prog.undo(opened.handle.id), true);
  assert.ok(sent.some(([m, p]) => m === "Target.closeTarget" && p?.targetId === "NEW"), "undo closes the tab it opened");
  assert.equal(live.has("NEW"), false, "and checks it is gone");

  const w = await prog.act({ kind: "window", page: "T1", bounds: { width: 500 }, state: "normal" });
  assert.equal(bounds.width, 500);
  await prog.undo(w.handle.id);
  assert.equal(bounds.width, 800, "undo restores the bounds");

  await assert.rejects(prog.act({ kind: "open", url: "javascript:alert(1)" }), /javascript: URL/);
  await assert.rejects(prog.act({ kind: "open", url: "example.com" }), /full URL/);
  await assert.rejects(prog.act({ kind: "permission", origin: "https://a.example", name: "camera" }), /only these site permissions/);
  await assert.rejects(prog.act({ kind: "permission", origin: "https://*.example", name: "notifications" }), /no wildcards/);
  await assert.rejects(prog.act({ kind: "downloads", behavior: "allow", path: "relative/dir" }), /absolute folder/);
  await assert.rejects(prog.act({ kind: "close-everything" }), /unknown program action/);
  for (const p of ["camera", "microphone", "protected-media-identifier", "display-capture", "storage-access"]) assert.equal(PERMISSIONS.has(p), false, p);

  const p1 = await prog.act({ kind: "permission", origin: "https://a.example/path", name: "notifications" });
  assert.equal(p1.origin, "https://a.example");
  const p2 = await prog.act({ kind: "permission", origin: "https://a.example", name: "geolocation", setting: "denied" });
  sent.length = 0;
  await prog.undo(p1.handle.id);
  assert.deepEqual(sent.map(([m, p]) => [m, p.permission?.name]), [["Browser.resetPermissions", undefined], ["Browser.setPermission", "geolocation"]], "undo takes one override back and keeps the others");
  await prog.undoAll();
  assert.deepEqual(prog.live(), []);
  assert.ok(p2.handle);
});
