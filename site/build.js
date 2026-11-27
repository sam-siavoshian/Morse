// Builds the public website into dist/pages (served by Vercel, see vercel.json).
//
//   npm run pages
//
//   /            home          site/pages.js home()
//   /pricing     pricing       prices from site/config.js PRICING
//   /download    download      installer links from site/config.js DOWNLOADS
//   /terms       terms         rendered from docs/legal/terms.md
//   /privacy     privacy       rendered from docs/legal/privacy.md
//
// Also writes 404.html, sitemap.xml and robots.txt, and copies site/assets.
// No dependencies: plain Node.

import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SITE } from "./config.js";
import { page } from "./layout.js";
import { home, pricing, download, legal } from "./pages.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const LEGAL = [
  { slug: "terms", fallbackTitle: "Terms of service", description: "The terms for using Morse, the desktop app that builds features into apps on your own computer." },
  { slug: "privacy", fallbackTitle: "Privacy policy", description: "What Morse keeps on your computer, what it sends to build a feature, and your choices." },
];

export async function build({ out = path.join(root, "dist", "pages") } = {}) {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  await fs.cp(path.join(here, "assets"), path.join(out, "assets"), { recursive: true });

  const css = await fs.readFile(path.join(here, "assets", "site.css"));
  const version = createHash("sha256").update(css).digest("hex").slice(0, 10);

  const pages = [home(), pricing(), download()];
  for (const l of LEGAL) {
    const file = path.join(root, "docs", "legal", `${l.slug}.md`);
    const markdown = await fs.readFile(file, "utf8").catch(() => `# ${l.fallbackTitle}\n\nThis document is being drafted.`);
    pages.push(legal({ ...l, markdown }));
  }

  for (const p of pages) {
    const dest = path.join(out, p.file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, page({ ...p, version }));
  }

  const notFound = {
    path: "/404",
    title: "Page not found: Morse",
    description: "This page isn't here. Go back to the Morse home page.",
    body: `<section class="page-head"><div class="wrap narrow"><h1>Page not found</h1><p class="lead">This page isn't here. It may have moved.</p><p><a class="btn btn-primary" href="/">Go to the home page</a></p></div></section>`,
  };
  await fs.writeFile(path.join(out, "404.html"), page({ ...notFound, version }).replace("<head>", '<head>\n<meta name="robots" content="noindex">'));

  const today = new Date().toISOString().slice(0, 10);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map(p => `  <url><loc>${SITE.url}${p.path.replace(/^\//, "")}</loc><lastmod>${today}</lastmod></url>`).join("\n")}
</urlset>
`;
  await fs.writeFile(path.join(out, "sitemap.xml"), sitemap);
  await fs.writeFile(path.join(out, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE.url}sitemap.xml\n`);

  return { out, pages: pages.map(p => ({ path: p.path, file: p.file })) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { out, pages } = await build();
  console.log(`Built ${pages.length} pages into ${path.relative(process.cwd(), out) || out}:`);
  for (const p of pages) console.log(`  ${p.path.padEnd(10)} ${p.file}`);
}
