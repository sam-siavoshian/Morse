// A small Markdown renderer for the legal pages and the docs (/docs). It
// covers what those documents use: headings, paragraphs, lists (nested by
// indent), quotes, code, tables, rules, links, pictures, bold, italic and
// inline code. Raw HTML in the source is escaped, not passed through.
//
// opts.link(href): the address a link should go to on the site, or null to
// show its words without a link. opts.image(alt, src): the HTML for a
// picture, or "" to leave it out. Both get text that is already escaped.
// Without them, links keep their address (only safe kinds) and pictures are
// left out.

export const escapeHtml = s => String(s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function slug(text) {
  return text.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, "")
    .replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").replace(/-+/g, "-") || "section";
}

const SAFE_HREF = /^(https?:|mailto:|\/|#|\.)/;

export function inline(src, opts = {}) {
  const codes = [];
  let s = src.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = escapeHtml(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => (opts.image ? opts.image(alt, src) : ""));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
    const to = opts.link ? opts.link(href) : href;
    if (to === null) return text;
    return `<a href="${SAFE_HREF.test(to) ? to : "#"}">${text}</a>`;
  });
  s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>").replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[i])}</code>`);
}

const isTableSep = line => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
const cells = line => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

// Returns { html, title, headings }. title is the first level-1 heading;
// it is left out of html so the page can show it in its own header.
export function renderMarkdown(md, opts = {}) {
  const inl = text => inline(text, opts);
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const headings = [];
  const used = new Set();
  let title = null;
  let i = 0;

  const paragraphEnds = l => !l.trim() || /^(#{1,6}\s|>|```|\s*([-*+]|\d+[.)])\s|\s*(-{3,}|\*{3,})\s*$)/.test(l);

  function list(start) {
    const baseIndent = LIST.exec(lines[start])[1].length;
    const ordered = /\d/.test(LIST.exec(lines[start])[2]);
    const items = [];
    let j = start;
    while (j < lines.length) {
      const m = LIST.exec(lines[j]);
      if (m && m[1].length === baseIndent && /\d/.test(m[2]) === ordered) {
        items.push({ text: [m[3]], sub: [] });
        j++;
      } else if (m && m[1].length > baseIndent && items.length) {
        const [html, next] = list(j);
        items[items.length - 1].sub.push(html);
        j = next;
      } else if (lines[j].trim() && /^\s+/.test(lines[j]) && items.length && !m) {
        items[items.length - 1].text.push(lines[j].trim());
        j++;
      } else if (!lines[j].trim() && j + 1 < lines.length && LIST.exec(lines[j + 1]) && LIST.exec(lines[j + 1])[1].length >= baseIndent) {
        j++;
      } else break;
    }
    const tag = ordered ? "ol" : "ul";
    const html = `<${tag}>${items.map(it => `<li>${inl(it.text.join(" "))}${it.sub.join("")}</li>`).join("")}</${tag}>`;
    return [html, j];
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    let m;
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      const level = m[1].length;
      const text = inl(m[2]);
      if (level === 1 && title === null) { title = m[2].replace(/[*_`]/g, ""); i++; continue; }
      let id = slug(m[2]);
      while (used.has(id)) id += "-2";
      used.add(id);
      const lvl = Math.min(Math.max(level, 2), 4);
      headings.push({ level: lvl, id, text: m[2] });
      out.push(`<h${lvl} id="${id}">${text}</h${lvl}>`);
      i++;
    } else if (/^```/.test(line)) {
      const body = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push("<hr>");
      i++;
    } else if (/^>/.test(line)) {
      const body = [];
      while (i < lines.length && /^>/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ""));
      out.push(`<blockquote>${renderMarkdown(body.join("\n"), opts).html}</blockquote>`);
    } else if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(`<div class="table-wrap"><table><thead><tr>${head.map(c => `<th>${inl(c)}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inl(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
    } else if (LIST.test(line)) {
      const [html, next] = list(i);
      out.push(html);
      i = next;
    } else {
      const body = [line.trim()];
      i++;
      while (i < lines.length && !paragraphEnds(lines[i])) body.push(lines[i++].trim());
      out.push(`<p>${inl(body.join(" "))}</p>`);
    }
  }
  return { html: out.join("\n"), title, headings };
}
