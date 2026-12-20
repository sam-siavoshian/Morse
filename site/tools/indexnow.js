// Tells search engines that use IndexNow (Bing, Yandex, Seznam, Naver) that
// the site's pages changed, so they look again soon instead of in weeks.
// Run it after a deploy is live, never before: the engines fetch the key file
// (/<key>.txt) from the live site to check the ping is ours.
//
//   node site/tools/indexnow.js            send every page in the sitemap
//   node site/tools/indexnow.js --dry-run  print what it would send
//
// Google doesn't use IndexNow. It reads sitemap.xml, which Search Console has.

import { pathToFileURL } from "node:url";
import { build } from "../build.js";
import { SITE } from "../config.js";

const ENDPOINT = "https://api.indexnow.org/indexnow";

// The body IndexNow expects. Only addresses on our own host: the engines
// reject the whole list if one is on another host.
export function indexNowBody(urls, site = SITE) {
  const host = new URL(site.url).host;
  const urlList = urls.filter(u => new URL(u).host === host);
  if (!urlList.length) throw new Error("No pages on " + host + " to send.");
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(site.indexNowKey)) throw new Error("SITE.indexNowKey must be 8 to 128 letters, digits or dashes.");
  return { host, key: site.indexNowKey, keyLocation: `${site.url}${site.indexNowKey}.txt`, urlList };
}

async function main() {
  const dry = process.argv.includes("--dry-run");
  const { pages } = await build();
  const body = indexNowBody(pages.filter(p => p.indexed).map(p => p.url));

  // The key file must be live first, or every engine refuses the ping.
  const key = await fetch(body.keyLocation).then(r => (r.ok ? r.text() : ""), () => "");
  if (key.trim() !== SITE.indexNowKey) {
    console.error(`${body.keyLocation} doesn't serve the key yet. Deploy the site first, then run this again.`);
    process.exit(1);
  }
  if (dry) { console.log(JSON.stringify(body, null, 2)); return; }

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  // 200: taken. 202: taken, key check pending. Anything else is a refusal.
  if (res.status === 200 || res.status === 202) {
    console.log(`IndexNow took ${body.urlList.length} pages (HTTP ${res.status}).`);
  } else {
    console.error(`IndexNow refused the ping (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
