// Renders the link preview picture, site/assets/og-image.png (1200x630),
// from the sky and a real screenshot of the Morse bar. The result is
// committed; run this again only when the picture should change.
//
//   node site/tools/make-og.js        (needs Playwright's Chromium)

import { createRequire } from "node:module";
import path from "node:path";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const assets = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets");
const url = f => pathToFileURL(path.join(assets, f)).href;

const html = `<!doctype html><html><head><style>
@font-face { font-family: D; font-weight: 600; src: url("${url("fonts/interdisplay-semibold.woff2")}"); }
@font-face { font-family: T; font-weight: 400; src: url("${url("fonts/inter-regular.woff2")}"); }
html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
body { background: url("${url("sky/day-1280.webp")}") center 35% / cover; color: #fff; font-family: T, sans-serif; position: relative; }
body::before { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, rgba(8,36,110,.62), rgba(8,36,110,.35) 50%, rgba(8,36,110,0) 75%); }
.text { position: absolute; left: 72px; top: 70px; width: 520px; }
.brand { display: flex; align-items: center; gap: 12px; font: 600 30px D; margin-bottom: 56px; }
h1 { font: 600 62px/1.06 D; letter-spacing: -0.03em; margin: 0 0 24px; text-shadow: 0 2px 24px rgba(0,30,90,.25); }
p { font-size: 25px; line-height: 1.4; margin: 0; opacity: .95; }
.os { position: absolute; left: 72px; bottom: 56px; font-size: 21px; opacity: .9; }
.shot { position: absolute; right: -40px; top: 120px; width: 620px; border-radius: 18px; overflow: hidden; box-shadow: 0 24px 60px rgba(0,20,70,.35); border: 1px solid rgba(255,255,255,.5); }
.shot img { display: block; width: 100%; }
</style></head><body>
<div class="text">
  <div class="brand"><svg viewBox="0 0 18 18" width="30" height="30">${
    [[0,0,1],[1,0,.55],[2,0,.3],[0,1,.55],[1,1,1],[2,1,.55],[0,2,.3],[1,2,.55],[2,2,1]]
      .map(([x,y,o]) => `<rect x="${x*6+1}" y="${y*6+1}" width="4" height="4" rx="1" fill="#fff" opacity="${o}"/>`).join("")
  }</svg>Morse</div>
  <h1>Add the features your apps are missing.</h1>
  <p>Press a shortcut over an app and say what you want. Morse builds it.</p>
</div>
<div class="os">For Mac, Windows and Linux</div>
<div class="shot"><img src="${url("img/keep-light.webp")}"></div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
const dir = mkdtempSync(path.join(os.tmpdir(), "morse-og-"));
writeFileSync(path.join(dir, "og.html"), html);
await page.goto(pathToFileURL(path.join(dir, "og.html")).href, { waitUntil: "load" });
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: path.join(assets, "og-image.png") });
await browser.close();
rmSync(dir, { recursive: true, force: true });
console.log("wrote site/assets/og-image.png");
