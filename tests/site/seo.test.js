// How the site shows up in search and in AI assistants: one address per page,
// structured data that matches what the pages say, /llms.txt, the IndexNow
// key, and a sitemap search engines can trust.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "../../site/build.js";
import { SITE, PRICING, INSTALL } from "../../site/config.js";
import { DEMOS } from "../../site/pages.js";
import { jsonLd } from "../../site/layout.js";
import { indexNowBody } from "../../site/tools/indexnow.js";
import { IDEA_PAGES } from "../../site/idea-pages.js";
import { IDEA_GROUPS, ANY_APP } from "../../site/ideas.js";
import { DOCS, docLink, docImage } from "../../site/docs-pages.js";
import { COMPARE_PAGES, SOURCES_CHECKED } from "../../site/compare-pages.js";
import { renderMarkdown, inline } from "../../site/markdown.js";
import { htmlToText } from "../../site/llms.js";

let out;
let pages;
const read = f => fs.readFile(path.join(out, f), "utf8");

before(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), "morse-seo-"));
  ({ pages } = await build({ out }));
});
after(async () => { await fs.rm(out, { recursive: true, force: true }); });

const structured = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
const nodes = html => structured(html).flatMap(d => d["@graph"] || [d]);

test("every old address of the site sends people and search engines to the one address, for good", async () => {
  const vercel = JSON.parse(await fs.readFile(new URL("../../vercel.json", import.meta.url), "utf8"));
  const target = new URL(SITE.url);
  assert.ok(SITE.oldHosts.length >= 1);
  for (const host of SITE.oldHosts) {
    assert.notEqual(host, target.host, "the site's own address can't send to itself");
    const rule = vercel.redirects.find(r => r.has?.some(h => h.type === "host" && h.value === host));
    assert.ok(rule, `${host} has no redirect`);
    assert.equal(rule.source, "/:path*", `${host}: every path moves, not only the home page`);
    assert.equal(rule.destination, `${target.origin}/:path*`, `${host}: keeps the path on the new address`);
    assert.equal(rule.permanent, true, `${host}: a permanent redirect, so search engines move the page over`);
  }
  // Host rules come before the path rules, so /site on an old address goes straight to the new one.
  const firstPathRule = vercel.redirects.findIndex(r => !r.has?.some(h => h.type === "host"));
  const lastHostRule = vercel.redirects.findLastIndex(r => r.has?.some(h => h.type === "host"));
  assert.ok(lastHostRule < firstPathRule);
});

test("the sitemap lists each indexed page once, with no made-up dates", async () => {
  const sitemap = await read("sitemap.xml");
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(locs, pages.filter(p => p.indexed).map(p => p.url));
  assert.equal(new Set(locs).size, locs.length, "no page twice");
  for (const u of locs) assert.ok(u.startsWith(SITE.url), u);
  assert.doesNotMatch(sitemap, /<lastmod>/, "a build date on every page tells search engines nothing");
  assert.ok(!locs.some(u => /\/(paid|demo\/)/.test(u)), "pages people shouldn't land on from search stay out");
});

test("robots.txt lets every search engine and AI assistant read the site", async () => {
  const robots = await read("robots.txt");
  assert.match(robots, /^User-agent: \*\nAllow: \/\n/);
  assert.doesNotMatch(robots, /Disallow: \/\s*$/m, "nothing is shut out");
  assert.ok(robots.includes(`Sitemap: ${SITE.url}sitemap.xml`));
});

test("/llms.txt describes Morse with the real prices, install commands and every indexed page", async () => {
  const llms = await read("llms.txt");
  assert.match(llms, /^# Morse\n\n> .{80,}\n/, "a title, then a one-paragraph summary (llmstxt.org)");
  for (const p of pages.filter(p => p.indexed)) assert.ok(llms.includes(`](${p.url})`), `llms.txt misses ${p.url}`);
  for (const p of pages.filter(p => !p.indexed)) assert.ok(!llms.includes(p.url + ")"), `llms.txt lists ${p.url}, which isn't indexed`);
  assert.ok(llms.includes(INSTALL.unix) && llms.includes(INSTALL.windows));
  assert.ok(llms.includes(`${PRICING.startingCredits} free credits`));
  for (const plan of PRICING.plans) assert.ok(llms.includes(`${plan.name}, $${plan.price} a month for ${plan.credits.toLocaleString("en-US")} credits`), plan.name);
  for (const d of DEMOS) assert.ok(llms.includes(d.says), d.app);
  assert.doesNotMatch(llms, /open[\s-]?source|github|seamless|supercharg|unlock|magic|\bhack|bypass|crack|!/i, "same wording rules as the pages");
});

test("the IndexNow key is served at the site's root", async () => {
  assert.match(SITE.indexNowKey, /^[a-f0-9]{32}$/);
  assert.equal(await read(`${SITE.indexNowKey}.txt`), SITE.indexNowKey);
});

test("IndexNow gets only our own pages, with the key's address", () => {
  const body = indexNowBody([`${SITE.url}`, `${SITE.url}pricing`, "https://example.com/x"]);
  assert.equal(body.host, new URL(SITE.url).host);
  assert.equal(body.key, SITE.indexNowKey);
  assert.equal(body.keyLocation, `${SITE.url}${SITE.indexNowKey}.txt`);
  assert.deepEqual(body.urlList, [`${SITE.url}`, `${SITE.url}pricing`], "another host's page would make the engines refuse the whole list");
  assert.throws(() => indexNowBody(["https://example.com/"]), /No pages/);
  assert.throws(() => indexNowBody([SITE.url], { ...SITE, indexNowKey: "short" }), /indexNowKey/);
});

test("the home page tells search engines what Morse is, with the prices it charges", async () => {
  const home = await read("index.html");
  const graph = nodes(home);
  const byType = t => graph.find(n => n["@type"] === t);
  const org = byType("Organization"), site = byType("WebSite"), app = byType("SoftwareApplication");
  assert.ok(org && site && app, "Organization, WebSite and SoftwareApplication");
  assert.equal(site.name, SITE.name);
  assert.deepEqual(site.alternateName, SITE.alternateNames);
  assert.equal(site.url, SITE.url);
  assert.equal(app.publisher["@id"], org["@id"]);
  assert.equal(app.operatingSystem, "macOS, Windows, Linux");
  assert.equal(app.description, /<meta name="description" content="([^"]+)">/.exec(home)[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"), "says what the page says");
  assert.ok(!("aggregateRating" in app) && !("review" in app), "no ratings until there are real ones");
  const prices = app.offers.map(o => Number(o.price));
  assert.deepEqual(prices, [0, ...PRICING.plans.map(p => p.price)]);
  for (const o of app.offers) assert.equal(o.priceCurrency, PRICING.currency);
  for (const u of [org.logo, app.image]) assert.ok(existsSync(path.join(out, new URL(u).pathname)), `${u} isn't built`);
});

test("structured data can't close its own script tag", () => {
  const tag = jsonLd({ name: "</script><script>alert(1)</script>" });
  assert.equal((tag.match(/<\/script>/g) || []).length, 1);
  assert.deepEqual(JSON.parse(/>(.*)<\/script>/.exec(tag)[1]), { name: "</script><script>alert(1)</script>" });
});

test("no page title says Morse twice", async () => {
  for (const p of pages) {
    const title = /<title>([^<]+)<\/title>/.exec(await read(p.file))[1];
    assert.ok((title.match(/\bMorse\b/g) || []).length <= 1, `${p.path}: ${title}`);
  }
});

test("every page says it's in English for link previews", async () => {
  for (const p of pages) assert.match(await read(p.file), /<meta property="og:locale" content="en_US">/, p.path);
});

// The idea pages: one for each feature people search for (site/idea-pages.js).


const visible = src => src.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ");
const ideaFiles = () => ["ideas/index.html", ...IDEA_PAGES.map(p => `ideas/${p.slug}/index.html`)];
// Every page written to be found from search: ideas, docs and comparisons.
const contentFiles = () => pages.filter(p => /^\/(ideas|docs|alternatives)(\/|$)/.test(p.path)).map(p => p.file);
// Visible words outside <code> and <pre>: commands like `morse mods` are names, not prose.
const prose = src => visible(src.replace(/<(code|pre)[\s\S]*?<\/\1>/gi, " "));

test("every idea page is built, indexed, in the sitemap and in llms.txt", async () => {
  for (const p of IDEA_PAGES) assert.ok(p.ideas.length >= 4 && p.parts.length >= 1 && p.notes.length >= 1, `${p.slug} has too little on it to be worth a page`);
  const sitemap = await read("sitemap.xml");
  const llms = await read("llms.txt");
  for (const p of [{ slug: "" }, ...IDEA_PAGES]) {
    const url = `${SITE.url}ideas${p.slug ? `/${p.slug}` : ""}`;
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), `sitemap misses ${url}`);
    assert.ok(llms.includes(`](${url})`), `llms.txt misses ${url}`);
  }
  for (const f of ideaFiles()) assert.doesNotMatch(await read(f), /name="robots"/, `${f} must be indexed`);
  assert.equal(new Set(IDEA_PAGES.map(p => p.slug)).size, IDEA_PAGES.length);
  for (const p of IDEA_PAGES) assert.match(p.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/, p.slug);
});

test("each content page has its own title, description and one heading, the way search results show them", async () => {
  const titles = new Set(), descs = new Set();
  assert.equal(contentFiles().length, (1 + IDEA_PAGES.length) + (1 + DOCS.length) + (1 + COMPARE_PAGES.length), "ideas, docs and comparisons, each with its index");
  for (const f of contentFiles()) {
    const src = await read(f);
    const title = /<title>([^<]+)<\/title>/.exec(src)[1];
    const desc = /<meta name="description" content="([^"]+)">/.exec(src)[1];
    assert.ok(title.length <= 60, `${f}: a title over 60 characters is cut off in results: ${title}`);
    assert.ok(desc.length >= 50 && desc.length <= 170, `${f}: description is ${desc.length} characters`);
    assert.ok(!titles.has(title) && !descs.has(desc), `${f} repeats another page`);
    titles.add(title); descs.add(desc);
    assert.equal((src.match(/<h1[\s>]/g) || []).length, 1, f);
    assert.match(src, new RegExp(`<link rel="canonical" href="${SITE.url}${f.replace(/\/?index\.html$/, "")}">`), `${f}: canonical is its own address`);
  }
});

test("content pages keep to the site's words: no hype, no exclamation marks, \"mod\" only where people search for it", async () => {
  const BANNED = /open[\s-]?source|github|revolutionary|supercharg|\bunlock|seamless|effortless|\bmagic|paywall|premium features|\bcrack|\bbypass|\bhack|\bpopular\b/i;
  for (const f of contentFiles()) {
    const src = await read(f);
    const words = prose(src) + " " + [...src.matchAll(/(?:alt|content|aria-label|title)="([^"]*)"/g)].map(m => m[1]).join(" ");
    assert.doesNotMatch(words, BANNED, f);
    // morse doctor marks a problem with "!", and the troubleshooting page says so.
    assert.ok(!prose(src).replace(/A ! means|has a !|a !\./g, "").includes("!"), `${f} has an exclamation mark`);
    if (!f.includes("ai-game-mods")) assert.doesNotMatch(prose(src.replace(/<a [^>]*href="\/ideas\/ai-game-mods"[^>]*>[^<]*<\/a>/g, "")), /\bmods?\b/i, `${f}: "mod" belongs on the games page only (docs/WRITING.md)`);
  }
});

test("every link and picture on the content pages resolves", async () => {
  for (const f of contentFiles()) {
    const src = await read(f);
    for (const [, ref] of src.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (/^(https?:|mailto:)/.test(ref)) { assert.doesNotMatch(ref, /github\.com/i, f); continue; }
      if (ref.startsWith("#")) { assert.match(src, new RegExp(`id="${ref.slice(1)}"`), `${f}: ${ref} leads nowhere`); continue; }
      assert.ok(ref.startsWith("/"), `${f}: site-absolute links only, not ${ref}`);
      const clean = decodeURIComponent(ref.split(/[?#]/)[0]);
      const file = path.join(out, clean);
      const built = (existsSync(file) && statSync(file).isFile()) || existsSync(path.join(file, "index.html"));
      assert.ok(built, `${f} links to ${ref}, which isn't built`);
    }
    for (const [img] of src.matchAll(/<img\b[^>]*>/g)) {
      if (/class="(app|demo)-icon"/.test(img)) assert.match(img, /alt=""/);
      else assert.match(img, /alt="[^"]{10,}"/, `${f}: ${img.slice(0, 80)}`);
    }
  }
});

test("an idea page shows Morse's demo only when there is one, and never the home page's typing", async () => {
  for (const p of IDEA_PAGES) {
    const src = await read(`ideas/${p.slug}/index.html`);
    const frames = [...src.matchAll(/<iframe class="demo-frame" src="\/demo\/([a-z]+)\.html"/g)].map(m => m[1]);
    assert.deepEqual(frames, p.demo ? [p.demo] : [], p.slug);
    assert.doesNotMatch(src, /ideas\.js|data-ideas-bar/, `${p.slug}: the typing bar is the home page's`);
    if (p.demo) assert.equal(p.request, DEMOS.find(d => d.id === p.demo).request, "the request shown is the one the demo types");
  }
});

test("each idea page says how to add it, with the shortcut for the computers its app runs on", async () => {
  for (const p of IDEA_PAGES) {
    const text = visible(await read(`ideas/${p.slug}/index.html`)).replace(/\s+/g, " ");
    const request = p.request.replace(/&/g, " ").replace(/'/g, " ").replace(/\s+/g, " ");
    assert.ok(text.replace(/'/g, " ").includes(request), `${p.slug} shows the request to type`);
    assert.equal(text.includes("Option + Space"), p.os !== "windows", `${p.slug}: the Mac shortcut only for apps on a Mac`);
    assert.equal(text.includes("Ctrl + Shift + Space"), p.os !== "mac", `${p.slug}: the Windows and Linux shortcut only for apps on Windows and Linux`);
    for (const idea of p.ideas) assert.ok(text.replace(/'/g, " ").includes(idea.replace(/'/g, " ")), `${p.slug}: ${idea}`);
    const src = await read(`ideas/${p.slug}/index.html`);
    for (const o of IDEA_PAGES.filter(o => o !== p && o.app === p.app)) assert.ok(src.includes(`href="/ideas/${o.slug}"`), `${p.slug} links to ${o.slug}, for the same app`);
    const links = [...src.matchAll(/href="\/ideas\/([a-z0-9-]+)"/g)].map(m => m[1]).filter(s => s !== p.slug);
    assert.ok(new Set(links).size >= Math.min(3, IDEA_PAGES.length - 1), `${p.slug} links to other idea pages`);
    assert.ok(src.includes(`href="/ideas#app-`), `${p.slug} links back to its app on /ideas`);
    assert.match(await read(`ideas/${p.slug}/index.html`), /class="install install-solid" data-install/, "ends with the install command");
  }
});

test("the ideas page lists every idea page and every idea from src/shared/ideas.json", async () => {
  const src = await read("ideas/index.html");
  const text = visible(src).replace(/'/g, " ");
  for (const p of IDEA_PAGES) assert.ok(src.includes(`href="/ideas/${p.slug}"`), p.slug);
  for (const g of IDEA_GROUPS) for (const i of g.ideas) assert.ok(text.includes(i.replace(/'/g, " ")), i);
  for (const i of ANY_APP) assert.ok(text.includes(i.replace(/'/g, " ")), i);
});

test("idea pages carry breadcrumbs that match their address", async () => {
  for (const p of IDEA_PAGES) {
    const crumbs = nodes(await read(`ideas/${p.slug}/index.html`)).find(n => n["@type"] === "BreadcrumbList");
    assert.deepEqual(crumbs.itemListElement.map(i => i.item), [SITE.url, `${SITE.url}ideas`, `${SITE.url}ideas/${p.slug}`]);
    assert.deepEqual(crumbs.itemListElement.map(i => i.position), [1, 2, 3]);
  }
});

test("every page links to the ideas in its footer", async () => {
  for (const p of pages) assert.match(await read(p.file), /<nav class="foot-nav"[\s\S]*?<a href="\/ideas"/, p.path);
});


// The docs on the site (site/docs-pages.js), from docs/*.md.

test("the user docs are on the site, and the docs about running Morse's business aren't", async () => {
  for (const d of DOCS) {
    const md = await fs.readFile(new URL(`../../docs/${d.file}`, import.meta.url), "utf8");
    const src = await read(`docs/${d.slug}/index.html`);
    const title = /^# (.+)$/m.exec(md)[1].replace(/[*_`]/g, "");
    assert.ok(src.includes(`<h1>${title.replace(/&/g, "&amp;")}</h1>`), `${d.slug} shows its heading`);
    const firstWords = md.split("\n\n").find(b => b.trim() && !b.startsWith("#")).replace(/^\s*([-*]|\d+\.)\s+/, "").replace(/[*_`[\]()]/g, "").split(/\s+/).slice(0, 4).join(" ");
    assert.ok(visible(src).replace(/\s+/g, " ").replace(/ ([,.;:])/g, "$1").includes(firstWords), `${d.slug} has its text`);
  }
  for (const gone of ["pricing", "models-and-credits"]) assert.ok(!existsSync(path.join(out, "docs", gone)), `/docs/${gone} is for the people who run Morse`);
  for (const f of contentFiles().filter(f => f.startsWith("docs/"))) assert.doesNotMatch(visible(await read(f)), /\bmargin\b|keeps 60%|what OpenAI charges/i, `${f} shows how prices were set`);
});

test("links in the docs go to the site's own pages, or show as words", () => {
  assert.equal(docLink("features.md"), "/docs/saved-features");
  assert.equal(docLink("troubleshooting.md#what-morse-doctor-checks"), "/docs/troubleshooting#what-morse-doctor-checks");
  assert.equal(docLink("#still-stuck"), "#still-stuck");
  assert.equal(docLink("models-and-credits.md"), "/pricing");
  assert.equal(docLink("pricing.md#abliterations-models"), "/pricing#abliterations-models");
  assert.equal(docLink("legal/privacy.md"), "/privacy");
  assert.equal(docLink("../cloud/README.md"), null, "developer pages aren't on the site");
  assert.equal(docLink("dev/README.md"), null);
  assert.equal(docLink("https://github.com/x/y"), null, "no GitHub links on the site");
  assert.equal(docLink("https://www.docker.com"), "https://www.docker.com");
});

test("every link written in the docs lands somewhere real on the site", async () => {
  for (const d of DOCS) {
    const src = await read(`docs/${d.slug}/index.html`);
    assert.doesNotMatch(src, /href="[^"]*\.md(#[^"]*)?"/, `${d.slug} links to a Markdown file`);
    assert.doesNotMatch(src, /href="#"/, `${d.slug} has a link to nowhere`);
    assert.doesNotMatch(visible(src), /!\[|\]\(/, `${d.slug} shows raw Markdown`);
  }
});

test("pictures in the docs are the light and dark screenshots, with their size and words", async () => {
  const sizes = JSON.parse(await fs.readFile(new URL("../../site/assets/img/docs/sizes.json", import.meta.url), "utf8"));
  let shown = 0;
  for (const d of DOCS) {
    const md = await fs.readFile(new URL(`../../docs/${d.file}`, import.meta.url), "utf8");
    const src = await read(`docs/${d.slug}/index.html`);
    const inMd = [...md.matchAll(/!\[[^\]]*\]\((screenshots\/v2\/[^)]+)\)/g)].length;
    const pics = [...src.matchAll(/<picture class="shot doc-shot">([\s\S]*?)<\/picture>/g)];
    assert.equal(pics.length, inMd, `${d.slug}: every screenshot in docs/${d.file} is shown`);
    for (const [, inner] of pics) {
      assert.match(inner, /<img src="\/assets\/img\/docs\/[a-z0-9-]+\.webp" width="\d+" height="\d+" alt="[^"]{10,}" loading="lazy"/);
      for (const [, u] of inner.matchAll(/(?:src|srcset)="([^"]+)"/g)) assert.ok(existsSync(path.join(out, u)), u);
    }
    shown += pics.length;
  }
  assert.ok(shown >= 10);
  const image = docImage(sizes);
  assert.equal(image("x", "screenshots/v2/not-made-light.png"), "", "a screenshot that wasn't made is left out");
  assert.equal(image("x", "https://example.com/a.png"), "", "only Morse's own screenshots");
  assert.match(image("The bar &quot;open&quot;", "screenshots/v2/overlay-bar-light.png"), /alt="The bar &quot;open&quot;"/, "words escaped once, not twice");
});

test("the Markdown renderer: links can be sent elsewhere or dropped, pictures are left out unless asked for", () => {
  assert.equal(inline("[a](x.md)", { link: () => null }), "a");
  assert.equal(inline("[a](x.md)", { link: () => "/x" }), '<a href="/x">a</a>');
  assert.equal(inline("[a](javascript:alert(1))", { link: h => h }), '<a href="#">a</a>)', "an unsafe address never becomes a link");
  assert.equal(inline("see ![pic](p.png) here"), "see  here");
  assert.equal(inline("![<b>](p.png)", { image: (alt, src) => `[${alt}|${src}]` }), "[&lt;b&gt;|p.png]", "the hook gets escaped words");
  const { html } = renderMarkdown("# T\n\n> quote [a](b.md)", { link: () => "/b" });
  assert.match(html, /<blockquote><p>quote <a href="\/b">a<\/a><\/p><\/blockquote>/, "quotes use the same rules");
});

// The comparisons (site/compare-pages.js).

test("each comparison is fair: when the other tool wins, the terms that apply to both, and its sources", async () => {
  assert.match(SOURCES_CHECKED, /^\d{1,2} [A-Z][a-z]+ \d{4}$/);
  for (const c of COMPARE_PAGES) {
    const src = await read(`alternatives/${c.slug}/index.html`);
    const text = visible(src).replace(/\s+/g, " ");
    assert.ok(text.includes(`Pick ${c.tool} when`) && c.better.length >= 2, `${c.slug} says when ${c.tool} is the better pick`);
    for (const b of c.better) assert.ok(text.includes(b.replace(/'/g, "'")), b);
    assert.ok(c.terms[0].length > 40 && text.includes("Good to know"), `${c.slug} says what the app's terms say`);
    assert.ok(c.sources.length >= 2);
    for (const [, u] of c.sources) { assert.match(u, /^https:\/\//); assert.doesNotMatch(u, /github\.com/i); assert.ok(src.includes(`href="${u}"`), u); }
    assert.match(src, /<table>[\s\S]*<th>Morse<\/th>/, "side by side");
    assert.ok(c.rows.some(([l]) => l === "Price"), `${c.slug} says what each costs`);
    for (const s of c.ideas) assert.ok(src.includes(`href="/ideas/${s}"`), s);
    assert.doesNotMatch(text, /Morse (doesn't|does not|won't) (break|go against|violate)/i, "never claims Morse is exempt from the app's terms");
  }
  const index = await read("alternatives/index.html");
  for (const c of COMPARE_PAGES) assert.ok(index.includes(`href="/alternatives/${c.slug}"`), c.slug);
});

// For AI assistants.

test("/llms-full.txt has the words of every indexed page, and no page code", async () => {
  const full = await read("llms-full.txt");
  for (const p of pages.filter(p => p.indexed)) assert.ok(full.includes(`Source: ${p.url}\n`), p.url);
  for (const p of pages.filter(p => !p.indexed)) assert.ok(!full.includes(`Source: ${p.url}\n`), `${p.url} isn't indexed`);
  assert.doesNotMatch(full, /<\/?(a|p|div|span|li|ul|ol|h\d|section|main|img|picture|source|script|style|iframe|button|svg|table|tr|td|th|code|pre|strong|em|kbd|q|figure|figcaption)\b[^>]*>/i, "no HTML tags");
  assert.doesNotMatch(full, /Or with your agent|Install Morse for me/, "no button labels or what they copy");
  assert.ok(full.includes("Translate Spotify lyrics as the song plays") && full.includes("Getting started"));
  assert.ok(Buffer.byteLength(full) < 400_000, `llms-full.txt is ${Buffer.byteLength(full)} bytes`);
  const llms = await read("llms.txt");
  assert.ok(llms.includes(`${SITE.url}llms-full.txt`));
  for (const h of ["## Ideas: features to add, app by app", "## Docs", "## Morse compared to other tools", "## Optional"]) assert.ok(llms.includes(h), h);
  assert.ok(llms.indexOf("## Optional") > llms.indexOf("## Contact"), "the terms and privacy come last");
});

test("htmlToText keeps headings, lists and words, and drops code, buttons and hidden text", () => {
  const t = htmlToText('<header>top</header><main><h1>Hi</h1><p>One &amp; two</p><ul><li>a</li><li>b</li></ul><button>Copy</button><span class="visually-hidden">hidden</span><script>x()</script><iframe src="/demo/x.html"></iframe></main><footer>foot</footer>');
  assert.equal(t, "## Hi\n\nOne & two\n\n- a\n- b");
});

test("every idea page answers searches people make, and no two pages answer the same one", () => {
  const seen = new Map();
  for (const p of IDEA_PAGES) {
    assert.ok(Array.isArray(p.searches) && p.searches.length >= 1, `${p.slug} names the searches it answers`);
    for (const q of p.searches) {
      assert.match(q, /^[a-z0-9 '+&.-]+$/, `${p.slug}: "${q}" is written the way people type`);
      assert.ok(!seen.has(q), `"${q}" is on both ${seen.get(q)} and ${p.slug}`);
      seen.set(q, p.slug);
    }
    assert.ok(["all", "mac", "windows"].includes(p.os), p.slug);
    assert.ok(p.parts.length >= 1 && p.parts.every(([k, t]) => ["app", "server", "data"].includes(k) && t.length > 15), `${p.slug} says what you get`);
    assert.ok(p.notes.length >= 1, `${p.slug} has notes of its own`);
  }
});

test("no idea page reads like another with the app name swapped", () => {
  const words = s => new Set(s.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(w => w.length > 3));
  const own = p => words([p.lead, p.request, ...p.parts.map(x => x[1]), ...p.notes].join(" ").replaceAll(p.app.toLowerCase(), ""));
  const all = IDEA_PAGES.map(p => [p.slug, own(p)]);
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const [a, A] = all[i], [b, B] = all[j];
    const shared = [...A].filter(w => B.has(w)).length / Math.min(A.size, B.size);
    assert.ok(shared < 0.6, `${a} and ${b} share ${Math.round(shared * 100)}% of their words`);
  }
});

test("each app on /ideas has its own heading, and every idea page is listed under its app", async () => {
  const hub = await read("ideas/index.html");
  for (const p of IDEA_PAGES) {
    const id = `app-${p.app.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
    const section = hub.split(`id="${id}"`)[1]?.split("<h3")[0] ?? "";
    assert.ok(section.includes(`href="/ideas/${p.slug}"`), `${p.slug} is under ${p.app}`);
  }
});

test("no keywords tag (search engines ignore it), and the home page's description fits in a search result", async () => {
  for (const p of pages) assert.doesNotMatch(await read(p.file), /<meta name="keywords"/i, p.path);
  const home = await read("index.html");
  const desc = /<meta name="description" content="([^"]*)"/.exec(home)[1];
  assert.ok(desc.length <= 160, `${desc.length} characters`);
  assert.match(desc, /any app/i, "says what Morse does in the words people search");
});
