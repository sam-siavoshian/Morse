// The app's look, read from its live page in one pass, so a part Morse adds
// can match it exactly: the app's CSS variables (grouped), the colours it
// really uses for text, surfaces, borders and accents (each with the variable
// that holds it, so a part writes var(--x) and follows the app's theme when it
// changes), its type, radii, spacing and shadows, light or dark, and the
// app's own classes for buttons, inputs, links and rows, to reuse as they are.
//
// pageTheme runs inside the page (serialised with toString), so it must stay
// self-contained. Read-only: it adds one hidden element for colour parsing
// and removes it before it returns.

export function pageTheme(opts) {
  const o = opts || {};
  const root = (o.root && document.querySelector(o.root)) || document.body || document.documentElement;
  const SAMPLE = Math.max(100, Math.min(Number(o.sample) || 1500, 5000));
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute!important;width:0!important;height:0!important;overflow:hidden!important;visibility:hidden!important";
  (document.body || document.documentElement).appendChild(probe);

  const norm = (c) => { probe.style.color = ""; probe.style.color = c; const v = probe.style.color ? getComputedStyle(probe).color : null; return v; };
  const transparent = (c) => !c || c === "transparent" || /rgba\([^)]*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);
  const isColor = (v) => /^(#|rgb|hsl|hwb|lab|lch|oklab|oklch|color\()/i.test(v) || /^[a-z]+$/i.test(v) && v !== "inherit" && v !== "initial" && v !== "none" && v !== "auto" && !!norm(v) && v.length < 25;
  const count = (m, k, n = 1) => { if (k) m.set(k, (m.get(k) || 0) + n); };
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const rgb = (c) => { const m = String(c).match(/rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/); return m ? [+m[1], +m[2], +m[3]] : null; };
  const lum = (c) => { const v = rgb(c); if (!v) return null; const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }; return 0.2126 * f(v[0]) + 0.7152 * f(v[1]) + 0.0722 * f(v[2]); };
  const sat = (c) => { const v = rgb(c); if (!v) return 0; const mx = Math.max(...v), mn = Math.min(...v); return mx === 0 ? 0 : (mx - mn) / mx; };

  // ---- CSS variables: names from the stylesheets and the computed style ----
  const names = new Set();
  const scan = (rules, depth) => {
    for (const r of rules || []) {
      if (depth > 4) return;
      if (r.style) for (let i = 0; i < r.style.length; i++) if (r.style[i].startsWith("--")) names.add(r.style[i]);
      if (r.cssRules) scan(r.cssRules, depth + 1);
    }
  };
  for (const sh of document.styleSheets) { try { scan(sh.cssRules, 0); } catch { /* another origin's sheet */ } }
  const csRoot = getComputedStyle(document.documentElement), csRootEl = getComputedStyle(root);
  for (const cs of [csRoot, csRootEl]) for (let i = 0; i < cs.length; i++) if (cs[i].startsWith("--")) names.add(cs[i]);
  const vars = { colors: {}, fonts: {}, sizes: {}, other: {} };
  const byColor = new Map(); // normalised colour -> [var names]
  let nVars = 0;
  for (const n of names) {
    const v = (csRootEl.getPropertyValue(n) || csRoot.getPropertyValue(n)).trim();
    if (!v) continue;
    nVars++;
    if (isColor(v)) {
      if (Object.keys(vars.colors).length < 150) vars.colors[n] = v;
      const c = norm(v);
      if (c) { const l = byColor.get(c) || []; if (l.length < 4) l.push(n); byColor.set(c, l); }
    } else if (/font|family|typeface/i.test(n) || /,\s*(sans-serif|serif|monospace|system-ui)/.test(v)) { if (Object.keys(vars.fonts).length < 30) vars.fonts[n] = v; }
    else if (/^-?[\d.]+(px|rem|em|%|vh|vw|ms|s)?$/.test(v) || /^calc\(/.test(v)) { if (Object.keys(vars.sizes).length < 100) vars.sizes[n] = v; }
    else if (Object.keys(vars.other).length < 40 && v.length < 120) vars.other[n] = v;
  }
  const named = (c) => ({ value: c, ...(byColor.get(c) && { vars: byColor.get(c) }) });

  // ---- what the page really shows -----------------------------------------
  const text = new Map(), bg = new Map(), border = new Map(), accent = new Map(), radius = new Map(), pad = new Map(), gap = new Map(), shadow = new Map(), family = new Map(), sizes = new Map(), weights = new Map();
  const vw = innerWidth, vh = innerHeight;
  const visible = (el, b) => b.width > 0 && b.height > 0 && b.bottom > 0 && b.right > 0 && b.top < vh && b.left < vw;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let seen = 0;
  for (let el = walker.currentNode; el && seen < SAMPLE; el = walker.nextNode()) {
    if (el === probe || el.closest?.("[data-morse]")) continue;
    const b = el.getBoundingClientRect();
    if (!visible(el, b)) continue;
    seen++;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || +cs.opacity === 0) continue;
    const area = Math.min(b.width * b.height, vw * vh);
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (hasText) {
      count(text, cs.color);
      count(family, cs.fontFamily);
      count(sizes, cs.fontSize);
      count(weights, cs.fontWeight);
    }
    if (!transparent(cs.backgroundColor)) count(bg, cs.backgroundColor, Math.max(1, Math.round(area / 1000)));
    if (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none" && !transparent(cs.borderTopColor)) count(border, cs.borderTopColor);
    if (cs.borderRadius && cs.borderRadius !== "0px") count(radius, cs.borderRadius);
    if (cs.paddingTop !== "0px" || cs.paddingLeft !== "0px") count(pad, `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`);
    if (cs.gap && cs.gap !== "normal" && cs.gap !== "0px") count(gap, cs.gap);
    if (cs.boxShadow && cs.boxShadow !== "none") count(shadow, cs.boxShadow);
    // Accents: saturated colours on controls and links, text or fill.
    if (el.matches("a[href],button,[role=button],[role=tab][aria-selected=true],[aria-checked=true],input[type=checkbox],input[type=radio],[class*=active],[class*=selected],[class*=primary]")) {
      for (const c of [cs.color, cs.backgroundColor]) if (!transparent(c) && sat(c) > 0.35) count(accent, c);
    }
  }

  // ---- light or dark ----------------------------------------------------------
  let surface = null;
  for (let el = document.elementFromPoint(vw / 2, vh / 2); el; el = el.parentElement) {
    const c = getComputedStyle(el).backgroundColor;
    if (!transparent(c)) { surface = c; break; }
  }
  surface ||= top(bg, 1)[0]?.[0] || getComputedStyle(document.documentElement).backgroundColor;
  const l = lum(surface);
  const hints = [];
  for (const el of [document.documentElement, document.body]) {
    if (!el) continue;
    for (const a of el.getAttributeNames()) if (/theme|scheme|mode|appearance/i.test(a)) hints.push(`${el.tagName.toLowerCase()}[${a}=${el.getAttribute(a)}]`);
    for (const c of el.classList) if (/dark|light|theme/i.test(c)) hints.push(`${el.tagName.toLowerCase()}.${c}`);
  }
  const scheme = { mode: l == null ? "unknown" : l < 0.2 ? "dark" : "light", surface: named(surface), colorScheme: csRoot.colorScheme || "normal", prefersDark: matchMedia("(prefers-color-scheme: dark)").matches, ...(hints.length && { hints: hints.slice(0, 6) }) };

  // ---- the app's own controls ---------------------------------------------------
  const KINDS = {
    button: "button,[role=button]",
    input: "input:not([type]),input[type=text],input[type=search],input[type=email],textarea,[contenteditable=true],[role=textbox]",
    link: "a[href]",
    row: "[role=listitem],[role=row],[role=option],[role=treeitem],[role=menuitem],li",
    tab: "[role=tab]",
    heading: "h1,h2,h3,[role=heading]",
    card: "[class*=card i],[class*=tile i],[class*=panel i]",
  };
  const controls = {};
  for (const [kind, sel] of Object.entries(KINDS)) {
    const sigs = new Map();
    let n = 0;
    for (const el of root.querySelectorAll(sel)) {
      if (n++ > 400) break;
      const b = el.getBoundingClientRect();
      if (!visible(el, b) || el.closest("[data-morse]")) continue;
      const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 8).join(" ") : "";
      const key = `${el.tagName.toLowerCase()}|${cls}`;
      const s = sigs.get(key);
      if (s) { s.count++; continue; }
      const cs = getComputedStyle(el);
      const tid = el.getAttribute("data-testid") || el.getAttribute("data-test-id") || el.getAttribute("data-qa");
      sigs.set(key, {
        count: 1,
        tag: el.tagName.toLowerCase(),
        ...(cls && { classes: cls }),
        ...(tid && { testid: tid }),
        ...(el.getAttribute("role") && { role: el.getAttribute("role") }),
        text: (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().slice(0, 40),
        style: {
          color: named(cs.color), background: transparent(cs.backgroundColor) ? "transparent" : named(cs.backgroundColor),
          font: `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily.split(",")[0]}`,
          radius: cs.borderRadius, padding: cs.padding, height: Math.round(b.height) + "px",
          ...(parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none" && { border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}` }),
          ...(cs.boxShadow !== "none" && { shadow: cs.boxShadow }),
        },
      });
    }
    const list = [...sigs.values()].sort((a, b) => b.count - a.count).slice(0, 3);
    if (list.length) controls[kind] = list;
  }

  // ---- type ---------------------------------------------------------------------
  const bodyCs = getComputedStyle(document.body || document.documentElement);
  const typeScale = top(sizes, 8).map(([s, n]) => ({ size: s, uses: n })).sort((a, b) => parseFloat(b.size) - parseFloat(a.size));
  const fonts = {
    body: { family: bodyCs.fontFamily, size: bodyCs.fontSize, lineHeight: bodyCs.lineHeight, color: named(bodyCs.color) },
    families: top(family, 4).map(([f, n]) => ({ family: f, uses: n })),
    scale: typeScale,
    weights: top(weights, 4).map(([w]) => w),
  };

  probe.remove();
  const list = (m, n) => top(m, n).map(([c, uses]) => ({ ...named(c), uses }));
  const out = {
    url: location.href,
    scheme,
    colors: { text: list(text, 8), surfaces: list(bg, 8), borders: list(border, 5), accents: list(accent, 5) },
    fonts,
    radii: top(radius, 5).map(([v]) => v),
    spacing: { padding: top(pad, 6).map(([v]) => v), gap: top(gap, 5).map(([v]) => v) },
    shadows: top(shadow, 3).map(([v]) => v),
    controls,
    vars: { count: nVars, ...vars },
    sampled: seen,
  };
  // A starting block of CSS in the app's own terms: its variables where it has
  // them, its literal values where it doesn't.
  const pick = (entry, fallback) => entry ? (entry.vars ? `var(${entry.vars[0]}, ${entry.value})` : entry.value) : fallback;
  const btn = controls.button?.[0]?.style;
  out.css = [
    "/* From the app's own theme (web_theme). Variables follow the app when it changes theme. */",
    ".morse-part {",
    `  color: ${pick(out.colors.text[0], "inherit")};`,
    `  background: ${pick(out.colors.surfaces[0], "transparent")};`,
    `  font: ${fonts.body.size}/${fonts.body.lineHeight} ${fonts.body.family};`,
    out.radii[0] ? `  border-radius: ${out.radii[0]};` : null,
    out.colors.borders[0] ? `  border: 1px solid ${pick(out.colors.borders[0])};` : null,
    "}",
    out.colors.accents[0] ? `.morse-part .accent { color: ${pick(out.colors.accents[0])}; }` : null,
    btn ? `/* Buttons: reuse the app's class "${controls.button[0].classes || controls.button[0].tag}" where you can; else: */` : null,
    btn ? `.morse-part button { color: ${pick(btn.color)}; background: ${btn.background === "transparent" ? "transparent" : pick(btn.background)}; border-radius: ${btn.radius}; padding: ${btn.padding}; font: ${btn.font}; }` : null,
  ].filter(Boolean).join("\n");
  return out;
}
