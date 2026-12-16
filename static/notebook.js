/* SparkForge — notebook front end (no build step, no framework). */
(() => {
'use strict';

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// repo notebooks have ids like repos/<repo>/<path>.ipynb; show just the file name
const dispName = n => { n = String(n || ''); if (!n.startsWith('repos/')) return n; return n.split('/').pop().replace(/\.ipynb$/, ''); };
const repoOf = n => (String(n || '').startsWith('repos/') ? n.split('/')[1] : null);
const uid = () => Math.random().toString(36).slice(2, 12);
const ls = {get(k, d){try{const v = localStorage.getItem(k); return v === null ? d : v}catch(e){return d}}, set(k, v){try{localStorage.setItem(k, v)}catch(e){}}};

async function api(path, opts = {}) {
  const o = {headers: {}, ...opts};
  if (o.json !== undefined) { o.body = JSON.stringify(o.json); o.headers['Content-Type'] = 'application/json'; delete o.json; }
  const res = await fetch(path, o);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || (typeof data === 'string' ? data.replace(/<[^>]+>/g, ' ').trim().slice(0, 300) : '') || res.statusText);
  return data;
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, ms);
}

function modal(title, html) {
  $('#modalTitle').textContent = title; $('#modalBody').innerHTML = html; $('#modal').hidden = false;
}
$('#modalClose').onclick = () => $('#modal').hidden = true;
$('#modal').addEventListener('mousedown', e => { if (e.target.id === 'modal') $('#modal').hidden = true; });

function fmtDuration(s) {
  if (s == null) return '';
  if (s < 1) return (s * 1000).toFixed(0) + ' ms';
  if (s < 60) return s.toFixed(2) + ' s';
  const m = Math.floor(s / 60); return m + ' m ' + Math.round(s - m * 60) + ' s';
}
const fmtTime = ts => ts ? new Date(ts * 1000).toLocaleTimeString() : '';
const fmtSize = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(1) + ' MB';

// ---------------------------------------------------------------- state
const S = {
  name: null, cells: [], selected: null, commandMode: false,
  tabs: [], closedTabs: [], active: new Map(), cluster: {},
  lineNumbers: ls.get('sf-lines', '0') === '1', runBatch: null, lastDeleted: null,
  catalogWords: [], tables: {}, dPressed: 0,
};

// ---------------------------------------------------------------- language
const LANGS = {python: 'Python', sql: 'SQL', md: 'Markdown', pip: '%pip', sh: '%sh', fs: '%fs'};
function langOf(src) {
  const m = /^\s*%(\w+)/.exec(src || '');
  if (!m) return 'python';
  const k = m[1].toLowerCase();
  if (k === 'markdown') return 'md';
  if (k === 'py' || k === 'pyspark' || k === 'python') return 'python';
  return LANGS[k] ? k : 'python';
}
function cmMode(lang) { return lang === 'sql' ? 'text/x-sparksql' : lang === 'md' ? 'markdown' : lang === 'sh' || lang === 'pip' || lang === 'fs' ? 'text/plain' : 'python'; }

// Spark SQL mode = generic SQL plus Spark keywords
if (window.CodeMirror) {
  const base = CodeMirror.resolveMode('text/x-sql');
  const kw = {}; ('select from where group by order having limit join left right full outer inner cross semi anti on as and or not in is null like rlike between case when then else end distinct union all intersect except with create replace temporary temp view table database schema if exists drop insert into overwrite values using partitioned clustered sorted buckets location options comment describe show tables databases columns functions explain extended formatted cache uncache refresh lateral explode posexplode over partition rows range unbounded preceding following current row window asc desc nulls first last true false cast struct array map interval set reset use alter add rename to merge update delete matched tblproperties analyze compute statistics pivot unpivot qualify'
  ).split(' ').forEach(k => kw[k] = true);
  CodeMirror.defineMIME('text/x-sparksql', {...base, name: 'sql', keywords: kw});
}

// ---------------------------------------------------------------- notebook list
async function loadNotebookList() {
  const {notebooks} = await api('/api/notebooks');
  const q = $('#nbSearch').value.trim().toLowerCase();
  const ul = $('#nbList');
  ul.innerHTML = notebooks.filter(n => !q || n.name.toLowerCase().includes(q)).map(n => `
    <li data-name="${esc(n.name)}" class="${n.name === S.name ? 'current' : ''}">
      <span class="ico">▤</span><span class="name">${esc(n.name)}</span>
      <button class="item-menu" title="Actions" data-menu="${esc(n.name)}">⋯</button></li>`).join('') ||
    '<li class="muted">No notebooks yet.</li>';
  return notebooks;
}
$('#nbSearch').addEventListener('input', loadNotebookList);
$('#nbList').addEventListener('click', async e => {
  const menuBtn = e.target.closest('[data-menu]');
  if (menuBtn) { e.stopPropagation(); return notebookItemMenu(menuBtn.dataset.menu, menuBtn); }
  const li = e.target.closest('li[data-name]');
  if (li) openNotebook(li.dataset.name);
});

function notebookItemMenu(name, anchor) {
  closeMenus();
  const m = document.createElement('div');
  m.className = 'dropdown open'; m.style.position = 'absolute';
  const r = anchor.getBoundingClientRect();
  m.style.left = r.left + 'px'; m.style.top = r.bottom + 'px';
  m.innerHTML = `<div class="menu"><button data-a="open">Open</button><button data-a="rename">Rename</button><button data-a="clone">Clone</button><button data-a="dl">Export .ipynb</button><hr><button data-a="del" class="danger">Move to trash</button></div>`;
  m.dataset.floating = '1';
  document.body.appendChild(m);
  m.addEventListener('click', async ev => {
    const a = ev.target.dataset.a; if (!a) return; m.remove();
    try {
      if (a === 'open') openNotebook(name);
      if (a === 'rename') { const nn = prompt('New name', dispName(name)); if (nn && nn !== dispName(name)) await renameNotebook(name, nn); }
      if (a === 'clone') { const r = await api(`/api/notebooks/${encodeURIComponent(name)}/clone`, {method: 'POST'}); await loadNotebookList(); openNotebook(r.name); }
      if (a === 'dl') location.href = `/api/notebooks/${encodeURIComponent(name)}/download`;
      if (a === 'del') await deleteNotebook(name);
    } catch (err) { toast(err.message, 4000); }
  });
}

async function createNotebook(lang = 'python') {
  const name = prompt('Notebook name', 'Untitled Notebook');
  if (!name) return;
  try {
    const r = await api('/api/notebooks', {method: 'POST', json: {name, default_language: lang}});
    await loadNotebookList(); openNotebook(r.name);
  } catch (e) { toast(e.message, 4000); }
}
$('#newNbBtn').onclick = () => createNotebook();
$('#importInput').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const fd = new FormData(); fd.append('file', f);
  try { const r = await api('/api/notebooks/import', {method: 'POST', body: fd}); await loadNotebookList(); openNotebook(r.name); toast('Imported ' + r.name); }
  catch (err) { toast(err.message, 4000); }
  e.target.value = '';
};

async function renameNotebook(oldName, newName) {
  const t = tabByName(oldName);
  if (t) await saveTab(t);
  const r = await api(`/api/notebooks/${encodeURIComponent(oldName)}/rename`, {method: 'POST', json: {name: newName}});
  if (t) {
    t.name = r.name;
    (t.cells || []).forEach(c => c.nbName = r.name);
    if (oldName === S.name) { S.name = r.name; $('#nbTitle').value = dispName(r.name); setHash(r.name); ls.set('sf-last', r.name); document.title = dispName(r.name) + ' · SparkForge'; }
    persistTabs(); renderTabs();
  }
  await loadNotebookList();
  if (window.SFGit && repoOf(r.name)) window.SFGit.refresh();
  return r.name;
}
async function deleteNotebook(name) {
  const where = repoOf(name) ? 'repos/.trash (commit the deletion in the Git view)' : 'notebooks/.trash';
  if (!confirm(`Move "${dispName(name)}" to ${where}?`)) return;
  await api(`/api/notebooks/${encodeURIComponent(name)}`, {method: 'DELETE'});
  await closeTab(name, {save: false, remember: false});
  await loadNotebookList();
  if (window.SFGit && repoOf(name)) window.SFGit.refresh();
  toast('Moved to ' + where.split(' ')[0]);
}

// Git support: save pending edits before a Git command, reload tabs whose files Git changed afterwards
async function saveTabsUnder(prefix) { for (const t of S.tabs) if (t.loaded && t.name.startsWith(prefix)) await saveTab(t); }
async function reloadTabsUnder(prefix) {
  const closed = [];
  for (const t of [...S.tabs]) {
    if (!t.name.startsWith(prefix)) continue;
    if (!t.loaded) continue;
    let nb;
    try { nb = await api('/api/notebooks/' + encodeURIComponent(t.name)); }
    catch (e) { closed.push(t.name); await closeTab(t.name, {save: false, remember: false}); toast(`Closed ${dispName(t.name)} until its conflict is resolved`, 4000); continue; }
    const same = nb.cells.length === t.cells.length && nb.cells.every((c, i) => c.source === t.cells[i].cm.getValue());
    if (same) continue;
    clearTimeout(t.saveTimer); t.dirty = false;
    for (const [id, c] of S.active) if (c.nbName === t.name) S.active.delete(id);
    const wasCurrent = t.name === S.name, prev = wasCurrent ? null : curTab();
    t.cells.forEach(c => c.cm.toTextArea && c.cm.toTextArea());
    t.el.innerHTML = '';
    stashCurrent();
    t.cells.length = 0;
    S.name = t.name; S.cells = t.cells; t.el.id = 'cells'; t.el.hidden = false;
    (nb.cells.length ? nb.cells : [{id: uid(), source: ''}]).forEach(c => addCell(c, S.cells.length, false));
    t.selected = S.cells[0].id;
    if (prev) { t.el.removeAttribute('id'); t.el.hidden = true; activateTab(prev); } else activateTab(t);
    if (S.view !== 'notebook' && wasCurrent) setView(S.view);
  }
  renderTabs();
  return closed;
}

// ---------------------------------------------------------------- tabs, open / save
// Every open notebook is a tab with its own cells, editors and DOM container.
// The active tab's container carries id="cells"; S.name / S.cells point at it.
function setHash(name) { history.replaceState(null, '', name ? '#/notebook/' + encodeURIComponent(name) : '#'); }
const tabByName = n => S.tabs.find(t => t.name === n);
const curTab = () => tabByName(S.name);
function persistTabs() { ls.set('sf-tabs', JSON.stringify({open: S.tabs.map(t => t.name), active: S.name})); }

function stashCurrent() {
  const t = curTab();
  if (!t || !t.el) return;
  t.selected = S.selected; t.runBatch = S.runBatch; t.scrollTop = $('#scroller').scrollTop;
  t.el.removeAttribute('id'); t.el.hidden = true;
}

function activateTab(t) {
  S.name = t.name; S.cells = t.cells; S.selected = t.selected; S.runBatch = t.runBatch || null;
  t.el.id = 'cells'; t.el.hidden = false;
  $('#nbTitle').value = dispName(t.name); document.title = dispName(t.name) + ' · SparkForge';
  setHash(t.name); ls.set('sf-last', t.name);
  showNotebook();
  S.cells.forEach(c => { c.cm.refresh(); c.el.classList.toggle('selected', c.id === S.selected); });
  $('#scroller').scrollTop = t.scrollTop || 0;
  updateLangBadge(); setSaveState(t.dirty ? 'Unsaved' : '');
  $$('#nbList li').forEach(li => li.classList.toggle('current', li.dataset.name === t.name));
  persistTabs(); renderTabs(); updateInterrupt();
  if (window.SFGit) window.SFGit.onNotebook(t.name);
}

async function openNotebook(name, {background = false} = {}) {
  let t = tabByName(name);
  if (t && t.loaded) {
    if (background) return t;
    if (t.name !== S.name) { stashCurrent(); activateTab(t); } else showNotebook();
    return t;
  }
  let nb;
  try { nb = await api('/api/notebooks/' + encodeURIComponent(name)); }
  catch (e) {
    toast('Could not open ' + name + ': ' + e.message, 4000);
    if (t) { S.tabs.splice(S.tabs.indexOf(t), 1); persistTabs(); renderTabs(); }
    return null;
  }
  t = tabByName(name) || tabByName(nb.name);
  if (!t) {
    t = {name: nb.name};
    const at = curTab() ? S.tabs.indexOf(curTab()) + 1 : S.tabs.length;
    S.tabs.splice(at, 0, t);
  }
  if (t.loaded) { if (!background) { stashCurrent(); activateTab(t); } return t; }
  Object.assign(t, {name: nb.name, loaded: true, cells: [], selected: null, dirty: false, saveTimer: null, scrollTop: 0, runBatch: null});
  t.el = document.createElement('div'); t.el.className = 'nb-cells';
  $('#scroller').insertBefore(t.el, $('#scroller .end-add'));
  // build the cells with this tab temporarily current (addCell writes into #cells / S.cells)
  const prev = curTab() && curTab() !== t ? curTab() : null;
  stashCurrent();
  S.name = t.name; S.cells = t.cells; t.el.id = 'cells';
  (nb.cells.length ? nb.cells : [{id: uid(), source: ''}]).forEach(c => addCell(c, S.cells.length, false));
  t.selected = S.cells[0].id;
  S.cells.forEach(c => { if (c.run && c.run.exec_id && (c.run.status === 'queued' || c.run.status === 'running')) S.active.set(c.run.exec_id, c); });
  if (background && prev) { t.el.removeAttribute('id'); t.el.hidden = true; activateTab(prev); }
  else activateTab(t);
  if (S.active.size) poll();
  return t;
}

async function closeTab(name, {save = true, remember = true} = {}) {
  const t = tabByName(name);
  if (!t) return;
  if (save && t.loaded) await saveTab(t);
  clearTimeout(t.saveTimer);
  // commands keep running on the cluster; their results are picked up when the notebook is reopened
  for (const [id, c] of S.active) if (c.nbName === t.name) S.active.delete(id);
  const idx = S.tabs.indexOf(t), wasCurrent = t.name === S.name;
  if (t.el) { (t.cells || []).forEach(c => c.cm.toTextArea && c.cm.toTextArea()); t.el.remove(); }
  S.tabs.splice(idx, 1);
  if (remember) { S.closedTabs.push(t.name); if (S.closedTabs.length > 20) S.closedTabs.shift(); }
  if (wasCurrent) {
    S.name = null; S.cells = []; S.selected = null;
    const next = S.tabs[Math.min(idx, S.tabs.length - 1)];
    if (next) await openNotebook(next.name);
    else { setHash(''); document.title = 'SparkForge'; showNotebook(); }
  }
  persistTabs(); renderTabs(); updateInterrupt();
}

async function closeTabs(which, ref = S.name) {
  const i = S.tabs.findIndex(t => t.name === ref);
  const names = which === 'all' ? S.tabs.map(t => t.name)
    : which === 'others' ? S.tabs.filter(t => t.name !== ref).map(t => t.name)
    : which === 'right' ? S.tabs.slice(i + 1).map(t => t.name)
    : ref ? [ref] : [];
  const busy = names.filter(n => [...S.active.values()].some(c => c.nbName === n));
  if (busy.length && !confirm(`${busy.join(', ')} ${busy.length > 1 ? 'have' : 'has'} running commands. They keep running and their results appear when you reopen the notebook. Close anyway?`)) return;
  for (const n of names) await closeTab(n);
}

function renderTabs() {
  const box = $('#tabs');
  if (!box) return;
  const running = new Set([...S.active.values()].map(c => c.nbName));
  box.innerHTML = S.tabs.map(t => {
    const on = t.name === S.name && S.view === 'notebook';
    return `<div class="nbtab ${on ? 'active' : ''} ${t.name === S.name ? 'current' : ''}" role="tab" draggable="true" data-tab="${esc(t.name)}" title="${esc(t.name)}">
      <span class="tab-ico">${running.has(t.name) ? '<span class="spinner"></span>' : repoOf(t.name) ? '<span class="tab-git" title="In Git repo ' + esc(repoOf(t.name)) + '">⎇</span>' : '▤'}</span>
      <span class="tab-name">${esc(dispName(t.name))}</span>
      ${t.dirty ? '<span class="tab-dirty" title="Unsaved changes">●</span>' : ''}
      <button class="tab-x" data-close="${esc(t.name)}" title="Close (Alt+W)">✕</button></div>`;
  }).join('');
  const act = box.querySelector('.nbtab.active');
  if (act) act.scrollIntoView({block: 'nearest', inline: 'nearest'});
}

$('#tabs').addEventListener('click', e => {
  const x = e.target.closest('[data-close]');
  if (x) { e.stopPropagation(); return closeTabs('one', x.dataset.close); }
  const t = e.target.closest('[data-tab]');
  if (t) openNotebook(t.dataset.tab);
});
$('#tabs').addEventListener('auxclick', e => { const t = e.target.closest('[data-tab]'); if (t && e.button === 1) { e.preventDefault(); closeTabs('one', t.dataset.tab); } });
$('#tabs').addEventListener('contextmenu', e => {
  const t = e.target.closest('[data-tab]'); if (!t) return;
  e.preventDefault(); closeMenus();
  const name = t.dataset.tab, m = document.createElement('div');
  m.className = 'dropdown open'; m.dataset.floating = '1'; m.style.position = 'fixed'; m.style.left = e.clientX + 'px'; m.style.top = e.clientY + 'px';
  m.innerHTML = `<div class="menu"><button data-a="one">Close</button><button data-a="others">Close others</button><button data-a="right">Close to the right</button><button data-a="all">Close all</button><hr><button data-a="rename">Rename…</button><button data-a="clone">Clone</button></div>`;
  document.body.appendChild(m);
  m.addEventListener('click', async ev => {
    const a = ev.target.dataset.a; if (!a) return; m.remove();
    if (a === 'rename') { const nn = prompt('New name', dispName(name)); if (nn && nn !== dispName(name)) renameNotebook(name, nn).catch(err => toast(err.message, 4000)); return; }
    if (a === 'clone') { const t2 = tabByName(name); if (t2) await saveTab(t2); const r = await api(`/api/notebooks/${encodeURIComponent(name)}/clone`, {method: 'POST'}); await loadNotebookList(); return openNotebook(r.name); }
    closeTabs(a, name);
  });
});
// drag to reorder
let dragTab = null;
$('#tabs').addEventListener('dragstart', e => { const t = e.target.closest('[data-tab]'); if (t) { dragTab = t.dataset.tab; e.dataTransfer.effectAllowed = 'move'; } });
$('#tabs').addEventListener('dragover', e => { if (dragTab) e.preventDefault(); });
$('#tabs').addEventListener('drop', e => {
  e.preventDefault();
  const t = e.target.closest('[data-tab]'); if (!t || !dragTab || t.dataset.tab === dragTab) return;
  const from = S.tabs.findIndex(x => x.name === dragTab), item = S.tabs.splice(from, 1)[0];
  S.tabs.splice(S.tabs.findIndex(x => x.name === t.dataset.tab) + (from <= S.tabs.findIndex(x => x.name === t.dataset.tab) ? 1 : 0), 0, item);
  dragTab = null; persistTabs(); renderTabs();
});
$('#tabs').addEventListener('dragend', () => dragTab = null);
$('#newTabBtn').onclick = () => createNotebook();
$('#tabMenu').addEventListener('click', e => {
  const a = e.target.closest('[data-tab-act]'); if (!a) return;
  closeMenus();
  const act = a.dataset.tabAct;
  if (act === 'reopen') return reopenTab();
  closeTabs(act === 'close' ? 'one' : act);
});
function reopenTab() {
  while (S.closedTabs.length) { const n = S.closedTabs.pop(); if (!tabByName(n)) return openNotebook(n); }
  toast('No recently closed tabs');
}

function renderEmptyState() {
  const box = $('#emptyState');
  api('/api/notebooks').then(({notebooks}) => {
    const recent = [...notebooks].sort((a, b) => b.modified - a.modified).slice(0, 8);
    box.innerHTML = `<div class="empty-card">
      <div class="eyebrow">SparkForge workspace</div><h1>No notebooks open</h1>
      <p class="muted">Open a notebook from the list, or start a new one. Every notebook opens in its own tab.</p>
      <div class="row-actions"><button class="btn primary" data-e="new">＋ New notebook</button>${S.closedTabs.length ? '<button class="btn" data-e="reopen">Reopen closed tab</button>' : ''}<button class="btn" data-e="git">⎇ Git repos</button></div>
      ${recent.length ? `<div class="sub-head">Recent notebooks</div><div class="tree">${recent.map(n => `<div class="item" data-open="${esc(n.name)}"><span class="ico">▤</span><span class="name">${esc(n.name)}</span><span class="meta">${new Date(n.modified * 1000).toLocaleString()}</span></div>`).join('')}</div>` : ''}
      <p class="muted small org-line">SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com" target="_blank" rel="noreferrer" class="org-link"><img src="/static/img/cdu-logo.png" alt="" class="org-logo"><b>CloudAndDataUniverse</b></a>, free and open source for the community.</p>
    </div>`;
  }).catch(() => {});
}
$('#emptyState').addEventListener('click', e => {
  const o = e.target.closest('[data-open]'); if (o) return openNotebook(o.dataset.open);
  const b = e.target.closest('[data-e]'); if (!b) return;
  if (b.dataset.e === 'new') createNotebook();
  if (b.dataset.e === 'reopen') reopenTab();
  if (b.dataset.e === 'git' && window.SFGit) window.SFGit.open();
});

function serializeCells(cells) {
  return {cells: cells.map(c => ({id: c.id, source: c.cm.getValue(), outputs: c.outputs, run: c.run,
    collapsed: c.collapsed, hide_code: c.hide_code, title: c.title}))};
}
function serialize() { return serializeCells(S.cells); }
function markDirty(c) {
  const t = tabByName((c && c.nbName) || S.name);
  if (!t || !t.loaded) return;
  const wasDirty = t.dirty;
  t.dirty = true;
  if (t.name === S.name) setSaveState('Unsaved');
  clearTimeout(t.saveTimer); t.saveTimer = setTimeout(() => saveTab(t), 700);
  if (!wasDirty) renderTabs();
}
async function saveTab(t) {
  clearTimeout(t.saveTimer);
  if (!t || !t.loaded || !t.dirty) return;
  const name = t.name, body = serializeCells(t.cells);
  t.dirty = false; if (name === S.name) setSaveState('Saving…');
  try { await api('/api/notebooks/' + encodeURIComponent(name), {method: 'PUT', json: body}); if (t.name === S.name) setSaveState('Saved'); }
  catch (e) { t.dirty = true; if (t.name === S.name) setSaveState('Save failed'); toast('Save failed (' + name + '): ' + e.message, 4000); }
  renderTabs();
}
function saveNow() { const t = curTab(); return t ? saveTab(t) : Promise.resolve(); }
function setSaveState(t) { $('#saveState').textContent = t; }
window.addEventListener('beforeunload', () => {
  S.tabs.filter(t => t.loaded && t.dirty).forEach(t => fetch('/api/notebooks/' + encodeURIComponent(t.name),
    {method: 'PUT', keepalive: true, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(serializeCells(t.cells))}));
});

$('#nbTitle').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { e.target.value = dispName(S.name); e.target.blur(); } });
$('#nbTitle').addEventListener('change', async e => {
  const v = e.target.value.trim();
  if (!v || v === dispName(S.name)) { e.target.value = dispName(S.name); return; }
  try { await renameNotebook(S.name, v); toast('Renamed'); } catch (err) { e.target.value = dispName(S.name); toast(err.message, 4000); }
});

function updateLangBadge() {
  const langs = new Set(S.cells.map(c => langOf(c.cm.getValue())).filter(l => l !== 'md'));
  $('#nbLang').textContent = langs.size === 1 && langs.has('sql') ? 'SQL' : 'PYTHON';
}

// ---------------------------------------------------------------- cells
const RUN_ICON = '<svg viewBox="0 0 16 16"><path d="M4 2.5v11l9-5.5z"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>';

function addCell(data, index, focus = true) {
  const c = {id: data.id || uid(), outputs: data.outputs || [], run: data.run || null,
    collapsed: !!data.collapsed, hide_code: !!data.hide_code, title: data.title || '', nbName: S.name, editingMd: false};
  const el = document.createElement('div');
  el.className = 'cell-wrap';
  el.innerHTML = `
    <div class="add-between"><button data-add="code">＋ Code</button><button data-add="sql">＋ SQL</button><button data-add="md">＋ Text</button></div>
    <div class="cell" data-id="${c.id}">
      <div class="cell-gutter"><button class="run-btn" title="Run cell (Ctrl+Enter)">${RUN_ICON}</button><div class="exec-count"></div></div>
      <div class="cell-body">
        <div class="cell-toolbar">
          <span class="cmd-no"></span>
          <input class="cell-title" placeholder="Add title" spellcheck="false">
          <select class="lang-select" title="Cell language">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
          <button class="ai-btn" data-act="ai" title="AI: generate, edit, explain, fix (Ctrl+I)">✦ AI</button>
          <div class="tb-btns">
            <button data-act="up" title="Move up">↑</button><button data-act="down" title="Move down">↓</button>
            <button data-act="collapse" title="Show/hide output">▾</button>
            <button data-act="hidecode" title="Show/hide code">{ }</button>
            <button data-act="dup" title="Duplicate">⧉</button>
            <button data-act="clear" title="Clear output">⌫</button>
            <button data-act="delete" title="Delete cell (D D)">🗑</button>
          </div>
        </div>
        <div class="code-hidden-note">Code hidden — click to show</div>
        <div class="ai-box" hidden></div>
        <div class="editor"></div>
        <div class="md-render" hidden></div>
        <div class="cell-status"></div>
        <div class="jobs"></div>
        <div class="outputs"></div>
      </div>
    </div>`;
  const ref = S.cells[index] ? S.cells[index].wrap : null;
  $('#cells').insertBefore(el, ref);
  c.wrap = el; c.el = $('.cell', el);
  c.cm = CodeMirror($('.editor', el), {
    value: data.source || '', mode: cmMode(langOf(data.source)), lineNumbers: S.lineNumbers,
    indentUnit: 4, tabSize: 4, indentWithTabs: false, matchBrackets: true, autoCloseBrackets: true,
    viewportMargin: Infinity, lineWrapping: false, styleActiveLine: true,
    extraKeys: cellKeys(c),
  });
  $('.cell-title', el).value = c.title;
  S.cells.splice(index, 0, c);
  wireCell(c);
  refreshCellChrome(c);
  renderOutputs(c);
  renderStatus(c);
  if (langOf(data.source) === 'md') renderMarkdown(c);
  if (focus) { select(c.id); c.cm.focus(); }
  return c;
}

function cellKeys(c) {
  return {
    'Shift-Enter': () => runCell(c, {advance: true}),
    'Ctrl-Enter': () => runCell(c), 'Cmd-Enter': () => runCell(c),
    'Alt-Enter': () => runCell(c, {insert: true}),
    'Esc': cm => { enterCommandMode(); cm.getInputField().blur(); },
    'Ctrl-/': 'toggleComment', 'Cmd-/': 'toggleComment',
    'Ctrl-I': () => window.SFAI && window.SFAI.openPrompt(c), 'Cmd-I': () => window.SFAI && window.SFAI.openPrompt(c),
    'Ctrl-Space': cm => showHint(cm, c),
    'Ctrl-S': () => { saveNow(); }, 'Cmd-S': () => { saveNow(); },
    'Tab': cm => cm.somethingSelected() ? cm.indentSelection('add') : cm.replaceSelection('    ', 'end'),
    'Shift-Tab': cm => cm.indentSelection('subtract'),
    'Up': cm => { const p = cm.getCursor(); if (p.line === 0 && !cm.somethingSelected()) return focusSibling(c, -1, 'end'); return CodeMirror.Pass; },
    'Down': cm => { const p = cm.getCursor(); if (p.line === cm.lastLine() && !cm.somethingSelected()) return focusSibling(c, 1, 'start'); return CodeMirror.Pass; },
  };
}

function focusSibling(c, dir, where) {
  const i = S.cells.indexOf(c) + dir;
  if (i < 0 || i >= S.cells.length) return CodeMirror.Pass;
  const n = S.cells[i];
  if (langOf(n.cm.getValue()) === 'md') editMarkdown(n);
  select(n.id); n.cm.focus();
  n.cm.setCursor(where === 'end' ? {line: n.cm.lastLine(), ch: 0} : {line: 0, ch: 0});
}

function wireCell(c) {
  const el = c.wrap;
  c.cm.on('focus', () => { select(c.id, false); S.commandMode = false; updateModeClass(); });
  c.cm.on('blur', () => { if (langOf(c.cm.getValue()) === 'md' && c.editingMd) setTimeout(() => { if (!c.cm.hasFocus()) { c.editingMd = false; renderMarkdown(c); } }, 120); });
  c.cm.on('changes', () => { refreshCellChrome(c); markDirty(); });
  c.cm.on('inputRead', (cm, ch) => {
    if (!ch.text || ch.text.length !== 1) return;
    const t = ch.text[0];
    if (/[\w.]/.test(t) && langOf(cm.getValue()) !== 'md') {
      const cur = cm.getCursor(), tok = cm.getTokenAt(cur);
      if (t === '.' || (tok.string.length >= 3 && /^[\w]+$/.test(tok.string))) showHint(cm, c, true);
    }
  });
  c.el.addEventListener('mousedown', e => { if (!e.target.closest('.CodeMirror, input, select, button, a, .outputs')) { select(c.id); enterCommandMode(); } });
  c.el.addEventListener('click', e => { if (e.target.closest('.outputs') && !window.getSelection().toString()) select(c.id, false); });
  $('.run-btn', el).onclick = () => (c.run && (c.run.status === 'running' || c.run.status === 'queued')) ? cancelCell(c) : runCell(c);
  $('.lang-select', el).onchange = e => setLang(c, e.target.value);
  $('.cell-title', el).addEventListener('change', e => { c.title = e.target.value; markDirty(); });
  $('.cell-title', el).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); c.cm.focus(); } });
  $('.md-render', el).addEventListener('dblclick', () => editMarkdown(c));
  $('.code-hidden-note', el).onclick = () => { c.hide_code = false; refreshCellChrome(c); markDirty(); };
  $('.ai-btn', el).addEventListener('click', e => { e.stopPropagation(); select(c.id, false); if (window.SFAI) window.SFAI.cellMenu(c, e.currentTarget); });
  $('.tb-btns', el).addEventListener('click', e => {
    const a = e.target.dataset.act; if (!a) return;
    if (a === 'up') moveCell(c, -1);
    if (a === 'down') moveCell(c, 1);
    if (a === 'delete') deleteCell(c);
    if (a === 'dup') { const n = addCell({source: c.cm.getValue(), title: c.title}, S.cells.indexOf(c) + 1); n.cm.focus(); markDirty(); }
    if (a === 'clear') { c.outputs = []; c.run = null; renderOutputs(c); renderStatus(c); markDirty(); }
    if (a === 'collapse') { c.collapsed = !c.collapsed; refreshCellChrome(c); markDirty(); }
    if (a === 'hidecode') { c.hide_code = !c.hide_code; refreshCellChrome(c); markDirty(); }
  });
  $('.add-between', el).addEventListener('click', e => {
    const k = e.target.dataset.add; if (!k) return;
    insertNew(S.cells.indexOf(c), k);
  });
}

function insertNew(index, kind) {
  const src = kind === 'sql' ? '%sql\n' : kind === 'md' ? '%md\n' : '';
  const n = addCell({source: src}, index);
  if (kind === 'md') editMarkdown(n);
  n.cm.setCursor({line: n.cm.lastLine(), ch: 0}); n.cm.focus();
  markDirty(); updateLangBadge();
  return n;
}
$('.end-add').addEventListener('click', e => { const k = e.target.dataset.add; if (k && curTab()) insertNew(S.cells.length, k); });

function refreshCellChrome(c) {
  const lang = langOf(c.cm.getValue());
  const sel = $('.lang-select', c.wrap);
  if (sel.value !== lang) sel.value = lang;
  const mode = cmMode(lang);
  if (c.cm.getOption('mode') !== mode) c.cm.setOption('mode', mode);
  c.el.classList.toggle('collapsed', c.collapsed);
  c.el.classList.toggle('hide-code', c.hide_code && lang !== 'md');
  $('[data-act=collapse]', c.wrap).textContent = c.collapsed ? '▸' : '▾';
  const owner = (S.tabs.find(t => t.name === c.nbName) || {}).cells || S.cells;
  $('.cmd-no', c.wrap).textContent = 'Cmd ' + (owner.indexOf(c) + 1);
  const st = c.run && c.run.status;
  c.el.classList.toggle('running', st === 'running');
  c.el.classList.toggle('queued', st === 'queued');
  $('.run-btn', c.wrap).innerHTML = (st === 'running' || st === 'queued') ? STOP_ICON : RUN_ICON;
  $('.run-btn', c.wrap).title = (st === 'running' || st === 'queued') ? 'Cancel' : 'Run cell (Ctrl+Enter)';
  $('.exec-count', c.wrap).textContent = st === 'queued' ? '[*]' : st === 'running' ? '[…]' : (c.run && c.run.count ? `[${c.run.count}]` : '');
}

function setLang(c, lang) {
  const src = c.cm.getValue();
  let body = src;
  if (/^\s*%\w+[^\n]*\n?/.test(src)) body = src.replace(/^\s*%\w+[^\n]*\n?/, '');
  const prefix = lang === 'python' ? '' : '%' + lang + (lang === 'pip' ? ' install ' : lang === 'fs' ? ' ls ' : '') + (lang === 'pip' || lang === 'fs' ? '' : '\n');
  c.cm.setValue(prefix + body);
  if (lang === 'md') editMarkdown(c); else { c.editingMd = false; $('.md-render', c.wrap).hidden = true; $('.editor', c.wrap).hidden = false; }
  c.cm.focus(); c.cm.setCursor({line: c.cm.lastLine(), ch: c.cm.getLine(c.cm.lastLine()).length});
  refreshCellChrome(c); updateLangBadge();
}

function renderMarkdown(c) {
  const src = c.cm.getValue().replace(/^\s*%(md|markdown)[^\n]*\n?/, '');
  const box = $('.md-render', c.wrap);
  box.innerHTML = src.trim() ? DOMPurify.sanitize(marked.parse(src)) : '<span class="md-empty">Empty text cell — double-click to edit</span>';
  box.hidden = false; $('.editor', c.wrap).hidden = true;
}
function editMarkdown(c) {
  c.editingMd = true;
  $('.md-render', c.wrap).hidden = true; $('.editor', c.wrap).hidden = false;
  c.cm.refresh(); c.cm.focus();
}

function select(id, scroll = true) {
  S.selected = id;
  S.cells.forEach(c => c.el.classList.toggle('selected', c.id === id));
  const c = S.cells.find(x => x.id === id);
  if (c && scroll) {
    const r = c.el.getBoundingClientRect(), sr = $('#scroller').getBoundingClientRect();
    if (r.top < sr.top + 10 || r.top > sr.bottom - 60) c.el.scrollIntoView({block: 'nearest'});
  }
}
function selectedCell() { return S.cells.find(c => c.id === S.selected); }
function enterCommandMode() { S.commandMode = true; updateModeClass(); }
function updateModeClass() { S.cells.forEach(c => c.el.classList.toggle('command-mode', S.commandMode)); }

function moveCell(c, dir) {
  const i = S.cells.indexOf(c), j = i + dir;
  if (j < 0 || j >= S.cells.length) return;
  S.cells.splice(i, 1); S.cells.splice(j, 0, c);
  const ref = dir < 0 ? S.cells[j + 1].wrap : (S.cells[j + 1] ? S.cells[j + 1].wrap : null);
  $('#cells').insertBefore(c.wrap, ref);
  S.cells.forEach(refreshCellChrome);
  c.cm.refresh(); select(c.id); markDirty();
}

function deleteCell(c) {
  const i = S.cells.indexOf(c);
  S.lastDeleted = {data: {source: c.cm.getValue(), outputs: c.outputs, run: c.run && c.run.status !== 'running' ? c.run : null, title: c.title}, index: i};
  c.wrap.remove(); S.cells.splice(i, 1);
  if (!S.cells.length) addCell({source: ''}, 0);
  S.cells.forEach(refreshCellChrome);
  select(S.cells[Math.min(i, S.cells.length - 1)].id);
  markDirty(); updateLangBadge();
  toast('Cell deleted — press Z (command mode) to undo');
}

// ---------------------------------------------------------------- autocomplete
const PY_WORDS = ('spark sc display displayHTML dbutils sql F T spark.read spark.sql spark.table spark.range spark.createDataFrame ' +
  'select filter where groupBy agg orderBy withColumn withColumnRenamed join union unionByName distinct dropDuplicates limit collect count show printSchema schema ' +
  'createOrReplaceTempView write read csv json parquet option options load save saveAsTable mode format partitionBy repartition coalesce cache persist unpersist explain toPandas alias ' +
  'col lit when otherwise expr sum avg min max countDistinct concat split explode to_date date_format current_date current_timestamp year month dayofmonth round upper lower trim regexp_replace row_number rank dense_rank Window ' +
  'StructType StructField StringType IntegerType LongType DoubleType DateType TimestampType BooleanType ArrayType MapType ' +
  'import from def class return lambda for while if elif else try except finally with print range len list dict set tuple True False None').split(' ');

const AUTO_HINT_KEYS = {
  Up: (cm, h) => h.moveFocus(-1), Down: (cm, h) => h.moveFocus(1),
  PageUp: (cm, h) => h.moveFocus(-h.menuSize() + 1, true), PageDown: (cm, h) => h.moveFocus(h.menuSize() - 1, true),
  Tab: (cm, h) => h.pick(), Esc: (cm, h) => h.close(),
};  // auto-popup: Enter types a newline, Tab accepts
function showHint(cm, c, auto = false) {
  const lang = langOf(cm.getValue());
  if (lang === 'sql') {
    if (cm.getOption('mode') !== cmMode('sql')) cm.setOption('mode', cmMode('sql'));
    const tables = {}; S.catalogWords.forEach(t => tables[t] = S.tables[t] || []);
    return cm.showHint({hint: CodeMirror.hint.sql, tables, completeSingle: !auto, customKeys: auto ? AUTO_HINT_KEYS : undefined, closeCharacters: /[\s()\[\]{};:>,]/});
  }
  const hint = cm2 => {
    const cur = cm2.getCursor(), tok = cm2.getTokenAt(cur);
    const line = cm2.getLine(cur.line).slice(0, cur.ch);
    const m = /([\w]*)$/.exec(line); const word = m ? m[1] : '';
    const start = cur.ch - word.length;
    if (!word && !line.endsWith('.')) return null;
    const pool = new Set(PY_WORDS.map(w => w.split('.').pop()));
    S.cells.forEach(x => (x.cm.getValue().match(/[A-Za-z_][\w]{2,}/g) || []).forEach(w => pool.add(w)));
    S.catalogWords.forEach(w => pool.add(w));
    const list = [...pool].filter(w => w.startsWith(word) && w !== word).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 60);
    return list.length ? {list, from: CodeMirror.Pos(cur.line, start), to: CodeMirror.Pos(cur.line, cur.ch)} : null;
  };
  cm.showHint({hint, completeSingle: !auto, customKeys: auto ? AUTO_HINT_KEYS : undefined});
}

// ---------------------------------------------------------------- running
async function runCell(c, {advance = false, insert = false, batch = null} = {}) {
  const src = c.cm.getValue();
  const lang = langOf(src);
  if (advance || insert) {
    const i = S.cells.indexOf(c);
    if (insert || i === S.cells.length - 1) insertNew(i + 1, 'code');
    else { const n = S.cells[i + 1]; select(n.id); if (langOf(n.cm.getValue()) === 'md') { enterCommandMode(); n.cm.getInputField().blur(); } else n.cm.focus(); }
  }
  if (lang === 'md') { c.editingMd = false; renderMarkdown(c); markDirty(); return null; }
  if (!src.trim()) return null;
  if (c.run && (c.run.status === 'running' || c.run.status === 'queued')) { toast('This cell is already running'); return null; }
  c.outputs = []; c.run = {status: 'queued', submitted_at: Date.now() / 1000};
  renderOutputs(c); renderStatus(c); refreshCellChrome(c);
  try {
    const r = await api('/api/execute', {method: 'POST', json: {notebook: S.name, cell_id: c.id, code: src}});
    c.run.exec_id = r.id; S.active.set(r.id, c);
    if (batch) batch.push(r.id);
    markDirty(c); poll(); updateInterrupt();
    return r.id;
  } catch (e) {
    c.run = {status: 'error'}; c.outputs = [{kind: 'error', ename: 'RequestError', evalue: e.message, traceback: ''}];
    renderOutputs(c); renderStatus(c); refreshCellChrome(c);
    return null;
  }
}

async function runMany(list) {
  await saveNow();
  const batch = []; S.runBatch = batch;
  for (const c of list) {
    if (langOf(c.cm.getValue()) === 'md') { renderMarkdown(c); continue; }
    await runCell(c, {batch});
  }
}
$('#runAllBtn').onclick = () => runMany(S.cells);

async function cancelCell(c) {
  if (!c.run || !c.run.exec_id) return;
  await api('/api/interrupt', {method: 'POST', json: {id: c.run.exec_id}}).catch(() => {});
  poll();
}
$('#interruptBtn').onclick = async () => {
  S.runBatch = null;
  const r = await api('/api/interrupt', {method: 'POST', json: {notebook: S.name}}).catch(e => ({error: e.message}));
  toast(r.cancelled ? `Cancelling ${r.cancelled} command(s)…` : 'Nothing to cancel'); poll();
};

let polling = false, pollAgain = false;
async function poll() {
  if (polling) { pollAgain = true; return; }
  polling = true;
  try {
    while (S.active.size) {
      pollAgain = false;
      const ids = [...S.active.keys()];
      let data;
      try { data = await api('/api/executions?ids=' + ids.join(',')); }
      catch (e) { await sleep(1500); continue; }
      applyCluster(data.cluster);
      for (const [id, ex] of Object.entries(data.executions)) {
        const c = S.active.get(id);
        if (!c) continue;
        if (ex.status === 'unknown') {
          c.run = {...c.run, status: 'lost'}; S.active.delete(id);
          renderStatus(c); refreshCellChrome(c); markDirty(c);
          continue;
        }
        const changed = !c.run || c.run.version !== ex.version || c.run.status !== ex.status;
        c.run = {exec_id: id, status: ex.status, count: ex.count, duration: ex.duration, jobs: ex.jobs,
          started_at: ex.started_at, finished_at: ex.finished_at, submitted_at: ex.submitted_at, version: ex.version};
        if (changed) { c.outputs = ex.outputs; renderOutputs(c); }
        renderStatus(c); refreshCellChrome(c);
        if (!['queued', 'running'].includes(ex.status)) {
          S.active.delete(id); markDirty(c); renderTabs();
          if (!$('[data-panel=catalog].panel').hidden) clearTimeout(S.catTimer), S.catTimer = setTimeout(loadCatalog, 400);
          if (ex.status === 'error' && S.runBatch && S.runBatch.includes(id)) {
            const rest = S.runBatch.slice(S.runBatch.indexOf(id) + 1).filter(x => S.active.has(x));
            S.runBatch = null;
            for (const x of rest) api('/api/interrupt', {method: 'POST', json: {id: x}}).catch(() => {});
            if (rest.length) toast('Run all stopped: a command failed');
          }
        }
      }
      updateInterrupt();
      if (!S.active.size) break;
      await sleep(pollAgain ? 50 : 450);
    }
  } finally { polling = false; updateInterrupt(); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastRunningSig = '';
function updateInterrupt() {
  $('#interruptBtn').disabled = ![...S.active.values()].some(c => c.nbName === S.name);
  const sig = [...new Set([...S.active.values()].map(c => c.nbName))].sort().join('|');
  if (sig !== lastRunningSig) { lastRunningSig = sig; renderTabs(); }
}

// ---------------------------------------------------------------- status + jobs
function renderStatus(c) {
  const box = $('.cell-status', c.wrap), jobsBox = $('.jobs', c.wrap);
  const r = c.run;
  if (!r || !r.status) { box.classList.remove('show'); box.innerHTML = ''; jobsBox.innerHTML = ''; return; }
  box.classList.add('show');
  const jobs = r.jobs || [];
  const jobsBtn = jobs.length ? `<button class="jobs-toggle">${jobsBox.classList.contains('open') ? '▾' : '▸'} ${jobs.length} Spark job${jobs.length > 1 ? 's' : ''}</button>` : '';
  let html = '';
  if (r.status === 'queued') {
    const st = S.cluster.state;
    html = `<span class="spinner"></span> ${st === 'starting' ? 'Waiting for the cluster to start…' : st === 'stopped' || st === 'error' ? 'Starting cluster…' : 'Waiting to run…'}`;
  } else if (r.status === 'running') {
    const el = r.started_at ? (Date.now() / 1000 - r.started_at) : 0;
    html = `<span class="spinner"></span> Running… ${el > 1 ? fmtDuration(el) : ''} ${jobsBtn}`;
  } else if (r.status === 'ok') {
    html = `<span class="st-ok">✓</span> Command took ${fmtDuration(r.duration)} · ${fmtTime(r.finished_at)} ${jobsBtn}`;
  } else if (r.status === 'error') {
    html = `<span class="st-err">● Failed</span> ${r.duration != null ? 'after ' + fmtDuration(r.duration) : ''} ${r.finished_at ? '— at ' + fmtTime(r.finished_at) : ''} ${jobsBtn}`;
  } else if (r.status === 'cancelled') {
    html = `<span class="st-cancel">● Cancelled</span> ${jobsBtn}`;
  } else if (r.status === 'lost') {
    html = `<span class="st-cancel">● Result unavailable — the SparkForge server restarted while this command ran.</span>`;
  }
  box.innerHTML = html;
  const t = $('.jobs-toggle', box);
  if (t) t.onclick = () => { jobsBox.classList.toggle('open'); renderStatus(c); };
  renderJobs(c);
  if (r.status === 'running' && jobs.length && !c._autoOpened) { c._autoOpened = true; jobsBox.classList.add('open'); t && (t.textContent = t.textContent.replace('▸', '▾')); }
  if (r.status !== 'running' && c._autoOpened) { c._autoOpened = false; jobsBox.classList.remove('open'); renderStatus(c); }
}

function renderJobs(c) {
  const box = $('.jobs', c.wrap);
  const jobs = (c.run && c.run.jobs) || [];
  const ui = S.cluster.ui_url;
  box.innerHTML = jobs.map(j => {
    const link = ui ? `<a href="${esc(ui)}/jobs/job/?id=${j.job_id}" target="_blank" rel="noreferrer">Job ${j.job_id}</a>` : `<b>Job ${j.job_id}</b>`;
    const stages = j.stages.map(s => {
      const done = s.tasks ? s.done / s.tasks * 100 : 0, act = s.tasks ? s.active / s.tasks * 100 : 0;
      return `<div class="stage"><span class="stage-name" title="${esc(s.name)}">Stage ${s.id}</span>
        <span class="bar"><i style="width:${done}%"></i><b style="left:${done}%;width:${act}%"></b></span>
        <span>${s.done}/${s.tasks}${s.failed ? ` <span class="st-err">(${s.failed} failed)</span>` : ''}</span></div>`;
    }).join('');
    return `<div class="job"><div class="job-head">${link}<span class="badge ${esc(j.status)}">${esc(j.status)}</span><span class="muted">${j.stages.length} stage${j.stages.length === 1 ? '' : 's'}</span></div>${stages}</div>`;
  }).join('');
}

// ---------------------------------------------------------------- outputs
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
function cleanStream(t) {
  return String(t).replace(ANSI, '').split('\n').map(l => { const i = l.lastIndexOf('\r'); return i >= 0 ? l.slice(i + 1) : l; }).join('\n');
}

function clearErrorMarks(c) {
  (c.errorMarks || []).forEach(h => { try { c.cm.removeLineClass(h.line, 'background', h.cls); c.cm.removeLineClass(h.line, 'gutter', 'cm-error-gutter'); } catch (e) {} });
  c.errorMarks = [];
}
function markErrorLines(c, frames) {
  clearErrorMarks(c);
  const src = c.cm.getValue(), n = c.cm.lineCount();
  (frames || []).forEach((f, i) => {
    const ln = (f.line || 0) - 1;
    if (ln < 0 || ln >= n) return;
    if (f.source && !c.cm.getLine(ln).includes(f.source.slice(0, 20))) return;  // code changed since the run
    const cls = i === frames.length - 1 ? 'cm-error-line' : 'cm-error-call';
    const h = c.cm.addLineClass(ln, 'background', cls);
    c.errorMarks.push({line: h, cls});
  });
  void src;
}
function renderOutputs(c) {
  const box = $('.outputs', c.wrap);
  box.innerHTML = '';
  const err = (c.outputs || []).find(o => o.kind === 'error' && o.frames && o.frames.length);
  if (err) markErrorLines(c, err.frames); else clearErrorMarks(c);
  (c.outputs || []).forEach((o, idx) => {
    const d = document.createElement('div');
    d.className = 'out';
    if (o.kind === 'stream') { d.innerHTML = `<pre class="out-stream ${o.name === 'stderr' ? 'stderr' : ''}">${esc(cleanStream(o.text))}</pre>`; }
    else if (o.kind === 'text') { d.innerHTML = `<pre class="out-text">${esc(o.text)}</pre>`; }
    else if (o.kind === 'result') { d.innerHTML = `<pre class="out-result">Out[${(c.run && c.run.count) || ' '}]: ${esc(o.text)}</pre>`; }
    else if (o.kind === 'error') {
      d.className = 'out-error';
      d.innerHTML = `<div class="ename">${esc(o.ename)}: <span>${esc(o.evalue)}</span></div>` +
        (o.traceback ? `<details><summary>Show traceback</summary><pre>${esc(o.traceback)}</pre></details>` : '');
      if (window.SFAI && o.ename !== 'Cancelled' && o.ename !== 'ClusterError') window.SFAI.decorateError(c, o, d);
    }
    else if (o.kind === 'image') { d.className = 'out out-image'; d.innerHTML = `<img alt="figure" src="data:${esc(o.mime || 'image/png')};base64,${o.data}">`; }
    else if (o.kind === 'html') {
      d.className = 'out out-html';
      const f = document.createElement('iframe');
      const fid = uid(); f.dataset.fid = fid;
      f.setAttribute('sandbox', 'allow-scripts allow-popups');
      f.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:13px system-ui,sans-serif}</style></head><body>${o.html}<script>(function(){function s(){parent.postMessage({sfFrame:${JSON.stringify(fid)},h:document.documentElement.scrollHeight},'*')}new ResizeObserver(s).observe(document.body);window.addEventListener('load',s);s()})()<\/script></body></html>`;
      d.appendChild(f);
    }
    else if (o.kind === 'table') { d.appendChild(renderTable(o, c)); }
    else d.innerHTML = `<pre class="out-text">${esc(JSON.stringify(o))}</pre>`;
    box.appendChild(d);
  });
}
window.addEventListener('message', e => {
  if (!e.data || !e.data.sfFrame) return;
  const f = document.querySelector(`iframe[data-fid="${CSS.escape(e.data.sfFrame)}"]`);
  if (f) f.style.height = Math.min(Math.max(e.data.h, 30), 1600) + 'px';
});

const NUM_TYPES = /^(tinyint|smallint|int|bigint|float|double|decimal|int\d*|float\d*|uint\d*|long|short|byte)/i;
const isNumCol = col => NUM_TYPES.test(col.type || '');

function renderTable(o, c) {
  const wrap = document.createElement('div');
  const view = o.view || 'table';
  const n = o.rows.length;
  wrap.innerHTML = `<div class="tbl-tools">
      <div class="tabs"><button data-v="table" class="${view === 'table' ? 'on' : ''}">Table</button><button data-v="chart" class="${view === 'chart' ? 'on' : ''}">Chart</button></div>
      <span class="grow">${n.toLocaleString()} row${n === 1 ? '' : 's'}${o.truncated ? ` · <b>truncated</b> to first ${o.limit.toLocaleString()} (use display(df, limit=N))` : ''}</span>
      <button class="lnk" data-dl>⤓ CSV</button><button class="lnk" data-copy>Copy</button></div><div class="tbl-body"></div>`;
  const body = $('.tbl-body', wrap);
  const draw = () => { body.innerHTML = ''; body.appendChild((o.view || 'table') === 'chart' ? renderChart(o, c) : tableEl(o)); };
  $$('.tabs button', wrap).forEach(b => b.onclick = () => { o.view = b.dataset.v; $$('.tabs button', wrap).forEach(x => x.classList.toggle('on', x === b)); draw(); if (c) markDirty(); });
  $('[data-dl]', wrap).onclick = () => downloadCSV(o, (c ? S.name : (S.explorer && S.explorer.name)) + '.csv');
  $('[data-copy]', wrap).onclick = () => { navigator.clipboard.writeText(toCSV(o, '\t')).then(() => toast('Copied as TSV')); };
  draw();
  return wrap;
}

function tableEl(o) {
  const box = document.createElement('div'); box.className = 'tbl-wrap';
  let rows = o.rows.map((r, i) => [i, r]);
  const sort = o._sort;
  if (sort) {
    const k = sort.col, dir = sort.dir;
    rows.sort((a, b) => { const x = a[1][k], y = b[1][k]; if (x === y) return 0; if (x === null) return 1; if (y === null) return -1; return (x < y ? -1 : 1) * dir; });
  }
  const head = '<tr><th class="idx">#</th>' + o.columns.map((col, i) => `<th data-c="${i}" class="${sort && sort.col === i ? (sort.dir > 0 ? 'sorted-asc' : 'sorted-desc') : ''}">${esc(col.name)}<span class="ty">${esc(col.type)}</span></th>`).join('') + '</tr>';
  const numeric = o.columns.map(isNumCol);
  const bodyHtml = rows.map(([i, r]) => '<tr><td class="idx">' + (i + 1) + '</td>' + r.map((v, j) => v === null || v === undefined ? '<td class="null">null</td>' : `<td class="${numeric[j] ? 'num' : ''}" title="${esc(String(v).slice(0, 500))}">${esc(v)}</td>`).join('') + '</tr>').join('');
  box.innerHTML = `<table class="res"><thead>${head}</thead><tbody>${bodyHtml}</tbody></table>`;
  $$('th[data-c]', box).forEach(th => th.onclick = () => {
    const k = +th.dataset.c;
    o._sort = o._sort && o._sort.col === k ? (o._sort.dir > 0 ? {col: k, dir: -1} : null) : {col: k, dir: 1};
    box.replaceWith(tableEl(o));
  });
  return box;
}

function toCSV(o, sep = ',') {
  const q = v => { if (v === null || v === undefined) return ''; const s = String(v); return /[",\n\t]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [o.columns.map(c => q(c.name)).join(sep), ...o.rows.map(r => r.map(q).join(sep))].join('\n');
}
function downloadCSV(o, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([toCSV(o)], {type: 'text/csv'}));
  a.download = name.replace(/[^\w\- .]/g, '_'); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function palette() { const cs = getComputedStyle(document.documentElement); return [1, 2, 3, 4, 5, 6].map(i => cs.getPropertyValue('--c' + i).trim() || '#55e6a5'); }
function renderChart(o, c) {
  const box = document.createElement('div'); box.className = 'chart-box';
  const cols = o.columns;
  const numIdx = cols.map((col, i) => isNumCol(col) ? i : -1).filter(i => i >= 0);
  const catIdx = cols.map((col, i) => i);
  const ch = o.chart = o.chart || {};
  if (ch.x == null) ch.x = cols.findIndex(col => !isNumCol(col)); if (ch.x < 0) ch.x = 0;
  if (!ch.y || !ch.y.length) ch.y = numIdx.filter(i => i !== ch.x).slice(0, 1);
  ch.type = ch.type || 'bar';
  const opt = (arr, sel) => arr.map(i => `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(cols[i].name)}</option>`).join('');
  box.innerHTML = `<div class="chart-ctl">
    <label>Type <select data-k="type">${['bar', 'line', 'scatter'].map(t => `<option ${t === ch.type ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <label>X <select data-k="x">${opt(catIdx, ch.x)}</select></label>
    <label>Y <select data-k="y">${opt(numIdx, ch.y[0])}</select></label>
    <label>Y2 <select data-k="y2"><option value="">—</option>${opt(numIdx, ch.y[1])}</select></label>
    <span class="muted">${ch.type === 'scatter' ? '' : 'values with the same X are summed'}</span></div><div class="svg-host"></div>`;
  $$('select', box).forEach(s => s.onchange = () => {
    const k = s.dataset.k;
    if (k === 'type') ch.type = s.value;
    if (k === 'x') ch.x = +s.value;
    if (k === 'y') ch.y = [+s.value, ...(ch.y.slice(1))];
    if (k === 'y2') ch.y = s.value === '' ? [ch.y[0]] : [ch.y[0], +s.value];
    if (c) markDirty(); box.replaceWith(renderChart(o, c));
  });
  const host = $('.svg-host', box);
  if (!numIdx.length) { host.innerHTML = '<p class="muted">No numeric columns to plot.</p>'; return box; }
  requestAnimationFrame(() => host.innerHTML = chartSVG(o, ch, Math.max(host.clientWidth || 700, 320)));
  return box;
}

function chartSVG(o, ch, W) {
  const PALETTE = palette();
  const H = 300, P = {l: 58, r: 14, t: 12, b: 58};
  const ys = ch.y.filter(i => i != null && !isNaN(i));
  const num = v => (v === null || v === '' || isNaN(+v)) ? null : +v;
  let series, xs, scatter = ch.type === 'scatter';
  if (scatter) {
    const pts = o.rows.map(r => [num(r[ch.x]), ys.map(i => num(r[i]))]).filter(p => p[0] !== null);
    xs = pts.map(p => p[0]);
    series = ys.map((_, k) => pts.map(p => [p[0], p[1][k]]).filter(p => p[1] !== null));
  } else {
    const order = [], agg = new Map();
    o.rows.forEach(r => { const k = r[ch.x] === null ? 'null' : String(r[ch.x]); if (!agg.has(k)) { agg.set(k, ys.map(() => 0)); order.push(k); } const a = agg.get(k); ys.forEach((i, j) => a[j] += num(r[i]) || 0); });
    xs = order.slice(0, 120);
    series = ys.map((_, j) => xs.map((k, xi) => [xi, agg.get(k)[j]]));
  }
  const allY = series.flat().map(p => p[1]);
  if (!allY.length) return '<p class="muted">Nothing to plot.</p>';
  let yMin = Math.min(0, ...allY), yMax = Math.max(...allY); if (yMax === yMin) yMax = yMin + 1;
  const nice = niceTicks(yMin, yMax, 5); yMin = nice[0]; yMax = nice[nice.length - 1];
  const iw = W - P.l - P.r, ih = H - P.t - P.b;
  let xMin = 0, xMax = Math.max(xs.length - 1, 1);
  if (scatter) { xMin = Math.min(...xs); xMax = Math.max(...xs); if (xMin === xMax) xMax = xMin + 1; }
  const band = iw / Math.max(xs.length, 1);
  const X = v => scatter ? P.l + (v - xMin) / (xMax - xMin) * iw : P.l + band * v + band / 2;
  const Y = v => P.t + ih - (v - yMin) / (yMax - yMin) * ih;
  const fmt = v => Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : Math.abs(v) >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : +v.toFixed(2);
  let s = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
  nice.forEach(t => s += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${P.l - 6}" y="${Y(t) + 4}" text-anchor="end">${fmt(t)}</text>`);
  if (!scatter) {
    const step = Math.ceil(xs.length / Math.max(1, Math.floor(iw / 60)));
    xs.forEach((k, i) => { if (i % step === 0) { const lbl = k.length > 14 ? k.slice(0, 13) + '…' : k; s += `<text transform="translate(${X(i)},${H - P.b + 14}) rotate(${xs.length > 8 ? -35 : 0})" text-anchor="${xs.length > 8 ? 'end' : 'middle'}">${esc(lbl)}</text>`; } });
  } else {
    niceTicks(xMin, xMax, 6).forEach(t => { if (t >= xMin && t <= xMax) s += `<text x="${X(t)}" y="${H - P.b + 16}" text-anchor="middle">${fmt(t)}</text>`; });
  }
  series.forEach((pts, k) => {
    const col = PALETTE[k % PALETTE.length];
    if (ch.type === 'bar') {
      const bw = Math.max(1, band * 0.8 / series.length);
      pts.forEach(([xi, v]) => { const y0 = Y(Math.max(0, yMin)), y1 = Y(v); s += `<rect x="${X(xi) - band * 0.4 + k * bw}" y="${Math.min(y0, y1)}" width="${bw - 1}" height="${Math.abs(y1 - y0)}" fill="${col}"><title>${esc(xs[xi])}: ${v}</title></rect>`; });
    } else if (ch.type === 'line') {
      s += `<polyline fill="none" stroke="${col}" stroke-width="2" points="${pts.map(([x, v]) => X(x) + ',' + Y(v)).join(' ')}"/>`;
      pts.forEach(([x, v]) => s += `<circle cx="${X(x)}" cy="${Y(v)}" r="2.5" fill="${col}"><title>${esc(xs[x])}: ${v}</title></circle>`);
    } else {
      pts.forEach(([x, v]) => s += `<circle cx="${X(x)}" cy="${Y(v)}" r="3" fill="${col}" fill-opacity=".7"><title>(${x}, ${v})</title></circle>`);
    }
  });
  ys.forEach((i, k) => s += `<rect x="${P.l + k * 140}" y="${H - 16}" width="10" height="10" fill="${PALETTE[k % PALETTE.length]}"/><text x="${P.l + 14 + k * 140}" y="${H - 7}">${esc(o.columns[i].name)}</text>`);
  return s + '</svg>';
}
function niceTicks(min, max, n) {
  const span = max - min, step0 = span / n, mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => span / s <= n) || mag * 10;
  const out = []; for (let v = Math.floor(min / step) * step; v <= max + step * 0.999; v += step) out.push(+v.toFixed(10));
  return out;
}

// ---------------------------------------------------------------- cluster
function applyCluster(st) {
  if (!st) return;
  const prev = S.cluster.state;
  S.cluster = {...S.cluster, ...st};
  const pill = $('#clusterPill');
  pill.className = 'cluster-pill ' + st.state;
  const label = {running: `Local Spark ${st.spark_version || ''} · ${st.master || ''}`, starting: 'Starting cluster…', stopping: 'Stopping…', stopped: 'Cluster stopped', error: 'Cluster failed'}[st.state] || st.state;
  $('#clusterLabel').textContent = label;
  pill.title = st.state === 'running' ? `Application ${st.application_id} · Spark UI ${st.ui_url}` : label;
  const ui = $('#sparkUiBtn');
  if (st.ui_url && st.state === 'running') { ui.href = st.ui_url; ui.classList.remove('disabled'); ui.style.opacity = 1; }
  else { ui.removeAttribute('href'); ui.style.opacity = .45; }
  const banner = $('#banner');
  if (st.state === 'error' && st.error) {
    banner.hidden = false;
    banner.innerHTML = `<b>The Spark cluster could not run.</b> ${esc(st.error)}
      ${st.error_log ? `<details><summary>Show driver log</summary><pre>${esc(st.error_log)}</pre></details>` : ''}
      <div class="row-actions"><button class="btn sm" data-bact="start">↻ Try again</button><button class="btn sm ghost" data-bact="details">Cluster details</button></div>`;
  } else banner.hidden = true;
  if (prev && prev !== st.state) {
    S.cells.forEach(c => { if (c.run && c.run.status === 'queued') renderStatus(c); });
    if (st.state === 'running') { toast(st.delta && st.delta.error ? 'Cluster is running (without Delta Lake, see Compute)' : 'Cluster is running', 4000); loadCatalog(); }
  }
  if (!$('[data-panel=cluster].panel').hidden) renderClusterCard();
}
$('#banner').addEventListener('click', e => { const a = e.target.dataset.bact; if (a === 'start') clusterAction('start'); if (a === 'details') showPanel('cluster', true); });

async function refreshCluster() {
  try { const st = await api('/api/cluster'); S.env = st.preflight; S.config = st.config; applyCluster(st); } catch (e) { /* server may be restarting */ }
}
async function clusterAction(act) {
  if (act === 'details') return showPanel('cluster', true);
  if (act === 'stop' && [...S.active.values()].length && !confirm('Commands are running. Stop the cluster anyway?')) return;
  if (act === 'restart' && !confirm('Restart the cluster? All variables, cached data and temp views will be cleared.')) return;
  try { applyCluster(await api('/api/cluster/' + act, {method: 'POST'})); }
  catch (e) { toast(e.message, 4000); }
  setTimeout(refreshCluster, 600);
}

function renderClusterCard() {
  const st = S.cluster, env = S.env || {};
  const up = st.uptime != null ? (st.uptime < 60 ? st.uptime + ' s' : fmtDuration(st.uptime)) : '—';
  $('#clusterCard').innerHTML = `
    <div><b>Local Spark cluster</b> — <span class="${st.state === 'error' ? 'problem' : ''}">${esc(st.state || '…')}</span></div>
    <dl>
      <dt>Spark</dt><dd>${esc(st.spark_version || env.pyspark || '—')}</dd>
      <dt>Master</dt><dd>${esc(st.master || (S.config && S.config.master) || '—')}</dd>
      <dt>App ID</dt><dd>${esc(st.application_id || '—')}</dd>
      <dt>Parallelism</dt><dd>${esc(st.default_parallelism ?? '—')}</dd>
      <dt>Spark UI</dt><dd>${st.ui_url && st.state === 'running' ? `<a href="${esc(st.ui_url)}" target="_blank" rel="noreferrer">${esc(st.ui_url)}</a>` : '—'}</dd>
      <dt>Uptime</dt><dd>${up}</dd>
      <dt>Kernel PID</dt><dd>${esc(st.pid || '—')}</dd>
      <dt>Delta Lake</dt><dd>${st.state !== 'running' ? '—' : st.delta && st.delta.enabled ? '<span class="pill green">ON ' + esc(st.delta.version || '') + '</span>' : '<span class="pill">OFF</span>'}</dd>
      <dt>Catalog</dt><dd>${st.state !== 'running' ? '—' : st.catalog && st.catalog.mode === 'hive' ? '<span class="pill green">PERSISTENT</span>' : '<span class="pill">SESSION ONLY</span>'}</dd>
    </dl>
    ${st.state === 'running' && st.delta && st.delta.error ? `<p class="warning small">⚠ ${esc(st.delta.error)}</p>` : ''}
    ${st.state === 'running' && st.catalog && st.catalog.error ? `<p class="warning small">⚠ ${esc(st.catalog.error)}</p>` : ''}
    <div class="actions">
      <button class="btn sm" data-cact="start" ${st.state === 'running' || st.state === 'starting' ? 'disabled' : ''}>▶ Start</button>
      <button class="btn sm" data-cact="restart" ${st.state === 'starting' ? 'disabled' : ''}>↻ Restart</button>
      <button class="btn sm" data-cact="stop" ${st.state !== 'running' ? 'disabled' : ''}>■ Stop</button>
    </div>`;
  $('#envCard').innerHTML = `<dl>
      <dt>Python</dt><dd>${esc(env.python || '—')}</dd><dt>PySpark</dt><dd>${esc(env.pyspark || '—')}</dd>
      <dt>Java</dt><dd>${esc(env.java_version || '—')}</dd><dt>JAVA_HOME</dt><dd>${esc(env.java_home || 'not set')}</dd>
      <dt>HADOOP_HOME</dt><dd>${esc(env.hadoop_home || 'not set')}</dd></dl>
    ${(env.problems || []).map(p => `<p class="problem">✖ ${esc(p)}</p>`).join('')}
    ${(env.warnings || []).map(p => `<p class="warning">⚠ ${esc(p)}</p>`).join('')}
    ${(env.notes || []).map(p => `<p class="note">ℹ ${esc(p)}</p>`).join('')}
    ${!(env.problems || []).length && !(env.warnings || []).length ? '<p class="muted">✔ No problems found.</p>' : ''}`;
}
$('#clusterCard').addEventListener('click', e => { const a = e.target.dataset.cact; if (a) clusterAction(a); });

function fillConfigForm() {
  const cfg = S.config; if (!cfg) return;
  const f = $('#cfgForm');
  if (![...f.master.options].some(o => o.value === cfg.master)) f.master.add(new Option(cfg.master, cfg.master));
  f.master.value = cfg.master; f.driver_memory.value = cfg.driver_memory; f.log_level.value = cfg.log_level; f.windows_fs_fix.value = cfg.windows_fs_fix || 'auto'; f.delta_lake.value = cfg.delta_lake || 'on'; f.catalog.value = cfg.catalog || 'persistent';
  f.conf.value = Object.entries(cfg.conf || {}).map(([k, v]) => k + ' ' + v).join('\n');
}
$('#cfgForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, conf = {};
  f.conf.value.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).forEach(l => { const m = /^(\S+)\s*[ =]\s*(.*)$/.exec(l); if (m) conf[m[1]] = m[2]; });
  try {
    S.config = await api('/api/cluster/config', {method: 'PUT', json: {master: f.master.value, driver_memory: f.driver_memory.value, log_level: f.log_level.value, windows_fs_fix: f.windows_fs_fix.value, delta_lake: f.delta_lake.value, catalog: f.catalog.value, conf}});
    fillConfigForm();
    $('#cfgMsg').innerHTML = S.cluster.state === 'running' ? 'Saved. <a href="#" id="cfgRestart">Restart the cluster</a> to apply.' : 'Saved. Applies when the cluster starts.';
    const r = $('#cfgRestart'); if (r) r.onclick = ev => { ev.preventDefault(); clusterAction('restart'); };
  } catch (err) { $('#cfgMsg').textContent = err.message; }
});
$('#cfgReset').onclick = async () => { S.config = await api('/api/cluster/config/reset', {method: 'POST'}); fillConfigForm(); $('#cfgMsg').textContent = 'Defaults restored.'; };
async function loadLog() { try { const r = await api('/api/cluster/log?lines=400'); const v = $('#logView'); v.textContent = r.log || '(empty)'; v.scrollTop = v.scrollHeight; } catch (e) {} }
$('#logRefresh').onclick = loadLog;

// ---------------------------------------------------------------- catalog sidebar
S.collapsedDbs = new Set(JSON.parse(ls.get('sf-collapsed-dbs', '[]')));
S.catalogData = null; S.fileList = [];
const TYPE_ICON = {MANAGED: '▦', EXTERNAL: '▤', VIEW: '◇', TEMP: '◌'};

async function loadCatalog() {
  let r;
  try { r = await api('/api/catalog'); } catch (e) { return; }
  S.catalogData = r.catalog; S.fileList = r.files || []; S.catalogState = r.cluster_state;
  const words = [];
  if (r.catalog) {
    (r.catalog.databases || []).forEach(db => db.tables.forEach(t => { words.push(t.name); words.push(db.name + '.' + t.name); }));
    (r.catalog.temp_views || []).forEach(t => words.push(t));
  }
  S.catalogWords = words;
  renderCatalogTree();
}

function renderCatalogTree() {
  const q = $('#catSearch').value.trim().toLowerCase();
  const cat = S.catalogData;
  const cur = S.explorer && S.view === 'explorer' ? S.explorer.key : '';
  const match = s => !q || s.toLowerCase().includes(q);
  let html = '', nTables = 0;
  const delta = S.cluster && S.cluster.delta;
  const cmode = S.cluster && S.cluster.catalog;
  $('#catDelta').innerHTML = !cat ? '' : (delta && delta.enabled
    ? `<span class="pill green" title="DELETE, UPDATE, MERGE and time travel are available">DELTA ${esc(delta.version || '')}</span>`
    : `<span class="pill" title="${esc((delta && delta.error) || 'Delta Lake is off (Compute → Delta Lake)')}">DELTA OFF</span>`)
    + (cmode && cmode.mode === 'hive' ? ` <span class="pill green" title="Tables, views and databases survive restarts">PERSISTENT</span>`
       : ` <span class="pill" title="${esc((cmode && cmode.error) || 'Session-only catalog')}">SESSION CATALOG</span>`);
  if (!cat) html = `<p class="muted small">${S.catalogState === 'running' ? 'No reply from the cluster.' : 'Start the cluster to browse tables.'}</p>`;
  else {
    (cat.databases || []).forEach(db => {
      const tables = db.tables.filter(t => match(t.name) || match(db.name + '.' + t.name));
      if (q && !tables.length && !match(db.name)) return;
      nTables += db.tables.length;
      const open = q || !S.collapsedDbs.has(db.name);
      html += `<div class="item db" data-db="${esc(db.name)}"><span class="chev">${open ? '▾' : '▸'}</span><span class="ico">⛁</span><span class="name">${esc(db.name)}</span><span class="meta">${db.tables.length}</span></div>`;
      if (open) html += tables.map(t => {
        const key = 'table:' + db.name + '.' + t.name, type = (t.type || '').toUpperCase();
        return `<div class="item indent obj ${cur === key ? 'current' : ''}" data-table="${esc(db.name + '.' + t.name)}" data-view="${type === 'VIEW' ? 1 : 0}" title="${esc(db.name + '.' + t.name)} · ${esc(type.toLowerCase())}">
          <span class="ico">${TYPE_ICON[type] || '▦'}</span><span class="name">${esc(t.name)}</span><span class="tag">${type === 'VIEW' ? 'view' : type === 'EXTERNAL' ? 'ext' : ''}</span>
          <button class="item-menu" data-objmenu="${esc(db.name + '.' + t.name)}" title="Actions">⋯</button></div>`;
      }).join('') || (q ? '' : '<div class="item indent muted small">empty</div>');
    });
    const tv = (cat.temp_views || []).filter(match);
    if (tv.length) {
      html += `<div class="item db static"><span class="chev"> </span><span class="ico">◌</span><span class="name">Temp views</span><span class="meta">${tv.length}</span></div>`;
      html += tv.map(t => `<div class="item indent obj ${cur === 'table:' + t ? 'current' : ''}" data-table="${esc(t)}" data-view="1" title="Temporary view (this session only)">
        <span class="ico">${TYPE_ICON.TEMP}</span><span class="name">${esc(t)}</span><span class="tag">temp</span>
        <button class="item-menu" data-objmenu="${esc(t)}" title="Actions">⋯</button></div>`).join('');
    }
    if (cat.error) html += `<p class="problem small">${esc(cat.error)}</p>`;
    if (!html) html = '<p class="muted small">No matches.</p>';
  }
  $('#catCount').textContent = cat ? nTables + (cat.temp_views || []).length : '';
  $('#catTables').innerHTML = html;
  const files = S.fileList.filter(f => match(f.path));
  $('#fileCount').textContent = S.fileList.length || '';
  $('#catFiles').innerHTML = files.map(f => `<div class="item obj ${cur === 'file:' + f.path ? 'current' : ''}" data-file="${esc(f.path)}" title="${esc(f.abs)}">
      <span class="ico">${fileIcon(f.path)}</span><span class="name">${esc(f.path.replace(/^data\//, ''))}</span><span class="meta">${fmtSize(f.size)}</span></div>`).join('')
    || `<p class="muted small">${q ? 'No matches.' : 'No files yet. Upload a CSV, JSON or Parquet file.'}</p>`;
}
function fileIcon(p) { const e = p.split('.').pop().toLowerCase(); return {csv: '▥', tsv: '▥', json: '{}', jsonl: '{}', parquet: '▣', orc: '▣', txt: '≡'}[e] || '🗎'; }

$('#catSearch').addEventListener('input', renderCatalogTree);
$('#catRefresh').onclick = loadCatalog;
$('#catCollapse').onclick = () => { (S.catalogData ? S.catalogData.databases : []).forEach(d => S.collapsedDbs.add(d.name)); ls.set('sf-collapsed-dbs', JSON.stringify([...S.collapsedDbs])); renderCatalogTree(); };
$('#catTables').addEventListener('click', e => {
  const menu = e.target.closest('[data-objmenu]');
  if (menu) { e.stopPropagation(); return objectMenu(menu.dataset.objmenu, menu.closest('[data-table]').dataset.view === '1', menu); }
  const db = e.target.closest('[data-db]');
  if (db) { const n = db.dataset.db; S.collapsedDbs.has(n) ? S.collapsedDbs.delete(n) : S.collapsedDbs.add(n); ls.set('sf-collapsed-dbs', JSON.stringify([...S.collapsedDbs])); return renderCatalogTree(); }
  const it = e.target.closest('[data-table]');
  if (it) openExplorer('table', it.dataset.table);
});
$('#catTables').addEventListener('dblclick', e => { const it = e.target.closest('[data-table]'); if (it) queryInNotebook(it.dataset.table); });
$('#catFiles').addEventListener('click', e => { const it = e.target.closest('[data-file]'); if (it) openExplorer('file', it.dataset.file); });
$('#catFiles').addEventListener('dblclick', e => { const it = e.target.closest('[data-file]'); if (it) loadFileInNotebook(it.dataset.file); });
$('#uploadInput').onchange = async e => {
  let last = null;
  for (const f of e.target.files) {
    const fd = new FormData(); fd.append('file', f);
    try { const r = await api('/api/files', {method: 'POST', body: fd}); last = r.path; toast('Uploaded to ' + r.path); } catch (err) { toast(err.message, 4000); }
  }
  e.target.value = ''; await loadCatalog();
  if (last) openExplorer('file', last);
};

function objectMenu(name, isView, anchor) {
  closeMenus();
  const m = document.createElement('div');
  m.className = 'dropdown open'; m.dataset.floating = '1'; m.style.position = 'absolute';
  const r = anchor.getBoundingClientRect(); m.style.left = r.left + 'px'; m.style.top = r.bottom + 'px';
  m.innerHTML = `<div class="menu"><button data-a="open">Open in explorer</button><button data-a="query">Query in notebook</button><button data-a="copy">Copy name</button><hr><button data-a="drop" class="danger">Drop ${isView ? 'view' : 'table'}…</button></div>`;
  document.body.appendChild(m);
  m.addEventListener('click', ev => {
    const a = ev.target.dataset.a; if (!a) return; m.remove();
    if (a === 'open') openExplorer('table', name);
    if (a === 'query') queryInNotebook(name);
    if (a === 'copy') navigator.clipboard.writeText(name).then(() => toast('Copied ' + name));
    if (a === 'drop') dropObject(name, isView);
  });
}

async function ensureNotebookOpen() {
  if (curTab()) return;
  const last = ls.get('sf-last', '');
  const list = (await api('/api/notebooks')).notebooks;
  if (last && list.some(n => n.name === last)) await openNotebook(last);
  else { const r = await api('/api/notebooks', {method: 'POST', json: {name: 'Scratch'}}); await loadNotebookList(); await openNotebook(r.name); }
}
async function queryInNotebook(name) {
  await ensureNotebookOpen();
  showNotebook();
  insertSnippet(`%sql\nSELECT * FROM ${name} LIMIT 100`);
}
async function loadFileInNotebook(p) {
  const ext = p.split('.').pop().toLowerCase();
  const base = p.split('/').pop().replace(/\.[^.]+$/, '').replace(/\W+/g, '_').toLowerCase() || 'df';
  const reader = ext === 'csv' || ext === 'tsv' ? `spark.read.option("header", True).option("inferSchema", True)${ext === 'tsv' ? '.option("sep", "\\t")' : ''}.csv("${p}")`
    : ext === 'json' || ext === 'jsonl' ? `spark.read.option("multiLine", ${ext === 'json' ? 'True' : 'False'}).json("${p}")`
    : ext === 'parquet' ? `spark.read.parquet("${p}")` : ext === 'orc' ? `spark.read.orc("${p}")` : `spark.read.text("${p}")`;
  await ensureNotebookOpen();
  showNotebook();
  insertSnippet(`df_${base} = ${reader}\ndf_${base}.createOrReplaceTempView("${base}")\ndisplay(df_${base})`);
}
async function dropObject(name, isView) {
  if (!confirm(`Drop ${isView ? 'view' : 'table'} ${name}?` + (isView ? '' : '\n\nFor managed tables this also deletes the data files.'))) return;
  try {
    const r = await api('/api/catalog/drop', {method: 'POST', json: {name, is_view: isView}});
    if (r.error) throw new Error(r.error);
    toast('Dropped ' + name);
    if (S.explorer && S.explorer.name === name) showNotebook();
    loadCatalog();
  } catch (e) { toast(e.message, 5000); }
}

function insertSnippet(code) {
  const c = selectedCell();
  if (c && !c.cm.getValue().trim()) { c.cm.setValue(code); c.cm.focus(); }
  else { const n = insertNew(c ? S.cells.indexOf(c) + 1 : S.cells.length, 'code'); n.cm.setValue(code); n.cm.focus(); }
  toast('Inserted. Press Shift+Enter to run.');
}

// ---------------------------------------------------------------- catalog explorer (main pane)
S.view = 'notebook'; S.explorer = null;
function highlightCatalog() {
  const cur = S.explorer && S.view === 'explorer' ? S.explorer.key : '';
  $$('#catTables [data-table]').forEach(el => el.classList.toggle('current', cur === 'table:' + el.dataset.table));
  $$('#catFiles [data-file]').forEach(el => el.classList.toggle('current', cur === 'file:' + el.dataset.file));
}
function setView(v) {
  S.view = v;
  $('#explorer').hidden = v !== 'explorer';
  $('#gitView').hidden = v !== 'git';
  $('#fileView').hidden = v !== 'file';
  $('#emptyState').hidden = v !== 'empty';
  $('#topbar').hidden = v !== 'notebook';
  $('#scroller').hidden = v !== 'notebook';
  $('#gitBtn').classList.toggle('active', v === 'git');
  renderTabs();
}
function showNotebook() {
  if (!S.tabs.length || !curTab()) { setView('empty'); renderEmptyState(); highlightCatalog(); $$('#nbList li').forEach(li => li.classList.remove('current')); return; }
  setView('notebook');
  highlightCatalog();
  setTimeout(() => S.cells.forEach(c => c.cm.refresh()), 20);
}
function showExplorerPane() { setView('explorer'); }

async function openExplorer(kind, name, tab) {
  const key = kind + ':' + name;
  const reuseTab = S.explorer && S.explorer.key === key ? S.explorer.tab : null;
  S.explorer = {kind, name, key, tab: tab || reuseTab || 'overview', data: null, loading: true, count: null};
  showExplorerPane(); highlightCatalog(); renderExplorer();
  const token = S.explorer;
  try {
    const data = kind === 'table' ? await api('/api/catalog/table?name=' + encodeURIComponent(name))
                                  : await api('/api/catalog/file?path=' + encodeURIComponent(name));
    if (S.explorer !== token) return;
    token.data = data;
  } catch (e) { if (S.explorer !== token) return; token.data = {error: e.message}; }
  token.loading = false; renderExplorer();
}

function explorerTabs(x) {
  const d = x.data || {};
  const tabs = [['overview', 'Overview'], ['sample', 'Sample data']];
  if (x.kind === 'table') tabs.push(['details', 'Details']);
  if (d.history) tabs.push(['history', 'History']);
  if (d.view_text) tabs.push(['definition', 'Definition']);
  return tabs;
}

function renderExplorer() {
  const x = S.explorer, box = $('#explorer');
  if (!x) return;
  const d = x.data || {};
  const parts = x.name.split('.');
  const title = x.kind === 'file' ? x.name.split('/').pop() : parts[parts.length - 1];
  const crumb = x.kind === 'file' ? 'Catalog / Files / ' + x.name.split('/').slice(0, -1).join('/')
    : 'Catalog / ' + (parts.length > 1 ? parts[0] : (d.is_view ? 'Temp views' : 'default'));
  const typ = (d.type || (x.kind === 'file' ? 'FILE' : '')).toUpperCase();
  const prov = (d.provider || d.format || '').toUpperCase();
  const pills = [prov && `<span class="pill ${prov === 'DELTA' ? 'green' : ''}">${esc(prov)}</span>`,
    typ && `<span class="pill ${typ === 'VIEW' ? 'purple' : ''}">${esc(d.is_view && !typ ? 'TEMP VIEW' : typ)}</span>`,
    d.is_view && !typ && '<span class="pill purple">TEMP VIEW</span>'].filter(Boolean).join('');
  const tabs = x.loading || d.error ? [] : explorerTabs(x);
  if (tabs.length && !tabs.some(t => t[0] === x.tab)) x.tab = 'overview';
  const actions = x.kind === 'table'
    ? `<button class="btn primary" data-x="query">▶ Query in notebook</button>
       <button class="btn" data-x="refresh">↻ Refresh</button>
       <div class="dropdown"><button class="btn ghost icon" title="More">⋯</button><div class="menu right">
         <button data-x="copy">Copy name</button><button data-x="copysql">Copy SELECT statement</button><hr>
         <button data-x="drop" class="danger">Drop ${d.is_view ? 'view' : 'table'}…</button></div></div>`
    : `<button class="btn primary" data-x="createtable">＋ Create table</button>
       <button class="btn" data-x="loadfile">Load in notebook</button>
       <button class="btn" data-x="refresh">↻ Refresh</button>`;
  box.innerHTML = `
    <header class="x-head">
      <div class="x-title">
        <button class="btn ghost sm back" data-x="back">← ${S.name ? 'Notebook: ' + esc(S.name) : 'Back'}</button>
        <div class="eyebrow">${esc(crumb)}</div>
        <div class="title-row"><h1>${esc(title)}</h1>${pills}</div>
        ${d.location || d.local_path ? `<div class="x-loc" title="${esc(d.location)}">${esc(d.local_path || d.location)}</div>` : ''}
      </div>
      <div class="x-actions">${x.loading ? '' : actions}</div>
    </header>
    ${tabs.length ? `<nav class="x-tabs">${tabs.map(([k, v]) => `<button data-tab="${k}" class="${x.tab === k ? 'on' : ''}">${v}</button>`).join('')}</nav>` : ''}
    <div class="x-body"></div>`;
  const body = $('.x-body', box);
  if (x.loading) body.innerHTML = `<div class="x-loading"><span class="spinner"></span> Loading ${x.kind === 'file' ? 'file preview' : 'table details'}…</div>`;
  else if (d.error) body.innerHTML = `<div class="out-error"><div class="ename">Could not load ${esc(x.name)}: <span>${esc(d.error)}</span></div></div>`;
  else renderExplorerTab(x, body);
  $$('.x-tabs button', box).forEach(b => b.onclick = () => { x.tab = b.dataset.tab; renderExplorer(); });
}

function statCard(label, value, sub, extra = '') {
  return `<article class="stat"><span>${esc(label)}</span><strong>${value}</strong><small>${sub || ''}</small>${extra}</article>`;
}

function renderExplorerTab(x, body) {
  const d = x.data;
  if (x.tab === 'overview') {
    const cols = d.columns || [];
    const parts = cols.filter(c => c.partition).map(c => c.name);
    const rowsVal = x.count != null ? Number(x.count).toLocaleString() : x.counting ? '<span class="spinner"></span>' : '—';
    const sample = d.sample ? d.sample.rows.length + (d.sample.truncated ? '+' : '') : '—';
    body.innerHTML = `
      <section class="stats">
        ${statCard('Format', esc((d.provider || d.format || (d.is_view ? 'view' : '—')).toUpperCase()), d.type ? esc(d.type.toLowerCase()) : (d.is_view ? 'temporary view' : 'file'))}
        ${statCard('Columns', cols.length, parts.length ? 'partitioned by ' + esc(parts.join(', ')) : 'not partitioned')}
        ${statCard('Rows', rowsVal, x.count != null ? 'exact count' : `<button class="lnk" data-x="count">Count rows</button>`)}
        ${statCard('Size on disk', d.size_bytes != null ? fmtSize(d.size_bytes) : '—', d.num_files != null ? d.num_files + ' data file' + (d.num_files === 1 ? '' : 's') : (d.is_view ? 'views store no data' : ''))}
      </section>
      <section class="x-card">
        <div class="x-card-head"><div><div class="eyebrow">Schema</div><h3>Columns</h3></div><span class="muted small">${cols.length} column${cols.length === 1 ? '' : 's'} · sample shows ${sample} row${sample === 1 ? '' : 's'}</span></div>
        <div class="tbl-wrap"><table class="res schema"><thead><tr><th class="idx">#</th><th>Column</th><th>Type</th><th>Comment</th></tr></thead><tbody>
        ${cols.map((c, i) => `<tr><td class="idx">${i + 1}</td><td><b>${esc(c.name)}</b>${c.partition ? ' <span class="badge RUNNING">PARTITION</span>' : ''}</td><td class="mono">${esc(c.type)}</td><td class="muted">${esc(c.comment || '')}</td></tr>`).join('')}
        </tbody></table></div>
      </section>
      ${x.kind === 'table' ? `<section class="x-card"><div class="x-card-head"><div><div class="eyebrow">About</div><h3>Properties</h3></div></div>
        <dl class="kv">${[['Full name', x.name], ['Owner', d.owner], ['Created', d.created], ['Location', d.location]].filter(r => r[1]).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></section>` : ''}`;
  } else if (x.tab === 'sample') {
    if (d.sample) {
      const wrap = document.createElement('section'); wrap.className = 'x-card';
      wrap.innerHTML = `<div class="x-card-head"><div><div class="eyebrow">Preview</div><h3>Sample data</h3></div><span class="muted small">first ${d.sample.limit} rows</span></div>`;
      wrap.appendChild(renderTable(d.sample, null));
      body.innerHTML = ''; body.appendChild(wrap);
    } else body.innerHTML = `<div class="out-error"><div class="ename">No sample: <span>${esc(d.sample_error || 'unavailable')}</span></div></div>`;
  } else if (x.tab === 'details') {
    body.innerHTML = `<section class="x-card"><div class="x-card-head"><div><div class="eyebrow">Metadata</div><h3>Table details</h3></div><span class="muted small">DESCRIBE TABLE EXTENDED</span></div>
      <dl class="kv">${(d.details || []).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') || '<dd class="muted">No extra details.</dd>'}</dl></section>`;
  } else if (x.tab === 'history') {
    const wrap = document.createElement('section'); wrap.className = 'x-card';
    wrap.innerHTML = `<div class="x-card-head"><div><div class="eyebrow">Delta Lake</div><h3>Version history</h3></div><span class="muted small">Query an old version with <code>SELECT * FROM ${esc(x.name)} VERSION AS OF n</code></span></div>`;
    wrap.appendChild(renderTable(d.history, null));
    body.innerHTML = ''; body.appendChild(wrap);
  } else if (x.tab === 'definition') {
    body.innerHTML = `<section class="x-card"><div class="x-card-head"><div><div class="eyebrow">View</div><h3>Definition</h3></div></div><pre class="x-sql">${esc(d.view_text)}</pre></section>`;
  }
}

$('#explorer').addEventListener('click', async e => {
  const b = e.target.closest('[data-x]'); if (!b) return;
  const x = S.explorer, a = b.dataset.x; if (!x) return;
  closeMenus();
  if (a === 'back') return showNotebook();
  if (a === 'refresh') return openExplorer(x.kind, x.name, x.tab);
  if (a === 'query') return queryInNotebook(x.name);
  if (a === 'loadfile') return loadFileInNotebook(x.name);
  if (a === 'copy') return navigator.clipboard.writeText(x.name).then(() => toast('Copied ' + x.name));
  if (a === 'copysql') return navigator.clipboard.writeText(`SELECT * FROM ${x.name} LIMIT 100`).then(() => toast('Copied SELECT statement'));
  if (a === 'drop') return dropObject(x.name, !!(x.data && x.data.is_view));
  if (a === 'count') {
    x.counting = true; renderExplorer();
    try { const r = await api('/api/catalog/count?name=' + encodeURIComponent(x.name)); if (r.error) throw new Error(r.error); x.count = r.count; }
    catch (err) { toast(err.message, 5000); }
    x.counting = false; if (S.explorer === x) renderExplorer();
  }
  if (a === 'createtable') {
    const suggested = x.name.split('/').pop().replace(/\.[^.]+$/, '').replace(/\W+/g, '_').toLowerCase();
    const name = prompt('New table name (optionally database.table)', 'default.' + suggested);
    if (!name) return;
    toast('Creating ' + name + '…', 8000);
    try {
      const r = await api('/api/catalog/create-from-file', {method: 'POST', json: {path: x.name, name}});
      if (r.error) throw new Error(r.error);
      toast(`Created ${r.name} (${r.format})`); await loadCatalog(); openExplorer('table', r.name);
    } catch (err) { toast(err.message, 6000); }
  }
});

// ---------------------------------------------------------------- sidebar / menus
function showPanel(name, force = false) {
  const app = $('#app'), btn = $(`.rail-btn[data-panel="${name}"]`);
  const already = !force && btn.classList.contains('active') && !app.classList.contains('no-sidebar');
  if (already) { app.classList.add('no-sidebar'); btn.classList.remove('active'); ls.set('sf-panel', ''); return; }
  app.classList.remove('no-sidebar');
  $$('.rail-btn[data-panel]').forEach(b => b.classList.toggle('active', b === btn));
  $$('#sidebar .panel').forEach(p => p.hidden = p.dataset.panel !== name);
  ls.set('sf-panel', name);
  if (name === 'catalog') loadCatalog();
  if (name === 'cluster') { refreshCluster().then(() => { renderClusterCard(); fillConfigForm(); }); loadLog(); }
  if (name === 'workspace') { loadNotebookList(); if (window.SFGit) window.SFGit.refresh(); }
  setTimeout(() => S.cells.forEach(c => c.cm.refresh()), 30);
}
$$('.rail-btn[data-panel]').forEach(b => b.onclick = () => showPanel(b.dataset.panel));

// close open menus on any press outside them (the code editor swallows plain clicks) and on Escape
document.addEventListener('mousedown', e => { if (!e.target.closest('.dropdown')) closeMenus(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.querySelector('.dropdown.open')) closeMenus(); }, true);
function closeMenus() { $$('.dropdown.open').forEach(d => d.dataset.floating ? d.remove() : d.classList.remove('open')); }
document.addEventListener('click', e => {
  const trigger = e.target.closest('.dropdown > button');
  if (trigger) { const d = trigger.parentElement, open = d.classList.contains('open'); closeMenus(); if (!open) d.classList.add('open'); return; }
  const item = e.target.closest('.menu button');
  if (item) { closeMenus(); menuAction(item.dataset.act); return; }
  if (!e.target.closest('.dropdown')) closeMenus();
});

async function menuAction(act) {
  const c = selectedCell();
  if (!curTab() && !['start', 'stop', 'restart', 'details'].includes(act)) return;
  switch (act) {
    case 'start': case 'stop': case 'restart': case 'details': return clusterAction(act);
    case 'run-above': return runMany(S.cells.slice(0, c ? S.cells.indexOf(c) : 0));
    case 'run-below': return runMany(S.cells.slice(c ? S.cells.indexOf(c) : 0));
    case 'clear-outputs': S.cells.forEach(x => { if (!(x.run && ['running', 'queued'].includes(x.run.status))) { x.outputs = []; x.run = null; renderOutputs(x); renderStatus(x); refreshCellChrome(x); } }); return markDirty();
    case 'clear-state': await api(`/api/notebooks/${encodeURIComponent(S.name)}/reset-state`, {method: 'POST'}); return toast('State cleared: variables for this notebook were reset');
    case 'clear-state-run': await api(`/api/notebooks/${encodeURIComponent(S.name)}/reset-state`, {method: 'POST'}); return runMany(S.cells);
    case 'export-ipynb': await saveNow(); location.href = `/api/notebooks/${encodeURIComponent(S.name)}/download`; return;
    case 'export-py': await saveNow(); location.href = `/api/notebooks/${encodeURIComponent(S.name)}/download?format=py`; return;
    case 'clone': { await saveNow(); const r = await api(`/api/notebooks/${encodeURIComponent(S.name)}/clone`, {method: 'POST'}); await loadNotebookList(); return openNotebook(r.name); }
    case 'toggle-lines': S.lineNumbers = !S.lineNumbers; ls.set('sf-lines', S.lineNumbers ? '1' : '0'); S.cells.forEach(x => x.cm.setOption('lineNumbers', S.lineNumbers)); return;
    case 'collapse-all': S.cells.forEach(x => { x.collapsed = true; refreshCellChrome(x); }); return markDirty();
    case 'expand-all': S.cells.forEach(x => { x.collapsed = false; refreshCellChrome(x); }); return markDirty();
    case 'delete': return deleteNotebook(S.name);
  }
}

// ---------------------------------------------------------------- themes
function currentThemeSetting() { return ls.get('sf-theme2', 'dark'); }
function applyTheme(setting) {
  const t = setting === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : setting;
  document.documentElement.dataset.theme = t;
  $$('#themeMenu button').forEach(b => b.classList.toggle('on', b.dataset.theme === setting));
  // charts read their colours from the theme, so redraw them
  S.cells.forEach(c => { if ((c.outputs || []).some(o => o.kind === 'table' && o.view === 'chart')) renderOutputs(c); });
}
$('#themeBtn').onclick = e => { e.stopPropagation(); const m = $('#themeMenu'); m.hidden = !m.hidden; applyTheme(currentThemeSetting()); };
$('#themeMenu').addEventListener('click', e => {
  const b = e.target.closest('button[data-theme]'); if (!b) return;
  ls.set('sf-theme2', b.dataset.theme); applyTheme(b.dataset.theme); $('#themeMenu').hidden = true;
});
document.addEventListener('click', e => { if (!e.target.closest('#themeMenu, #themeBtn')) $('#themeMenu').hidden = true; });
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (currentThemeSetting() === 'system') applyTheme('system'); });
$('#helpBtn').onclick = () => modal('Keyboard shortcuts', `
  <table class="kbd-table">
  <tr><td colspan="2"><b>Editing a cell</b></td></tr>
  <tr><td><kbd>Shift</kbd>+<kbd>Enter</kbd></td><td>Run cell and move to the next one</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>Enter</kbd></td><td>Run cell</td></tr>
  <tr><td><kbd>Alt</kbd>+<kbd>Enter</kbd></td><td>Run cell and insert a new one below</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>Space</kbd></td><td>Autocomplete (suggestions that pop up while typing are accepted with <kbd>Tab</kbd>)</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>I</kbd></td><td>AI: generate or edit this cell from a prompt</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>/</kbd></td><td>Toggle comment</td></tr>
  <tr><td><kbd>Ctrl</kbd>+<kbd>S</kbd></td><td>Save now (notebooks also autosave)</td></tr>
  <tr><td><kbd>Esc</kbd></td><td>Command mode</td></tr>
  <tr><td colspan="2"><b>Tabs</b></td></tr>
  <tr><td><kbd>Alt</kbd>+<kbd>W</kbd></td><td>Close the current tab</td></tr>
  <tr><td><kbd>Alt</kbd>+<kbd>]</kbd> / <kbd>Alt</kbd>+<kbd>[</kbd></td><td>Next / previous tab</td></tr>
  <tr><td><kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd></td><td>Reopen the last closed tab</td></tr>
  <tr><td>Middle-click / right-click a tab</td><td>Close it / more options (close others, close to the right, close all)</td></tr>
  <tr><td colspan="2"><b>Command mode</b></td></tr>
  <tr><td><kbd>Enter</kbd></td><td>Edit the selected cell</td></tr>
  <tr><td><kbd>↑</kbd> <kbd>↓</kbd> / <kbd>K</kbd> <kbd>J</kbd></td><td>Select previous / next cell</td></tr>
  <tr><td><kbd>A</kbd> / <kbd>B</kbd></td><td>Insert cell above / below</td></tr>
  <tr><td><kbd>D</kbd> <kbd>D</kbd></td><td>Delete cell</td></tr>
  <tr><td><kbd>Z</kbd></td><td>Undo last cell delete</td></tr>
  <tr><td><kbd>Y</kbd> / <kbd>S</kbd> / <kbd>M</kbd></td><td>Make cell Python / SQL / Markdown</td></tr>
  <tr><td><kbd>O</kbd></td><td>Show / hide output</td></tr>
  </table>
  <p class="muted small">Magics: <code>%sql</code>, <code>%md</code>, <code>%python</code>, <code>%pip install …</code>, <code>%sh</code>, <code>%fs ls data</code>.
  Built-ins: <code>spark</code>, <code>sc</code>, <code>display(df)</code>, <code>displayHTML(html)</code>, <code>dbutils.fs</code>, <code>F</code> (functions), <code>T</code> (types). SQL results are available in Python as <code>_sqldf</code>.</p>
  <p class="muted small org-line">SparkForge ${esc(($('#rail .logo').title || '').split(' · ')[0].replace('SparkForge ', ''))} · an initiative by <a href="https://www.cloudanddatauniverse.com" target="_blank" rel="noreferrer" class="org-link"><img src="/static/img/cdu-logo.png" alt="" class="org-logo"><b>CloudAndDataUniverse</b></a> · open source under Apache-2.0</p>`);

// ---------------------------------------------------------------- command-mode keys
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); return; }
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const k = e.key.toLowerCase();
    if (k === 'w') { e.preventDefault(); if (S.name) closeTabs('one', S.name); return; }
    if (k === 't' && e.shiftKey) { e.preventDefault(); reopenTab(); return; }
    if ((k === 'pagedown' || k === ']' || k === 'pageup' || k === '[') && S.tabs.length > 1) {
      e.preventDefault();
      const i = S.tabs.findIndex(t => t.name === S.name), d = (k === 'pagedown' || k === ']') ? 1 : -1;
      openNotebook(S.tabs[(i + d + S.tabs.length) % S.tabs.length].name); return;
    }
  }
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || !$('#modal').hidden) { if (e.key === 'Escape') $('#modal').hidden = true; return; }
  const c = selectedCell(); if (!c) return;
  const i = S.cells.indexOf(c);
  const key = e.key;
  if (key === 'Enter' && e.shiftKey) { e.preventDefault(); return runCell(c, {advance: true}); }
  if (key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); return runCell(c); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (key === 'Enter') { e.preventDefault(); if (langOf(c.cm.getValue()) === 'md') editMarkdown(c); c.cm.focus(); return; }
  if (key === 'ArrowUp' || key === 'k') { e.preventDefault(); if (i > 0) select(S.cells[i - 1].id); return; }
  if (key === 'ArrowDown' || key === 'j') { e.preventDefault(); if (i < S.cells.length - 1) select(S.cells[i + 1].id); return; }
  if (key === 'a') { const n = insertNew(i, 'code'); enterCommandMode(); n.cm.getInputField().blur(); return; }
  if (key === 'b') { const n = insertNew(i + 1, 'code'); enterCommandMode(); n.cm.getInputField().blur(); return; }
  if (key === 'd') { const now = Date.now(); if (now - S.dPressed < 600) { S.dPressed = 0; deleteCell(c); } else S.dPressed = now; return; }
  if (key === 'z' && S.lastDeleted) { const d = S.lastDeleted; S.lastDeleted = null; addCell(d.data, Math.min(d.index, S.cells.length)); S.cells.forEach(refreshCellChrome); markDirty(); return; }
  if (key === 'y') return setLang(c, 'python');
  if (key === 's') return setLang(c, 'sql');
  if (key === 'm') return setLang(c, 'md');
  if (key === 'o') { c.collapsed = !c.collapsed; refreshCellChrome(c); markDirty(); }
});

// ---------------------------------------------------------------- boot
async function boot() {
  const startHash = location.hash;
  const panel = ls.get('sf-panel', 'workspace');
  if (panel) showPanel(panel, true); else $('#app').classList.add('no-sidebar');
  await refreshCluster();
  const list = await loadNotebookList();
  const exists = n => n && (list.some(x => x.name === n) || String(n).startsWith('repos/'));
  let saved = {open: [], active: null};
  try { saved = JSON.parse(ls.get('sf-tabs', '{}')) || saved; } catch (e) {}
  const fromHash = decodeURIComponent((location.hash.match(/^#\/notebook\/(.+)$/) || [])[1] || '');
  const open = (saved.open || []).filter(exists);
  // restore tabs lazily: only the active one is loaded now, the others load when clicked
  open.forEach(n => S.tabs.push({name: n, loaded: false}));
  let active = [fromHash, saved.active, open[0]].find(exists);
  if (!active && !saved.open) active = exists('Getting Started') ? 'Getting Started' : list[0] && list[0].name;
  if (active) await openNotebook(active);
  else showNotebook();
  if (!list.length) { const r = await api('/api/notebooks', {method: 'POST', json: {name: 'My First Notebook'}}); await loadNotebookList(); await openNotebook(r.name); }
  renderTabs();
  const gitHash = startHash.match(/^#\/git(?:\/(.+))?$/);
  if (gitHash && window.SFGit) window.SFGit.open(gitHash[1] ? decodeURIComponent(gitHash[1]) : null);
  setInterval(() => { refreshCluster(); S.cells.forEach(c => { if (c.run && c.run.status === 'running') renderStatus(c); }); }, 2500);
  setInterval(() => { if (!$('[data-panel=cluster].panel').hidden) loadLog(); }, 8000);
  if (S.cluster.state === 'running') loadCatalog();
}
window.addEventListener('hashchange', () => {
  const n = decodeURIComponent((location.hash.match(/^#\/notebook\/(.+)$/) || [])[1] || '');
  if (n && (n !== S.name || S.view !== 'notebook')) openNotebook(n);
  else if (/^#\/git/.test(location.hash) && window.SFGit && S.view !== 'git') window.SFGit.open(decodeURIComponent(location.hash.split('/')[2] || '') || null);
});
window.SF = {api, toast, esc, $, $$, ls, setView, showNotebook, renderTable, fmtDuration, fmtSize, palette,
  langOf, runCell, markDirty, selectedCell, insertNew, select, refreshCellChrome, renderOutputs, showPanel, closeMenus2: closeMenus,
  cellsOf: c => ((S.tabs.find(t => t.name === c.nbName) || {}).cells || S.cells),
  openNotebook, ensureNotebookOpen, insertSnippet: code => insertSnippet(code), state: S, closeMenus,
  modal, dispName, repoOf, closeTab, saveTabsUnder, reloadTabsUnder, loadNotebookList, cmMode, setHash: h => history.replaceState(null, '', h)};
boot();
})();
