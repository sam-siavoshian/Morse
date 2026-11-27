// The public website (site/): builds it into a temporary folder and checks
// the pages, links, titles, descriptions and wording.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "../../site/build.js";
import { SITE, PRICING } from "../../site/config.js";
import { renderMarkdown } from "../../site/markdown.js";

let out;
const PAGES = ["index.html", "pricing/index.html", "download/index.html", "terms/index.html", "privacy/index.html"];
const html = {};

before(async () => {
  out = await fs.mkdtemp(path.join(os.tmpdir(), "morse-site-"));
  await build({ out });
  for (const p of [...PAGES, "404.html"]) html[p] = await fs.readFile(path.join(out, p), "utf8");
});
after(async () => { await fs.rm(out, { recursive: true, force: true }); });

const visibleText = src => src
  .replace(/<!doctype[^>]*>/i, "")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&[a-z#0-9]+;/gi, " ");

// Text people read, plus alt text and meta content.
const wording = src => visibleText(src) + " " + [...src.matchAll(/(?:alt|content|aria-label|title)="([^"]*)"/g)].map(m => m[1]).join(" ");

test("every page is built, with the sitemap and robots.txt", () => {
  for (const p of [...PAGES, "404.html", "sitemap.xml", "robots.txt", "assets/site.css", "assets/og-image.png"]) {
    assert.ok(existsSync(path.join(out, p)), `${p} is missing`);
  }
});

test("each page has its own title, a description and link previews", () => {
  const titles = new Set();
  for (const p of PAGES) {
    const title = /<title>([^<]+)<\/title>/.exec(html[p])?.[1]?.trim();
    const desc = /<meta name="description" content="([^"]+)">/.exec(html[p])?.[1]?.trim();
    assert.ok(title, `${p} has no title`);
    assert.ok(desc && desc.length >= 50 && desc.length <= 170, `${p} description should be 50 to 170 characters: ${desc}`);
    assert.ok(!titles.has(title), `${p} repeats the title ${title}`);
    titles.add(title);
    assert.match(html[p], /<meta property="og:image" content="https:\/\/[^"]+\/assets\/og-image\.png">/, `${p} has no og:image`);
    assert.match(html[p], /<link rel="canonical" href="https:\/\//, `${p} has no canonical link`);
    assert.match(html[p], /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.equal((html[p].match(/<h1[\s>]/g) || []).length, 1, `${p} should have exactly one h1`);
  }
});

test("every internal link and picture resolves", () => {
  const resolve = href => {
    const clean = decodeURIComponent(href.split("#")[0].split("?")[0]);
    const file = path.join(out, clean);
    if (existsSync(file) && statSync(file).isFile()) return true;
    return existsSync(path.join(file, "index.html")) || existsSync(file + ".html");
  };
  for (const p of [...PAGES, "404.html"]) {
    const refs = [
      ...[...html[p].matchAll(/(?:href|src)="([^"]+)"/g)].map(m => m[1]),
      ...[...html[p].matchAll(/srcset="([^"]+)"/g)].flatMap(m => m[1].split(",").map(s => s.trim().split(/\s+/)[0])),
    ];
    for (const ref of refs) {
      if (/^(https?:|mailto:)/.test(ref)) {
        assert.ok(!/github\.com/i.test(ref), `${p} links to ${ref}`);
        continue;
      }
      assert.ok(ref.startsWith("/") || ref.startsWith("#"), `${p}: use site-absolute links, not ${ref}`);
      if (ref.startsWith("#")) continue;
      assert.ok(resolve(ref), `${p} links to ${ref}, which is not built`);
      const hash = ref.split("#")[1];
      if (hash) {
        const target = ref.split("#")[0] === "/" ? html["index.html"] : html[p];
        assert.match(target, new RegExp(`id="${hash}"`), `${p} links to ${ref}, which has no #${hash}`);
      }
    }
  }
});

test("every picture has alt text", () => {
  for (const p of PAGES) {
    for (const m of html[p].matchAll(/<img\b[^>]*>/g)) {
      assert.match(m[0], /alt="[^"]{10,}"/, `${p}: ${m[0].slice(0, 80)} needs real alt text`);
    }
  }
});

const BANNED = [
  [/open[\s-]?source/i, "open source"],
  [/\bMIT\b/, "MIT"],
  [/star (us )?on github/i, "star on GitHub"],
  [/github/i, "GitHub"],
  [/revolutionary/i, "revolutionary"],
  [/supercharg/i, "supercharge"],
  [/\bunlock/i, "unlock"],
  [/seamless/i, "seamless"],
  [/effortless/i, "effortless"],
  [/\bmagic/i, "magic"],
  [/remov\w* (the |a |any )?paywall/i, "remove paywalls"],
  [/premium features/i, "premium features"],
  [/(?<!anti-)\bcheat/i, "cheats"],
  [/\bcrack/i, "cracks"],
  [/\bbypass/i, "bypass"],
  [/\bhack/i, "hack"],
];

test("the wording keeps to the rules: no banned words, no exclamation marks", () => {
  for (const p of [...PAGES, "404.html"]) {
    const words = wording(html[p]);
    for (const [re, name] of BANNED) assert.ok(!re.test(words), `${p} says "${name}": ${words.match(re)?.[0]}`);
    assert.ok(!visibleText(html[p]).includes("!"), `${p} has an exclamation mark`);
  }
});

test("prices come from site/config.js", () => {
  const page = visibleText(html["pricing/index.html"]).replace(/\s+/g, " ");
  for (const plan of PRICING.plans) {
    assert.ok(page.includes(plan.name), `${plan.name} missing`);
    assert.ok(page.includes(`$${plan.price}`), `$${plan.price} missing`);
    assert.ok(page.includes(`${plan.credits.toLocaleString("en-US")} credits`), `${plan.credits} credits missing`);
  }
  for (const pack of PRICING.packs) assert.ok(page.includes(`$${pack.price}`) && page.includes(`${pack.credits.toLocaleString("en-US")} credits`));
  assert.ok(page.includes(`1 credit is $${PRICING.creditValue.toFixed(2)}`));
});

test("sitemap and robots list the pages", async () => {
  const sitemap = await fs.readFile(path.join(out, "sitemap.xml"), "utf8");
  for (const u of ["", "pricing", "download", "terms", "privacy"]) assert.ok(sitemap.includes(`<loc>${SITE.url}${u}</loc>`), `sitemap misses /${u}`);
  const robots = await fs.readFile(path.join(out, "robots.txt"), "utf8");
  assert.ok(robots.includes(`Sitemap: ${SITE.url}sitemap.xml`));
  assert.match(html["404.html"], /<meta name="robots" content="noindex">/);
});

test("the legal pages render the Markdown in docs/legal", async () => {
  for (const name of ["terms", "privacy"]) {
    const md = await fs.readFile(new URL(`../../docs/legal/${name}.md`, import.meta.url), "utf8");
    const { title } = renderMarkdown(md);
    if (title) assert.ok(html[`${name}/index.html`].includes(`<h1>${title.replace(/&/g, "&amp;")}</h1>`), `${name} page lacks its heading`);
    const firstPara = md.split("\n\n").find(b => b.trim() && !b.startsWith("#"));
    const words = firstPara.replace(/^>\s*/gm, "").replace(/[*_`[\]()]/g, "").split(/\s+/).slice(0, 4).join(" ");
    assert.ok(visibleText(html[`${name}/index.html`]).replace(/\s+/g, " ").includes(words), `${name} page lacks "${words}"`);
  }
});

test("the Markdown renderer covers what legal documents use, and escapes HTML", () => {
  const { html: out, title, headings } = renderMarkdown([
    "# Terms of service",
    "",
    "Last updated: **1 December 2026**. See [privacy](/privacy).",
    "",
    "## 1. Who we are",
    "",
    "- one",
    "- two with `code`",
    "  - nested",
    "",
    "1. first",
    "2. second",
    "",
    "| Plan | Price |",
    "|---|---|",
    "| Starter | $10 |",
    "",
    "> A quote",
    "",
    "<script>alert(1)</script>",
  ].join("\n"));
  assert.equal(title, "Terms of service");
  assert.deepEqual(headings.map(h => h.id), ["1-who-we-are"]);
  assert.match(out, /<strong>1 December 2026<\/strong>/);
  assert.match(out, /<a href="\/privacy">privacy<\/a>/);
  assert.match(out, /<ul><li>one<\/li><li>two with <code>code<\/code><ul><li>nested<\/li><\/ul><\/li><\/ul>/);
  assert.match(out, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(out, /<td>Starter<\/td><td>\$10<\/td>/);
  assert.match(out, /<blockquote><p>A quote<\/p><\/blockquote>/);
  assert.ok(!out.includes("<script>"));
  assert.match(out, /&lt;script&gt;/);
});
