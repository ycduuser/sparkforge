/* SparkForge Virtual Cluster Lab
 *
 * 1. A real Spark workload runs on this machine (built-in benchmark or any notebook command).
 * 2. The server reads every task's real metrics from Spark's monitoring API.
 * 3. This file replays those tasks on a virtual cluster with an event-driven scheduler,
 *    modelling CPU, network shuffle, memory spill, data growth and partitioning.
 * Everything shown is an estimate built from measured numbers; nothing extra is allocated.
 */
(() => {
'use strict';
const SF = window.SF;
const {api, toast, esc, $, $$, ls} = SF;

// task record indexes (see app.py _task_row)
const RUN = 0, CPU = 1, DESER = 2, FETCH = 4, SREAD = 5, SWRITE = 6, PEAK = 9;
const TASK_OVERHEAD_MS = 2, STAGE_OVERHEAD_MS = 25, JOB_GAP_MS = 30, MAX_TASKS = 400000;
const RESERVED_MB = 300, MEMORY_FRACTION = 0.6;

const LISTS = {
  workers: [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 50, 64, 80, 100, 128, 160, 200],
  cores: [1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64],
  mem: [1, 2, 4, 8, 16, 32, 48, 64, 96, 128, 192, 256, 384, 512],
  net: [1, 2.5, 5, 10, 25, 40, 50, 100],
  disk: [100, 200, 500, 1000, 2000, 3000, 5000],
  speed: [0.5, 0.75, 1, 1.25, 1.5, 2],
  scale: [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000],
  rows: [1e6, 2e6, 5e6, 1e7, 2e7, 5e7, 1e8, 2e8],
};

const L = {
  profile: null, cfg: null, result: null, local: null, curve: null, built: false, runId: null,
  play: {t: 0, playing: false, last: 0, seconds: 12, raf: 0},
  bench: null, source: 'bench',
};

// ------------------------------------------------------------------ helpers
const fmtS = ms => ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : ms < 60000 ? (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s'
  : ms < 3600000 ? Math.floor(ms / 60000) + ' m ' + Math.round((ms % 60000) / 1000) + ' s' : (ms / 3600000).toFixed(1) + ' h';
const fmtB = b => b == null ? '—' : b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB';
const fmtN = n => Number(n).toLocaleString();
const fmtRows = n => n >= 1e9 ? n / 1e9 + 'B' : n >= 1e6 ? n / 1e6 + 'M' : n >= 1e3 ? n / 1e3 + 'K' : String(n);
const parseMem = s => { const m = /^(\d+(?:\.\d+)?)\s*([mg])?/i.exec(String(s || '2g')); if (!m) return 2; return m[2] && m[2].toLowerCase() === 'm' ? +m[1] / 1024 : +m[1]; };
const median = a => { if (!a.length) return 0; const b = Float64Array.from(a).sort(); return b[b.length >> 1]; };
function stageColors() {
  const base = SF.palette();
  return i => base[i % base.length];
}

// ------------------------------------------------------------------ model
function prepare(profile) {
  // Flatten jobs/stages and infer stage dependencies: a stage that reads shuffle data
  // depends on the earlier stages of the same job that wrote shuffle data.
  const jobs = profile.jobs.map(j => {
    const stages = j.stages.map(s => {
      const t = s.tasks;
      let sread = 0, swrite = 0;
      for (const r of t) { sread += r[SREAD]; swrite += r[SWRITE]; }
      return {id: s.id, name: s.name, tasks: t, sread, swrite, kind: sread > 0 ? 'shuffle' : 'input'};
    });
    stages.forEach((s, i) => { s.deps = s.kind === 'shuffle' ? stages.slice(0, i).filter(p => p.swrite > 0).map(p => p.id) : []; });
    return {id: j.id, stages};
  });
  return {jobs, wallMs: profile.wall * 1000, localSlots: profile.local_slots, driverGB: parseMem(profile.driver_memory),
    tasks: profile.tasks, description: profile.description, group: profile.group};
}

function virtualTaskCount(stage, cfg, slots) {
  const n = stage.tasks.length;
  if (stage.kind === 'input') return Math.max(1, Math.round(n * cfg.scale));
  if (cfg.shuffle === 'same') return n;
  if (cfg.shuffle === 'x2') return Math.max(n, slots * 2);
  if (cfg.shuffle === 'x3') return Math.max(n, slots * 3);
  return Math.max(1, Math.min(100000, Math.round(+cfg.shuffleN || n)));
}

/* Simulate the profile on a cluster.  Returns makespan and (unless lite) per-task placement. */
function simulate(P, cfg, lite = false) {
  const W = cfg.workers, C = cfg.cores, slots = W * C;
  const netBpsPerSlot = (cfg.net * 1.25e8) / C;                  // Gbit/s per worker shared by its cores
  const diskBpsPerSlot = (cfg.disk * 1e6) / C;
  const memPerTask = Math.max(16, (cfg.mem * 1024 - RESERVED_MB) * MEMORY_FRACTION / C) * 1048576;
  const remoteFrac = W > 1 ? (W - 1) / W : 0;

  // slot heap ordered by (free time, slot id); slot k -> worker k % W, core floor(k / W)
  const heapT = new Float64Array(slots), heapK = new Int32Array(slots);
  let hs = slots;
  for (let k = 0; k < slots; k++) { heapT[k] = 0; heapK[k] = k; }
  const less = (a, b) => heapT[a] < heapT[b] || (heapT[a] === heapT[b] && heapK[a] < heapK[b]);
  const swap = (a, b) => { const t = heapT[a]; heapT[a] = heapT[b]; heapT[b] = t; const k = heapK[a]; heapK[a] = heapK[b]; heapK[b] = k; };
  const down = i => { for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < hs && less(l, m)) m = l; if (r < hs && less(r, m)) m = r; if (m === i) return; swap(i, m); i = m; } };
  const up = i => { while (i > 0) { const p = (i - 1) >> 1; if (!less(i, p)) return; swap(i, p); i = p; } };

  let total = 0;
  const stagesOut = [];
  const P_jobs = P.jobs.map(j => j.stages.map(s => {
    const n = virtualTaskCount(s, cfg, slots);
    total += n;
    return {s, n};
  }));
  if (total > MAX_TASKS) return {tooMany: total};

  const store = !lite;
  const tStart = store ? new Float32Array(total) : null, tEnd = store ? new Float32Array(total) : null;
  const tSlot = store ? new Int32Array(total) : null, tStage = store ? new Int16Array(total) : null;
  let ti = 0, clock = 0;
  const comp = {cpu: 0, other: 0, net: 0, spill: 0, overhead: 0};

  for (const jobStages of P_jobs) {
    const jobStart = clock;
    const st = jobStages.map(({s, n}) => {
      const local = s.tasks, ln = local.length;
      const factor = s.kind === 'input' ? 1 : cfg.scale * ln / n;
      const o = {s, n, next: 0, factor, ready: s.deps.length ? Infinity : jobStart + STAGE_OVERHEAD_MS, pend: s.deps.length,
        end: 0, durs: lite ? null : new Float32Array(n), sum: 0, max: 0, start: Infinity,
        c: {cpu: 0, other: 0, net: 0, spill: 0, overhead: 0}, idx: stagesOut.length + 0, durOf: null};
      // duration of virtual task i (cycles through measured tasks to keep their skew)
      o.durOf = i => {
        const r = local[i % ln], f = factor;
        const run = r[RUN], cpu = Math.min(r[CPU], run), wait = Math.min(r[FETCH], run);
        const other = Math.max(0, run - cpu - wait) * f;
        const cpuMs = cpu * f / cfg.speed;
        const netMs = remoteFrac ? (r[SREAD] * f * remoteFrac) / netBpsPerSlot * 1000 : 0;
        const need = r[PEAK] * f;
        const spillMs = need > memPerTask ? ((need - memPerTask) * 2) / diskBpsPerSlot * 1000 : 0;
        const over = r[DESER] + TASK_OVERHEAD_MS;
        o.c.cpu += cpuMs; o.c.other += other; o.c.net += netMs; o.c.spill += spillMs; o.c.overhead += over;
        return over + cpuMs + other + netMs + spillMs;
      };
      return o;
    });
    const byId = new Map(st.map(o => [o.s.id, o]));
    const dependents = new Map();
    st.forEach(o => o.s.deps.forEach(d => { if (!dependents.has(d)) dependents.set(d, []); dependents.get(d).push(o); }));
    let remaining = st.reduce((a, o) => a + o.n, 0);
    while (remaining > 0) {
      const f = heapT[0], k = heapK[0];
      let best = null, bestStart = Infinity;
      for (const o of st) {
        if (o.next >= o.n || o.ready === Infinity) continue;
        const s0 = Math.max(f, o.ready);
        if (s0 < bestStart) { bestStart = s0; best = o; }
      }
      if (!best) { // dependencies of every remaining stage are still pending: should not happen
        for (const o of st) if (o.next < o.n) { o.ready = clock; break; }
        continue;
      }
      const d = best.durOf(best.next);
      const start = bestStart, end = start + d;
      if (store) { tStart[ti] = start; tEnd[ti] = end; tSlot[ti] = k; tStage[ti] = stagesOut.length + st.indexOf(best); best.durs[best.next] = d; }
      ti++;
      best.next++; remaining--;
      best.sum += d; if (d > best.max) best.max = d; if (start < best.start) best.start = start;
      if (end > best.end) best.end = end;
      heapT[0] = end; down(0);
      if (best.next === best.n) {
        for (const dep of dependents.get(best.s.id) || []) {
          dep.pend--;
          if (dep.pend === 0) dep.ready = Math.max(...dep.s.deps.map(id => byId.get(id).end)) + STAGE_OVERHEAD_MS;
        }
      }
    }
    const jobEnd = Math.max(...st.map(o => o.end));
    st.forEach(o => {
      stagesOut.push(o);
      for (const key in comp) comp[key] += o.c[key];
    });
    clock = jobEnd + JOB_GAP_MS;
    // every slot is free from the next job's start at the earliest
    for (let i = 0; i < hs; i++) if (heapT[i] < clock) heapT[i] = clock;
    for (let i = (hs >> 1) - 1; i >= 0; i--) down(i);
  }
  const makespan = Math.max(0, clock - JOB_GAP_MS);
  const busy = comp.cpu + comp.other + comp.net + comp.spill + comp.overhead;
  return {makespan, slots, total, comp, busy, util: makespan ? busy / (slots * makespan) : 0, stages: stagesOut,
    tStart, tEnd, tSlot, tStage, memPerTask, cfg};
}

function evaluate() {
  const P = L.profile; if (!P) return;
  const cfg = L.cfg;
  // model check: the same workload on this machine
  const localCfg = {workers: 1, cores: P.localSlots, mem: P.driverGB, net: 10, disk: 500, speed: 1, scale: 1, shuffle: 'same'};
  const local = simulate(P, localCfg, true);
  const gap = P.wallMs - local.makespan;            // driver planning, result collection, gaps (does not scale out)
  L.calib = {modelMs: local.makespan, measuredMs: P.wallMs, overheadMs: gap > 0 ? gap : 0, factor: gap < 0 ? P.wallMs / local.makespan : 1};
  const localScaled = cfg.scale === 1 ? P.wallMs : estimate(simulate(P, {...localCfg, scale: cfg.scale}, true));
  L.localAtScale = localScaled;
  const r = simulate(P, cfg, false);
  if (r.tooMany) { L.result = {tooMany: r.tooMany}; render(); return; }
  r.estMs = estimate(r);
  L.result = r;
  L.play.t = 0;
  computeCurve();
  render();
}
function estimate(r) { return r.tooMany ? null : r.makespan * L.calib.factor + L.calib.overheadMs; }

function computeCurve() {
  const P = L.profile, cfg = L.cfg;
  const points = [1, 2, 4, 8, 16, 32, 64, 128, 200].filter(w => w <= 200);
  if (!points.includes(cfg.workers)) points.push(cfg.workers);
  points.sort((a, b) => a - b);
  L.curve = points.map(w => {
    const r = simulate(P, {...cfg, workers: w}, true);
    return {w, ms: estimate(r), too: !!r.tooMany};
  }).filter(p => !p.too);
}

// ------------------------------------------------------------------ insights
function insights(r) {
  const out = [], cfg = L.cfg, slots = r.slots;
  const totalStageTime = r.stages.reduce((a, o) => a + (o.end - o.start), 0) || 1;
  const parts = r.comp, busy = r.busy || 1;
  const speedup = L.localAtScale / r.estMs;
  out.push(['speed', `On this virtual cluster the workload ${cfg.scale > 1 ? `with ${cfg.scale}× more data ` : ''}takes about <b>${fmtS(r.estMs)}</b>, versus about <b>${fmtS(L.localAtScale)}</b> on your ${L.profile.localSlots}-core machine (<b>${speedup >= 1 ? speedup.toFixed(1) + '× faster' : (1 / speedup).toFixed(1) + '× slower'}</b>).`]);
  const starving = r.stages.filter(o => o.n < slots * 0.5 && (o.end - o.start) / totalStageTime > 0.1).sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  if (starving) out.push(['warn', `Stage ${starving.s.id} runs only <b>${fmtN(starving.n)} tasks</b> on <b>${fmtN(slots)} cores</b>, so ${Math.round((1 - starving.n / slots) * 100)}% of the cluster waits. ${starving.s.kind === 'shuffle' ? `Raise <code>spark.sql.shuffle.partitions</code> to about ${fmtN(slots * 2)}–${fmtN(slots * 3)} (try "2× cores" in Partitions).` : 'Read more files or call <code>repartition()</code> to create more input tasks, or increase the data scale.'}`]);
  const skewed = r.stages.filter(o => o.durs && o.n > 4 && (o.end - o.start) / totalStageTime > 0.1).map(o => ({o, ratio: o.max / (median(o.durs) || 1)})).sort((a, b) => b.ratio - a.ratio)[0];
  if (skewed && skewed.ratio > 3) out.push(['warn', `Stage ${skewed.o.s.id} is skewed: its slowest task is <b>${skewed.ratio.toFixed(1)}×</b> the typical one, so the stage waits for a few stragglers. Salting the key or AQE skew-join handling helps.`]);
  if (parts.net / busy > 0.12) out.push(['net', `Moving shuffle data across the network is <b>${Math.round(parts.net / busy * 100)}%</b> of task time. A faster network, fewer shuffles, or broadcast joins for small tables would help.`]);
  if (parts.spill / busy > 0.03) out.push(['mem', `Tasks need more memory than the <b>${fmtB(r.memPerTask)}</b> each core gets, so they spill to disk (<b>${Math.round(parts.spill / busy * 100)}%</b> of task time). Give workers more RAM per core or use more partitions so each task holds less data.`]);
  const fixed = L.calib.overheadMs;
  if (fixed > r.estMs * 0.4) out.push(['info', `About <b>${fmtS(fixed)}</b> of the time is driver work (planning, collecting results) that more workers cannot speed up. Bigger data (raise Data scale) is where a cluster pays off.`]);
  if (L.curve && L.curve.length > 3) {
    const base = L.curve[0], bestIdx = L.curve.reduce((bi, p, i, a) => p.ms < a[bi].ms * 0.95 ? i : bi, 0);
    const flat = L.curve[bestIdx];
    if (flat.w < L.curve[L.curve.length - 1].w) out.push(['curve', `Adding workers stops helping at around <b>${flat.w} workers</b> (${(base.ms / flat.ms).toFixed(1)}× faster than one worker). Past that, the job doesn't have enough parallel work for the extra cores.`]);
  }
  out.push(['util', `The cluster is busy <b>${Math.round(r.util * 100)}%</b> of the time and runs <b>${fmtN(r.total)}</b> tasks over <b>${fmtN(r.slots)}</b> cores (${(r.busy / 3600000).toFixed(2)} core-hours).`]);
  return out;
}

// ------------------------------------------------------------------ UI
function sliderRow(key, label, list, fmt, help) {
  return `<label class="sl" data-key="${key}" title="${esc(help || '')}"><span class="sl-top"><span>${label}</span><output></output></span>
    <input type="range" min="0" max="${list.length - 1}" step="1"></label>`;
}
const FMT = {
  workers: v => `${v} worker${v > 1 ? 's' : ''}`, cores: v => `${v} cores`, mem: v => `${v} GB`, net: v => `${v} Gbit/s`,
  disk: v => `${v >= 1000 ? v / 1000 + ' GB/s' : v + ' MB/s'}`, speed: v => `${v}× your cores`, scale: v => `${v}× data`, rows: v => fmtRows(v) + ' rows',
};

function presets(P) {
  const ls_ = P ? P.localSlots : 4, mem = P ? Math.max(1, Math.round(P.driverGB)) : 2;
  return [
    {id: 'laptop', name: 'This machine', sub: `1 × ${ls_} cores`, cfg: {workers: 1, cores: nearest(LISTS.cores, ls_), mem: nearest(LISTS.mem, mem), net: 10, disk: 500, speed: 1}},
    {id: 'small', name: 'Small', sub: '4 × 4 cores · 16 GB', cfg: {workers: 4, cores: 4, mem: 16, net: 10, disk: 500, speed: 1}},
    {id: 'medium', name: 'Medium', sub: '10 × 8 cores · 64 GB', cfg: {workers: 10, cores: 8, mem: 64, net: 10, disk: 1000, speed: 1}},
    {id: 'large', name: 'Large', sub: '50 × 16 cores · 128 GB', cfg: {workers: 50, cores: 16, mem: 128, net: 25, disk: 2000, speed: 1}},
    {id: 'huge', name: 'Huge', sub: '200 × 32 cores · 256 GB', cfg: {workers: 200, cores: 32, mem: 256, net: 50, disk: 3000, speed: 1}},
  ];
}
function nearest(list, v) { return list.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a, list[0]); }

function build() {
  const box = $('#lab');
  const saved = (() => { try { return JSON.parse(ls.get('sf-lab-cfg', 'null')); } catch (e) { return null; } })();
  L.cfg = Object.assign({workers: 10, cores: 8, mem: 64, net: 10, disk: 1000, speed: 1, scale: 10, shuffle: 'x2', shuffleN: 400, rows: 2e7, workload: 'aggregate'}, saved || {});
  box.innerHTML = `
  <div class="lab">
    <header class="lab-head">
      <div>
        <div class="eyebrow">Virtual Cluster Lab</div>
        <h1>Run locally. <span>Scale virtually.</span></h1>
        <p class="muted">Run a real Spark job on this machine, then see how the same tasks would run on a cluster you design:
          more workers, more cores, more memory, more data. Estimates are built from your job's real task measurements.</p>
      </div>
      <div class="lab-pills"><span class="pill green">REAL SPARK METRICS</span><span class="pill purple">VIRTUAL CLUSTER</span>
        <button class="btn sm" data-l="how">How it works</button></div>
    </header>
    <div class="lab-grid">
      <aside class="lab-config">
        <section class="x-card step">
          <div class="step-head"><span class="step-no">1</span><div><div class="eyebrow">Workload</div><h3>Run something real</h3></div></div>
          <div class="tabs lab-src"><button data-src="bench">Benchmark</button><button data-src="notebook">From my notebooks</button></div>
          <div class="src-bench">
            <div class="bench-list"></div>
            ${sliderRow('rows', 'Rows to process on this machine', LISTS.rows, FMT.rows, 'Real data size for the local run. Bigger takes longer but gives a better profile.')}
            <button class="btn primary full" data-l="runbench">▶ Run on this machine</button>
            <div class="bench-status muted small"></div>
          </div>
          <div class="src-notebook" hidden>
            <p class="muted small">Pick any command you ran in a notebook. Its Spark jobs become the workload.</p>
            <div class="run-list"></div>
            <button class="btn sm" data-l="refreshruns">↻ Refresh list</button>
          </div>
          <div class="profile-sum"></div>
        </section>
        <section class="x-card step">
          <div class="step-head"><span class="step-no">2</span><div><div class="eyebrow">Virtual cluster</div><h3>Design your cluster</h3></div></div>
          <div class="preset-row"></div>
          ${sliderRow('workers', 'Worker nodes', LISTS.workers, FMT.workers, 'Number of machines in the virtual cluster')}
          ${sliderRow('cores', 'Cores per worker', LISTS.cores, FMT.cores, 'Task slots on each worker')}
          ${sliderRow('mem', 'Memory per worker', LISTS.mem, FMT.mem, '60% of (memory − 300 MB) is shared by the cores for joins, sorts and aggregations')}
          ${sliderRow('net', 'Network per worker', LISTS.net, FMT.net, 'Bandwidth for shuffle data moving between workers')}
          ${sliderRow('disk', 'Disk per worker', LISTS.disk, FMT.disk, 'Used when tasks spill memory to disk')}
          ${sliderRow('speed', 'Core speed', LISTS.speed, FMT.speed, '1× = same speed as your cores')}
          <div class="eyebrow sub">Data &amp; partitions</div>
          ${sliderRow('scale', 'Data scale', LISTS.scale, FMT.scale, 'Pretend the input is this many times bigger than your local run')}
          <label class="sl sel"><span class="sl-top"><span>Shuffle partitions</span></span>
            <select data-key="shuffle"><option value="same">Same as local run</option><option value="x2">2× total cores (recommended)</option><option value="x3">3× total cores</option><option value="custom">Custom…</option></select>
            <input type="number" min="1" max="100000" data-key="shuffleN" class="shuffle-n" hidden></label>
          <div class="cluster-total"></div>
        </section>
      </aside>
      <div class="lab-results">
        <div class="lab-empty x-card">
          <div class="eyebrow">Step 3</div><h3>See the virtual run</h3>
          <p class="muted">Run a benchmark or pick one of your notebook commands on the left. Then change the cluster and data size and watch the estimates update instantly.</p>
          <ol class="howto">
            <li>Pick a <b>benchmark</b> and press <b>Run on this machine</b>, or choose a command under <b>From my notebooks</b>.</li>
            <li>Choose a <b>preset</b> or drag the sliders to design a cluster.</li>
            <li>Raise <b>Data scale</b> to see how a bigger dataset behaves.</li>
            <li>Press <b>▶ Play</b> to watch tasks spread over the virtual workers, then read the advice below.</li>
          </ol>
        </div>
        <div class="lab-out" hidden>
          <section class="stats lab-stats"></section>
          <section class="x-card"><div class="x-card-head"><div><div class="eyebrow">Live replay</div><h3>Virtual cluster at work</h3></div>
            <div class="replay-ctl"><button class="btn sm primary" data-l="play">▶ Play</button>
              <select data-l="pspeed" title="Replay length"><option value="6">6 s replay</option><option value="12" selected>12 s replay</option><option value="30">30 s replay</option></select></div></div>
            <div class="replay-meta"></div>
            <input type="range" class="scrub" min="0" max="1000" value="0">
            <canvas class="grid-canvas"></canvas>
            <div class="legend stage-legend"></div>
          </section>
          <section class="x-card"><div class="x-card-head"><div><div class="eyebrow">What it means</div><h3>Insights</h3></div></div><ul class="insights"></ul></section>
          <section class="x-card"><div class="x-card-head"><div><div class="eyebrow">Timeline</div><h3>Tasks on every core</h3></div><span class="muted small">one row per core, coloured by stage</span></div>
            <canvas class="gantt"></canvas></section>
          <section class="x-card"><div class="x-card-head"><div><div class="eyebrow">Scaling</div><h3>More workers, less time?</h3></div><span class="muted small">same worker size, more workers</span></div>
            <div class="curve"></div></section>
          <section class="x-card"><div class="x-card-head"><div><div class="eyebrow">Stages</div><h3>Where the time goes</h3></div></div><div class="tbl-wrap stage-tbl"></div></section>
          <section class="x-card model-card"><div class="x-card-head"><div><div class="eyebrow">Model</div><h3>How this estimate was made</h3></div></div><div class="model-notes"></div></section>
        </div>
      </div>
    </div>
  </div>`;
  // sliders
  $$('.sl[data-key]', box).forEach(l => {
    const key = l.dataset.key, list = LISTS[key], input = $('input', l), out = $('output', l);
    const idx = list.indexOf(nearest(list, L.cfg[key]));
    input.value = idx; out.textContent = FMT[key](list[idx]);
    input.addEventListener('input', () => {
      L.cfg[key] = list[+input.value]; out.textContent = FMT[key](L.cfg[key]);
      $$('.preset', box).forEach(p => p.classList.remove('on'));
      changed(key !== 'rows');
    });
  });
  const sel = $('select[data-key=shuffle]', box), num = $('input[data-key=shuffleN]', box);
  sel.value = L.cfg.shuffle; num.value = L.cfg.shuffleN; num.hidden = L.cfg.shuffle !== 'custom';
  sel.onchange = () => { L.cfg.shuffle = sel.value; num.hidden = sel.value !== 'custom'; changed(true); };
  num.oninput = () => { L.cfg.shuffleN = +num.value || 1; changed(true); };
  $$('.lab-src button', box).forEach(b => b.onclick = () => setSource(b.dataset.src));
  box.addEventListener('click', onClick);
  $('.scrub', box).addEventListener('input', e => { pause(); L.play.t = +e.target.value / 1000; drawReplay(); });
  $('[data-l=pspeed]', box).onchange = e => { L.play.seconds = +e.target.value; };
  window.addEventListener('resize', () => { if (!$('#lab').hidden && L.result) { drawReplay(); drawGantt(); } });
  renderPresets();
  setSource(ls.get('sf-lab-src', 'bench'));
  L.built = true;
}

let changeTimer = null;
function changed(recompute) {
  ls.set('sf-lab-cfg', JSON.stringify(L.cfg));
  updateClusterTotal();
  if (!recompute || !L.profile) return;
  clearTimeout(changeTimer); changeTimer = setTimeout(evaluate, 60);
}
function updateClusterTotal() {
  const c = L.cfg, box = $('.cluster-total');
  if (!box) return;
  box.innerHTML = `<b>${fmtN(c.workers * c.cores)}</b> cores · <b>${fmtN(c.workers * c.mem)} GB</b> RAM in total` +
    (L.profile ? ` · <span class="muted">this machine: ${L.profile.localSlots} cores, ${L.profile.driverGB} GB for Spark</span>` : '');
}

function renderPresets() {
  const box = $('.preset-row');
  box.innerHTML = presets(L.profile).map(p => `<button class="preset" data-preset="${p.id}"><b>${p.name}</b><span>${p.sub}</span></button>`).join('');
}
function applyPreset(id) {
  const p = presets(L.profile).find(x => x.id === id); if (!p) return;
  Object.assign(L.cfg, p.cfg);
  $$('.sl[data-key]').forEach(l => {
    const key = l.dataset.key; if (!(key in p.cfg)) return;
    const list = LISTS[key], idx = list.indexOf(nearest(list, L.cfg[key]));
    $('input', l).value = idx; $('output', l).textContent = FMT[key](list[idx]);
  });
  $$('.preset').forEach(b => b.classList.toggle('on', b.dataset.preset === id));
  changed(true);
}

async function setSource(src) {
  L.source = src; ls.set('sf-lab-src', src);
  $$('.lab-src button').forEach(b => b.classList.toggle('on', b.dataset.src === src));
  $('.src-bench').hidden = src !== 'bench'; $('.src-notebook').hidden = src !== 'notebook';
  if (src === 'bench') loadBenchmarks(); else loadRuns();
}

async function loadBenchmarks() {
  if (!L.bench) {
    try { L.bench = await api('/api/sim/benchmarks'); } catch (e) { $('.bench-list').innerHTML = `<p class="problem small">${esc(e.message)}</p>`; return; }
  }
  $('.bench-list').innerHTML = L.bench.benchmarks.map(b => `<label class="bench ${L.cfg.workload === b.id ? 'on' : ''}"><input type="radio" name="bench" value="${b.id}" ${L.cfg.workload === b.id ? 'checked' : ''}>
    <span><b>${esc(b.name)}</b><small>${esc(b.description)}</small></span></label>`).join('');
  $$('.bench-list input').forEach(i => i.onchange = () => { L.cfg.workload = i.value; $$('.bench').forEach(x => x.classList.toggle('on', x.contains(i))); changed(false); });
}

async function loadRuns() {
  const box = $('.run-list');
  box.innerHTML = '<p class="muted small"><span class="spinner"></span> Loading…</p>';
  let r;
  try { r = await api('/api/sim/runs'); } catch (e) { box.innerHTML = `<p class="problem small">${esc(e.message)}</p>`; return; }
  if (r.error) { box.innerHTML = `<p class="problem small">${esc(r.error)}</p>`; return; }
  box.innerHTML = r.runs.length ? r.runs.map(x => `<button class="run-item ${L.profile && L.profile.group === x.group ? 'on' : ''}" data-group="${esc(x.group)}">
      <b>${esc((x.description || '').replace(/^SparkForge /, '').replace('__virtual_cluster_lab__', 'Lab benchmark'))}</b>
      <span>${x.jobs} job${x.jobs > 1 ? 's' : ''} · ${fmtN(x.tasks)} tasks · ${x.wall != null ? fmtS(x.wall * 1000) : '—'}${x.status !== 'SUCCEEDED' ? ' · ' + esc(x.status.toLowerCase()) : ''}</span></button>`).join('')
    : '<p class="muted small">No notebook commands with Spark jobs yet. Run a cell that reads or processes data (anything that shows "Spark jobs" under it), then refresh.</p>';
}

async function runBenchmark() {
  const st = $('.bench-status'), btn = $('[data-l=runbench]');
  if (L.runId) return;
  btn.disabled = true; st.innerHTML = '<span class="spinner"></span> Starting the local run…';
  try {
    const r = await api('/api/sim/run', {method: 'POST', json: {workload: L.cfg.workload, rows: L.cfg.rows, shuffle_partitions: 32}});
    L.runId = r.id;
    const t0 = Date.now();
    for (;;) {
      await new Promise(res => setTimeout(res, 600));
      const d = await api('/api/executions?ids=' + r.id);
      const ex = d.executions[r.id];
      if (!ex || ex.status === 'unknown') throw new Error('The run was lost (server restarted?).');
      const jobs = ex.jobs || [];
      const tasks = jobs.reduce((a, j) => a + j.stages.reduce((b, s) => b + s.done, 0), 0), total = jobs.reduce((a, j) => a + j.stages.reduce((b, s) => b + s.tasks, 0), 0);
      if (ex.status === 'queued') st.innerHTML = `<span class="spinner"></span> Waiting for the cluster${d.cluster && d.cluster.state !== 'running' ? ' to start' : ''}…`;
      else if (ex.status === 'running') st.innerHTML = `<span class="spinner"></span> Running for real on this machine… ${((Date.now() - t0) / 1000).toFixed(0)} s · ${jobs.length} job${jobs.length === 1 ? '' : 's'} · ${tasks}/${total} tasks`;
      else if (ex.status === 'ok') { st.textContent = `Done in ${ex.duration.toFixed(2)} s. Reading task metrics…`; await loadProfile(r.group); st.textContent = ''; break; }
      else { const err = (ex.outputs || []).find(o => o.kind === 'error'); throw new Error(err ? err.ename + ': ' + err.evalue : 'Run ' + ex.status); }
    }
  } catch (e) { st.innerHTML = `<span class="problem">${esc(e.message)}</span>`; }
  finally { L.runId = null; btn.disabled = false; }
}

async function loadProfile(group) {
  const sum = $('.profile-sum');
  sum.innerHTML = '<span class="spinner"></span> Reading task metrics from Spark…';
  let p;
  try { p = await api('/api/sim/profile?group=' + encodeURIComponent(group)); }
  catch (e) { sum.innerHTML = `<p class="problem small">${esc(e.message)}</p>`; return; }
  L.profile = prepare(p);
  const nStages = L.profile.jobs.reduce((a, j) => a + j.stages.length, 0);
  sum.innerHTML = `<div class="prof"><span class="pill green">PROFILE LOADED</span>
    <b>${esc((p.description || '').replace(/^SparkForge /, '').replace('__virtual_cluster_lab__', 'Lab benchmark'))}</b>
    <span>${L.profile.jobs.length} job${L.profile.jobs.length > 1 ? 's' : ''} · ${nStages} stage${nStages > 1 ? 's' : ''} · ${fmtN(p.tasks)} tasks · measured <b>${fmtS(L.profile.wallMs)}</b> on ${p.local_slots} local cores</span></div>`;
  $$('.run-item').forEach(b => b.classList.toggle('on', b.dataset.group === group));
  renderPresets(); updateClusterTotal();
  evaluate();
}

function onClick(e) {
  const b = e.target.closest('[data-l],[data-preset],[data-group]'); if (!b) return;
  if (b.dataset.preset) return applyPreset(b.dataset.preset);
  if (b.dataset.group) return loadProfile(b.dataset.group);
  const a = b.dataset.l;
  if (a === 'runbench') runBenchmark();
  if (a === 'refreshruns') loadRuns();
  if (a === 'play') L.play.playing ? pause() : play();
  if (a === 'how') howItWorks();
}

// ------------------------------------------------------------------ rendering
function stat(label, value, sub, cls = '') { return `<article class="stat ${cls}"><span>${label}</span><strong>${value}</strong><small>${sub}</small></article>`; }

function render() {
  const has = !!L.profile;
  $('.lab-empty').hidden = has; $('.lab-out').hidden = !has;
  if (!has) return;
  const r = L.result;
  if (r && r.tooMany) {
    $('.lab-stats').innerHTML = `<div class="out-error" style="grid-column:1/-1"><div class="ename">Too many tasks to simulate: <span>${fmtN(r.tooMany)} (limit ${fmtN(MAX_TASKS)}). Lower Data scale or Shuffle partitions.</span></div></div>`;
    return;
  }
  const speed = L.localAtScale / r.estMs;
  $('.lab-stats').innerHTML =
    stat('This machine (measured)', fmtS(L.profile.wallMs), `${L.profile.localSlots} cores · real run`) +
    stat(`This machine at ${L.cfg.scale}× data`, fmtS(L.localAtScale), L.cfg.scale === 1 ? 'same as measured' : 'estimated') +
    stat('Virtual cluster', fmtS(r.estMs), `${fmtN(r.slots)} cores · ${fmtN(r.total)} tasks`, 'hl') +
    stat('Speed-up', (speed >= 1 ? speed.toFixed(1) + '×' : '÷' + (1 / speed).toFixed(1)), `cluster busy ${Math.round(r.util * 100)}% of the time`, speed >= 1 ? 'good' : 'bad');
  $('.insights').innerHTML = insights(r).map(([k, t]) => `<li class="ins-${k}">${t}</li>`).join('');
  renderStageTable(r); renderCurve(); renderModel(r);
  const col = stageColors();
  $('.stage-legend').innerHTML = r.stages.map((o, i) => `<span><i style="background:${col(i)}"></i>Stage ${o.s.id} · ${fmtN(o.n)} tasks</span>`).join('') + '<span><i class="idle"></i>idle core</span>';
  drawGantt(); drawReplay();
}

function renderStageTable(r) {
  const col = stageColors();
  const rows = r.stages.map((o, i) => {
    const c = o.c, tot = c.cpu + c.other + c.net + c.spill + c.overhead || 1;
    const big = [['CPU', c.cpu], ['I/O & other', c.other], ['Network', c.net], ['Spill', c.spill], ['Overhead', c.overhead]].sort((a, b) => b[1] - a[1])[0][0];
    const bar = [['cpu', c.cpu], ['other', c.other], ['net', c.net], ['spill', c.spill], ['over', c.overhead]].map(([k, v]) => `<i class="seg-${k}" style="width:${v / tot * 100}%"></i>`).join('');
    return `<tr><td><span class="dot" style="background:${col(i)}"></span> ${o.s.id}</td><td title="${esc(o.s.name)}">${esc(o.s.kind === 'shuffle' ? 'shuffle read' : 'scan / map')}</td>
      <td class="num">${fmtN(o.s.tasks.length)} → <b>${fmtN(o.n)}</b></td><td class="num">${Math.max(1, Math.ceil(o.n / r.slots))}</td>
      <td class="num">${fmtS(o.end - o.start)}</td><td class="num">${fmtS(o.max)}</td><td><span class="mix">${bar}</span> ${big}</td></tr>`;
  }).join('');
  $('.stage-tbl').innerHTML = `<table class="res"><thead><tr><th>Stage</th><th>Kind</th><th>Tasks local → virtual</th><th>Waves</th><th>Stage time</th><th>Slowest task</th><th>Time split</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="legend mix-legend"><span><i class="seg-cpu"></i>CPU</span><span><i class="seg-other"></i>I/O, GC &amp; other</span><span><i class="seg-net"></i>Network shuffle</span><span><i class="seg-spill"></i>Spill to disk</span><span><i class="seg-over"></i>Task overhead</span></div>`;
}

function renderCurve() {
  const pts = L.curve || [], box = $('.curve');
  if (pts.length < 2) { box.innerHTML = ''; return; }
  const W = Math.max(320, box.clientWidth || 700), H = 240, P = {l: 64, r: 16, t: 14, b: 40};
  const xs = pts.map(p => Math.log2(p.w)), x0 = Math.min(...xs), x1 = Math.max(...xs) || 1;
  const ideal = pts.map(p => ({w: p.w, ms: pts[0].ms * pts[0].w / p.w}));
  const yMax = Math.max(...pts.map(p => p.ms)) * 1.1, yMin = Math.min(...pts.map(p => p.ms), ...ideal.map(p => p.ms)) * 0.8;
  const ly = v => Math.log10(Math.max(v, 1));
  const X = w => P.l + (Math.log2(w) - x0) / ((x1 - x0) || 1) * (W - P.l - P.r);
  const Y = v => P.t + (1 - (ly(v) - ly(yMin)) / ((ly(yMax) - ly(yMin)) || 1)) * (H - P.t - P.b);
  const pal = SF.palette();
  let s = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="curve-svg">`;
  for (let k = 0; k <= 4; k++) { const v = Math.pow(10, ly(yMin) + (ly(yMax) - ly(yMin)) * k / 4); s += `<line class="grid" x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${P.l - 8}" y="${Y(v) + 4}" text-anchor="end">${fmtS(v)}</text>`; }
  pts.forEach(p => s += `<text x="${X(p.w)}" y="${H - P.b + 16}" text-anchor="middle">${p.w}</text>`);
  s += `<text x="${(W + P.l) / 2}" y="${H - 6}" text-anchor="middle">workers (each ${L.cfg.cores} cores, ${L.cfg.mem} GB)</text>`;
  s += `<polyline fill="none" stroke="${pal[1]}" stroke-dasharray="5 5" stroke-width="1.5" points="${ideal.map(p => X(p.w) + ',' + Y(p.ms)).join(' ')}"/>`;
  s += `<polyline fill="none" stroke="${pal[0]}" stroke-width="2.5" points="${pts.map(p => X(p.w) + ',' + Y(p.ms)).join(' ')}"/>`;
  pts.forEach(p => { const cur = p.w === L.cfg.workers; s += `<circle cx="${X(p.w)}" cy="${Y(p.ms)}" r="${cur ? 6 : 3.5}" fill="${pal[0]}" ${cur ? `stroke="${getComputedStyle(document.documentElement).getPropertyValue('--text')}" stroke-width="2"` : ''}><title>${p.w} workers: ${fmtS(p.ms)}</title></circle>`; });
  const lx = W - P.r - 210;
  s += `<rect x="${lx}" y="${P.t + 2}" width="12" height="3" fill="${pal[0]}"/><text x="${lx + 18}" y="${P.t + 7}">estimated</text>
        <rect x="${lx + 92}" y="${P.t + 2}" width="12" height="3" fill="${pal[1]}"/><text x="${lx + 110}" y="${P.t + 7}">perfect scaling</text></svg>`;
  box.innerHTML = s;
}

function renderModel(r) {
  const c = L.calib;
  $('.model-notes').innerHTML = `<ul class="notes">
    <li><b>Measured on your machine:</b> ${fmtN(L.profile.tasks)} real tasks with their CPU time, I/O time, shuffle bytes, memory peaks and spills, read from Spark's monitoring API.</li>
    <li><b>Model check:</b> replaying them on "this machine" gives ${fmtS(c.modelMs)} of task time vs ${fmtS(c.measuredMs)} measured.
      ${c.overheadMs > 0 ? `The ${fmtS(c.overheadMs)} difference is driver work (planning, result collection) and is added to every estimate as a fixed cost.` : `Estimates are scaled by ${c.factor.toFixed(2)} to match the measurement.`}</li>
    <li><b>Virtual tasks:</b> scan stages get ${L.cfg.scale}× more tasks of the same size; shuffle stages split ${L.cfg.scale}× more data across the chosen number of partitions, keeping your job's skew.</li>
    <li><b>Per task:</b> CPU time ÷ core speed, plus measured I/O, plus network time for the remote share of shuffle data (${fmtN(L.cfg.workers > 1 ? Math.round((L.cfg.workers - 1) / L.cfg.workers * 100) : 0)}% remote at ${L.cfg.workers} workers), plus spill time when a task needs more than ${fmtB(r.memPerTask)}.</li>
    <li><b>Scheduling:</b> tasks are placed on the first free core, stage by stage, like Spark's FIFO scheduler. Shuffle stages wait for the stages that feed them.</li>
    <li><b>Not modelled:</b> executor start-up, cloud storage speed, data locality and stragglers caused by noisy neighbours. Treat results as a well-informed estimate, not a promise.</li></ul>`;
}

// ------------------------------------------------------------------ canvases
function setupCanvas(cv, h) {
  const dpr = window.devicePixelRatio || 1, w = Math.max(300, cv.parentElement.clientWidth - 2);
  cv.style.width = w + 'px'; cv.style.height = h + 'px'; cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return {ctx, w, h};
}
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

function drawGantt() {
  const r = L.result, cv = $('.gantt'); if (!r || !r.tStart || !cv) return;
  const rows = r.slots, H = Math.min(420, Math.max(160, rows * 6 + 40));
  const {ctx, w, h} = setupCanvas(cv, H);
  const P = {l: 70, r: 10, t: 8, b: 24}, iw = w - P.l - P.r, ih = h - P.t - P.b;
  const span = r.makespan || 1, rowH = ih / rows, col = stageColors();
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = cssVar('--panel2'); ctx.fillRect(P.l, P.t, iw, ih);
  const W = r.cfg.workers, C = r.cfg.cores;
  for (let i = 0; i < r.total; i++) {
    const k = r.tSlot[i], row = (k % W) * C + Math.floor(k / W);
    const x = P.l + r.tStart[i] / span * iw, x2 = P.l + r.tEnd[i] / span * iw;
    ctx.fillStyle = col(r.tStage[i]);
    ctx.fillRect(x, P.t + row * rowH, Math.max(0.6, x2 - x - (x2 - x > 3 ? 0.6 : 0)), Math.max(0.5, rowH - (rowH > 3 ? 1 : 0)));
  }
  ctx.fillStyle = cssVar('--muted'); ctx.font = '10.5px ' + cssVar('--mono');
  ctx.textAlign = 'right';
  const step = Math.max(1, Math.ceil(W / Math.max(1, ih / 14)));
  for (let wk = 0; wk < W; wk += step) ctx.fillText('worker ' + (wk + 1), P.l - 6, P.t + (wk * C + C / 2) * rowH + 4);
  ctx.textAlign = 'center';
  for (let k = 0; k <= 5; k++) ctx.fillText(fmtS(span * k / 5), P.l + iw * k / 5, h - 7);
}

function drawReplay() {
  const r = L.result, cv = $('.grid-canvas'); if (!r || !r.tStart || !cv) return;
  const W = r.cfg.workers, C = r.cfg.cores, span = r.makespan || 1, t = L.play.t * span;
  const avail = Math.max(300, cv.parentElement.clientWidth - 2);
  // worker boxes laid out in a grid; each box shows its cores as squares
  const coreCols = Math.ceil(Math.sqrt(C * 2)), coreRows = Math.ceil(C / coreCols);
  let cell = 18, boxW, boxH, perRow, need;
  for (; cell >= 3; cell--) {
    boxW = Math.max(coreCols * cell + 10, 34); boxH = coreRows * cell + 22;
    perRow = Math.max(1, Math.floor(avail / (boxW + 6)));
    need = Math.ceil(W / perRow) * (boxH + 6) + 4;
    if (need <= 440) break;
  }
  const H = Math.min(520, need);
  const {ctx} = setupCanvas(cv, H);
  const state = new Int16Array(W * C).fill(-1);
  let running = 0, done = 0;
  for (let i = 0; i < r.total; i++) {
    if (r.tEnd[i] <= t) done++;
    else if (r.tStart[i] <= t) { state[r.tSlot[i]] = r.tStage[i]; running++; }
  }
  const col = stageColors(), idle = cssVar('--line'), boxBg = cssVar('--panel2'), boxLine = cssVar('--line2'), txt = cssVar('--muted');
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.font = '9.5px ' + cssVar('--mono');
  const maxRows = Math.floor((H - 4) / (boxH + 6));
  for (let wk = 0; wk < W; wk++) {
    const gx = wk % perRow, gy = Math.floor(wk / perRow);
    if (gy >= maxRows) break;
    const x = 2 + gx * (boxW + 6), y = 2 + gy * (boxH + 6);
    let busy = 0; for (let c = 0; c < C; c++) if (state[c * W + wk] >= 0) busy++;
    ctx.fillStyle = boxBg; ctx.strokeStyle = busy ? cssVar('--accent-line') : boxLine; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, boxW, boxH, 5) : ctx.rect(x, y, boxW, boxH); ctx.fill(); ctx.stroke();
    ctx.fillStyle = txt; ctx.fillText(`W${wk + 1}${boxW > 60 ? ' · ' + busy + '/' + C : ''}`, x + 5, y + 12);
    for (let c = 0; c < C; c++) {
      const s = state[c * W + wk];
      ctx.fillStyle = s >= 0 ? col(s) : idle;
      ctx.fillRect(x + 5 + (c % coreCols) * cell, y + 17 + Math.floor(c / coreCols) * cell, cell - 1, cell - 1);
    }
  }
  if (W > maxRows * perRow) { ctx.fillStyle = txt; ctx.fillText(`+ ${W - maxRows * perRow} more workers not drawn`, 4, H - 4); }
  const stagesNow = [...new Set(Array.from(state).filter(s => s >= 0))].map(i => 'Stage ' + r.stages[i].s.id);
  $('.replay-meta').innerHTML = `<span><b>${fmtS(t)}</b> of ${fmtS(span)} (virtual time)</span><span><b>${fmtN(running)}</b> tasks running on ${fmtN(r.slots)} cores</span><span><b>${fmtN(done)}</b> / ${fmtN(r.total)} done</span><span class="muted">${stagesNow.join(', ') || (done === r.total ? 'finished' : 'waiting')}</span>`;
  $('.scrub').value = Math.round(L.play.t * 1000);
}

function play() {
  if (!L.result || !L.result.tStart) return;
  if (L.play.t >= 1) L.play.t = 0;
  L.play.playing = true; L.play.last = performance.now();
  $('[data-l=play]').textContent = '❚❚ Pause';
  const step = now => {
    if (!L.play.playing) return;
    L.play.t = Math.min(1, L.play.t + (now - L.play.last) / 1000 / L.play.seconds);
    L.play.last = now; drawReplay();
    if (L.play.t >= 1) return pause();
    L.play.raf = requestAnimationFrame(step);
  };
  L.play.raf = requestAnimationFrame(step);
}
function pause() {
  L.play.playing = false; cancelAnimationFrame(L.play.raf);
  const b = $('[data-l=play]'); if (b) b.textContent = L.play.t >= 1 ? '↻ Replay' : '▶ Play';
}

function howItWorks() {
  const m = document.getElementById('modal');
  document.getElementById('modalTitle').textContent = 'How the Virtual Cluster Lab works';
  document.getElementById('modalBody').innerHTML = `
    <ol class="howto">
      <li><b>Real run.</b> A real Spark job runs on your machine (a benchmark, or a notebook command you choose).</li>
      <li><b>Real measurements.</b> SparkForge reads every task from Spark's monitoring API: CPU time, I/O time, bytes shuffled, memory peak, spill.</li>
      <li><b>Virtual cluster.</b> Those tasks are replayed on the cluster you design. More data creates more or bigger tasks; more workers add cores; shuffle data that has to cross the network costs time; tasks that do not fit in their share of memory spill to disk.</li>
      <li><b>Scheduler.</b> Tasks are placed on free cores in waves, stage by stage, the way Spark's scheduler does it, so you see idle cores, stragglers and waves.</li>
      <li><b>Calibration.</b> The same model replayed on "this machine" is compared with what was measured, and fixed driver time is added to every estimate.</li>
    </ol>
    <p class="muted small">Nothing extra is allocated on your computer: the virtual cluster exists only in the model. Your real Spark runs stay within your laptop's cores and memory.</p>`;
  m.hidden = false;
}

// ------------------------------------------------------------------ entry
window.SFLab = {
  open() {
    if (!L.built) build();
    SF.setView('lab');
    history.replaceState(null, '', '#lab');
    updateClusterTotal();
    if (L.result) setTimeout(() => { drawReplay(); drawGantt(); renderCurve(); }, 30);
  },
  redraw() { if (L.result && !$('#lab').hidden) { render(); } },
};
$('#labBtn').addEventListener('click', () => window.SFLab.open());
})();
