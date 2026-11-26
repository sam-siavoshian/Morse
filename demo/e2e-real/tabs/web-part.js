const api = morse.backend('tab-sessions');
let tabId = sessionStorage.getItem('__ts_id');
if (!tabId) { tabId = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('__ts_id', tabId); }
const beat = () => api.post('/beat', { tabId, url: location.href, title: document.title });
beat();
morse.setInterval(beat, 15000);
const onHide = () => api.post('/gone', { tabId });
addEventListener('pagehide', onHide);
addEventListener('pageshow', beat);

const host = document.createElement('div');
host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font:14px system-ui,sans-serif;';
const root = host.attachShadow({ mode: 'open' });
root.innerHTML = `
<style>
 button{font:inherit;cursor:pointer;border:0;border-radius:8px;padding:8px 12px;background:#2563eb;color:#fff}
 button.sec{background:#e5e7eb;color:#111}
 button.x{background:none;color:#b91c1c;padding:2px 6px}
 .panel{display:none;width:320px;max-height:60vh;overflow:auto;margin-bottom:8px;background:#fff;color:#111;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.2);padding:10px}
 .panel.open{display:block}
 .row{display:flex;gap:6px;align-items:center;margin:4px 0}
 .sess{border-top:1px solid #e5e7eb;padding:6px 0}
 .tabs a{display:block;color:#2563eb;text-decoration:none;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .msg{font-size:12px;color:#475569;margin:4px 0}
 h4{margin:0 0 6px}
</style>
<div class="panel" id="p"><h4>Saved tab lists</h4><div class="row"><button id="save">Save all open tabs</button></div><div class="msg" id="msg"></div><div id="list"></div></div>
<div style="text-align:right"><button id="t">📑 Tab lists</button></div>`;
document.documentElement.appendChild(host);
const $ = s => root.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const msg = t => { $('#msg').textContent = t; };

async function refresh() {
  const r = await api.get('/sessions');
  const data = JSON.parse(typeof r.body === 'string' ? r.body : new TextDecoder().decode(r.body));
  $('#list').innerHTML = data.sessions.map(s => `<div class="sess" data-id="${s.id}">
    <div class="row"><b style="flex:1">${esc(s.name)}</b><span class="msg">${s.tabs.length} tabs</span></div>
    <div class="row"><button class="sec open">Reopen all</button><button class="x del">Delete</button></div>
    <div class="tabs">${s.tabs.map(t => `<a href="${esc(t.url)}" target="_blank" rel="noopener" title="${esc(t.url)}">${esc(t.title)}</a>`).join('')}</div></div>`).join('') || '<div class="msg">No saved lists yet.</div>';
  root.__sessions = data.sessions;
}

$('#t').onclick = () => { $('#p').classList.toggle('open'); if ($('#p').classList.contains('open')) refresh(); };
$('#save').onclick = async () => {
  await beat();
  const r = await api.post('/save', {});
  const j = JSON.parse(typeof r.body === 'string' ? r.body : new TextDecoder().decode(r.body));
  msg(r.ok ? `Saved ${j.count} tabs.` : (j.error || 'Could not save.'));
  if (r.ok) refresh();
};
$('#list').onclick = async e => {
  const s = e.target.closest('.sess'); if (!s) return;
  const id = Number(s.dataset.id);
  if (e.target.classList.contains('del')) { await api.call('/sessions/' + id, { method: 'DELETE' }); refresh(); }
  if (e.target.classList.contains('open')) {
    const sess = root.__sessions.find(x => x.id === id);
    sess.tabs.forEach(t => window.open(t.url, '_blank', 'noopener'));
    msg('Opened ' + sess.tabs.length + ' tabs (if some were blocked, allow pop-ups or click the links).');
  }
};

morse.cleanup(() => { removeEventListener('pagehide', onHide); removeEventListener('pageshow', beat); host.remove(); api.post('/gone', { tabId }); });

