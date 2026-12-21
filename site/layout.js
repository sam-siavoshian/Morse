// The frame every page shares: <head>, the top bar and the footer.

import { SITE } from "./config.js";
import { escapeHtml as esc } from "./markdown.js";
import { markSvg } from "./mark.js";
import { osIcon } from "./os.js";

export const OG_IMAGE = { path: "assets/og-image.jpg", width: 1200, height: 630, alt: "Morse: add any feature to any app on Mac, Windows and Linux, with live UI, 60fps vision, audio, virtual mic and a private local server." };

const SEO_KEYWORDS = [
  "Morse", "modify any app with AI", "add features to any app", "malleable software",
  "macOS", "Windows", "Linux", "Electron", "native apps", ".NET", "Java", "Qt",
  "Canvas", "WebGL", "terminals", "3D games", "60fps OCR", "live screen vision",
  "virtual microphone", "virtual camera", "virtual MIDI", "multi-app automation",
  "local AI", "Ollama", "SQLite", "WebSockets",
].join(", ");

const mark = markSvg({ size: 20 });

const NAV = [
  { href: "/#demos", label: "Demos", wide: true },
  { href: "/pricing", label: "Pricing", key: "pricing" },
];

// The Download button carries the logo of the visitor's computer.
// The visitor's computer picks one of these; site.js shows it. Without the
// script, Apple's shows.
const GLYPHS = [["apple", "mac"], ["windows", "windows"], ["linux", "linux"]]
  .map(([icon, os]) => osIcon(icon, 16, `data-os-glyph="${os}"${os === "mac" ? "" : " hidden"}`)).join("");

// Structured data (schema.org JSON-LD) that tells search engines and AI
// assistants what a page is about. "<" is escaped so nothing in it can close
// the script tag.
export function jsonLd(data) {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>\n`;
}

export function page({ path, title, description, body, current, version, scripts = [], structured = [] }) {
  const url = SITE.url + path.replace(/^\//, "");
  const v = version ? `?v=${version}` : "";
  const nav = NAV.map(n => `<a class="nav-link${n.wide ? " wide" : ""}" href="${n.href}"${n.key && n.key === current ? ' aria-current="page"' : ""}>${n.label}</a>`).join("");
  const year = new Date().getUTCFullYear();
  const email = SITE.contactEmail ? `<a href="mailto:${esc(SITE.contactEmail)}">${esc(SITE.contactEmail)}</a>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="keywords" content="${esc(SEO_KEYWORDS)}">
<link rel="canonical" href="${url}">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fbfbfb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b0b0c" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:locale" content="en_US">
<meta property="og:site_name" content="${SITE.name}">
<meta property="og:url" content="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:image" content="${SITE.url}${OG_IMAGE.path}">
<meta property="og:image:width" content="${OG_IMAGE.width}">
<meta property="og:image:height" content="${OG_IMAGE.height}">
<meta property="og:image:alt" content="${esc(OG_IMAGE.alt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${SITE.url}${OG_IMAGE.path}">
<link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<link rel="preload" as="font" type="font/woff2" href="/assets/fonts/inter-regular.woff2" crossorigin>
<link rel="preload" as="font" type="font/woff2" href="/assets/fonts/interdisplay-semibold.woff2" crossorigin>
<link rel="stylesheet" href="/assets/site.css${v}">
<script src="/assets/site.js${v}" defer></script>
${scripts.map(s => `<script type="module" src="/assets/${esc(s)}${v}"></script>\n`).join("")}${structured.map(jsonLd).join("")}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="nav">
  <div class="wrap">
    <div class="nav-bar">
      <a class="brand" href="/" aria-label="Morse home">${mark}<span>Morse</span></a>
      <nav class="nav-links" aria-label="Main">${nav}</nav>
      <a class="nav-download" href="/download"${current === "download" ? ' aria-current="page"' : ""}>${GLYPHS}<span>Download</span></a>
    </div>
  </div>
</header>
<main id="main">
${body}
</main>
<footer class="foot">
  <div class="wrap foot-row">
    <a class="brand" href="/" aria-label="Morse home">${mark}<span>Morse</span></a>
    <nav class="foot-nav" aria-label="Footer">
      <a href="/pricing">Pricing</a>
      <a href="/download">Download</a>
      <a href="/ideas"${current === "ideas" ? ' aria-current="page"' : ""}>Ideas</a>
      <a href="/docs"${current === "docs" ? ' aria-current="page"' : ""}>Docs</a>
      <a href="/alternatives"${current === "alternatives" ? ' aria-current="page"' : ""}>Compare</a>
      <a href="/terms">Terms</a>
      <a href="/privacy">Privacy</a>
      ${email}
    </nav>
    <p class="foot-small">© ${year} Morse</p>
  </div>
</footer>
</body>
</html>
`;
}

// A screenshot that follows the light or dark theme of the visitor.
// `narrow` ({ name, width, height }) is a tighter crop shown on phones.
export function shot({ name, alt, width, height, themed = true, eager = false, className = "", narrow = null }) {
  const load = eager ? 'fetchpriority="high"' : 'loading="lazy"';
  const file = (n, theme) => (themed ? `/assets/img/${n}-${theme}.webp` : `/assets/img/${n}.webp`);
  const PHONE = "(max-width: 640px)";
  const DARK = "(prefers-color-scheme: dark)";
  const sources = [];
  if (narrow) {
    const size = `width="${narrow.width}" height="${narrow.height}"`;
    if (themed) sources.push(`<source srcset="${file(narrow.name, "dark")}" media="${PHONE} and ${DARK}" ${size}>`);
    sources.push(`<source srcset="${file(narrow.name, "light")}" media="${PHONE}" ${size}>`);
  }
  if (themed) sources.push(`<source srcset="${file(name, "dark")}" media="${DARK}">`);
  return `<picture class="shot ${className}">${sources.join("")}<img src="${file(name, "light")}" width="${width}" height="${height}" alt="${esc(alt)}" ${load} decoding="async"></picture>`;
}
