#!/usr/bin/env node
// A stand-in website for the end-to-end run: "Daybook", a small journal page.
// You write an entry and post it; the site keeps entries in memory and shows
// only the five most recent, with no search. That gap is what the person asks
// Morse to fill. Nothing here knows about Morse.
//
//   node demo/e2e-real/site/server.mjs [port]     prints the URL it serves

import http from "node:http";

const entries = [];   // { id, text, at }
let seq = 0;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Daybook</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; --ink:#1f2328; --muted:#6b7280; --line:#e5e7eb; --accent:#2f6f4f; }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.5 system-ui, sans-serif; color:var(--ink); background:#faf9f6; }
  header { padding:20px 32px; border-bottom:1px solid var(--line); background:#fff; display:flex; align-items:baseline; gap:12px; }
  header h1 { margin:0; font-size:22px; }
  header span { color:var(--muted); font-size:14px; }
  main { max-width:720px; margin:24px auto; padding:0 24px; }
  form { display:flex; flex-direction:column; gap:8px; background:#fff; border:1px solid var(--line); border-radius:10px; padding:16px; }
  textarea { font:inherit; min-height:80px; padding:10px; border:1px solid var(--line); border-radius:8px; resize:vertical; }
  form button { align-self:flex-end; font:inherit; padding:8px 18px; border:0; border-radius:8px; background:var(--accent); color:#fff; cursor:pointer; }
  h2 { font-size:15px; color:var(--muted); font-weight:600; margin:28px 0 8px; }
  ol#entries { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }
  ol#entries li { background:#fff; border:1px solid var(--line); border-radius:10px; padding:12px 16px; }
  ol#entries time { display:block; color:var(--muted); font-size:13px; }
  .empty { color:var(--muted); }
</style></head>
<body>
  <header><h1>Daybook</h1><span>a few lines a day</span></header>
  <main>
    <form id="compose">
      <textarea id="text" name="text" placeholder="What happened today?" required></textarea>
      <button type="submit" id="post">Post</button>
    </form>
    <h2>Recent entries <small>(the five newest)</small></h2>
    <ol id="entries"><li class="empty">Nothing yet.</li></ol>
  </main>
<script>
  const list = document.getElementById("entries");
  function render(items) {
    list.replaceChildren(...(items.length ? items.map((e) => {
      const li = document.createElement("li");
      li.dataset.id = e.id;
      const t = document.createElement("time");
      t.dateTime = e.at; t.textContent = new Date(e.at).toLocaleString();
      const p = document.createElement("p"); p.style.margin = "4px 0 0"; p.textContent = e.text;
      li.append(t, p);
      return li;
    }) : [Object.assign(document.createElement("li"), { className: "empty", textContent: "Nothing yet." })]));
  }
  async function load() { render(await (await fetch("/api/entries")).json()); }
  document.getElementById("compose").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const box = document.getElementById("text");
    const text = box.value.trim();
    if (!text) return;
    await fetch("/api/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
    box.value = "";
    await load();
  });
  load();
</script>
</body></html>`;

export function createSite() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(PAGE);
    }
    // A few plain reading pages, so there are real tabs to keep open.
    const read = /^\/read\/([a-z0-9-]{1,40})$/.exec(url.pathname);
    if (req.method === "GET" && read) {
      const title = read[1].replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:18px/1.6 Georgia,serif;max-width:640px;margin:48px auto;padding:0 24px"><h1>${title}</h1><p>A page to read later: ${title.toLowerCase()}.</p></body>`);
    }
    if (url.pathname === "/api/entries" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(entries.slice(-5).reverse()));
    }
    if (url.pathname === "/api/entries" && req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      let text = "";
      try { text = String(JSON.parse(body).text || "").slice(0, 4000); } catch {}
      if (!text.trim()) { res.writeHead(400); return res.end(); }
      const e = { id: ++seq, text: text.trim(), at: new Date().toISOString() };
      entries.push(e);
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify(e));
    }
    res.writeHead(404); res.end();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = createSite();
  srv.listen(Number(process.argv[2]) || 0, "127.0.0.1", () => console.log(`http://127.0.0.1:${srv.address().port}/`));
}
