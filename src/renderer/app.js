'use strict';
/* global Catalog, Chart, cssVar */
const api = window.mlp;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

let settings = null;
let info = null;
let last = null;
let tab = 'overview';

/* ---------------------------------------------------------------- format */
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = {
  int: (v) => (isNum(v) ? String(Math.round(v)) : '–'),
  pct: (v) => (isNum(v) ? Math.round(v) + '%' : '–'),
  bytesParts(b) {
    if (!isNum(b)) return ['–', ''];
    const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let i = 0;
    while (b >= 1000 && i < u.length - 1) { b /= 1024; i++; }
    return [i === 0 ? String(Math.round(b)) : b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m)), u[i]];
  },
  bytes(b) { const [n, u] = fmt.bytesParts(b); return u ? `${n} ${u}` : n; },
  rate(b) { const [n, u] = fmt.bytesParts(b); return u ? `${n} ${u}/с` : n; },
  temp: (t) => (isNum(t) ? Math.round(t) + ' °C' : '–'),
  ghz: (khz) => (isNum(khz) && khz ? (khz / 1e6).toFixed(2) + ' ГГц' : '–'),
  mhz: (v) => (isNum(v) ? Math.round(v) + ' МГц' : '–'),
  uptime(s) {
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return d ? `${d} д ${h} ч` : h ? `${h} ч ${m} мин` : `${m} мин`;
  },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tempColor = (t, hot = 90) => {
  if (!isNum(t)) return 'var(--faint)';
  const k = Math.min(1, Math.max(0, (t - 40) / (hot - 40)));
  return `hsl(${Math.round(150 - 150 * k)} 78% 58%)`;
};
const setText = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v; };
const setVar = (id, name, v) => { const el = document.getElementById(id); if (el) el.style.setProperty(name, v); };

/* ---------------------------------------------------------------- charts */
let colors = {};
function readColors() {
  for (const k of ['cpu', 'sys', 'gpu', 'vram', 'ram', 'swap', 'net', 'up', 'disk', 'write']) colors[k] = cssVar('--' + k);
}
readColors();
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { readColors(); if (last) render(last); });

const charts = {
  tCpu: new Chart($('#tc-cpu'), { grid: false, dot: false, capacity: 60, fillAlpha: 0.35 }),
  tGpu: new Chart($('#tc-gpu'), { grid: false, dot: false, capacity: 60, fillAlpha: 0.35 }),
  tRam: new Chart($('#tc-ram'), { grid: false, dot: false, capacity: 60, fillAlpha: 0.35 }),
  tNet: new Chart($('#tc-net'), { grid: false, dot: false, capacity: 60, fillAlpha: 0.35, max: 'auto', floor: 32 * 1024 }),
  cpu: new Chart($('#ch-cpu'), { format: (m) => m + '%' }),
  gpu: new Chart($('#ch-gpu'), { format: (m) => m + '%' }),
  mem: new Chart($('#ch-mem'), { format: (m) => m + '%' }),
  net: new Chart($('#ch-net'), { max: 'auto', floor: 64 * 1024, format: fmt.rate }),
  disk: new Chart($('#ch-disk'), { max: 'auto', floor: 1024 * 1024, format: fmt.rate }),
};

/* ---------------------------------------------------------------- tabs */
function moveIndicator() {
  const btn = $(`#tabs button[data-tab="${tab}"]`);
  const ind = $('#tabIndicator');
  ind.style.setProperty('--x', btn.offsetLeft - 3 + 'px');
  ind.style.setProperty('--w', btn.offsetWidth + 'px');
}
function setTab(t) {
  if (!$(`[data-view="${t}"]`)) return;
  tab = t;
  api.setView(t);
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === t));
  moveIndicator();
  if (t === 'settings') renderSettings();
  if (t === 'procs') setTimeout(() => $('#procSearch').focus(), 50);
  if (last) render(last);
}
window.__setTab = setTab;
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });

/* ---------------------------------------------------------------- header */
$('#closeBtn').addEventListener('click', () => api.hide());
$('#pinBtn').addEventListener('click', () => updateSettings({ pinned: !settings.pinned }));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.activeElement === $('#procSearch') && $('#procSearch').value) { $('#procSearch').value = ''; renderProcs(last); return; }
    api.hide();
  }
  if (e.ctrlKey && /^[1-4]$/.test(e.key)) setTab(['overview', 'procs', 'sensors', 'settings'][Number(e.key) - 1]);
});

/* ---------------------------------------------------------------- overview */
let coreCount = 0;
let lastFsKey = '';
function buildCores(n) {
  coreCount = n;
  const el = $('#cores');
  el.style.gridTemplateColumns = `repeat(${Math.min(n, 16)}, 1fr)`;
  el.innerHTML = Array.from({ length: n }, (_, i) => `<div class="core"><div class="bar"><i></i></div><span>${i}</span></div>`).join('');
}

function renderOverview(s, h) {
  const { cpu, mem, net, disk } = s;
  const g = s.gpus[0];

  // tiles
  setText('t-cpu', fmt.int(cpu.total));
  setText('t-cpu-sub', `${fmt.temp(cpu.temp)} · ${fmt.ghz(cpu.freqAvg)}`);
  setText('t-gpu', g ? fmt.int(g.util) : '–');
  setText('t-gpu-sub', g ? `${fmt.temp(g.temp)} · VRAM ${fmt.pct((g.memUsed / g.memTotal) * 100)}` : 'не найдена');
  setText('t-ram', fmt.int(mem.percent));
  setText('t-ram-sub', `${fmt.bytes(mem.used)} из ${fmt.bytes(mem.total)}`);
  const [rn, ru] = fmt.bytesParts(net.rx);
  setText('t-net', rn);
  setText('t-net-u', ru ? ru + '/с' : '');
  setText('t-net-sub', `↑ ${fmt.rate(net.tx)}`);
  charts.tCpu.draw([{ values: h.cpu, color: colors.cpu, lineWidth: 1.5 }]);
  charts.tGpu.draw([{ values: h.gpu, color: colors.gpu, lineWidth: 1.5 }]);
  charts.tRam.draw([{ values: h.ram, color: colors.ram, lineWidth: 1.5 }]);
  charts.tNet.draw([{ values: h.netRx, color: colors.net, lineWidth: 1.5 }]);

  // CPU
  setText('cpu-model', `${info.cpuModel} · ${info.cores} ядер / ${info.threads} потоков`);
  const ct = $('#cpu-temp');
  ct.textContent = fmt.temp(cpu.temp);
  ct.style.setProperty('--t', tempColor(cpu.temp));
  charts.cpu.draw([
    { values: h.cpu, color: colors.cpu },
    { values: h.cpuSys, color: colors.sys, fill: false, dot: false, lineWidth: 1.3 },
  ]);
  if (cpu.cores.length !== coreCount) buildCores(cpu.cores.length);
  $$('#cores .core').forEach((el, i) => {
    const v = cpu.cores[i] || 0;
    el.querySelector('i').style.setProperty('--v', v.toFixed(1) + '%');
    el.classList.toggle('hot', v >= 90);
    el.title = `Поток ${i}: ${Math.round(v)}%` + (cpu.freqs[i] ? ` · ${fmt.ghz(cpu.freqs[i])}` : '');
  });
  setText('cpu-freq', fmt.ghz(cpu.freqAvg));
  setText('cpu-us', `${Math.round(cpu.user)} / ${Math.round(cpu.system)}%`);
  setText('cpu-la', `${cpu.load[0].toFixed(2)} · ${cpu.load[1].toFixed(2)}`);
  setText('cpu-procs', s.procCount != null ? String(s.procCount) : '—');

  // GPU
  $('#gpu-card').style.display = g ? '' : 'none';
  if (g) {
    setText('gpu-name', g.name);
    const gt = $('#gpu-temp');
    gt.textContent = fmt.temp(g.temp);
    gt.style.setProperty('--t', tempColor(g.temp));
    charts.gpu.draw([
      { values: h.gpu, color: colors.gpu },
      { values: h.vram, color: colors.vram, fill: false, dashed: true, dot: false, lineWidth: 1.5 },
    ]);
    setText('gpu-vram', `${fmt.bytes(g.memUsed)} / ${fmt.bytes(g.memTotal)}`);
    setVar('gpu-vram-bar', '--v', ((g.memUsed / g.memTotal) * 100).toFixed(1) + '%');
    setText('gpu-power', isNum(g.power) ? `${g.power.toFixed(0)} / ${fmt.int(g.powerLimit)} Вт` : '–');
    setVar('gpu-power-bar', '--v', isNum(g.power) && g.powerLimit ? ((g.power / g.powerLimit) * 100).toFixed(1) + '%' : '0%');
    setText('gpu-clock', fmt.mhz(g.clock));
    setText('gpu-mclock', fmt.mhz(g.memClock));
    setText('gpu-fan', isNum(g.fan) ? (g.fan === 0 ? 'стоп' : g.fan + '%') : '–');
    setText('gpu-pstate', g.pstate || '–');
    setText('gpu-foot', `Драйвер ${g.driver} · PCIe ${g.pcieGen ?? '?'}.0 x${g.pcieWidth ?? '?'} · контроллер памяти ${fmt.pct(g.memUtil)}`
      + (s.gpus.length > 1 ? ` · ещё GPU: ${s.gpus.length - 1}` : ''));
  }

  // Memory
  setText('mem-total', `${fmt.bytes(mem.total)} всего · доступно ${fmt.bytes(mem.available)}`);
  setText('mem-pct', fmt.pct(mem.percent));
  charts.mem.draw([
    { values: h.ram, color: colors.ram },
    { values: h.swap, color: colors.swap, fill: false, dashed: true, dot: false, lineWidth: 1.5 },
  ]);
  const cacheSeg = Math.max(0, mem.available - mem.free);
  $('#ms-used').style.width = (mem.used / mem.total) * 100 + '%';
  $('#ms-cache').style.width = (cacheSeg / mem.total) * 100 + '%';
  setText('mem-used', fmt.bytes(mem.used));
  setText('mem-cache', fmt.bytes(cacheSeg));
  setText('mem-free', fmt.bytes(mem.free));
  setText('mem-swap', mem.swapTotal ? `${fmt.bytes(mem.swapUsed)} / ${fmt.bytes(mem.swapTotal)}` : 'выключена');
  setVar('mem-swap-bar', '--v', mem.swapPercent.toFixed(1) + '%');

  // Network
  const def = net.ifaces.find((i) => i.isDefault) || net.ifaces[0];
  setText('net-iface', def ? `${def.wireless ? 'Wi‑Fi' : 'Ethernet'} ${def.name}${def.ip ? ' · ' + def.ip : ''}` : 'нет подключения');
  charts.net.draw([
    { values: h.netRx, color: colors.net },
    { values: h.netTx, color: colors.up, fillAlpha: 0.18 },
  ]);
  setText('net-rx', fmt.rate(net.rx));
  setText('net-tx', fmt.rate(net.tx));
  setText('net-rx-t', `всего ${fmt.bytes(net.rxTotal)}`);
  setText('net-tx-t', `всего ${fmt.bytes(net.txTotal)}`);

  // Disks
  setText('disk-dev', disk.devices.map((d) => `${d.name}${d.model ? ' · ' + d.model : ''}`).join(', ') || '—');
  setText('disk-busy', `занят ${fmt.pct(disk.busy)}`);
  charts.disk.draw([
    { values: h.diskR, color: colors.disk },
    { values: h.diskW, color: colors.write, fillAlpha: 0.18 },
  ]);
  setText('disk-r', fmt.rate(disk.read));
  setText('disk-w', fmt.rate(disk.write));
  const fsKey = s.fs ? s.fs.map((f) => `${f.mount}:${f.used}:${f.free}`).join('|') : '';
  if (s.fs && fsKey !== lastFsKey) {
    lastFsKey = fsKey;
    $('#fs-list').innerHTML = s.fs.map((f) => `
      <div class="fs-row meter" style="--c: ${f.percent >= 90 ? 'var(--bad)' : 'var(--disk)'}">
        <div class="meter-row"><span><span class="mount">${esc(f.mount)}</span><em>${esc(f.type)}</em></span>
          <b>${fmt.bytes(f.used)} / ${fmt.bytes(f.used + f.free)}</b></div>
        <div class="track"><div class="fill" style="--v: ${f.percent.toFixed(1)}%"></div></div>
      </div>`).join('');
  }
}

/* ---------------------------------------------------------------- processes */
const hue = (name) => { let x = 0; for (const c of name) x = (x * 31 + c.charCodeAt(0)) % 360; return x; };

function renderProcs(s) {
  const el = $('#plist');
  if (!s || !s.procs) { el.innerHTML = '<div class="empty">Собираю данные…</div>'; return; }
  const q = $('#procSearch').value.trim().toLowerCase();
  let rows = s.procs.list;
  if (settings.procGroup) {
    const m = new Map();
    for (const p of rows) {
      let r = m.get(p.name);
      if (!r) { r = { name: p.name, cpu: 0, mem: 0, count: 0, threads: 0, pids: [], cmd: p.cmd }; m.set(p.name, r); }
      r.cpu += p.cpu; r.mem += p.mem; r.count++; r.threads += p.threads; r.pids.push(p.pid);
      if (!r.cmd && p.cmd) r.cmd = p.cmd;
    }
    rows = [...m.values()];
  }
  if (q) rows = rows.filter((p) => p.name.toLowerCase().includes(q) || (p.cmd || '').toLowerCase().includes(q));
  const sort = settings.procSort;
  rows.sort(sort === 'name' ? (a, b) => a.name.localeCompare(b.name) : sort === 'mem' ? (a, b) => b.mem - a.mem : (a, b) => b.cpu - a.cpu || b.mem - a.mem);
  setText('procCount', `${s.procs.total} процессов · ${s.procs.threads} потоков`);
  const topCpu = Math.max(1, ...rows.slice(0, 150).map((p) => p.cpu));
  el.innerHTML = rows.slice(0, 150).map((p) => {
    const sub = settings.procGroup
      ? (p.count > 1 ? `${p.count} процессов` : `PID ${p.pids[0]}`) + ` · ${p.threads} потоков`
      : `PID ${p.pid}${p.cmd ? ' · ' + p.cmd : ''}`;
    const coreScale = (p.cpu / topCpu) * 100; // relative to the busiest row
    return `<div class="prow" title="${esc(p.cmd || p.name)}">
      <div class="pname"><div class="avatar" style="--h: ${hue(p.name)}">${esc(p.name[0] ? p.name[0].toUpperCase() : '?')}</div>
        <div class="pname-t"><b>${esc(p.name)}</b><small>${esc(sub)}</small></div></div>
      <div class="pcpu ${p.cpu < 0.05 ? 'zero' : ''}">${p.cpu < 0.05 ? '0' : p.cpu < 10 ? p.cpu.toFixed(1) : Math.round(p.cpu)}%
        <div class="mini"><i style="--v: ${Math.max(coreScale, p.cpu > 0.05 ? 2 : 0).toFixed(1)}%"></i></div></div>
      <div class="pmem">${fmt.bytes(p.mem)}</div>
    </div>`;
  }).join('') || '<div class="empty">Ничего не найдено</div>';
}
$('#procSearch').addEventListener('input', () => renderProcs(last));
$('#procSort').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) updateSettings({ procSort: b.dataset.v });
});
$('#procGroup').addEventListener('change', (e) => updateSettings({ procGroup: e.target.checked }));

/* ---------------------------------------------------------------- sensors */
function sensorRows(s) {
  const rows = [];
  for (const x of s.sensors) rows.push({ ...x, group: x.chipName });
  for (const g of s.gpus) {
    const group = `Видеокарта · ${g.name.replace(/^NVIDIA\s+/, '')}`;
    rows.push({ group, kind: 'temp', label: 'GPU', value: g.temp, max: null, crit: null });
    if (isNum(g.fan)) rows.push({ group, kind: 'pct', label: 'Вентилятор', value: g.fan });
    if (isNum(g.power)) rows.push({ group, kind: 'power', label: 'Мощность', value: g.power, max: g.powerLimit });
  }
  const rank = (c) => (c === 'Процессор' ? 0 : c.startsWith('Видеокарта') ? 1 : c.includes('SSD') || c === 'Диск' ? 2 : 3);
  return rows
    .map((r, i) => ({ ...r, i }))
    .sort((a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group) || a.i - b.i);
}

function sensorView(r) {
  if (r.kind === 'temp') {
    const hot = r.crit || r.max || 95;
    return { val: fmt.temp(r.value), pct: isNum(r.value) ? Math.min(100, (r.value / hot) * 100) : 0, color: tempColor(r.value, Math.min(hot, 100)) };
  }
  if (r.kind === 'fan') return { val: `${Math.round(r.value)} RPM`, pct: Math.min(100, r.value / 30), color: 'var(--net)' };
  if (r.kind === 'pct') return { val: `${Math.round(r.value)}%`, pct: r.value, color: 'var(--net)' };
  return { val: `${r.value.toFixed(0)} Вт`, pct: r.max ? (r.value / r.max) * 100 : 0, color: 'var(--up)' };
}

// The structure is built once; later ticks only update values (no innerHTML churn).
let sensorLayout = '';
function renderSensors(s) {
  const rows = sensorRows(s);
  const layout = rows.map((r) => r.group + '/' + r.label).join('|');
  const root = $('#sensors');
  if (layout !== sensorLayout) {
    sensorLayout = layout;
    const groups = [];
    for (const r of rows) {
      if (!groups.length || groups[groups.length - 1].name !== r.group) groups.push({ name: r.group, rows: [] });
      groups[groups.length - 1].rows.push(r);
    }
    root.innerHTML = groups.map((g) => `<div class="sgroup"><article class="card" style="--c: var(--cpu)">
      <header class="card-h"><div class="card-t"><h3>${esc(g.name)}</h3></div></header>
      ${g.rows.map((r) => {
        const limits = [r.max && r.kind === 'temp' ? `макс ${Math.round(r.max)}°` : '', r.crit ? `крит ${Math.round(r.crit)}°` : ''].filter(Boolean).join(' · ');
        return `<div class="srow"><div class="label">${esc(r.label)}${limits ? `<small>${limits}</small>` : ''}</div>
          <div class="track"><div class="fill"></div></div><div class="val"></div></div>`;
      }).join('')}</article></div>`).join('') || '<div class="empty">Датчики не найдены</div>';
  }
  const els = $$('.srow', root);
  rows.forEach((r, i) => {
    const el = els[i];
    if (!el) return;
    const v = sensorView(r);
    el.style.setProperty('--t', v.color);
    el.querySelector('.fill').style.setProperty('--v', v.pct.toFixed(1) + '%');
    const val = el.querySelector('.val');
    if (val.textContent !== v.val) val.textContent = v.val;
  });
}

/* ---------------------------------------------------------------- settings */
const chevUp = '<svg viewBox="0 0 24 24"><path d="m18 15-6-6-6 6"/></svg>';
const chevDown = '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>';

function renderSettings() {
  if (!settings) return;
  const hasGpu = last ? last.snap.gpus.length > 0 : true;
  $('#trayGroups').innerHTML = settings.groupOrder.map((gid, i) => {
    const g = Catalog.groupById(gid);
    if (!g || (g.needsGpu && !hasGpu)) return '';
    const active = g.metrics.some((m) => settings.tray.includes(`${g.id}.${m.id}`));
    const chips = g.metrics.map((m) => {
      const key = `${g.id}.${m.id}`;
      return `<button class="chip ${settings.tray.includes(key) ? 'on' : ''}" data-key="${key}">${esc(m.name)}</button>`;
    }).join('');
    return `<div class="tg ${active ? 'active' : ''}" style="--c: var(--${g.color})">
      <div class="tg-h"><span class="dot"></span><b>${esc(g.name)}</b>
        <span class="tg-move">
          <button class="mini-btn" data-move="${gid}" data-dir="-1" title="Выше" ${i === 0 ? 'disabled' : ''}>${chevUp}</button>
          <button class="mini-btn" data-move="${gid}" data-dir="1" title="Ниже" ${i === settings.groupOrder.length - 1 ? 'disabled' : ''}>${chevDown}</button>
        </span></div>
      <div class="chips">${chips}</div></div>`;
  }).join('');
  $$('[data-setting]').forEach((seg) => {
    const v = String(settings[seg.dataset.setting]);
    $$('button', seg).forEach((b) => b.classList.toggle('active', b.dataset.v === v));
  });
  $$('[data-setting-bool]').forEach((sw) => { sw.checked = !!settings[sw.dataset.settingBool]; });
  updateLocalControls();
}

function updateLocalControls() {
  $$('#procSort button').forEach((b) => b.classList.toggle('active', b.dataset.v === settings.procSort));
  $('#procGroup').checked = settings.procGroup;
  $('#pinBtn').classList.toggle('on', settings.pinned);
  $('#pinBtn').title = settings.pinned ? 'Открепить панель' : 'Закрепить панель';
}

async function updateSettings(patch) {
  settings = await api.setSettings(patch);
  updateLocalControls();
  if (tab === 'settings') renderSettings();
  if (tab === 'procs') renderProcs(last);
}

$('#trayGroups').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (chip) {
    const key = chip.dataset.key;
    const tray = settings.tray.includes(key) ? settings.tray.filter((k) => k !== key) : [...settings.tray, key];
    updateSettings({ tray });
    return;
  }
  const mv = e.target.closest('[data-move]');
  if (mv) {
    const order = [...settings.groupOrder];
    const i = order.indexOf(mv.dataset.move);
    const j = i + Number(mv.dataset.dir);
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    updateSettings({ groupOrder: order });
  }
});
$$('[data-setting]').forEach((seg) => seg.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const key = seg.dataset.setting;
  updateSettings({ [key]: key === 'interval' ? Number(b.dataset.v) : b.dataset.v });
}));
$$('[data-setting-bool]').forEach((sw) => sw.addEventListener('change', () => updateSettings({ [sw.dataset.settingBool]: sw.checked })));
$('#quitBtn').addEventListener('click', () => api.quit());

// The real top bar is as wide as the screen; the mock is not. Hide the fake clock
// and shrink the font until the whole label fits instead of clipping it.
function fitPreview() {
  const bar = $('.topbar-mock');
  const clock = $('.mock-clock');
  clock.style.display = '';
  bar.style.fontSize = '';
  let size = 13.5;
  if (bar.scrollWidth > bar.clientWidth) clock.style.display = 'none';
  while (bar.scrollWidth > bar.clientWidth && size > 9) { size -= 0.5; bar.style.fontSize = size + 'px'; }
}

/* ---------------------------------------------------------------- main loop */
function render(state) {
  last = state;
  const s = state.snap;
  if (!info) return;
  setText('sub', `${info.os} · аптайм ${fmt.uptime(s.uptime)}`);
  if (tab === 'overview') renderOverview(s, state.hist);
  else if (tab === 'procs') renderProcs(s);
  else if (tab === 'sensors') renderSensors(s);
  else if (tab === 'settings') {
    if (state.tray.icon) $('#pv-icon').src = state.tray.icon;
    setText('pv-label', state.tray.label || ' ');
    fitPreview();
  }
}

api.onState(render);
api.onShown(({ tab: t }) => {
  const shell = $('#shell');
  shell.classList.remove('enter');
  void shell.offsetWidth;
  shell.classList.add('enter');
  setTab(t || tab);
});

(async function init() {
  [info, settings] = await Promise.all([api.getInfo(), api.getSettings()]);
  setText('host', info.hostname);
  setText('about', `Magic Load Panel · ${info.kernel} · ${info.user}@${info.hostname}`);
  updateLocalControls();
  requestAnimationFrame(moveIndicator);
  if (last) render(last);
})();
