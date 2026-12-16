// The frame every page shares: <head>, the top bar and the footer.

import { SITE } from "./config.js";
import { escapeHtml as esc } from "./markdown.js";
import { markSvg } from "./mark.js";

export const OG_IMAGE = { path: "assets/og-image.png", width: 1200, height: 630, alt: "Morse: add the features your apps are missing. The Morse Features list over Excalidraw, with a board archive that has a server part." };

const mark = markSvg({ size: 20 });

const NAV = [
  { href: "/#demos", label: "Demos", wide: true },
  { href: "/pricing", label: "Pricing", key: "pricing" },
];

// The Download button carries the logo of the visitor's computer (site.js
// swaps it on Windows and Linux; without the script it stays Apple's).
const APPLE = `<svg class="os-glyph" data-os-glyph viewBox="0 0 17 20" width="14" height="16" aria-hidden="true"><path fill="currentColor" d="M14.06 10.62c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.78-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-2.99-.79-1.54.02-2.96.9-3.75 2.27-1.6 2.78-.41 6.89 1.15 9.14.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.78.74 2.99.72 1.24-.02 2.02-1.12 2.77-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.4-.92-2.42-3.66ZM11.78 3.86c.63-.77 1.06-1.83.94-2.89-.91.04-2.01.61-2.66 1.37-.58.67-1.09 1.76-.96 2.8 1.02.08 2.05-.51 2.68-1.28Z"/></svg>`;

export function page({ path, title, description, body, current, version, scripts = [] }) {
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
<link rel="canonical" href="${url}">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#fbfbfb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b0b0c" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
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
${scripts.map(s => `<script type="module" src="/assets/${esc(s)}${v}"></script>\n`).join("")}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="nav">
  <div class="wrap">
    <div class="nav-bar">
      <a class="brand" href="/" aria-label="Morse home">${mark}<span>Morse</span></a>
      <nav class="nav-links" aria-label="Main">${nav}</nav>
      <a class="nav-download" href="/download"${current === "download" ? ' aria-current="page"' : ""}>${APPLE}<span>Download</span></a>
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
