const api = morse.backend('daybook-archive');
const list = document.getElementById('entries');
const h2 = document.querySelector('main h2');
if (!list || !h2) return;
const wrap = morse.el ? null : null;
const box = document.createElement('div'); box.className = 'dba-search';
const input = document.createElement('input'); input.type = 'search'; input.placeholder = 'Search all past entries…';
const note = document.createElement('div'); note.className = 'dba-note';
const out = document.createElement('ul'); out.className = 'dba-results';
box.append(input, note, out);
h2.parentNode.insertBefore(box, h2);
const seen = new Set();
async function archive(items) {
  const fresh = items.filter((e) => e.id != null && e.text && !seen.has(e.id + '|' + e.text));
  if (!fresh.length) return;
  const r = await api.post('/sync', { entries: fresh });
  if (r.ok) fresh.forEach((e) => seen.add(e.id + '|' + e.text));
}
function fromDom() {
  return Array.from(list.querySelectorAll('li[data-id]')).map((li) => ({ id: li.dataset.id, at: li.querySelector('time')?.dateTime || '', text: li.querySelector('p')?.textContent || '' }));
}
async function backfill() { try { const r = await fetch('/api/entries'); archive(await r.json()); } catch (e) {} }
const obs = new MutationObserver(() => archive(fromDom()));
obs.observe(list, { childList: true, subtree: true });
backfill(); archive(fromDom());
function hl(text, terms) {
  const frag = document.createDocumentFragment();
  const re = new RegExp('(' + terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'ig');
  text.split(re).forEach((part, i) => { if (i % 2) { const m = document.createElement('mark'); m.textContent = part; frag.append(m); } else frag.append(part); });
  return frag;
}
let timer, token = 0;
async function run() {
  const q = input.value.trim(); const my = ++token;
  out.replaceChildren(); note.textContent = '';
  if (!q) return;
  await archive(fromDom());
  const r = await api.get('/search?q=' + encodeURIComponent(q));
  if (my !== token) return;
  const rows = (r.ok && r.body && r.body.results) || [];
  note.textContent = rows.length ? rows.length + ' match' + (rows.length > 1 ? 'es' : '') : 'No matching entries.';
  const terms = q.split(/\s+/);
  rows.forEach((e) => { const li = document.createElement('li'); const t = document.createElement('time'); t.textContent = e.at ? new Date(e.at).toLocaleString() : ''; const p = document.createElement('p'); p.append(hl(e.text, terms)); li.append(t, p); out.append(li); });
}
input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 200); });
morse.onRevert && morse.onRevert(() => { obs.disconnect(); box.remove(); });
