// Builds the site, serves dist/pages on a local port, and saves a full-page
// screenshot of every page at 1440 and 390 wide, in light and dark, into
// docs/screenshots/site/. With --webkit it also checks the phone layout in
// WebKit for sideways scrolling.
//
//   node site/tools/screenshots.js [--webkit] [--out <dir>] [--scale 1|2] [--only /apps]
//
// --only shoots just the pages whose address starts with it.
//
// Needs Playwright (require("playwright")) and its Chromium; WebKit for
// --webkit. If WebKit is installed somewhere else than Chromium, pass its
// launcher with --webkit-path <.../webkit-NNNN/pw_run.sh>; for a Chromium
// other than the one this Playwright expects, --chromium-path <binary>.

import { createRequire } from "node:module";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../build.js";

const require = createRequire(import.meta.url);
const { chromium, webkit } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const OUT = path.resolve(opt("--out", path.join(root, "docs", "screenshots", "site")));
const SCALE = Number(opt("--scale", 2));

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript; charset=utf-8", ".webp": "image/webp", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain" };

export function serve(dir) {
  const server = http.createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const candidates = [p, path.join(p, "index.html"), p + ".html"];
    for (const c of candidates) {
      const file = path.join(dir, path.normalize(c).replace(/^(\.\.[/\\])+/, ""));
      try {
        const st = await fs.stat(file);
        if (!st.isFile()) continue;
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
        res.end(await fs.readFile(file));
        return;
      } catch {}
    }
    res.writeHead(404, { "content-type": TYPES[".html"] });
    res.end(await fs.readFile(path.join(dir, "404.html")).catch(() => "not found"));
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

async function main() {
  const built = await build();
  const { out } = built;
  const pages = built.pages.filter(p => p.path.startsWith(opt("--only", "/")));
  const { server, base } = await serve(out);
  await fs.mkdir(OUT, { recursive: true });
  const name = p => (p.path === "/" ? "home" : p.path.slice(1));
  const problems = [];

  // A new browser for each width and theme, and a new tab for each page: one
  // tab through a hundred-odd pages with demos grows until Chromium gives up.
  for (const width of [1440, 390]) {
    for (const theme of ["light", "dark"]) {
      const browser = await chromium.launch(opt("--chromium-path") ? { executablePath: opt("--chromium-path") } : {});
      const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, deviceScaleFactor: SCALE, colorScheme: theme, isMobile: width < 600, hasTouch: width < 600 });
      // Chromium on macOS can quit when its last tab closes: keep one open.
      await ctx.newPage();
      for (const p of pages) {
        const page = await ctx.newPage();
        page.on("pageerror", e => problems.push(`${theme} ${width} ${p.path}: ${e.message}`));
        const res = await page.goto(base + p.path, { waitUntil: "networkidle" });
        if (!res.ok()) problems.push(`${p.path} answered ${res.status()}`);
        await page.evaluate(async () => { await document.fonts.ready; for (const img of document.images) { img.loading = "eager"; await img.decode().catch(() => {}); } });
        const sw = await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.documentElement.scrollWidth; });
        if (sw !== width) problems.push(`chromium ${p.path} ${width} ${theme}: scrollWidth ${sw}`);
        await page.evaluate(() => window.scrollTo(0, 0));
        // JPEG keeps the full-page shots small enough to commit.
        const file = path.join(OUT, `${name(p)}-${width}-${theme}.jpg`);
        await page.screenshot({ path: file, fullPage: true, type: "jpeg", quality: 82 });
        console.log("saved", path.relative(root, file));
        await page.close();
      }
      await browser.close();
    }
  }

  if (args.includes("--webkit")) {
    const wk = await webkit.launch(opt("--webkit-path") ? { executablePath: opt("--webkit-path") } : {});
    for (const theme of ["light", "dark"]) {
      const ctx = await wk.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, colorScheme: theme, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      for (const p of pages) {
        await page.goto(base + p.path, { waitUntil: "networkidle" });
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(150);
        const { sw, vw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: window.innerWidth }));
        const ok = sw === 390 && vw === 390;
        console.log(`webkit 390 ${theme} ${p.path}: scrollWidth ${sw}, innerWidth ${vw} ${ok ? "ok" : "OVERFLOW"}`);
        if (!ok) problems.push(`webkit ${p.path} ${theme}: scrollWidth ${sw}, innerWidth ${vw}`);
      }
      await ctx.close();
    }
    await wk.close();
  }

  server.close();
  if (problems.length) {
    console.error("Problems:\n  " + problems.join("\n  "));
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
