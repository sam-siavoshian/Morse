// /docs and /docs/<slug>: the user docs from docs/*.md, on the website, so
// people (and search engines and AI assistants) find the answers where they
// find Morse. Rendered at build time with site/markdown.js; the Markdown in
// docs/ stays the one copy.
//
// Only the docs written for people who use Morse. docs/pricing.md (how prices
// were set) and docs/models-and-credits.md (how billing is built) are for the
// people who run Morse and stay off the site; links to them go to /pricing.

import { promises as fs } from "node:fs";
import path from "node:path";
import { SITE } from "./config.js";
import { escapeHtml as esc, renderMarkdown } from "./markdown.js";
import { shot } from "./layout.js";
import { graph } from "./pages.js";

export const DOCS = [
  { file: "getting-started.md", slug: "getting-started", description: "Install Morse on Mac, Windows or Linux, sign in, and build your first feature in any app with the shortcut. Plus the morse command." },
  { file: "desktop-app.md", slug: "morse-app", seoTitle: "The Morse app: the shortcut, the bar, the window and updates", description: "The shortcut, the bar over your app, the Morse window, updates, and how to change Morse itself the way you change any app." },
  { file: "features.md", slug: "saved-features", description: "Turn the features you kept on or off, remove them, or share them. What happens if a feature breaks an app, and where they're kept." },
  { file: "morse-backend.md", slug: "morse-server", seoTitle: "The Morse server: what runs your features on your computer", description: "The small program on your computer that runs your features' work behind the scenes and keeps their data. What it runs and how to stop it." },
  { file: "troubleshooting.md", slug: "troubleshooting", description: "What Morse's messages mean and what to do: the shortcut does nothing, Morse didn't start, an app isn't found, and what morse doctor checks." },
];

// Where a link in the docs goes on the site. null: show the words, no link
// (a page that isn't on the site, like the developer docs).
const ELSEWHERE = { "models-and-credits.md": "/pricing", "pricing.md": "/pricing", "legal/privacy.md": "/privacy", "legal/terms.md": "/terms", "privacy.md": "/privacy", "README.md": "/docs" };

export function docLink(href) {
  if (/^(https?:|mailto:)/.test(href)) return /github\.com/i.test(href) ? null : href;
  if (href.startsWith("#")) return href;
  const [file, hash] = href.split("#");
  const doc = DOCS.find(d => d.file === file);
  const to = doc ? `/docs/${doc.slug}` : ELSEWHERE[file];
  if (!to) return null;
  return hash ? `${to}#${hash}` : to;
}

const unescape = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// A screenshot from docs/screenshots/v2, as the light or dark picture made by
// site/tools/make-images.sh. A picture that wasn't made is left out.
export function docImage(sizes) {
  return (alt, src) => {
    const m = /^screenshots\/v2\/([a-z0-9-]+?)(?:-(light|dark))?\.png$/.exec(src);
    if (!m) return "";
    const stem = m[1];
    const base = sizes[`${stem}-light`] ? `${stem}-light` : sizes[`${stem}-dark`] ? `${stem}-dark` : null;
    if (!base) return "";
    const [width, height] = sizes[base];
    const themed = Boolean(sizes[`${stem}-light`] && sizes[`${stem}-dark`]);
    const text = unescape(alt) || "A screenshot of Morse";
    return shot({ name: themed ? `docs/${stem}` : `docs/${base}`, alt: text.length >= 10 ? text : `Morse: ${text}`, width, height, themed, className: "doc-shot" });
  };
}

export async function docPages(root) {
  const sizes = JSON.parse(await fs.readFile(path.join(root, "site", "assets", "img", "docs", "sizes.json"), "utf8"));
  const image = docImage(sizes);
  const pages = [];
  for (const d of DOCS) {
    const md = await fs.readFile(path.join(root, "docs", d.file), "utf8");
    const { html, title } = renderMarkdown(md, { link: docLink, image });
    if (!title) throw new Error(`docs/${d.file} needs a # title`);
    pages.push({ ...d, title, html });
  }
  return [docsIndex(pages), ...pages.map(p => docPage(p, pages))];
}

const crumbs = (...items) => graph({ "@type": "BreadcrumbList", itemListElement: [["Morse", SITE.url], ...items].map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) });

function docPage(d, all) {
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <p><a class="link muted" href="/docs">Docs</a></p>
    <h1>${esc(d.title)}</h1>
  </div>
</section>
<section class="section section-legal">
  <div class="wrap narrow prose">
${d.html}
    <h2>More in the docs</h2>
    <ul>${all.filter(o => o !== d).map(o => `<li><a href="/docs/${o.slug}">${esc(o.title)}</a></li>`).join("")}</ul>
  </div>
</section>`;
  return {
    path: `/docs/${d.slug}`,
    file: `docs/${d.slug}/index.html`,
    current: "docs",
    title: d.seoTitle || (/\bMorse\b/.test(d.title) ? d.title : `${d.title}: Morse docs`),
    description: d.description,
    structured: crumbs(["Docs", `${SITE.url}docs`], [d.title, `${SITE.url}docs/${d.slug}`]),
    body,
  };
}

function docsIndex(pages) {
  const body = `
<section class="page-head">
  <div class="wrap narrow">
    <h1>Morse docs</h1>
    <p class="lead">How to install Morse, build features in your apps, and keep, share or undo them.</p>
  </div>
</section>
<section class="section section-legal">
  <div class="wrap narrow prose">
    <ul>${pages.map(p => `<li><a href="/docs/${p.slug}">${esc(p.title)}</a>. ${esc(p.description)}</li>`).join("")}</ul>
    <p>Prices and credits: <a href="/pricing">Pricing</a>. What Morse keeps and sends: <a href="/privacy">Privacy policy</a>.</p>
  </div>
</section>`;
  return {
    path: "/docs",
    file: "docs/index.html",
    current: "docs",
    title: "Morse docs: install, build features, troubleshoot",
    description: "How to install Morse on Mac, Windows or Linux, build features in any app with the shortcut, manage what you kept, and fix common problems.",
    structured: crumbs(["Docs", `${SITE.url}docs`]),
    body,
  };
}
