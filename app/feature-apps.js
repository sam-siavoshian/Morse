// Which app each feature (mod) is in, for the Morse window's Features page: a
// name to group them by, and that app's own icon, or a website's favicon for a
// feature that lives on a site in any browser.
//
// Mods name their app two ways. Today's: match { id (the bundle id on macOS),
// name, kind }; Morse itself is id "morse". Older ones: match { app ("spotify"
// or null), hosts ["www.youtube.com"] }. Features are grouped by the name a
// person reads, so an old Spotify mod sits with the new ones.
//
// Icons (macOS): the bundle is found with Spotlight (mdfind, by bundle id or by
// the .app's file name), then app-icon.js reads its icon. Favicons: GET
// https://<host>/favicon.ico, only for a host name that resolves to public
// addresses (checked at connect time, so a name can't be pointed at this
// computer or the home network), no redirects, 3 s, 100 KB, images only. The
// answer is a data: URL the page puts in an <img>, where an SVG's scripts
// never run. Results, misses included, are kept for a while, so opening the
// window again asks nothing.

import { execFile } from "node:child_process";
import dns from "node:dns";
import https from "node:https";
import net from "node:net";


const TIMEOUT_MS = 3000;
const MAX_ICON_BYTES = 100 * 1024;
const MISS_RETRY_MS = 10 * 60_000;
const MAX_CACHE = 200;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,200}$/;
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const IMAGE_TYPES = new Map([
  ["image/x-icon", "image/x-icon"], ["image/vnd.microsoft.icon", "image/x-icon"], ["image/ico", "image/x-icon"],
  ["image/png", "image/png"], ["image/gif", "image/gif"], ["image/jpeg", "image/jpeg"], ["image/webp", "image/webp"],
  ["image/svg+xml", "image/svg+xml"],
]);

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const titleCase = (s) => s.replace(/(^|[\s_-])([a-z])/g, (_, sep, c) => sep + c.toUpperCase());

/**
 * appOf(mod) -> { key, name, bundleId?, appName?, host?, self? }
 * key groups features (the lowercased name); the rest says how to find the icon.
 */
export function appOf(mod) {
  const m = mod && typeof mod.match === "object" && mod.match ? mod.match : {};
  if (m.id === "morse") return { key: "morse", name: "Morse", self: true };
  const id = str(m.id, 200), name = str(m.name, 80), app = str(m.app, 60);
  if (id) { const n = name || id; return { key: n.toLowerCase(), name: n, ...(BUNDLE_ID.test(id) && { bundleId: id }) }; }
  if (name) return { key: name.toLowerCase(), name, ...(APP_NAME.test(name) && { appName: name }) };
  if (app) { const n = titleCase(app); return { key: n.toLowerCase(), name: n, ...(APP_NAME.test(app) && { appName: n }) }; }
  const host = (Array.isArray(m.hosts) ? m.hosts : []).map((h) => str(h, 253).toLowerCase()).find((h) => HOST.test(h));
  if (host) { const n = host.replace(/^www\./, ""); return { key: n, name: n, host }; }
  return { key: "other apps", name: "Other apps" };
}

// Addresses a favicon is never fetched from: this computer, the home or office
// network, link-local, carrier NAT, multicast and the like.
const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2001:db8::", 32]]) blocked.addSubnet(a, p, "ipv6");
export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (!family) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
    return !blocked.check(address, "ipv6");
  }
  return !blocked.check(address, "ipv4");
}

// dns.lookup, refusing a name with any address that isn't public.
export function publicLookup(hostname, options, callback) {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "object" && options ? options : {};
  dns.lookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => !isPublicAddress(a.address))) return cb(Object.assign(new Error(`${hostname} isn't a public address`), { code: "EPUBLICONLY" }));
    if (opts.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  });
}

/** GET https://<host>/favicon.ico as a data: URL, or undefined. */
export function fetchFavicon(host, { get = https.get, lookup = publicLookup, timeoutMs = TIMEOUT_MS } = {}) {
  if (!HOST.test(String(host))) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = get({ host, path: "/favicon.ico", lookup, timeout: timeoutMs, headers: { accept: "image/*", "user-agent": "Morse" } }, (res) => {
      const type = IMAGE_TYPES.get(String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase());
      if (res.statusCode !== 200 || !type || Number(res.headers["content-length"]) > MAX_ICON_BYTES) { res.resume(); req.destroy(); return finish(undefined); }
      const chunks = []; let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_ICON_BYTES) { req.destroy(); return finish(undefined); }
        chunks.push(c);
      });
      res.on("end", () => finish(size ? `data:${type};base64,${Buffer.concat(chunks).toString("base64")}` : undefined));
      res.on("error", () => finish(undefined));
    });
    req.on("timeout", () => { req.destroy(); finish(undefined); });
    req.on("error", () => finish(undefined));
  });
}

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/**
 * createFeatureIcons({ appIcon, platform?, run?, favicon?, selfBundle?, now? })
 *   .known(apps) -> { [key]: dataUrl }   what is already found, at once
 *   .resolve(apps) -> Promise<boolean>   finds the rest; true when something new was found
 * apps: appOf() results. appIcon: app-icon.js's iconFor({ bundle }).
 */
export function createFeatureIcons({ appIcon, platform = process.platform, run: runCmd = run, favicon = fetchFavicon, selfBundle = ownBundle(), now = Date.now } = {}) {
  const cache = new Map(); // key -> { url, at }
  const pending = new Map(); // key -> Promise

  async function bundleFor(a) {
    if (platform !== "darwin") return null;
    if (a.self) return selfBundle;
    const query = a.bundleId ? `kMDItemCFBundleIdentifier == "${a.bundleId}"`
      : a.appName ? `kMDItemContentType == "com.apple.application-bundle" && kMDItemFSName == "${a.appName}.app"c` : null;
    if (!query) return null;
    const found = (await runCmd("/usr/bin/mdfind", [query]).catch(() => "")).split("\n").map((l) => l.trim()).filter((l) => /\.app$/i.test(l));
    // The copy in an Applications folder first: not one inside another app or a disk image.
    return found.find((l) => /^\/(System\/)?Applications\//.test(l)) || found.find((l) => /\/Applications\//.test(l)) || found[0] || null;
  }

  async function find(a) {
    if (a.host) return favicon(a.host);
    const bundle = await bundleFor(a);
    return bundle ? appIcon({ bundle }) : undefined;
  }

  const fresh = (hit) => hit && (hit.url || now() - hit.at < MISS_RETRY_MS);

  return {
    known(apps) {
      const out = {};
      for (const a of apps) { const hit = cache.get(a.key); if (hit?.url) out[a.key] = hit.url; }
      return out;
    },
    async resolve(apps) {
      const todo = [...new Map(apps.filter((a) => !fresh(cache.get(a.key))).map((a) => [a.key, a])).values()];
      const found = await Promise.all(todo.map((a) => {
        if (!pending.has(a.key)) {
          pending.set(a.key, find(a).catch(() => undefined).then((url) => {
            if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
            cache.set(a.key, { url: typeof url === "string" ? url : undefined, at: now() });
            pending.delete(a.key);
            return !!url;
          }));
        }
        return pending.get(a.key);
      }));
      return found.some(Boolean);
    },
  };
}

// Morse's own .app (macOS): the bundle the running shell is inside, if any.
function ownBundle() {
  const at = process.execPath.indexOf(".app/");
  return at > 0 ? process.execPath.slice(0, at + 4) : null;
}

