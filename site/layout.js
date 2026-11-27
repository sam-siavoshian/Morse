// The frame every page shares: <head>, the top bar and the footer.

import { SITE } from "./config.js";
import { escapeHtml as esc } from "./markdown.js";

export const OG_IMAGE = { path: "assets/og-image.png", width: 1200, height: 630, alt: "Morse: add the features your apps are missing. The Morse Features list over Excalidraw, with a board archive that has a server part." };

const mark = `<svg class="mark" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false">${
  [[0, 0, 1], [1, 0, .55], [2, 0, .3], [0, 1, .55], [1, 1, 1], [2, 1, .55], [0, 2, .3], [1, 2, .55], [2, 2, 1]]
    .map(([x, y, o]) => `<rect x="${x * 6 + 1}" y="${y * 6 + 1}" width="4" height="4" rx="1" fill="currentColor" opacity="${o}"/>`).join("")
}</svg>`;

const NAV = [
  { href: "/#how", label: "How it works", wide: true },
  { href: "/#faq", label: "FAQ", wide: true },
  { href: "/pricing", label: "Pricing", key: "pricing" },
];

export function page({ path, title, description, body, current, version }) {
  const url = SITE.url + path.replace(/^\//, "");
  const v = version ? `?v=${version}` : "";
  const nav = NAV.map(n => `<a href="${n.href}"${n.wide ? ' class="wide"' : ""}${n.key && n.key === current ? ' aria-current="page"' : ""}>${n.label}</a>`).join("");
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
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <div class="wrap top-bar">
    <a class="brand" href="/" aria-label="Morse home">${mark}<span>Morse</span></a>
    <nav class="top-nav" aria-label="Main">${nav}</nav>
    <a class="btn btn-primary btn-sm" href="/download"${current === "download" ? ' aria-current="page"' : ""}>Download</a>
  </div>
</header>
<main id="main">
${body}
</main>
<footer class="foot">
  <div class="wrap foot-grid">
    <div class="foot-brand">${mark}<span>Morse</span><p>Add the features your apps are missing.</p></div>
    <nav class="foot-nav" aria-label="Footer">
      <a href="/#how">How it works</a>
      <a href="/pricing">Pricing</a>
      <a href="/download">Download</a>
      <a href="/#faq">FAQ</a>
      <a href="/terms">Terms</a>
      <a href="/privacy">Privacy</a>
      ${email}
    </nav>
  </div>
  <div class="wrap foot-small"><p>© ${year} Morse. Morse works only on apps on your own computer.</p></div>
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
