'use strict';
const fs = require('fs');
const path = require('path');
const { DEFAULTS, GROUPS } = require('../shared/catalog');

const ENUMS = {
  interval: [500, 1000, 2000, 3000],
  iconMode: ['bars', 'cpu-history', 'gpu-history'],
  iconColor: ['color', 'mono'],
  procSort: ['cpu', 'mem', 'name'],
};
const KNOWN_METRICS = new Set(GROUPS.flatMap((g) => g.metrics.map((m) => `${g.id}.${m.id}`)));
const KNOWN_GROUPS = GROUPS.map((g) => g.id);

function sanitize(input, base) {
  const out = { ...base };
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in DEFAULTS)) continue;
    if (ENUMS[k]) { if (ENUMS[k].includes(v)) out[k] = v; continue; }
    if (k === 'tray') { if (Array.isArray(v)) out.tray = v.filter((x) => KNOWN_METRICS.has(x)); continue; }
    if (k === 'groupOrder') {
      if (Array.isArray(v)) {
        const order = v.filter((x) => KNOWN_GROUPS.includes(x));
        out.groupOrder = [...new Set([...order, ...KNOWN_GROUPS])];
      }
      continue;
    }
    if (typeof v === typeof DEFAULTS[k]) out[k] = v;
  }
  return out;
}

class Settings {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    let stored = {};
    try { stored = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.data = sanitize(stored, DEFAULTS);
  }

  get() { return { ...this.data, tray: [...this.data.tray], groupOrder: [...this.data.groupOrder] }; }

  set(patch) {
    this.data = sanitize(patch, this.data);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('settings save failed:', e.message);
    }
    return this.get();
  }
}

module.exports = { Settings };
