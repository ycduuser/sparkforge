/* SparkForge Git: repos in the workspace, a Git view (changes, history, branches) and GitHub / Azure DevOps accounts. */
(() => {
'use strict';
const SF = window.SF;
const {toast, esc, $, $$, ls} = SF;

const G = {
  setup: null, repos: [], trees: {}, expanded: new Set(), closedDirs: new Set(),
  reopen: new Set(), repo: null, info: null, tab: 'changes', sel: null, checked: null, diff: null,
  log: null, commitSel: null, commitDetail: null, branches: null, busy: false, file: null, lastSig: '',
};
try { JSON.parse(ls.get('sf-git-open', '[]')).forEach(r => G.expanded.add(r)); } catch (e) {}
const saveExpanded = () => ls.set('sf-git-open', JSON.stringify([...G.expanded]));
const nbId = (repo, path) => `repos/${repo}/${path}`;
const prefix = repo => `repos/${repo}/`;
const enc = encodeURIComponent;
const isNotebookPath = p => /\.ipynb$/.test(p);
const PROVIDER = {github: 'GitHub', azure: 'Azure DevOps', practice: 'Practice remote', other: 'Remote', none: 'Local only'};
const KIND = {modified: ['M', 'Modified'], new: ['A', 'New file'], deleted: ['D', 'Deleted'], renamed: ['R', 'Renamed'], conflict: ['!', 'Conflict']};

async function gapi(path, opts = {}) {
  const o = {headers: {}, ...opts};
  if (o.json !== undefined) { o.body = JSON.stringify(o.json); o.headers['Content-Type'] = 'application/json'; delete o.json; }
  const res = await fetch(path, o);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : {error: (await res.text()).replace(/<[^>]+>/g, ' ').trim().slice(0, 300)};
  if (!res.ok) { const err = new Error(data.error || res.statusText); err.data = data; throw err; }
  return data;
}
function fail(e) {
  if (e.data && e.data.needs_identity) { toast(e.message, 4000); return accountsModal(); }
  toast(e.message, 7000);
  if (e.data && e.data.details) console.warn('git:', e.data.details);
}
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  if (s < 86400 * 30) return Math.floor(s / 86400) + ' d ago';
  return new Date(iso).toLocaleDateString();
}
const syncBadge = r => [r.ahead ? `<span class="sync up" title="${r.ahead} commit(s) to push">↑${r.ahead}</span>` : '',
  r.behind ? `<span class="sync down" title="${r.behind} commit(s) to pull">↓${r.behind}</span>` : ''].join('');

// Runs a Git command that may change files on disk: saves open notebooks of the repo first, reloads them afterwards.
async function op(repo, fn, {touchesFiles = true, quiet = false} = {}) {
  if (G.busy) return toast('Git is busy, one moment…');
  G.busy = true; renderView();
  try {
    if (repo) await SF.saveTabsUnder(prefix(repo));
    const r = await fn();
    if (repo && touchesFiles) {
      (await SF.reloadTabsUnder(prefix(repo)) || []).forEach(n => G.reopen.add(n));
      for (const n of [...G.reopen]) {
        if (!n.startsWith(prefix(repo))) continue;
        try {
          await gapi('/api/notebooks/' + enc(n)); G.reopen.delete(n);
          const view = S().view;
          await SF.openNotebook(n, {background: true});
          if (view === 'git' || view === 'file') { SF.setView(view); SF.setHash('#/git/' + enc(repo)); }
        } catch (e) { /* still conflicted or gone */ }
      }
    }
    return r;
  } catch (e) { if (!quiet) fail(e); else throw e; return null; }
  finally { G.busy = false; await refresh(); if (S().view === 'git') await loadRepo(); }
}
const S = () => SF.state;

// ---------------------------------------------------------------- sidebar: repos and their files
async function refresh() {
  try {
    const r = await gapi('/api/git/repos');
    G.repos = r.repos; G.gitMissing = !r.git;
    await Promise.all(G.repos.filter(x => G.expanded.has(x.name) && !x.error).map(async x => {
      try { G.trees[x.name] = (await gapi(`/api/git/repos/${enc(x.name)}/tree`)).entries; } catch (e) { G.trees[x.name] = []; }
    }));
  } catch (e) { G.repos = []; }
  const sig = JSON.stringify([G.repos, G.trees, [...G.expanded], [...G.closedDirs], S().name]);
  if (sig !== G.lastSig) { G.lastSig = sig; renderRepos(); }
  updatePill();
}

function renderRepos() {
  const box = $('#repoList');
  if (!box) return;
  if (G.gitMissing) {
    box.innerHTML = `<div class="git-empty small">Git is not installed. <a href="https://git-scm.com/downloads" target="_blank" rel="noreferrer">Install Git</a>, then restart SparkForge.</div>`;
    return;
  }
  if (!G.repos.length) {
    box.innerHTML = `<div class="git-empty small">No repos yet. <button class="lnk" data-g="new">Create one</button> (try a practice remote, no account needed) or <button class="lnk" data-g="clone">clone</button> from GitHub or Azure DevOps.</div>`;
    return;
  }
  const cur = S().name || '';
  box.innerHTML = G.repos.map(r => {
    const open = G.expanded.has(r.name);
    let html = `<div class="item repo ${G.repo === r.name && S().view === 'git' ? 'current' : ''}" data-repo="${esc(r.name)}" title="${esc(r.remote || 'No remote yet')}">
      <span class="chev">${open ? '▾' : '▸'}</span><span class="ico git-ico">⎇</span><span class="name">${esc(r.name)}</span>
      <span class="meta">${esc(r.branch || '')}</span>${syncBadge(r)}
      ${r.conflicts ? `<span class="chg conflict" title="Conflicts to resolve">!${r.conflicts}</span>` : r.changes ? `<span class="chg" title="${r.changes} uncommitted change(s)">${r.changes}</span>` : ''}
      <button class="item-menu" data-repo-menu="${esc(r.name)}" title="Repo actions">⋯</button></div>`;
    if (open) html += renderTree(r.name, G.trees[r.name] || [], cur);
    return html;
  }).join('');
}

function renderTree(repo, entries, cur) {
  const hidden = p => p.split('/').slice(0, -1).some((_, i, parts) => G.closedDirs.has(repo + '/' + p.split('/').slice(0, i + 1).join('/')));
  return entries.filter(e => !hidden(e.path)).map(e => {
    const depth = e.path.split('/').length;
    const name = e.path.split('/').pop();
    const pad = `style="padding-left:${10 + depth * 14}px"`;
    if (e.type === 'dir') {
      const closed = G.closedDirs.has(repo + '/' + e.path);
      return `<div class="item rfile dir" ${pad} data-rdir="${esc(e.path)}" data-r="${esc(repo)}"><span class="chev">${closed ? '▸' : '▾'}</span><span class="name">${esc(name)}</span>
        <button class="item-menu" data-file-menu="${esc(e.path)}" data-r="${esc(repo)}" data-kind="dir" title="Actions">⋯</button></div>`;
    }
    const id = nbId(repo, e.path);
    const st = e.status ? `<span class="fst ${e.status}" title="${esc((KIND[e.status] || ['', e.status])[1])}">${(KIND[e.status] || ['?'])[0]}</span>` : '';
    return `<div class="item rfile ${e.type} ${id === cur ? 'current' : ''} ${e.status ? 'st-' + e.status : ''}" ${pad} data-rfile="${esc(e.path)}" data-r="${esc(repo)}" data-type="${e.type}" title="${esc(e.path)}">
      <span class="ico">${e.type === 'notebook' ? '▤' : '·'}</span><span class="name">${esc(name)}</span>${st}
      <button class="item-menu" data-file-menu="${esc(e.path)}" data-r="${esc(repo)}" data-kind="${e.type}" title="Actions">⋯</button></div>`;
  }).join('');
}

$('#repoList').addEventListener('click', e => {
  const g = e.target.closest('[data-g]');
  if (g) return g.dataset.g === 'new' ? newRepoModal() : cloneModal();
  const rm = e.target.closest('[data-repo-menu]');
  if (rm) { e.stopPropagation(); return repoMenu(rm.dataset.repoMenu, rm); }
  const fm = e.target.closest('[data-file-menu]');
  if (fm) { e.stopPropagation(); return fileMenu(fm.dataset.r, fm.dataset.fileMenu, fm.dataset.kind, fm); }
  const repoEl = e.target.closest('[data-repo]');
  if (repoEl) {
    const r = repoEl.dataset.repo;
    if (e.target.closest('.chev')) { G.expanded.has(r) ? G.expanded.delete(r) : G.expanded.add(r); saveExpanded(); return refresh(); }
    if (!G.expanded.has(r)) { G.expanded.add(r); saveExpanded(); }
    return open(r);
  }
  const d = e.target.closest('[data-rdir]');
  if (d) { const k = d.dataset.r + '/' + d.dataset.rdir; G.closedDirs.has(k) ? G.closedDirs.delete(k) : G.closedDirs.add(k); G.lastSig = ''; return refresh(); }
  const f = e.target.closest('[data-rfile]');
  if (f) return openPath(f.dataset.r, f.dataset.rfile, f.dataset.type);
});

function openPath(repo, path, type) {
  if (type === 'notebook') return SF.openNotebook(nbId(repo, path));
  return openFile(repo, path);
}

function floatMenu(anchor, items, onPick) {
  SF.closeMenus();
  const m = document.createElement('div');
  m.className = 'dropdown open'; m.dataset.floating = '1'; m.style.position = 'fixed';
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 240) + 'px'; m.style.top = r.bottom + 'px';
  m.innerHTML = `<div class="menu">${items.map(i => i === '-' ? '<hr>' : `<button data-a="${i[0]}" class="${i[2] || ''}">${i[1]}</button>`).join('')}</div>`;
  document.body.appendChild(m);
  m.addEventListener('click', ev => { const a = ev.target.closest('[data-a]'); if (!a) return; m.remove(); onPick(a.dataset.a); });
}

function repoMenu(name, anchor) {
  const r = G.repos.find(x => x.name === name) || {};
  const items = [['git', '⎇ Open Git view'], ['pull', '↓ Pull'], ['push', '↑ Push'], '-',
    ['nb', '＋ New notebook…'], ['file', '＋ New file…'], ['folder', '＋ New folder…'], '-'];
  if (!r.remote) items.push(['publish', '⇪ Publish to GitHub / Azure DevOps / practice remote…']);
  if (r.web) items.push(['web', `↗ Open on ${PROVIDER[r.provider]}`]);
  items.push(['remove', 'Remove from workspace…', 'danger']);
  floatMenu(anchor, items, a => {
    if (a === 'git') return open(name);
    if (a === 'pull') return pull(name);
    if (a === 'push') return push(name);
    if (a === 'nb' || a === 'file' || a === 'folder') return newItem(name, '', a);
    if (a === 'publish') return publishModal(name);
    if (a === 'web') return window.open(r.web, '_blank', 'noreferrer');
    if (a === 'remove') return removeRepo(name);
  });
}

function fileMenu(repo, path, kind, anchor) {
  const items = kind === 'dir'
    ? [['nb', '＋ New notebook here…'], ['file', '＋ New file here…'], ['folder', '＋ New folder here…'], '-', ['rename', 'Rename…'], ['delete', 'Delete', 'danger']]
    : [['open', 'Open'], ['diff', 'Show changes'], ['rename', 'Rename…'], ['delete', 'Delete', 'danger']];
  floatMenu(anchor, items, async a => {
    try {
      if (a === 'open') return openPath(repo, path, kind);
      if (a === 'diff') { await open(repo); G.sel = path; G.tab = 'changes'; return loadRepo(); }
      if (a === 'nb' || a === 'file' || a === 'folder') return newItem(repo, path, a);
      if (a === 'rename') {
        const nn = prompt('New name', path.split('/').pop()); if (!nn) return;
        const id = nbId(repo, path);
        if (S().tabs.some(t => t.name === id)) return renameOpenNotebook(id, nn);
        await gapi(`/api/git/repos/${enc(repo)}/files`, {method: 'POST', json: {op: 'rename', path, new_name: nn}});
        if (G.file && G.file.repo === repo && G.file.path === path) G.file = null;
        return refresh();
      }
      if (a === 'delete') {
        if (!confirm(`Delete ${path}?\n\nIt moves to repos/.trash. Commit the deletion to remove it from the repo.`)) return;
        await SF.closeTab(nbId(repo, path), {save: false, remember: false});
        await gapi(`/api/git/repos/${enc(repo)}/files`, {method: 'POST', json: {op: 'delete', path}});
        return refresh();
      }
    } catch (e) { fail(e); }
  });
}
async function renameOpenNotebook(id, nn) {
  const r = await gapi(`/api/notebooks/${enc(id)}/rename`, {method: 'POST', json: {name: nn}}).catch(fail);
  if (!r) return;
  await SF.closeTab(id, {save: false, remember: false});
  await SF.openNotebook(r.name);
  refresh();
}

async function newItem(repo, dir, kind) {
  const label = {nb: 'Notebook name', file: 'File name (e.g. README.md, utils.py, query.sql)', folder: 'Folder name'}[kind];
  const name = prompt(label, kind === 'nb' ? 'new_notebook' : '');
  if (!name) return;
  try {
    const r = await gapi(`/api/git/repos/${enc(repo)}/files`, {method: 'POST', json: {op: {nb: 'new_notebook', file: 'new_file', folder: 'new_folder'}[kind], dir, name}});
    G.expanded.add(repo); saveExpanded();
    await refresh();
    if (kind === 'nb') SF.openNotebook(r.id);
    if (kind === 'file') openFile(repo, r.path);
  } catch (e) { fail(e); }
}

async function removeRepo(name) {
  const r = G.repos.find(x => x.name === name) || {};
  const warn = r.changes ? `\n\n⚠ It has ${r.changes} uncommitted change(s).` : '';
  const warn2 = r.ahead ? `\n⚠ ${r.ahead} commit(s) were never pushed.` : '';
  if (!confirm(`Remove "${name}" from this workspace?${warn}${warn2}\n\nThe folder moves to repos/.trash. Nothing on GitHub / Azure DevOps is deleted.`)) return;
  for (const t of [...S().tabs]) if (t.name.startsWith(prefix(name))) await SF.closeTab(t.name, {save: false, remember: false});
  try { await gapi(`/api/git/repos/${enc(name)}`, {method: 'DELETE'}); toast('Moved to repos/.trash'); } catch (e) { fail(e); }
  if (G.repo === name) { G.repo = null; if (S().view === 'git') renderStart(); }
  refresh();
}

// ---------------------------------------------------------------- branch pill in the notebook header
function updatePill() {
  const pill = $('#gitPill');
  const repo = SF.repoOf(S().name);
  const r = repo && G.repos.find(x => x.name === repo);
  if (!r) { pill.hidden = true; return; }
  pill.hidden = false;
  const file = S().name.split('/').slice(2).join('/');
  const tree = G.trees[repo] || [];
  const mine = (tree.find(e => e.path === file) || {}).status;
  pill.innerHTML = `<span class="ico">⎇</span>${esc(repo)} <b>${esc(r.branch || '')}</b>${syncBadge(r)}${mine ? `<span class="fst ${mine}">${KIND[mine] ? KIND[mine][0] : ''}</span>` : ''}${r.changes ? `<span class="chg">${r.changes}</span>` : ''}`;
  pill.title = `${repo} on ${r.branch}${r.changes ? ` · ${r.changes} uncommitted change(s)` : ''} · click to commit, push or pull`;
}
$('#gitPill').onclick = () => { const repo = SF.repoOf(S().name); if (repo) { G.sel = S().name.split('/').slice(2).join('/'); open(repo); } };

// ---------------------------------------------------------------- Git view
async function open(repo) {
  if (!G.setup) G.setup = await gapi('/api/git/setup').catch(() => ({git: null}));
  if (!G.repos.length) await refresh();
  repo = repo || SF.repoOf(S().name) || ls.get('sf-git-repo', '') || (G.repos[0] && G.repos[0].name);
  if (!repo || !G.repos.some(r => r.name === repo)) { G.repo = null; SF.setView('git'); SF.setHash('#/git'); return renderStart(); }
  if (G.repo !== repo) { G.sel = null; G.checked = null; G.log = null; G.commitSel = null; G.commitDetail = null; G.branches = null; G.diff = null; }
  G.repo = repo; ls.set('sf-git-repo', repo);
  SF.setView('git'); SF.setHash('#/git/' + enc(repo));
  G.lastSig = ''; refresh();
  await loadRepo();
}

async function loadRepo({soft = false} = {}) {
  if (!G.repo) return;
  let info;
  try { info = await gapi(`/api/git/repos/${enc(G.repo)}`); }
  catch (e) { G.info = null; G.repo = null; renderStart(); return; }
  if (soft && JSON.stringify(info) === JSON.stringify(G.info)) return;  // nothing changed: keep focus and scroll
  G.info = info;
  const paths = G.info.files.map(f => f.path);
  if (!G.checked) G.checked = new Set(paths);
  else { for (const p of [...G.checked]) if (!paths.includes(p)) G.checked.delete(p); }
  G.known = G.known || new Set();
  for (const k of [...G.known]) if (k.startsWith(G.repo + '\0') && !paths.includes(k.slice(G.repo.length + 1))) G.known.delete(k);
  paths.forEach(p => { if (!G.known.has(G.repo + '\0' + p)) { G.known.add(G.repo + '\0' + p); G.checked.add(p); } });
  if (G.sel && !paths.includes(G.sel)) G.sel = null;
  if (!G.sel && paths.length) G.sel = paths[0];
  if (G.tab === 'changes' && G.sel) loadDiff(); else G.diff = null;
  if (G.tab === 'history') loadLog();
  if (G.tab === 'branches') loadBranches();
  renderView();
}
async function loadDiff() {
  const f = (G.info.files || []).find(x => x.path === G.sel);
  if (!f) { G.diff = null; return renderView(); }
  if (f.kind === 'conflict') { G.diff = {conflict: true, path: f.path}; return renderView(); }
  const q = `path=${enc(f.path)}` + (f.orig ? `&old=${enc(f.orig)}` : '');
  try { G.diff = await gapi(`/api/git/repos/${enc(G.repo)}/diff?${q}`); } catch (e) { G.diff = {error: e.message, path: f.path}; }
  renderView();
}
async function loadLog() {
  try { G.log = await gapi(`/api/git/repos/${enc(G.repo)}/log?all=1&limit=200`); } catch (e) { G.log = {commits: [], error: e.message}; }
  if (!G.commitSel && G.log.commits.length) G.commitSel = G.log.commits[0].sha;
  if (G.commitSel) loadCommit(G.commitSel);
  renderView();
}
async function loadCommit(sha) {
  G.commitSel = sha; G.commitDetail = null; renderView();
  try { G.commitDetail = await gapi(`/api/git/repos/${enc(G.repo)}/commit/${sha}`); } catch (e) { G.commitDetail = {error: e.message}; }
  renderView();
}
async function loadBranches() {
  try { G.branches = await gapi(`/api/git/repos/${enc(G.repo)}/branches`); } catch (e) { G.branches = {local: [], remote: [], error: e.message}; }
  renderView();
}

function renderStart() {
  const box = $('#gitView');
  const g = G.setup || {};
  const noGit = !g.git;
  box.innerHTML = `<div class="git-start">
    <div class="eyebrow">Version control</div><h1>Practise Git with your Spark notebooks</h1>
    <p class="muted">Keep notebooks in Git repos, then commit, push, pull, branch and merge, the way teams do on GitHub and Azure DevOps. Notebooks in repos are saved <b>without outputs</b>, so diffs show only code.</p>
    ${noGit ? `<div class="git-banner err">Git is not installed. Install it from <a href="https://git-scm.com/downloads" target="_blank" rel="noreferrer">git-scm.com/downloads</a> (Windows: the default options are fine), then restart SparkForge.</div>` : ''}
    <div class="git-cards">
      <button class="git-card" data-s="practice" ${noGit ? 'disabled' : ''}><span class="gc-ico">⛭</span><b>Practice offline</b><span>A repo plus a local "practice remote" on this PC. No account needed. Simulate a teammate's push to practise pulls and merge conflicts.</span></button>
      <button class="git-card" data-s="clone" ${noGit ? 'disabled' : ''}><span class="gc-ico">⤓</span><b>Clone a repo</b><span>From GitHub or Azure DevOps, or any HTTPS Git URL.</span></button>
      <button class="git-card" data-s="new" ${noGit ? 'disabled' : ''}><span class="gc-ico">＋</span><b>New repo</b><span>Create one locally and publish it to GitHub or Azure DevOps.</span></button>
      <button class="git-card" data-s="accounts"><span class="gc-ico">⚙</span><b>Git accounts</b><span>Your commit name and email, plus GitHub / Azure DevOps access tokens.</span></button>
    </div>
    <div class="x-card git-steps"><div class="eyebrow">The everyday loop</div><ol>
      <li><b>Pull</b> to get your team's latest commits.</li>
      <li><b>Branch</b> for a change: <code>feature/clean-enrollments</code>.</li>
      <li>Edit notebooks, then review the <b>Changes</b> tab: every edited cell is listed.</li>
      <li><b>Commit</b> with a message that says what and why, then <b>Push</b>.</li>
      <li>Open a <b>pull request</b> on GitHub / Azure DevOps, get it reviewed, merge.</li></ol>
      <p class="muted small">Step-by-step exercises: <code>docs/git.md</code>.</p></div>
  </div>`;
}
$('#gitView').addEventListener('click', e => {
  const s = e.target.closest('[data-s]');
  if (s) { const a = s.dataset.s; if (a === 'practice') return newRepoModal('practice'); if (a === 'clone') return cloneModal(); if (a === 'new') return newRepoModal(); if (a === 'accounts') return accountsModal(); }
});

function renderView() {
  if (S().view !== 'git' || !G.repo || !G.info) return;
  const i = G.info, box = $('#gitView');
  const keepScroll = box.querySelector('.diff-body') ? box.querySelector('.diff-body').scrollTop : 0;
  const msgEl = box.querySelector('#gitMsg'), msg = msgEl ? msgEl.value : (G.msg || '');
  const remoteTxt = i.remote ? `${PROVIDER[i.provider]} · ${i.remote}` : 'Not published yet: this repo only exists on your PC';
  const conflicts = i.files.filter(f => f.kind === 'conflict');
  box.innerHTML = `
  <div class="x-head git-head">
    <div class="x-title">
      <div class="eyebrow">Git repo${G.repos.length > 1 ? ` · <select class="repo-switch" title="Switch repo">${G.repos.map(r => `<option ${r.name === G.repo ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>` : ''}</div>
      <div class="title-row"><h1>${esc(G.repo)}</h1>
        <div class="dropdown" id="branchDrop"><button class="branch-btn" title="Switch branch"><span class="ico">⎇</span>${esc(i.branch)} <span class="caret">▾</span></button>
          <div class="menu">${(G.branches ? G.branches.local : [{name: i.branch, current: true}]).map(b => `<button data-switch="${esc(b.name)}" ${b.current ? 'class="on"' : ''}>${b.current ? '✓ ' : ''}${esc(b.name)}</button>`).join('')}
            <hr><button data-gact="new-branch">＋ New branch…</button><button data-gact="tab-branches">Manage branches…</button></div></div>
      </div>
      <div class="x-loc">${esc(remoteTxt)}${i.upstream ? ` · tracking ${esc(i.upstream)}` : ''}</div>
    </div>
    <div class="x-actions">
      ${i.remote ? `<button class="btn" data-gact="fetch" title="Check the remote for new commits (changes nothing locally)">⟳ Fetch</button>
      <button class="btn" data-gact="pull" title="Get the remote's commits and merge them into ${esc(i.branch)}">↓ Pull${i.behind ? ` <span class="cnt">${i.behind}</span>` : ''}</button>
      <button class="btn ${i.ahead ? 'primary' : ''}" data-gact="push" title="Send your commits to the remote">↑ Push${i.ahead ? ` <span class="cnt">${i.ahead}</span>` : ''}</button>`
      : `<button class="btn primary" data-gact="publish">⇪ Publish repo</button>`}
      ${i.pr_url ? `<a class="btn" href="${esc(i.pr_url)}" target="_blank" rel="noreferrer" title="Open a pull request from ${esc(i.branch)} into ${esc(i.default_branch)}">⇄ Create pull request</a>` : ''}
      <div class="dropdown"><button class="btn ghost icon" title="More">⋯</button><div class="menu right">
        ${i.web ? `<button data-gact="web">↗ Open on ${PROVIDER[i.provider]}</button>` : ''}
        ${i.remote ? '<button data-gact="publish">Change remote…</button>' : ''}
        <button data-gact="new-nb">＋ New notebook…</button>
        <button data-gact="accounts">⚙ Git accounts…</button>
        <hr><button data-gact="remove" class="danger">Remove from workspace…</button></div></div>
    </div>
  </div>
  ${G.busy ? '<div class="git-banner"><span class="spinner"></span> Working…</div>' : ''}
  ${i.merging ? `<div class="git-banner warn"><span><b>Merge in progress.</b> ${conflicts.length ? `${conflicts.length} file(s) have conflicts: both you and someone else changed the same lines. Pick a version for each one below, then commit to finish the merge.` : 'All conflicts are resolved. Commit to finish the merge.'}</span>
     <button class="btn sm" data-gact="abort-merge">Abort merge</button></div>` : ''}
  ${!i.merging && i.behind ? `<div class="git-banner info"><span>The remote has <b>${i.behind}</b> commit(s) you don't have yet.</span> <button class="btn sm" data-gact="pull">Pull now</button></div>` : ''}
  ${i.practice ? `<div class="git-practice"><span><b>Practice remote</b> · pretend a teammate pushed a commit, then Pull to get it. Edit the same thing first to practise a merge conflict.</span>
     <button class="btn sm" data-gact="tm-readme">Teammate edits README</button><button class="btn sm" data-gact="tm-notebook">Teammate edits a notebook</button></div>` : ''}
  <div class="x-tabs">
    <button data-gtab="changes" class="${G.tab === 'changes' ? 'on' : ''}">Changes${i.files.length ? ` <span class="cnt">${i.files.length}</span>` : ''}</button>
    <button data-gtab="history" class="${G.tab === 'history' ? 'on' : ''}">History</button>
    <button data-gtab="branches" class="${G.tab === 'branches' ? 'on' : ''}">Branches</button>
  </div>
  <div class="git-body">${G.tab === 'changes' ? renderChanges(msg) : G.tab === 'history' ? renderHistory() : renderBranches()}</div>`;
  const db = box.querySelector('.diff-body'); if (db) db.scrollTop = keepScroll;
  const sw = box.querySelector('.repo-switch'); if (sw) sw.onchange = () => open(sw.value);
  const m = box.querySelector('#gitMsg');
  if (m) m.addEventListener('input', () => { G.msg = m.value; updateCommitBtns(); });
  updateCommitBtns();
}

function renderChanges(msg) {
  const i = G.info;
  if (!i.files.length && i.merging) {
    return `<div class="chg-grid"><div class="chg-side"><div class="chg-head">All conflicts resolved</div>
      <div class="commit-box"><textarea id="gitMsg" rows="3" spellcheck="true">${esc(msg || 'Merge remote changes')}</textarea>
        <div class="row-actions"><button class="btn primary" data-gact="commit" id="commitBtn">Commit merge</button>${i.remote ? '<button class="btn" data-gact="commit-push" id="commitPushBtn">Commit &amp; push</button>' : ''}</div>
        <div class="muted small" id="commitHint"></div></div></div>
      <div class="diff-pane"><div class="muted pad">The files you kept match your last commit, so there are no line changes. Commit anyway: the merge commit records that you combined both histories.</div></div></div>`;
  }
  if (!i.files.length) {
    return `<div class="git-clean"><div class="big">✓</div><h3>Nothing to commit</h3>
      <p class="muted">Your files match the last commit on <b>${esc(i.branch)}</b>. Edit a notebook in this repo and the changes show up here.</p>
      ${i.ahead ? `<p>You have <b>${i.ahead}</b> commit(s) that are not on the remote yet. <button class="btn sm primary" data-gact="push">↑ Push</button></p>` : ''}</div>`;
  }
  const all = i.files.every(f => G.checked.has(f.path));
  const list = i.files.map(f => {
    const [k, label] = KIND[f.kind] || ['?', f.kind];
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : '';
    return `<div class="chg-row ${G.sel === f.path ? 'sel' : ''} k-${f.kind}" data-sel="${esc(f.path)}">
      <input type="checkbox" data-chk="${esc(f.path)}" ${G.checked.has(f.path) ? 'checked' : ''} ${i.merging ? 'disabled' : ''} title="Include in commit">
      <span class="fst ${f.kind}" title="${label}">${k}</span>
      <span class="chg-path" title="${esc(f.orig ? f.orig + ' → ' + f.path : f.path)}"><span class="d">${esc(dir)}</span>${esc(f.path.slice(dir.length))}</span>
      ${f.kind === 'conflict' ? '' : `<button class="mini" data-discard="${esc(f.path)}" title="Discard this change (cannot be undone)">↶</button>`}</div>`;
  }).join('');
  const placeholder = i.merging ? 'Merge remote changes' : 'Describe what you changed and why, e.g. "Clean enrollment dates"';
  return `<div class="chg-grid">
    <div class="chg-side">
      <div class="chg-head"><label><input type="checkbox" data-chk-all ${all ? 'checked' : ''} ${i.merging ? 'disabled' : ''}> ${i.files.length} changed file(s)</label>
        <button class="btn sm ghost" data-gact="discard-sel" title="Discard the selected changes">Discard…</button></div>
      <div class="chg-list">${list}</div>
      <div class="commit-box">
        <textarea id="gitMsg" rows="3" placeholder="${esc(placeholder)}" spellcheck="true">${esc(msg)}</textarea>
        <div class="row-actions">
          <button class="btn primary" data-gact="commit" id="commitBtn">Commit</button>
          ${i.remote ? '<button class="btn" data-gact="commit-push" id="commitPushBtn">Commit &amp; push</button>' : ''}
        </div>
        <div class="muted small" id="commitHint"></div>
      </div>
    </div>
    <div class="diff-pane">${renderDiff()}</div>
  </div>`;
}
function updateCommitBtns() {
  const b = $('#commitBtn'); if (!b) return;
  const i = G.info, n = i.merging ? Math.max(1, i.files.length) : i.files.filter(f => G.checked.has(f.path)).length;
  const conflicts = i.files.some(f => f.kind === 'conflict');
  const msg = ($('#gitMsg') || {}).value || '';
  const ok = n && msg.trim() && !conflicts && !G.busy;
  b.disabled = !ok; if ($('#commitPushBtn')) $('#commitPushBtn').disabled = !ok;
  b.textContent = i.merging ? 'Commit merge' : `Commit ${n} file${n === 1 ? '' : 's'}`;
  $('#commitHint').textContent = conflicts ? 'Resolve the conflicts first.' : !msg.trim() ? 'Write a commit message to enable Commit.' : `Commits go to branch ${i.branch}.`;
}

function renderDiff() {
  const d = G.diff;
  if (!G.sel) return '<div class="muted pad">Select a file to see what changed.</div>';
  if (!d) return '<div class="x-loading"><span class="spinner"></span>Loading diff…</div>';
  const path = d.path || G.sel;
  const isNb = isNotebookPath(path);
  const openBtn = `<button class="btn sm" data-openfile="${esc(path)}">Open ${isNotebookPath(path) ? 'notebook' : 'file'}</button>`;
  if (d.conflict) {
    return `<div class="diff-head"><b>${esc(path)}</b>${openBtn}</div>
      <div class="conflict-box"><h3>Conflict in ${esc(path.split('/').pop())}</h3>
      <p>You and someone else both changed this file. Choose which version to keep:</p>
      <div class="row-actions"><button class="btn primary" data-resolve="ours">Keep my version</button><button class="btn" data-resolve="theirs">Take their version</button></div>
      ${isNotebookPath(path) ? '<p class="muted small">Notebooks are JSON files, so pick a version here, then re-apply any edits you still want from the other side and commit again.</p>'
        : `<p class="muted small">Or combine both by hand: open the file, keep the lines you want, delete the <code>&lt;&lt;&lt;&lt;&lt;&lt;&lt;</code>, <code>=======</code> and <code>&gt;&gt;&gt;&gt;&gt;&gt;&gt;</code> marker lines, save, then <button class="lnk" data-resolve="edited">mark it as resolved</button>.</p>`}</div>`;
  }
  if (d.error) return `<div class="diff-head"><b>${esc(path)}</b></div><div class="git-banner err">${esc(d.error)}</div>`;
  const stats = `<span class="dstat add">+${d.added}</span><span class="dstat del">−${d.removed}</span>`;
  const head = `<div class="diff-head"><b title="${esc(path)}">${esc(path)}</b>${d.old_path ? `<span class="muted small">renamed from ${esc(d.old_path)}</span>` : ''}${stats}${(G.info.files.find(f => f.path === path) || {}).kind === 'deleted' ? '' : openBtn}</div>`;
  if (d.binary) return head + '<div class="muted pad">Binary file: no text diff.</div>';
  if (d.too_large) return head + '<div class="muted pad">File too large to diff here.</div>';
  if (!d.lines.length) return head + '<div class="muted pad">No line changes (only file mode or line endings).</div>';
  return head + `<div class="diff-body">${diffLines(d.lines)}</div>` + (isNb ? '<div class="muted small pad">Notebooks are shown cell by cell. Outputs are never committed.</div>' : '');
}
function diffLines(lines) {
  return '<table class="difft">' + lines.map(l => {
    if (l.startsWith('@@')) return `<tr class="hunk"><td colspan="2">${esc(l.replace(/^@@.*?@@\s?/, '') || '⋯')}</td></tr>`;
    const t = l[0], body = l.slice(1);
    const cls = t === '+' ? 'add' : t === '-' ? 'del' : 'ctx';
    const cellHdr = body.startsWith('──── cell ');
    return `<tr class="${cls}${cellHdr ? ' cellhdr' : ''}"><td class="sign">${t === ' ' ? '' : t}</td><td class="code">${esc(body) || ' '}</td></tr>`;
  }).join('') + '</table>';
}

function renderHistory() {
  const L = G.log;
  if (!L) return '<div class="x-loading"><span class="spinner"></span>Loading history…</div>';
  if (!L.commits.length) return '<div class="muted pad">No commits yet.</div>';
  const rows = L.commits.map(c => `<div class="log-row ${G.commitSel === c.sha ? 'sel' : ''}" data-commit="${c.sha}">
    <div class="log-dot ${c.parents.length > 1 ? 'merge' : ''}"></div>
    <div class="log-main"><div class="log-subj">${esc(c.subject)}</div>
      <div class="log-meta"><code>${c.short}</code> ${esc(c.author)} · ${ago(c.date)} ${c.refs.map(r => `<span class="ref ${/^HEAD/.test(r) ? 'head' : r.startsWith('origin/') ? 'remote' : r.startsWith('tag:') ? 'tag' : ''}">${esc(r.replace('HEAD -> ', '● '))}</span>`).join('')}</div></div></div>`).join('');
  const d = G.commitDetail;
  let det = '<div class="x-loading"><span class="spinner"></span>Loading…</div>';
  if (d && d.error) det = `<div class="git-banner err">${esc(d.error)}</div>`;
  else if (d) {
    det = `<div class="commit-det"><h3>${esc(d.message.split('\n')[0])}</h3>
      ${d.message.includes('\n') ? `<pre class="commit-body">${esc(d.message.split('\n').slice(1).join('\n').trim())}</pre>` : ''}
      <div class="muted small"><code>${d.sha.slice(0, 10)}</code> · ${esc(d.author)} · ${new Date(d.date).toLocaleString()} ${d.parents.length > 1 ? '· merge commit' : ''}
      ${L.web ? ` · <a href="${esc(L.web)}/commit/${d.sha}" target="_blank" rel="noreferrer">view on ${PROVIDER[G.info.provider]} ↗</a>` : ''}</div>
      ${d.files.map(f => `<details class="cfile" ${d.files.length <= 3 ? 'open' : ''}><summary><span class="fst ${{A: 'new', D: 'deleted', R: 'renamed'}[f.status] || 'modified'}">${f.status}</span> ${esc(f.path)} <span class="dstat add">+${f.added}</span><span class="dstat del">−${f.removed}</span></summary>
        ${f.binary ? '<div class="muted pad">Binary file</div>' : f.lines.length ? `<div class="diff-body">${diffLines(f.lines)}</div>` : '<div class="muted pad">No line changes</div>'}</details>`).join('')}
      ${d.parents.length > 1 ? '<p class="muted small">Merge commits list what the merge changed compared with the first parent.</p>' : ''}</div>`;
  }
  return `<div class="log-grid"><div class="log-list">${rows}</div><div class="log-detail">${det}</div></div>`;
}

function renderBranches() {
  const B = G.branches;
  if (!B) return '<div class="x-loading"><span class="spinner"></span>Loading branches…</div>';
  const localNames = new Set(B.local.map(b => b.name));
  const remotes = B.remote.filter(b => !localNames.has(b.name.replace(/^origin\//, '')));
  return `<div class="br-grid">
    <div class="x-card"><div class="x-card-head"><div><div class="eyebrow">New branch</div><h3>Start a change on its own branch</h3></div></div>
      <form class="br-new" id="brNew"><input name="name" placeholder="feature/my-change" spellcheck="false" required>
        <span class="muted small">from</span><select name="from">${B.local.map(b => `<option ${b.current ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>
        <button class="btn primary" type="submit">Create &amp; switch</button></form>
      <p class="muted small">Use branches to keep work separate from <b>${esc(B.default)}</b>. When it's ready, push it and open a pull request, or merge it here.</p></div>
    <div class="x-card"><div class="x-card-head"><div><div class="eyebrow">Local</div><h3>Your branches</h3></div></div>
      <table class="br-table">${B.local.map(b => `<tr class="${b.current ? 'cur' : ''}">
        <td class="bn">${b.current ? '<span class="cur-dot" title="Current branch">●</span>' : ''}<b>${esc(b.name)}</b>${b.upstream ? `<div class="muted small">↔ ${esc(b.upstream)}${b.track ? ' · ' + esc(b.track) : ''}</div>` : '<div class="muted small">not pushed yet</div>'}</td>
        <td class="bs"><span class="muted">${esc(b.subject)}</span><div class="muted small">${ago(b.date)}</div></td>
        <td class="ba">${b.current ? '<span class="muted small">current</span>' : `<button class="btn sm" data-switch="${esc(b.name)}">Switch</button>
          <button class="btn sm ghost" data-merge="${esc(b.name)}" title="Merge ${esc(b.name)} into ${esc(B.current)}">Merge into ${esc(B.current)}</button>
          <button class="btn sm danger-ghost" data-delbr="${esc(b.name)}" title="Delete this local branch">Delete</button>`}</td></tr>`).join('')}</table></div>
    ${remotes.length ? `<div class="x-card"><div class="x-card-head"><div><div class="eyebrow">Remote</div><h3>Branches on the remote</h3></div><button class="btn sm ghost" data-gact="fetch">⟳ Fetch</button></div>
      <table class="br-table">${remotes.map(b => `<tr><td class="bn"><b>${esc(b.name)}</b></td><td class="bs"><span class="muted">${esc(b.subject)}</span><div class="muted small">${ago(b.date)}</div></td>
        <td class="ba"><button class="btn sm" data-checkout-remote="${esc(b.name)}">Check out</button></td></tr>`).join('')}</table></div>` : ''}
  </div>`;
}

$('#gitView').addEventListener('click', async e => {
  if (!G.repo) return;
  const repo = G.repo, R = `/api/git/repos/${enc(repo)}`;
  const t = e.target;
  const tab = t.closest('[data-gtab]');
  if (tab) { G.tab = tab.dataset.gtab; return loadRepo(); }
  const chk = t.closest('[data-chk]');
  if (chk) { chk.checked ? G.checked.add(chk.dataset.chk) : G.checked.delete(chk.dataset.chk); const all = $('[data-chk-all]'); if (all) all.checked = G.info.files.every(f => G.checked.has(f.path)); return updateCommitBtns(); }
  if (t.closest('[data-chk-all]')) { const on = t.checked; G.info.files.forEach(f => on ? G.checked.add(f.path) : G.checked.delete(f.path)); $$('[data-chk]').forEach(c => c.checked = on); return updateCommitBtns(); }
  const dis = t.closest('[data-discard]');
  if (dis) { e.stopPropagation(); return discard([dis.dataset.discard]); }
  const sel = t.closest('[data-sel]');
  if (sel) { G.sel = sel.dataset.sel; G.diff = null; renderView(); return loadDiff(); }
  const of = t.closest('[data-openfile]');
  if (of) return openPath(repo, of.dataset.openfile, isNotebookPath(of.dataset.openfile) || await isDbxNotebook(repo, of.dataset.openfile) ? 'notebook' : 'file');
  const res = t.closest('[data-resolve]');
  if (res) return op(repo, async () => { await gapi(`${R}/resolve`, {method: 'POST', json: {path: G.sel, side: res.dataset.resolve}}); toast('Resolved ' + G.sel.split('/').pop()); });
  const cm = t.closest('[data-commit]');
  if (cm) return loadCommit(cm.dataset.commit);
  const sw = t.closest('[data-switch]');
  if (sw) { SF.closeMenus(); return switchBranch(sw.dataset.switch); }
  const mg = t.closest('[data-merge]');
  if (mg) return merge(mg.dataset.merge);
  const db = t.closest('[data-delbr]');
  if (db) return deleteBranch(db.dataset.delbr);
  const cr = t.closest('[data-checkout-remote]');
  if (cr) return op(repo, async () => { await gapi(`${R}/checkout`, {method: 'POST', json: {branch: cr.dataset.checkoutRemote}}); toast('Checked out ' + cr.dataset.checkoutRemote.replace(/^origin\//, '')); G.branches = null; loadBranches(); });
  const a = t.closest('[data-gact]');
  if (!a) return;
  SF.closeMenus();
  const act = a.dataset.gact;
  if (act === 'fetch') return op(repo, async () => { await gapi(`${R}/fetch`, {method: 'POST'}); toast('Fetched from the remote'); G.branches = null; }, {touchesFiles: false});
  if (act === 'pull') return pull(repo);
  if (act === 'push') return push(repo);
  if (act === 'publish') return publishModal(repo);
  if (act === 'web') return window.open(G.info.web, '_blank', 'noreferrer');
  if (act === 'accounts') return accountsModal();
  if (act === 'remove') return removeRepo(repo);
  if (act === 'new-nb') return newItem(repo, '', 'nb');
  if (act === 'new-branch') { const n = prompt('New branch name (e.g. feature/clean-data)'); if (n) return createBranch(n); return; }
  if (act === 'tab-branches') { G.tab = 'branches'; return loadRepo(); }
  if (act === 'commit' || act === 'commit-push') return commit(act === 'commit-push');
  if (act === 'discard-sel') return discard(G.info.files.filter(f => G.checked.has(f.path) && f.kind !== 'conflict').map(f => f.path));
  if (act === 'abort-merge') { if (!confirm('Abort the merge and go back to how things were before it?')) return; return op(repo, () => gapi(`${R}/merge-abort`, {method: 'POST'})); }
  if (act === 'tm-readme' || act === 'tm-notebook') {
    return op(repo, async () => {
      const r = await gapi(`${R}/simulate-teammate`, {method: 'POST', json: {target: act === 'tm-notebook' ? 'notebook' : 'readme'}});
      await gapi(`${R}/fetch`, {method: 'POST'});
      toast(`Teammate pushed a change to ${r.changed} on ${r.branch}. Pull to get it.`, 5000);
    }, {touchesFiles: false});
  }
});
$('#gitView').addEventListener('submit', e => {
  if (e.target.id !== 'brNew') return;
  e.preventDefault();
  const f = new FormData(e.target);
  createBranch(f.get('name').trim(), f.get('from'));
});
$('#gitView').addEventListener('keydown', e => {
  if (e.target.id === 'gitMsg' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!$('#commitBtn').disabled) commit(false); }
});
async function isDbxNotebook(repo, path) {
  const tree = G.trees[repo] || [];
  const ent = tree.find(x => x.path === path);
  return ent ? ent.type === 'notebook' : false;
}

async function commit(andPush) {
  const repo = G.repo, i = G.info, message = ($('#gitMsg').value || '').trim();
  const paths = i.merging ? null : i.files.filter(f => G.checked.has(f.path)).map(f => f.path);
  const r = await op(repo, () => gapi(`/api/git/repos/${enc(repo)}/commit`, {method: 'POST', json: {message, paths, push: andPush}}), {touchesFiles: false});
  if (r) { G.msg = ''; toast(`Committed ${r.commit}${andPush ? ' and pushed' : ''}`); G.log = null; }
}
async function pull(repo) {
  const r = await op(repo, () => gapi(`/api/git/repos/${enc(repo)}/pull`, {method: 'POST'}));
  if (!r) return;
  if (r.conflicts && r.conflicts.length) { toast(`Merge conflict in ${r.conflicts.length} file(s). Resolve them in the Git view.`, 6000); G.tab = 'changes'; G.sel = r.conflicts[0]; if (S().view !== 'git' || G.repo !== repo) open(repo); }
  else toast(/Already up to date/i.test(r.output) ? 'Already up to date' : 'Pulled the latest commits', 3500);
  G.log = null;
}
async function push(repo) {
  const r = await op(repo, () => gapi(`/api/git/repos/${enc(repo)}/push`, {method: 'POST'}), {touchesFiles: false});
  if (r) toast(/Everything up-to-date/i.test(r.output) ? 'Nothing new to push' : 'Pushed to the remote', 3500);
}
async function discard(paths) {
  if (!paths.length) return toast('Select files to discard');
  if (!confirm(`Discard changes in ${paths.length === 1 ? paths[0] : paths.length + ' files'}?\n\nNew files are deleted and edited files go back to the last commit. This cannot be undone.`)) return;
  await op(G.repo, () => gapi(`/api/git/repos/${enc(G.repo)}/discard`, {method: 'POST', json: {paths}}));
}
async function switchBranch(branch) {
  if (G.info && G.info.files.some(f => f.xy !== '??') && !confirm(`You have uncommitted changes. Git keeps them when it can, but refuses if ${branch} changes the same files.\n\nSwitch to ${branch}?`)) return;
  const r = await op(G.repo, () => gapi(`/api/git/repos/${enc(G.repo)}/checkout`, {method: 'POST', json: {branch}}));
  if (r) { toast('Switched to ' + branch); G.branches = null; G.log = null; if (G.tab === 'branches') loadBranches(); }
}
async function createBranch(name, from) {
  const r = await op(G.repo, () => gapi(`/api/git/repos/${enc(G.repo)}/checkout`, {method: 'POST', json: {branch: name, create: true, from}}));
  if (r) { toast(`Created ${name}. Commit on it, then push.`); G.branches = null; loadBranches(); }
}
async function merge(branch) {
  if (!confirm(`Merge ${branch} into ${G.info.branch}?`)) return;
  const r = await op(G.repo, () => gapi(`/api/git/repos/${enc(G.repo)}/merge`, {method: 'POST', json: {branch}}));
  if (!r) return;
  if (r.conflicts.length) { G.tab = 'changes'; G.sel = r.conflicts[0]; toast(`Conflicts in ${r.conflicts.length} file(s). Resolve them, then commit.`, 6000); }
  else toast(`Merged ${branch} into ${G.info.branch}`);
  G.branches = null; G.log = null;
}
async function deleteBranch(branch) {
  if (!confirm(`Delete the local branch ${branch}?`)) return;
  try { await gapi(`/api/git/repos/${enc(G.repo)}/branch-delete`, {method: 'POST', json: {branch}}); toast('Deleted ' + branch); }
  catch (e) {
    if (e.data && e.data.unmerged) toast(`${branch} has commits that are not merged anywhere, so Git kept it. Merge it first.`, 6000);
    else fail(e);
  }
  G.branches = null; loadBranches();
}

// ---------------------------------------------------------------- modals
async function accountsModal() {
  let g;
  try { g = G.setup = await gapi('/api/git/setup'); } catch (e) { return fail(e); }
  const gh = g.accounts.github || {}, az = g.accounts.azure || {};
  SF.modal('Git accounts', `
    ${!g.git ? '<div class="git-banner err">Git is not installed. Get it from <a href="https://git-scm.com/downloads" target="_blank" rel="noreferrer">git-scm.com/downloads</a> and restart SparkForge.</div>' : `<p class="muted small">Git ${esc(g.git)}</p>`}
    <form class="cfg acct" id="idForm"><div class="sub-head">Your identity <span class="muted">(stamped on every commit)</span></div>
      <div class="two"><label>Name <input name="name" value="${esc(g.identity.name)}" placeholder="Asha Patel" required></label>
      <label>Email <input name="email" type="email" value="${esc(g.identity.email)}" placeholder="asha@example.com" required></label></div>
      <div class="row-actions"><button class="btn sm" ${!g.git ? 'disabled' : ''}>Save identity</button></div>
      <p class="muted small">Use the email of your GitHub / Azure DevOps account so commits link to you. This sets <code>git config --global</code>.</p></form>
    <form class="cfg acct" id="ghForm"><div class="sub-head">GitHub ${gh.has_token ? `<span class="ok-badge">connected${gh.login ? ' as ' + esc(gh.login) : ''}</span>` : ''}</div>
      <label>Personal access token <input name="token" type="password" autocomplete="off" placeholder="${gh.has_token ? '•••••••• (saved; paste a new one to replace it)' : 'github_pat_… or ghp_…'}"></label>
      <div class="row-actions"><button class="btn sm">${gh.has_token ? 'Replace token' : 'Connect GitHub'}</button>${gh.has_token ? '<button class="btn sm ghost" type="button" data-disc="github">Disconnect</button>' : ''}
        <a class="btn sm ghost" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Create a token ↗</a></div>
      <p class="muted small">Fine-grained token: Repository access <i>All repositories</i> (or chosen ones), permissions <b>Contents: Read and write</b> and <b>Administration: Read and write</b> (only needed to create repos from SparkForge). A classic token needs the <code>repo</code> scope.</p></form>
    <form class="cfg acct" id="azForm"><div class="sub-head">Azure DevOps ${az.has_token ? `<span class="ok-badge">connected${az.name ? ' as ' + esc(az.name) : ''} · ${esc(az.org)}</span>` : ''}</div>
      <div class="two"><label>Organization <input name="org" value="${esc(az.org || '')}" placeholder="myorg (from dev.azure.com/myorg)" required></label>
      <label>Personal access token <input name="token" type="password" autocomplete="off" placeholder="${az.has_token ? '•••••••• (saved)' : 'paste your PAT'}"></label></div>
      <div class="row-actions"><button class="btn sm">${az.has_token ? 'Replace token' : 'Connect Azure DevOps'}</button>${az.has_token ? '<button class="btn sm ghost" type="button" data-disc="azure">Disconnect</button>' : ''}
        <a class="btn sm ghost" id="azTokLink" href="https://dev.azure.com/${esc(az.org || '')}${az.org ? '/' : ''}_usersSettings/tokens" target="_blank" rel="noreferrer">Create a token ↗</a></div>
      <p class="muted small">Scopes: <b>Code: Read &amp; write</b> (add <b>Code: Manage</b> to create repos) and <b>Project and Team: Read</b>.</p></form>
    <p class="muted small acct-note">🔒 Tokens are stored in ${esc(g.token_store)}, never inside your projects or repos, and are only sent to the provider they belong to.</p>`);
  const body = $('#modalBody');
  body.querySelector('#idForm').onsubmit = async e => {
    e.preventDefault(); const f = new FormData(e.target);
    try { await gapi('/api/git/identity', {method: 'PUT', json: {name: f.get('name'), email: f.get('email')}}); toast('Identity saved'); } catch (err) { fail(err); }
  };
  const connect = (provider, form) => async e => {
    e.preventDefault(); const f = new FormData(form);
    if (!f.get('token')) return toast('Paste a token first');
    const btn = form.querySelector('button'); btn.disabled = true; btn.textContent = 'Checking…';
    try { const r = await gapi(`/api/git/accounts/${provider}`, {method: 'PUT', json: {token: f.get('token'), org: f.get('org')}}); toast(`Connected to ${PROVIDER[provider]}${r.account.login ? ' as ' + r.account.login : ''}`); accountsModal(); }
    catch (err) { fail(err); btn.disabled = false; btn.textContent = 'Try again'; }
  };
  body.querySelector('#ghForm').onsubmit = connect('github', body.querySelector('#ghForm'));
  body.querySelector('#azForm').onsubmit = connect('azure', body.querySelector('#azForm'));
  body.querySelector('#azForm [name=org]').oninput = ev => { body.querySelector('#azTokLink').href = `https://dev.azure.com/${ev.target.value.trim()}/_usersSettings/tokens`; };
  $$('[data-disc]', body).forEach(b => b.onclick = async () => {
    if (!confirm(`Forget the ${PROVIDER[b.dataset.disc]} token on this PC?`)) return;
    await gapi(`/api/git/accounts/${b.dataset.disc}`, {method: 'DELETE'}); toast('Disconnected'); accountsModal();
  });
}

async function cloneModal(tab) {
  const g = G.setup = await gapi('/api/git/setup').catch(() => G.setup || {accounts: {}});
  tab = tab || (g.accounts.github && g.accounts.github.has_token ? 'github' : g.accounts.azure && g.accounts.azure.has_token ? 'azure' : 'url');
  SF.modal('Clone a repository', `
    <div class="x-tabs mtabs">${[['github', 'GitHub'], ['azure', 'Azure DevOps'], ['url', 'URL']].map(([k, l]) => `<button data-ctab="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div id="cloneBody"></div>`);
  $$('[data-ctab]').forEach(b => b.onclick = () => cloneModal(b.dataset.ctab));
  const cb = $('#cloneBody');
  if (tab === 'url') {
    cb.innerHTML = `<form class="cfg" id="cloneUrl">
      <label>Repository URL <input name="url" placeholder="https://github.com/user/repo.git  or  https://dev.azure.com/org/project/_git/repo" required spellcheck="false"></label>
      <div class="two"><label>Folder name <span class="muted">(optional)</span><input name="name" spellcheck="false"></label>
      <label>Branch <span class="muted">(optional)</span><input name="branch" placeholder="default branch" spellcheck="false"></label></div>
      <div class="row-actions"><button class="btn primary">Clone</button></div>
      <p class="muted small">Public repos clone without an account. For private ones, connect the account in Git accounts first.</p></form>`;
    cb.querySelector('form').onsubmit = e => { e.preventDefault(); const f = new FormData(e.target); doClone({url: f.get('url').trim(), name: f.get('name').trim(), branch: f.get('branch').trim()}, e.target.querySelector('button')); };
    return;
  }
  const acct = g.accounts[tab];
  if (!acct || !acct.has_token) {
    cb.innerHTML = `<div class="git-empty">Connect your ${PROVIDER[tab]} account to browse your repositories. <button class="btn sm" id="goAcct">Open Git accounts</button></div>
      <p class="muted small">Or use the URL tab to clone any public repository.</p>`;
    cb.querySelector('#goAcct').onclick = accountsModal;
    return;
  }
  cb.innerHTML = '<div class="x-loading"><span class="spinner"></span>Loading your repositories…</div>';
  let list;
  try { list = (await gapi(`/api/git/remote-repos?provider=${tab}`)).repos; } catch (e) { cb.innerHTML = `<div class="git-banner err">${esc(e.message)}</div>`; return; }
  const draw = q => {
    const items = list.filter(r => !q || r.full_name.toLowerCase().includes(q.toLowerCase()));
    cb.querySelector('.rlist').innerHTML = items.map(r => `<div class="rrow"><div><b>${esc(r.full_name)}</b> ${r.private ? '<span class="pill">private</span>' : ''}<div class="muted small">${esc(r.description || '')}</div></div>
      ${G.repos.some(x => x.name === r.name) ? '<span class="muted small">already cloned</span>' : ''}<button class="btn sm" data-clone="${esc(r.url)}" data-n="${esc(r.name)}">Clone</button></div>`).join('') || '<div class="muted pad">No repositories found.</div>';
  };
  cb.innerHTML = `<input class="search" placeholder="Filter repositories" id="rq"><div class="rlist"></div>`;
  draw('');
  cb.querySelector('#rq').oninput = e => draw(e.target.value);
  cb.querySelector('.rlist').onclick = e => { const b = e.target.closest('[data-clone]'); if (b) doClone({url: b.dataset.clone, name: b.dataset.n}, b); };
}
async function doClone(body, btn) {
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Cloning…'; }
  try {
    const r = await gapi('/api/git/repos/clone', {method: 'POST', json: body});
    $('#modal').hidden = true; toast('Cloned ' + r.repo.name);
    G.expanded.add(r.repo.name); saveExpanded(); await refresh(); open(r.repo.name);
  } catch (e) { fail(e); if (btn) { btn.disabled = false; btn.textContent = 'Clone'; } }
}

function remoteChoices(g, sel) {
  const gh = g.accounts.github && g.accounts.github.has_token, az = g.accounts.azure && g.accounts.azure.has_token;
  return `<div class="remote-choices">
    <label class="rc"><input type="radio" name="remote" value="practice" ${sel === 'practice' ? 'checked' : ''}><b>Practice remote</b><span>A pretend server on this PC. Best for learning: no account, and you can simulate teammates.</span></label>
    <label class="rc ${gh ? '' : 'off'}"><input type="radio" name="remote" value="github" ${sel === 'github' ? 'checked' : ''} ${gh ? '' : 'disabled'}><b>GitHub</b><span>${gh ? 'Creates the repository in your GitHub account.' : 'Connect GitHub in Git accounts first.'}</span></label>
    <label class="rc ${az ? '' : 'off'}"><input type="radio" name="remote" value="azure" ${sel === 'azure' ? 'checked' : ''} ${az ? '' : 'disabled'}><b>Azure DevOps</b><span>${az ? 'Creates the repository in a project of ' + esc(g.accounts.azure.org) + '.' : 'Connect Azure DevOps in Git accounts first.'}</span></label>
    <div class="rc-extra" data-for="github"><label class="chk"><input type="checkbox" name="private" checked> Private repository</label></div>
    <div class="rc-extra" data-for="azure"><label>Project <select name="project"><option value="">Loading…</option></select></label></div>
  </div>`;
}
function wireRemoteChoices(form) {
  const sync = async () => {
    const v = (form.querySelector('[name=remote]:checked') || {}).value;
    $$('.rc-extra', form).forEach(x => x.hidden = x.dataset.for !== v);
    if (v === 'azure') {
      const s = form.querySelector('[name=project]');
      if (s.dataset.loaded) return;
      try { const r = await gapi('/api/git/azure/projects'); s.innerHTML = r.projects.map(p => `<option>${esc(p)}</option>`).join('') || '<option value="">No projects found</option>'; s.dataset.loaded = 1; }
      catch (e) { s.innerHTML = `<option value="">${esc(e.message)}</option>`; }
    }
  };
  form.addEventListener('change', e => { if (e.target.name === 'remote') sync(); });
  sync();
}

async function newRepoModal(preset) {
  const g = G.setup = await gapi('/api/git/setup').catch(() => G.setup || {accounts: {}, identity: {}});
  const needId = !g.identity.name || !g.identity.email;
  SF.modal('New repository', `<form class="cfg" id="newRepo">
    ${needId ? `<div class="git-banner warn"><span>Git needs your name and email for commits.</span><div class="two"><label>Name <input name="id_name" required></label><label>Email <input name="id_email" type="email" required></label></div></div>` : ''}
    <div class="two"><label>Name <input name="name" placeholder="spark-practice" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" required spellcheck="false"></label>
    <label>Description <span class="muted">(optional)</span><input name="description"></label></div>
    <div class="sub-head">Where should it live?</div>
    <label class="rc"><input type="radio" name="remote" value="none" ${!preset ? 'checked' : ''}><b>Only on this PC</b><span>You can publish it later.</span></label>
    ${remoteChoices(g, preset || '')}
    <div class="row-actions"><button class="btn primary">Create repository</button></div>
    <p class="muted small">Starts with a README, a .gitignore and a sample notebook, committed as "Initial commit".</p></form>`);
  const form = $('#newRepo');
  wireRemoteChoices(form);
  form.onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(form), btn = form.querySelector('button.primary');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Creating…';
    try {
      if (needId) await gapi('/api/git/identity', {method: 'PUT', json: {name: f.get('id_name'), email: f.get('id_email')}});
      const r = await gapi('/api/git/repos/create', {method: 'POST', json: {name: f.get('name').trim(), description: f.get('description'), remote: f.get('remote'), private: !!f.get('private'), project: f.get('project')}});
      $('#modal').hidden = true; toast('Created ' + r.repo.name);
      G.expanded.add(r.repo.name); saveExpanded(); await refresh(); await open(r.repo.name);
    } catch (err) { fail(err); btn.disabled = false; btn.textContent = 'Create repository'; }
  };
}

async function publishModal(repo) {
  const g = G.setup = await gapi('/api/git/setup').catch(() => G.setup || {accounts: {}});
  const r = G.repos.find(x => x.name === repo) || {};
  SF.modal(r.remote ? 'Change remote' : 'Publish ' + repo, `<form class="cfg" id="pubForm">
    ${r.remote ? `<p class="muted small">Current remote: <code>${esc(r.remote)}</code></p>` : '<p class="muted">Create the repository on a server and push your commits to it.</p>'}
    ${remoteChoices(g, 'practice')}
    <label class="rc"><input type="radio" name="remote" value="url"><b>Existing empty repository</b><span>Paste its URL (create it on GitHub / Azure DevOps first, without a README).</span></label>
    <div class="rc-extra" data-for="url"><label>Remote URL <input name="url" spellcheck="false" placeholder="https://github.com/me/${esc(repo)}.git"></label></div>
    <div class="row-actions"><button class="btn primary">Publish</button></div></form>`);
  const form = $('#pubForm');
  wireRemoteChoices(form);
  form.onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(form), btn = form.querySelector('button.primary');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Publishing…';
    try {
      await gapi(`/api/git/repos/${enc(repo)}/publish`, {method: 'POST', json: {remote: f.get('remote'), private: !!f.get('private'), project: f.get('project'), url: f.get('url'), description: ''}});
      $('#modal').hidden = true; toast('Published ' + repo); await refresh(); if (S().view === 'git') loadRepo();
    } catch (err) { fail(err); btn.disabled = false; btn.textContent = 'Publish'; }
  };
}

// ---------------------------------------------------------------- plain text file editor (README, .py modules, .sql, yaml …)
let fileCM = null;
function modeFor(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return {py: 'python', sql: 'text/x-sparksql', md: 'markdown', markdown: 'markdown'}[ext] || 'text/plain';
}
async function openFile(repo, path) {
  if (G.file && G.file.dirty && !(G.file.repo === repo && G.file.path === path)) await saveFile();
  let r;
  try { r = await gapi(`/api/git/repos/${enc(repo)}/file?path=${enc(path)}`); } catch (e) { return fail(e); }
  G.file = {repo, path, dirty: false};
  SF.setView('file'); SF.setHash('#/git/' + enc(repo));
  const box = $('#fileView');
  box.innerHTML = `<div class="x-head"><div class="x-title"><div class="eyebrow">⎇ ${esc(repo)}</div>
      <div class="title-row"><h1>${esc(path.split('/').pop())}</h1><span id="fileState" class="muted small"></span></div><div class="x-loc">${esc(path)}</div></div>
    <div class="x-actions"><button class="btn" id="fileGit">⎇ Changes</button><button class="btn primary" id="fileSave">Save <kbd>Ctrl+S</kbd></button></div></div>
    <div class="file-ed"></div>`;
  fileCM = CodeMirror(box.querySelector('.file-ed'), {value: r.content, mode: modeFor(path), lineNumbers: true, indentUnit: 4,
    matchBrackets: true, autoCloseBrackets: true, styleActiveLine: true, extraKeys: {'Ctrl-S': () => saveFile(), 'Cmd-S': () => saveFile()}});
  fileCM.on('change', () => { G.file.dirty = true; $('#fileState').textContent = 'Unsaved'; clearTimeout(G.file.timer); G.file.timer = setTimeout(saveFile, 1500); });
  $('#fileSave').onclick = () => saveFile();
  $('#fileGit').onclick = async () => { await saveFile(); G.sel = path; G.tab = 'changes'; open(repo); };
  setTimeout(() => fileCM.refresh(), 20);
}
async function saveFile() {
  const f = G.file;
  if (!f || !f.dirty || !fileCM) return;
  clearTimeout(f.timer); f.dirty = false;
  try { await gapi(`/api/git/repos/${enc(f.repo)}/file`, {method: 'PUT', json: {path: f.path, content: fileCM.getValue()}}); if ($('#fileState')) $('#fileState').textContent = 'Saved'; refresh(); }
  catch (e) { f.dirty = true; fail(e); }
}
window.addEventListener('beforeunload', () => {
  const f = G.file;
  if (f && f.dirty && fileCM) fetch(`/api/git/repos/${enc(f.repo)}/file`, {method: 'PUT', keepalive: true, headers: {'Content-Type': 'application/json'}, body: JSON.stringify({path: f.path, content: fileCM.getValue()})});
});

// ---------------------------------------------------------------- wiring
$('#repoCloneBtn').onclick = () => cloneModal();
$('#repoNewBtn').onclick = () => newRepoModal();
$('#gitAccountsBtn').onclick = () => accountsModal();
$('#gitBtn').onclick = () => (S().view === 'git' ? SF.showNotebook() : open());
// keep the status badges fresh (cheap: one `git status` per repo)
setInterval(() => {
  if (document.visibilityState !== 'visible' || !G.repos.length || G.busy) return;
  refresh();
  if (S().view === 'git' && G.repo && G.tab === 'changes' && !(document.activeElement && document.activeElement.id === 'gitMsg')) loadRepo({soft: true});
}, 6000);
gapi('/api/git/setup').then(g => { G.setup = g; }).catch(() => {});
refresh();

window.SFGit = {
  open, refresh, accountsModal, cloneModal, newRepoModal,
  onNotebook: () => { updatePill(); if (G.lastSig) { G.lastSig = ''; refresh(); } },
};
})();
