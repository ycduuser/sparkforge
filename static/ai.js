/* SparkForge local AI: prompt-to-code, edit, explain, review, optimize, fix-with-AI, debugger panel, chat.
 * Talks only to /api/ai/* on the SparkForge server, which forwards to your local model server (Ollama / LM Studio). */
(() => {
'use strict';
const SF = window.SF;
const {api, toast, esc, $, $$} = SF;
const A = {status: null, chat: [], chatCtl: null, config: null};

// ------------------------------------------------------------------ streaming
async function stream(payload, onText, signal) {
  const res = await fetch('/api/ai/stream', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload), signal});
  if (!res.ok) { let m = res.statusText; try { m = (await res.json()).error || m; } catch (e) {} throw new Error(m); }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', text = '';
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    buf += dec.decode(value, {stream: true});
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(msg.error);
      if (msg.t) { text += msg.t; onText(text); }
    }
  }
  return text;
}

function extractCode(text, lang) {
  const blocks = [...text.matchAll(/```[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g)].map(m => ({lang: m[1].toLowerCase(), code: m[2]}));
  let code = blocks.length ? (blocks.filter(b => b.lang === lang || (lang === 'python' && ['py', 'python', 'pyspark'].includes(b.lang))).pop() || blocks[blocks.length - 1]).code : null;
  if (code == null) return null;
  code = code.replace(/\s+$/, '');
  code = code.replace(/^\s*%(sql|python|py|pyspark)\s*\n/i, '');
  return code;
}
function proseOf(text) { return text.replace(/```[\s\S]*?(```|$)/g, '').trim(); }
function md(text) { return DOMPurify.sanitize(marked.parse(text || '')); }

function cellLang(c) { const l = SF.langOf(c.cm.getValue()); return l === 'sql' ? 'sql' : 'python'; }
function cellBody(c) { return c.cm.getValue().replace(/^\s*%(sql|python|py|pyspark)[^\n]*\n?/i, ''); }
function withMagic(c, code) { return cellLang(c) === 'sql' ? '%sql\n' + code : code; }
function earlierCells(c) {
  const cells = SF.cellsOf(c), i = cells.indexOf(c);
  return cells.slice(0, i < 0 ? cells.length : i).map(x => x.cm.getValue());
}

// ------------------------------------------------------------------ line diff (LCS)
function diffLines(a, b) {
  const A_ = a.split('\n'), B = b.split('\n'), n = A_.length, m = B.length;
  if (n * m > 250000) return B.map(l => ['+', l]);
  const dp = Array.from({length: n + 1}, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A_[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (A_[i] === B[j]) { out.push([' ', A_[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A_[i++]]);
    else out.push(['+', B[j++]]);
  }
  while (i < n) out.push(['-', A_[i++]]);
  while (j < m) out.push(['+', B[j++]]);
  return out;
}
function diffHtml(a, b) {
  const d = diffLines(a, b);
  if (!d.some(x => x[0] !== ' ')) return '<div class="muted small">No changes.</div>';
  return '<pre class="ai-diff">' + d.map(([k, l]) => `<span class="dl ${k === '+' ? 'add' : k === '-' ? 'del' : ''}">${k === ' ' ? ' ' : k} ${esc(l)}</span>`).join('') + '</pre>';
}

// ------------------------------------------------------------------ inline AI box in a cell
const MODES = {
  generate: {label: 'Generate code', code: true},
  edit: {label: 'Edit with AI', code: true},
  explain: {label: 'Explain this code', code: false},
  review: {label: 'Find bugs & review', code: 'maybe'},
  optimize: {label: 'Optimize for Spark', code: true},
  comment: {label: 'Add comments', code: true},
  fix: {label: 'Fix with AI', code: true},
  explain_error: {label: 'Explain the error', code: false},
};

function cellMenu(c, anchor) {
  SF.closeMenus2();
  const empty = !cellBody(c).trim(), m = document.createElement('div');
  m.className = 'dropdown open'; m.dataset.floating = '1'; m.style.position = 'fixed';
  const r = anchor.getBoundingClientRect(); m.style.left = Math.max(8, r.right - 230) + 'px'; m.style.top = (r.bottom + 4) + 'px';
  const err = (c.outputs || []).find(o => o.kind === 'error' && o.ename !== 'Cancelled');
  m.innerHTML = `<div class="menu ai-menu">
    <button data-m="prompt">✦ ${empty ? 'Generate code from a prompt' : 'Edit with a prompt'} <kbd>Ctrl+I</kbd></button>
    ${empty ? '' : `<hr><button data-m="explain">Explain this code</button><button data-m="review">Find bugs &amp; review</button>
    <button data-m="optimize">Optimize for Spark</button><button data-m="comment">Add comments</button>`}
    ${err ? '<hr><button data-m="fix">Fix the error with AI</button><button data-m="explain_error">Explain the error</button>' : ''}</div>`;
  document.body.appendChild(m);
  m.addEventListener('click', ev => {
    const b = ev.target.closest('[data-m]'); if (!b) return; m.remove();
    if (b.dataset.m === 'prompt') openPrompt(c);
    else run(c, b.dataset.m, '', b.dataset.m.startsWith('fix') || b.dataset.m === 'explain_error' ? err : null);
  });
}

function box(c) { return $('.ai-box', c.wrap); }

function openPrompt(c) {
  const b = box(c), empty = !cellBody(c).trim();
  if (c.ai && c.ai.ctl) c.ai.ctl.abort();
  b.hidden = false;
  b.innerHTML = `<form class="ai-prompt">
      <span class="ai-spark">✦</span>
      <input name="p" placeholder="${empty ? (cellLang(c) === 'sql' ? 'Describe the query, e.g. total enrollments per city, highest first' : 'Describe the code, e.g. read data/sales.csv and show revenue per month') : 'Describe the change, e.g. also filter out rows where amount is null'}" autocomplete="off">
      <button class="btn sm primary" type="submit">${empty ? 'Generate' : 'Edit'}</button>
      <button class="btn sm ghost" type="button" data-a="close" title="Close (Esc)">✕</button>
    </form><div class="ai-result"></div>`;
  const input = $('input', b);
  input.focus();
  input.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); closeBox(c); c.cm.focus(); } });
  $('form', b).addEventListener('submit', e => { e.preventDefault(); const p = input.value.trim(); if (p) run(c, empty ? 'generate' : 'edit', p); });
  $('[data-a=close]', b).onclick = () => closeBox(c);
}

function closeBox(c) {
  if (c.ai && c.ai.ctl) c.ai.ctl.abort();
  c.ai = null;
  const b = box(c); b.hidden = true; b.innerHTML = '';
}

async function run(c, mode, prompt, error) {
  const b = box(c);
  b.hidden = false;
  if (!$('.ai-result', b)) b.innerHTML = `<div class="ai-head"><span class="ai-spark">✦</span><b>${esc(MODES[mode].label)}</b><span class="grow"></span><button class="btn sm ghost" data-a="close">✕</button></div><div class="ai-result"></div>`;
  const head = $('[data-a=close]', b); if (head) head.onclick = () => closeBox(c);
  const res = $('.ai-result', b);
  if (c.ai && c.ai.ctl) c.ai.ctl.abort();
  const ctl = new AbortController(), original = cellBody(c), lang = cellLang(c);
  c.ai = {ctl, mode, prompt, error};
  res.innerHTML = `<div class="ai-live"><span class="spinner"></span> <span class="muted">Thinking with your local model…</span><button class="btn sm ghost" data-a="stop">Stop</button></div><div class="ai-stream"></div>`;
  $('[data-a=stop]', res).onclick = () => ctl.abort();
  const live = $('.ai-stream', res);
  const payload = {mode, prompt, lang, code: original, notebook: c.nbName, cells: earlierCells(c),
    error: error ? {ename: error.ename, evalue: error.evalue, traceback: error.traceback, frames: error.frames} : null};
  let text = '';
  try {
    text = await stream(payload, t => { live.innerHTML = MODES[mode].code === false ? md(t) : `<pre class="ai-raw">${esc(t)}</pre>`; live.scrollTop = live.scrollHeight; }, ctl.signal);
  } catch (e) {
    if (e.name === 'AbortError') { res.innerHTML = '<div class="muted small">Stopped.</div>'; return; }
    res.innerHTML = `<div class="ai-error">${esc(e.message)}</div><div class="row-actions"><button class="btn sm" data-a="settings">Open AI settings</button><button class="btn sm ghost" data-a="retry">Retry</button></div>`;
    $('[data-a=settings]', res).onclick = () => { SF.showPanel('ai', true); A.refreshStatus(); };
    $('[data-a=retry]', res).onclick = () => run(c, mode, prompt, error);
    return;
  }
  c.ai.ctl = null;
  const code = MODES[mode].code === false ? null : extractCode(text, lang);
  const prose = MODES[mode].code === false ? text : proseOf(text);
  if (code == null || mode === 'explain' || mode === 'explain_error') {
    res.innerHTML = `<div class="ai-md">${md(prose || text)}</div>${code != null && mode === 'review' ? '' : ''}
      <div class="row-actions"><button class="btn sm ghost" data-a="retry">↻ Retry</button><button class="btn sm ghost" data-a="close2">Close</button></div>`;
  } else {
    const isNew = !original.trim();
    res.innerHTML = `${prose ? `<div class="ai-md">${md(prose)}</div>` : ''}
      <div class="ai-code-head"><span class="eyebrow">${isNew ? 'Generated code' : 'Proposed change'}</span>
        ${isNew ? '' : '<span class="tabs ai-view"><button class="on" data-v="diff">Diff</button><button data-v="code">Code</button></span>'}</div>
      <div class="ai-code">${isNew ? `<pre class="ai-raw">${esc(code)}</pre>` : diffHtml(original, code)}</div>
      <div class="row-actions">
        <button class="btn sm primary" data-a="apply">${isNew ? 'Insert' : 'Apply'}</button>
        <button class="btn sm" data-a="applyrun">${isNew ? 'Insert' : 'Apply'} &amp; run</button>
        <button class="btn sm ghost" data-a="retry">↻ Retry</button>
        <button class="btn sm ghost" data-a="close2">Discard</button>
        <span class="muted small">AI output can be wrong; check it before running.</span>
      </div>`;
    $$('.ai-view button', res).forEach(v => v.onclick = () => {
      $$('.ai-view button', res).forEach(x => x.classList.toggle('on', x === v));
      $('.ai-code', res).innerHTML = v.dataset.v === 'diff' ? diffHtml(original, code) : `<pre class="ai-raw">${esc(code)}</pre>`;
    });
    const apply = runIt => {
      c.cm.setValue(withMagic(c, code));
      SF.markDirty(c); SF.refreshCellChrome(c);
      closeBox(c);
      if (runIt) SF.runCell(c); else c.cm.focus();
      toast(runIt ? 'Applied, running…' : 'Applied. Ctrl+Z in the editor undoes it.');
    };
    $('[data-a=apply]', res).onclick = () => apply(false);
    $('[data-a=applyrun]', res).onclick = () => apply(true);
  }
  const retry = $('[data-a=retry]', res); if (retry) retry.onclick = () => run(c, mode, prompt, error);
  const close2 = $('[data-a=close2]', res); if (close2) close2.onclick = () => closeBox(c);
}

// ------------------------------------------------------------------ debugger + fix on errors
function decorateError(c, o, el) {
  const frames = o.frames || [];
  if (frames.length) {
    const deepest = frames[frames.length - 1];
    const dbg = document.createElement('details');
    dbg.className = 'dbg'; dbg.open = true;
    dbg.innerHTML = `<summary>Debugger: failed at line ${deepest.line}${deepest.func !== 'cell' ? ` in <code>${esc(deepest.func)}()</code>` : ''}</summary>
      <div class="dbg-body">${frames.map((f, i) => `
        <div class="dbg-frame ${i === frames.length - 1 ? 'top' : ''}">
          <div class="dbg-loc"><span class="badge ${i === frames.length - 1 ? 'FAILED' : ''}">${f.func === 'cell' ? 'cell' : esc(f.func) + '()'}</span> line ${f.line}: <code>${esc(f.source || '')}</code></div>
          ${f.vars.length ? `<table class="dbg-vars"><tbody>${f.vars.map(v => `<tr><td class="n">${esc(v.name)}</td><td class="t">${esc(v.type)}</td><td class="v" title="${esc(v.value)}">${esc(v.value)}</td></tr>`).join('')}</tbody></table>` : '<div class="muted small">No variables to show here.</div>'}
        </div>`).reverse().join('')}</div>`;
    el.appendChild(dbg);
  }
  const bar = document.createElement('div');
  bar.className = 'row-actions err-actions';
  bar.innerHTML = '<button class="btn sm primary" data-a="fix">✦ Fix with AI</button><button class="btn sm" data-a="explain">✦ Explain the error</button>';
  $('[data-a=fix]', bar).onclick = () => { run(c, 'fix', '', o); box(c).scrollIntoView({block: 'nearest'}); };
  $('[data-a=explain]', bar).onclick = () => { run(c, 'explain_error', '', o); box(c).scrollIntoView({block: 'nearest'}); };
  el.appendChild(bar);
}

// ------------------------------------------------------------------ AI panel: status, settings, chat
async function refreshStatus() {
  const box_ = $('#aiStatus');
  box_.innerHTML = '<span class="spinner"></span> Checking your local model…';
  let s;
  try { s = await api('/api/ai/status'); } catch (e) { box_.innerHTML = `<p class="problem small">${esc(e.message)}</p>`; return; }
  A.status = s;
  $('#aiModelList').innerHTML = (s.models || []).map(m => `<option value="${esc(m)}">`).join('');
  if (s.ok && s.model_ready) {
    box_.innerHTML = `<div class="ai-ok"><span class="pill green">READY</span> <b>${esc(s.model)}</b><span class="muted small"> via ${s.provider === 'ollama' ? 'Ollama' : 'OpenAI-compatible server'}</span></div>
      <p class="muted small">Use <b>✦ AI</b> on any cell (or <kbd>Ctrl+I</kbd>), <b>Fix with AI</b> on errors, or chat below.</p>`;
  } else if (s.ok) {
    box_.innerHTML = `<div class="ai-warn"><span class="pill">MODEL MISSING</span> <b>${esc(s.model)}</b> is not downloaded.</div>
      ${s.provider === 'ollama' ? `<button class="btn sm primary" data-pull="${esc(s.model)}">⤓ Download ${esc(s.model)}</button><div class="pull-progress"></div>` : '<p class="muted small">Load the model in your model server, or pick one of the installed models in settings.</p>'}
      ${(s.models || []).length ? `<p class="muted small">Installed: ${s.models.map(m => `<a href="#" data-use="${esc(m)}">${esc(m)}</a>`).join(', ')}</p>` : ''}`;
  } else {
    box_.innerHTML = `<div class="ai-warn"><span class="pill">NOT CONNECTED</span></div><p class="small">${esc(s.error)}</p>
      <ol class="howto small">
        <li>Install <b>Ollama</b> from <a href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com/download</a> (it starts automatically; look for the llama icon in the tray or menu bar).</li>
        <li>Come back here and press <b>Test again</b>. Then press <b>Download</b> for the suggested model (about 1 GB, one time).</li>
        <li>Prefer LM Studio? Start its local server and choose <i>OpenAI-compatible</i> in settings (⚙).</li>
      </ol><button class="btn sm" data-retest>↻ Test again</button>`;
  }
}

async function pull(model) {
  const prog = $('#aiStatus .pull-progress');
  const btn = $(`[data-pull]`); if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/ai/pull', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({model})});
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
    for (;;) {
      const {value, done} = await reader.read(); if (done) break;
      buf += dec.decode(value, {stream: true}); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
        const m = JSON.parse(line);
        if (m.error) throw new Error(m.error);
        const pct = m.total ? Math.round(m.completed / m.total * 100) : null;
        if (prog) prog.innerHTML = `<div class="muted small">${esc(m.status || '')}${pct != null ? ' · ' + pct + '%' : ''}</div><div class="bar"><i style="width:${pct || 0}%"></i></div>`;
      }
    }
    toast('Model downloaded'); refreshStatus();
  } catch (e) { if (prog) prog.innerHTML = `<p class="problem small">${esc(e.message)}</p>`; if (btn) btn.disabled = false; }
}

async function loadConfig() {
  const r = await api('/api/ai/config');
  A.config = r.config;
  const f = $('#aiForm');
  f.provider.value = r.config.provider; f.base_url.value = r.config.base_url; f.model.value = r.config.model;
  f.temperature.value = r.config.temperature; f.num_ctx.value = r.config.num_ctx; f.api_key.value = r.config.api_key || '';
  $('.ai-key').hidden = r.config.provider !== 'openai';
  $('#aiSuggested').innerHTML = r.suggested.map(s => `<button class="preset ai-sugg" data-use="${esc(s.model)}"><b>${esc(s.model)}</b><span>${esc(s.size)} · ${esc(s.note)}</span></button>`).join('');
}

$('#aiSettingsBtn').onclick = () => { const s = $('#aiSettings'); s.hidden = !s.hidden; if (!s.hidden) loadConfig(); };
$('#aiForm').provider.onchange = e => {
  const f = $('#aiForm'), ollama = e.target.value === 'ollama';
  if (ollama && /:1234|\/v1/.test(f.base_url.value)) f.base_url.value = 'http://127.0.0.1:11434';
  if (!ollama && /:11434/.test(f.base_url.value)) f.base_url.value = 'http://127.0.0.1:1234/v1';
  $('.ai-key').hidden = ollama;
};
$('#aiForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/ai/config', {method: 'PUT', json: {provider: f.provider.value, base_url: f.base_url.value, model: f.model.value,
      temperature: +f.temperature.value, num_ctx: +f.num_ctx.value, api_key: f.api_key.value}});
    toast('AI settings saved'); refreshStatus();
  } catch (err) { toast(err.message, 5000); }
});
$('#aiStatus').addEventListener('click', e => {
  const p = e.target.closest('[data-pull]'); if (p) return pull(p.dataset.pull);
  if (e.target.closest('[data-retest]')) return refreshStatus();
  const u = e.target.closest('[data-use]'); if (u) { e.preventDefault(); useModel(u.dataset.use); }
});
$('#aiSuggested').addEventListener('click', e => { const u = e.target.closest('[data-use]'); if (u) useModel(u.dataset.use); });
async function useModel(m) {
  await api('/api/ai/config', {method: 'PUT', json: {model: m}});
  if (!$('#aiSettings').hidden) loadConfig();
  toast('Model set to ' + m); refreshStatus();
}

// chat
function renderChat() {
  const box_ = $('#aiChat');
  box_.innerHTML = A.chat.length ? A.chat.map((m, i) => `<div class="msg ${m.role}">${m.role === 'user' ? esc(m.content) : md(m.content)}${m.role === 'assistant' && m.pending ? '<span class="spinner"></span>' : ''}</div>`).join('')
    : '<p class="muted small">Ask things like "how do I read all CSV files in data/ into one DataFrame?" or "why is my join slow?". Answers know your DataFrames and tables.</p>';
  $$('.msg.assistant pre', box_).forEach(pre => {
    const code = pre.textContent, bar = document.createElement('div');
    bar.className = 'code-actions';
    bar.innerHTML = '<button data-c="insert">Insert as new cell</button><button data-c="copy">Copy</button>';
    bar.addEventListener('click', ev => {
      const a = ev.target.dataset.c; if (!a) return;
      if (a === 'copy') navigator.clipboard.writeText(code).then(() => toast('Copied'));
      if (a === 'insert') insertCell(code, pre.querySelector('code') && /language-sql/.test(pre.querySelector('code').className));
    });
    pre.after(bar);
  });
  box_.scrollTop = box_.scrollHeight;
}
async function insertCell(code, isSql) {
  await SF.ensureNotebookOpen(); SF.showNotebook();
  const cells = SF.state.cells, cur = SF.selectedCell();
  const n = SF.insertNew(cur ? cells.indexOf(cur) + 1 : cells.length, isSql ? 'sql' : 'code');
  n.cm.setValue((isSql ? '%sql\n' : '') + code.replace(/\s+$/, '')); n.cm.focus(); SF.markDirty(n);
  toast('Inserted. Shift+Enter runs it.');
}
$('#aiAsk').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, q = f.q.value.trim(); if (!q) return;
  if (A.chatCtl) A.chatCtl.abort();
  f.q.value = '';
  const history = A.chat.filter(m => !m.pending).map(m => ({role: m.role, content: m.content}));
  A.chat.push({role: 'user', content: q});
  const reply = {role: 'assistant', content: '', pending: true}; A.chat.push(reply); renderChat();
  const cell = f.withCell.checked ? SF.selectedCell() : null;
  A.chatCtl = new AbortController();
  try {
    await stream({mode: 'chat', prompt: q, history, notebook: SF.state.name, lang: cell ? cellLang(cell) : 'python',
      code: cell ? cellBody(cell) : '', cells: SF.state.cells.map(c => c.cm.getValue())}, t => { reply.content = t; renderChatSoon(); }, A.chatCtl.signal);
  } catch (err) { reply.content = err.name === 'AbortError' ? '_Stopped._' : '⚠ ' + err.message; }
  reply.pending = false; A.chatCtl = null; renderChat();
});
let chatTimer = null;
function renderChatSoon() { if (!chatTimer) chatTimer = setTimeout(() => { chatTimer = null; renderChat(); }, 60); }
$('#aiAsk').q.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#aiAsk').requestSubmit(); } });
$('#aiClear').onclick = () => { if (A.chatCtl) A.chatCtl.abort(); A.chat = []; renderChat(); };

$('.rail-btn[data-panel=ai]').addEventListener('click', () => { if (!$('[data-panel=ai].panel').hidden) { refreshStatus(); renderChat(); } });
A.refreshStatus = refreshStatus;
window.SFAI = {openPrompt, cellMenu, run, decorateError, refreshStatus};
if (!$('[data-panel=ai].panel').hidden) { refreshStatus(); renderChat(); }
})();
