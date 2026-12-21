// app/feature-apps.js: which app a feature is in, and that app's icon or a
// site's favicon, fetched only from public addresses.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appOf, isPublicAddress, publicLookup, fetchFavicon, createFeatureIcons } from "../../app/feature-apps.js";

test("appOf: today's mods by name (bundle id kept for the icon), older ones by app or site, Morse itself", () => {
  assert.deepEqual(appOf({ match: { id: "com.spotify.client", name: "Spotify", kind: "cef" } }), { key: "spotify", name: "Spotify", bundleId: "com.spotify.client" });
  assert.deepEqual(appOf({ match: { hosts: ["xpui.app.spotify.com"], app: "spotify" } }), { key: "spotify", name: "Spotify", appName: "Spotify" }, "an old Spotify mod groups with the new ones");
  assert.deepEqual(appOf({ match: { hosts: ["www.youtube.com"], app: null } }), { key: "youtube.com", name: "youtube.com", host: "www.youtube.com" });
  assert.deepEqual(appOf({ match: { id: "morse", name: "Morse" } }), { key: "morse", name: "Morse", self: true });
  assert.deepEqual(appOf({ match: { name: "Ghostty" } }), { key: "ghostty", name: "Ghostty", appName: "Ghostty" });
  assert.deepEqual(appOf({ match: { app: "visual-studio_code" } }).name, "Visual-Studio_Code");
  for (const m of [{}, { match: null }, { match: { hosts: ["localhost", 5, "not a host"] } }, null]) assert.deepEqual(appOf(m), { key: "other apps", name: "Other apps" });
  // Names that would break out of a Spotlight query are never used to look one up.
  assert.equal(appOf({ match: { id: 'x" || kMDItemFSName == "*', name: "Evil" } }).bundleId, undefined);
  assert.equal(appOf({ match: { name: 'Evil".app" || true' } }).appName, undefined);
});

test("isPublicAddress: this computer, home and office networks, link-local, CGNAT (Tailscale) and the like are not", () => {
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "142.250.80.46"]) assert.equal(isPublicAddress(a), true, a);
  for (const a of ["127.0.0.1", "10.0.0.5", "172.16.3.4", "192.168.1.1", "169.254.169.254", "100.83.86.5", "0.0.0.0", "224.0.0.1",
    "::1", "::", "fe80::1", "fd12::1", "::ffff:192.168.1.1", "::ffff:127.0.0.1", "not an ip", ""]) assert.equal(isPublicAddress(a), false, a);
});

test("publicLookup: a name that resolves to this computer is refused", async () => {
  const err = await new Promise((resolve) => publicLookup("localhost", {}, (e) => resolve(e)));
  assert.equal(err?.code, "EPUBLICONLY");
});

// A stand-in for https.get: answers with the response described.
function fakeGet({ status = 200, type = "image/png", length, body = Buffer.from("PNGDATA"), chunks } = {}) {
  const calls = [];
  const get = (opts, onRes) => {
    calls.push(opts);
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = status;
      res.headers = { "content-type": type, ...(length !== undefined && { "content-length": String(length) }) };
      res.resume = () => {};
      onRes(res);
      for (const c of chunks || [body]) { if (req.destroyed) break; res.emit("data", c); }
      if (!req.destroyed) res.emit("end");
    });
    return req;
  };
  return { get, calls };
}

test("fetchFavicon: an image the site serves comes back as a data: URL; anything else, nothing", async () => {
  const ok = fakeGet();
  assert.equal(await fetchFavicon("www.youtube.com", { get: ok.get }), `data:image/png;base64,${Buffer.from("PNGDATA").toString("base64")}`);
  assert.equal(ok.calls[0].host, "www.youtube.com");
  assert.equal(ok.calls[0].path, "/favicon.ico");
  assert.equal(ok.calls[0].lookup, publicLookup, "public addresses only, checked when it connects");
  assert.match(await fetchFavicon("a.io", { get: fakeGet({ type: "image/vnd.microsoft.icon" }).get }), /^data:image\/x-icon;base64,/);
  assert.equal(await fetchFavicon("a.io", { get: fakeGet({ status: 301 }).get }), undefined, "no redirects");
  assert.equal(await fetchFavicon("a.io", { get: fakeGet({ type: "text/html" }).get }), undefined, "images only");
  assert.equal(await fetchFavicon("a.io", { get: fakeGet({ length: 200 * 1024 }).get }), undefined, "too big, by its header");
  const big = Buffer.alloc(60 * 1024, 1);
  assert.equal(await fetchFavicon("a.io", { get: fakeGet({ chunks: [big, big] }).get }), undefined, "too big, as it streams");
  assert.equal(await fetchFavicon("a.io", { get: fakeGet({ body: Buffer.alloc(0) }).get }), undefined, "empty");
  for (const bad of ["localhost", "192.168.1.1", "a.io:8080", "a.io/x", "", "UPPER..io"]) {
    const g = fakeGet();
    assert.equal(await fetchFavicon(bad, { get: g.get }), undefined, bad);
    assert.equal(g.calls.length, 0, `${bad}: never asked`);
  }
  // A request that errors or times out: nothing.
  const failing = (_o, _cb) => { const r = new EventEmitter(); r.destroy = () => {}; queueMicrotask(() => r.emit("error", new Error("ECONNREFUSED"))); return r; };
  assert.equal(await fetchFavicon("a.io", { get: failing }), undefined);
  const slow = (_o, _cb) => { const r = new EventEmitter(); r.destroy = () => {}; queueMicrotask(() => r.emit("timeout")); return r; };
  assert.equal(await fetchFavicon("a.io", { get: slow }), undefined);
});

test("createFeatureIcons: macOS finds the app with Spotlight (the Applications copy first), Morse is its own bundle; found once, misses retried later", async () => {
  const runs = [], asked = [];
  let clock = 0;
  const icons = createFeatureIcons({
    platform: "darwin",
    selfBundle: "/Applications/Morse.app",
    now: () => clock,
    run: async (cmd, args) => { runs.push([cmd, ...args]); return args[0].includes("com.spotify.client") ? "/Volumes/Spotify/Spotify.app\n/Applications/Spotify.app\n/Applications/Spotify.app/Contents/x\n" : ""; },
    appIcon: async ({ bundle }) => { asked.push(bundle); return bundle.includes("Spotify") || bundle.includes("Morse") ? `data:image/png;base64,${bundle.length}` : undefined; },
    favicon: async (host) => { asked.push(host); return host === "www.youtube.com" ? "data:image/png;base64,YT" : undefined; },
  });
  const apps = [appOf({ match: { id: "com.spotify.client", name: "Spotify" } }), appOf({ match: { id: "morse" } }), appOf({ match: { hosts: ["www.youtube.com"] } }), appOf({ match: { app: "ghostty" } })];
  assert.deepEqual(icons.known(apps), {}, "nothing yet");
  assert.equal(await icons.resolve(apps), true);
  assert.deepEqual(Object.keys(icons.known(apps)).sort(), ["morse", "spotify", "youtube.com"]);
  assert.ok(asked.includes("/Applications/Spotify.app"), "the Applications copy, not the disk image");
  assert.ok(asked.includes("/Applications/Morse.app"));
  assert.deepEqual(runs.find((r) => r[1].includes("spotify")), ["/usr/bin/mdfind", 'kMDItemCFBundleIdentifier == "com.spotify.client"']);
  assert.deepEqual(runs.find((r) => r[1].includes("Ghostty")), ["/usr/bin/mdfind", 'kMDItemContentType == "com.apple.application-bundle" && kMDItemFSName == "Ghostty.app"c']);
  // Again: nothing asked, nothing new.
  const before = runs.length + asked.length;
  assert.equal(await icons.resolve(apps), false);
  assert.equal(runs.length + asked.length, before);
  // Ten minutes on, the miss (Ghostty) is looked for once more; the hits aren't.
  clock += 10 * 60_000 + 1;
  await icons.resolve(apps);
  assert.equal(runs.filter((r) => r[1].includes("Ghostty")).length, 2);
  assert.equal(runs.filter((r) => r[1].includes("spotify")).length, 1);
  // Two windows asking at once: one lookup.
  const once = createFeatureIcons({ platform: "darwin", run: async () => { await new Promise((r) => setTimeout(r, 20)); return "/Applications/A.app"; }, appIcon: async () => "data:image/png;base64,A", favicon: async () => undefined });
  const a = [appOf({ match: { id: "com.a.app", name: "A" } })];
  const [x, y] = await Promise.all([once.resolve(a), once.resolve(a)]);
  assert.deepEqual([x, y], [true, true]);
});

test("createFeatureIcons: off macOS no app is looked up (no lookup to run); sites still get their favicon", async () => {
  const runs = [];
  const icons = createFeatureIcons({ platform: "win32", run: async (...a) => { runs.push(a); return ""; }, appIcon: async () => "data:image/png;base64,X", favicon: async () => "data:image/png;base64,F" });
  const apps = [appOf({ match: { id: "com.spotify.client", name: "Spotify" } }), appOf({ match: { hosts: ["github.com"] } })];
  await icons.resolve(apps);
  assert.deepEqual(icons.known(apps), { "github.com": "data:image/png;base64,F" });
  assert.equal(runs.length, 0);
});
