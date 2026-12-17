/*
 * Metric catalog shared by the main process (require) and the renderer (<script>).
 * Defines which metrics can be shown in the tray label and how they are formatted.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Catalog = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FIG = '\u2007'; // figure space: same width as a digit, keeps the label from jittering

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const pct = (v) => {
    if (!isNum(v)) return '–';
    const n = Math.round(v);
    return (n < 10 ? FIG : '') + n + '%';
  };
  const deg = (v) => (isNum(v) ? Math.round(v) + '°' : '–');
  const gib = (b) => (isNum(b) ? (b / 1024 ** 3).toFixed(1) + 'G' : '–');
  const rate = (bps) => {
    if (!isNum(bps)) return '–';
    const units = ['B', 'K', 'M', 'G'];
    let v = bps;
    let i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1024; i++; }
    return (v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)) + units[i];
  };
  const gpu0 = (s) => (s.gpus && s.gpus[0]) || null;

  const GROUPS = [
    {
      id: 'cpu', name: 'Процессор', prefix: 'CPU', color: 'cpu',
      metrics: [
        { id: 'load', name: 'Загрузка', fmt: (s) => pct(s.cpu.total) },
        { id: 'temp', name: 'Температура', fmt: (s) => deg(s.cpu.temp) },
        { id: 'freq', name: 'Частота', fmt: (s) => (s.cpu.freqAvg ? (s.cpu.freqAvg / 1e6).toFixed(1) + 'GHz' : '–') },
      ],
    },
    {
      id: 'gpu', name: 'Видеокарта', prefix: 'GPU', color: 'gpu', needsGpu: true,
      metrics: [
        { id: 'load', name: 'Загрузка', fmt: (s) => pct(gpu0(s).util) },
        { id: 'temp', name: 'Температура', fmt: (s) => deg(gpu0(s).temp) },
        { id: 'vram', name: 'VRAM', fmt: (s) => gib(gpu0(s).memUsed) },
        { id: 'power', name: 'Мощность', fmt: (s) => (isNum(gpu0(s).power) ? Math.round(gpu0(s).power) + 'W' : '–') },
      ],
    },
    {
      id: 'ram', name: 'Память', prefix: 'RAM', color: 'ram',
      metrics: [
        { id: 'percent', name: 'Процент', fmt: (s) => pct(s.mem.percent) },
        { id: 'used', name: 'Занято, ГБ', fmt: (s) => gib(s.mem.used) },
      ],
    },
    {
      id: 'swap', name: 'Подкачка', prefix: 'SWAP', color: 'swap',
      metrics: [
        { id: 'percent', name: 'Процент', fmt: (s) => pct(s.mem.swapPercent) },
        { id: 'used', name: 'Занято, ГБ', fmt: (s) => gib(s.mem.swapUsed) },
      ],
    },
    {
      id: 'net', name: 'Сеть', prefix: '', color: 'net',
      metrics: [
        { id: 'down', name: 'Загрузка ↓', fmt: (s) => '↓' + rate(s.net.rx) },
        { id: 'up', name: 'Отдача ↑', fmt: (s) => '↑' + rate(s.net.tx) },
      ],
    },
    {
      id: 'disk', name: 'Диски', prefix: 'DISK', color: 'disk',
      metrics: [
        { id: 'read', name: 'Чтение', fmt: (s) => 'R' + rate(s.disk.read) },
        { id: 'write', name: 'Запись', fmt: (s) => 'W' + rate(s.disk.write) },
      ],
    },
    {
      id: 'load', name: 'Load average', prefix: 'LA', color: 'cpu',
      metrics: [
        { id: '1', name: '1 мин', fmt: (s) => s.cpu.load[0].toFixed(2) },
        { id: '5', name: '5 мин', fmt: (s) => s.cpu.load[1].toFixed(2) },
      ],
    },
  ];

  const DEFAULTS = {
    tray: ['cpu.load', 'cpu.temp', 'gpu.load', 'gpu.temp', 'ram.percent'],
    groupOrder: GROUPS.map((g) => g.id),
    interval: 1000,
    iconMode: 'bars', // bars | cpu-history | gpu-history
    iconColor: 'color', // color | mono
    autostart: false,
    pinned: false,
    procSort: 'cpu',
    procGroup: true,
  };

  const groupById = (id) => GROUPS.find((g) => g.id === id) || null;

  function formatTray(snap, settings) {
    if (!snap) return '';
    const tokens = [];
    for (const gid of settings.groupOrder) {
      const g = groupById(gid);
      if (!g) continue;
      if (g.needsGpu && !gpu0(snap)) continue;
      const parts = g.metrics
        .filter((m) => settings.tray.includes(g.id + '.' + m.id))
        .map((m) => m.fmt(snap));
      if (!parts.length) continue;
      tokens.push((g.prefix ? g.prefix + ' ' : '') + parts.join(' '));
    }
    return tokens.join('\u2002\u2002');
  }

  function formatTooltip(snap) {
    if (!snap) return '';
    const g = gpu0(snap);
    const lines = [
      `CPU ${pct(snap.cpu.total).trim()} · ${deg(snap.cpu.temp)}`,
      `RAM ${pct(snap.mem.percent).trim()} · ${gib(snap.mem.used)}`,
    ];
    if (g) lines.push(`GPU ${pct(g.util).trim()} · ${deg(g.temp)} · VRAM ${gib(g.memUsed)}`);
    lines.push(`NET ↓${rate(snap.net.rx)} ↑${rate(snap.net.tx)}`);
    return lines.join('\n');
  }

  return { GROUPS, DEFAULTS, groupById, formatTray, formatTooltip, rate, FIG };
});
