// Builds the public website into dist/pages (served by Vercel, see vercel.json).
//
//   bun run pages
//
//   /            home          site/pages.js home()
//   /pricing     pricing       prices from site/config.js PRICING
//   /download    download      the install commands from site/config.js INSTALL
//   /ideas       ideas         features to add, by app (site/idea-pages.js)
//   /ideas/<x>   one idea      a feature people search for, and how to add it
//   /apps/<app>    what an app is missing, from site/answers.js (site/app-pages.js)
//   /how-to-modify-apps          every way to change an app, Morse last
//   /docs/<x>    docs          the user docs in docs/*.md (site/docs-pages.js)
//   /alternatives/<x>          Morse next to a tool people search an alternative to
//   /terms       terms         rendered from docs/legal/terms.md
//   /privacy     privacy       rendered from docs/legal/privacy.md
//   /paid        paid          where people land after paying (not indexed)
//
// Also writes 404.html, sitemap.xml, robots.txt, llms.txt and the IndexNow key, copies site/assets, puts
// the install scripts (site/install.sh, site/install.ps1) at the root, where
// the install commands fetch them, and writes the demos' frames (/demo/<id>.html,
// not indexed) with the Morse overlay from app/ui.
// No dependencies: plain Node.

import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SITE } from "./config.js";
import { page } from "./layout.js";
import { llmsTxt, llmsFullTxt } from "./llms.js";
import { IDEA_PAGES, ideaPage, ideasIndex } from "./idea-pages.js";
import { docPages } from "./docs-pages.js";
import { APP_PAGES, appPage, howToModifyApps } from "./app-pages.js";
import { COMPARE_PAGES, comparePage, alternativesIndex } from "./compare-pages.js";
import { home, pricing, download, paid, legal, DEMOS, demoFrame } from "./pages.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const INSTALL_SCRIPTS = ["install.sh", "install.ps1"];
export const OVERLAY_FILES = ["overlay.js", "overlay.css"];
const root = path.resolve(here, "..");

const pageUrl = p => SITE.url + p.path.replace(/^\//, "");

const LEGAL = [
  { slug: "terms", fallbackTitle: "Terms of service", description: "The terms for using Morse, the desktop app that builds features into apps on your own computer." },
  { slug: "privacy", fallbackTitle: "Privacy policy", description: "What Morse keeps on your computer, what it sends to build a feature, and your choices." },
];

export async function build({ out = path.join(root, "dist", "pages") } = {}) {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  await fs.cp(path.join(here, "assets"), path.join(out, "assets"), { recursive: true });

  for (const f of INSTALL_SCRIPTS) await fs.copyFile(path.join(here, f), path.join(out, f));

  // The demos run the Morse app's own overlay: its built script and stylesheet
  // (app/renderer, built into app/ui), copied as they are.
  await fs.mkdir(path.join(out, "assets", "overlay"), { recursive: true });
  for (const f of OVERLAY_FILES) await fs.copyFile(path.join(root, "app", "ui", f), path.join(out, "assets", "overlay", f));

  const css = await fs.readFile(path.join(here, "assets", "site.css"));
  // Every file the pages and the demo frames load, so a change to any of them busts the cache.
  const hash = createHash("sha256").update(css);
  for (const f of ["site.js", "analytics.js", "ideas.js", "demo.js", "demo.css"]) hash.update(await fs.readFile(path.join(here, "assets", f)));
  for (const f of OVERLAY_FILES) hash.update(await fs.readFile(path.join(root, "app", "ui", f)));
  const version = hash.digest("hex").slice(0, 10);

  await fs.mkdir(path.join(out, "demo"), { recursive: true });
  for (const d of DEMOS) await fs.writeFile(path.join(out, "demo", `${d.id}.html`), demoFrame(d, version));

  const pages = [home(), pricing(), download(), ideasIndex(), ...IDEA_PAGES.map(ideaPage), ...APP_PAGES.map(appPage), howToModifyApps(), ...(await docPages(root)), alternativesIndex(), ...COMPARE_PAGES.map(comparePage), paid()];
  for (const l of LEGAL) {
    const file = path.join(root, "docs", "legal", `${l.slug}.md`);
    const markdown = await fs.readFile(file, "utf8").catch(() => `# ${l.fallbackTitle}\n\nThis document is being drafted.`);
    pages.push(legal({ ...l, markdown }));
  }

  const built = new Map();
  for (const p of pages) {
    const dest = path.join(out, p.file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const html = page({ ...p, version });
    built.set(p, html);
    await fs.writeFile(dest, p.noindex ? html.replace("<head>", '<head>\n<meta name="robots" content="noindex">') : html);
  }

  const notFound = {
    path: "/404",
    title: "Page not found: Morse",
    description: "This page isn't here. Go back to the Morse home page.",
    body: `<section class="page-head"><div class="wrap narrow"><h1>Page not found</h1><p class="lead">This page isn't here. It may have moved.</p><p><a class="btn btn-primary" href="/">Go to the home page</a></p></div></section>`,
  };
  await fs.writeFile(path.join(out, "404.html"), page({ ...notFound, version }).replace("<head>", '<head>\n<meta name="robots" content="noindex">'));

  // No <lastmod>: every build would stamp today on every page, and search
  // engines stop trusting a date that changes when the page doesn't.
  const listed = pages.filter(p => !p.noindex);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${listed.map(p => `  <url><loc>${pageUrl(p)}</loc></url>`).join("\n")}
</urlset>
`;
  await fs.writeFile(path.join(out, "sitemap.xml"), sitemap);
  await fs.writeFile(path.join(out, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE.url}sitemap.xml\n`);
  // A short guide to Morse for AI assistants (llmstxt.org), and the IndexNow key.
  await fs.writeFile(path.join(out, "llms.txt"), llmsTxt(listed.map(p => ({ ...p, url: pageUrl(p) }))));
  await fs.writeFile(path.join(out, "llms-full.txt"), llmsFullTxt(listed.map(p => ({ url: pageUrl(p), title: p.title, html: built.get(p) }))));
  await fs.writeFile(path.join(out, `${SITE.indexNowKey}.txt`), SITE.indexNowKey);

  return { out, pages: pages.map(p => ({ path: p.path, file: p.file, url: pageUrl(p), indexed: !p.noindex })) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { out, pages } = await build();
  console.log(`Built ${pages.length} pages into ${path.relative(process.cwd(), out) || out}:`);
  for (const p of pages) console.log(`  ${p.path.padEnd(10)} ${p.file}`);
}
