'use strict';
/*
 * Tiny anti-aliased rasterizer for the tray icon (rounded rects via signed distance).
 * Produces StatusNotifierItem pixmaps (ARGB32, network byte order) and BGRA bitmaps
 * for Electron's nativeImage.
 */

const COLORS = {
  cpu: [0xa3, 0x99, 0xff],
  ram: [0x6c, 0xb8, 0xff],
  gpu: [0x4c, 0xe6, 0xa6],
  hot: [0xff, 0x6b, 0x7a],
  white: [0xff, 0xff, 0xff],
};
// Each tray update is re-read by gnome-shell over D-Bus, so keep the set small.
const SIZES = [16, 24, 32, 48];

class Raster {
  constructor(size) {
    this.S = size;
    this.px = new Float32Array(size * size * 4); // straight-alpha RGBA, 0..1 (rgb in 0..255)
  }

  roundRect(x, y, w, h, r, color, alpha = 1) {
    if (w <= 0 || h <= 0 || alpha <= 0) return;
    const S = this.S;
    r = Math.min(r, w / 2, h / 2);
    const cx = x + w / 2, cy = y + h / 2, hw = w / 2 - r, hh = h / 2 - r;
    const x0 = Math.max(0, Math.floor(x - 1)), x1 = Math.min(S, Math.ceil(x + w + 1));
    const y0 = Math.max(0, Math.floor(y - 1)), y1 = Math.min(S, Math.ceil(y + h + 1));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const qx = Math.abs(px + 0.5 - cx) - hw;
        const qy = Math.abs(py + 0.5 - cy) - hh;
        const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
        const cov = Math.max(0, Math.min(1, 0.5 - d));
        if (cov <= 0) continue;
        const sa = cov * alpha;
        const i = (py * S + px) * 4;
        const da = this.px[i + 3];
        const oa = sa + da * (1 - sa);
        for (let c = 0; c < 3; c++) this.px[i + c] = (color[c] * sa + this.px[i + c] * da * (1 - sa)) / oa;
        this.px[i + 3] = oa;
      }
    }
  }

  toARGB() {
    const n = this.S * this.S;
    const out = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) {
      out[i * 4] = Math.round(this.px[i * 4 + 3] * 255);
      out[i * 4 + 1] = Math.round(this.px[i * 4]);
      out[i * 4 + 2] = Math.round(this.px[i * 4 + 1]);
      out[i * 4 + 3] = Math.round(this.px[i * 4 + 2]);
    }
    return out;
  }

  /** Premultiplied BGRA, as nativeImage.createFromBitmap expects. */
  toBGRA() {
    const n = this.S * this.S;
    const out = Buffer.alloc(n * 4);
    for (let i = 0; i < n; i++) {
      const a = this.px[i * 4 + 3];
      out[i * 4] = Math.round(this.px[i * 4 + 2] * a);
      out[i * 4 + 1] = Math.round(this.px[i * 4 + 1] * a);
      out[i * 4 + 2] = Math.round(this.px[i * 4] * a);
      out[i * 4 + 3] = Math.round(a * 255);
    }
    return out;
  }
}

const valid = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @param {number} S size in px
 * @param {{mode: 'bars'|'cpu-history'|'gpu-history', mono: boolean,
 *          values: {cpu: number, ram: number, gpu: number|null}, history: number[]}} o
 */
function draw(S, o) {
  const r = new Raster(S);
  const pad = S * 0.1;
  const inner = S - pad * 2;
  const tint = (key, v) => (valid(v) && v >= 90 ? COLORS.hot : o.mono ? COLORS.white : COLORS[key]);

  if (o.mode === 'bars') {
    const bars = [['cpu', o.values.cpu], ['ram', o.values.ram]];
    if (valid(o.values.gpu)) bars.push(['gpu', o.values.gpu]);
    const gap = S * (bars.length === 3 ? 0.09 : 0.14);
    const bw = (inner - gap * (bars.length - 1)) / bars.length;
    const rad = bw * 0.38;
    bars.forEach(([key, v], i) => {
      const x = pad + i * (bw + gap);
      const col = tint(key, v);
      r.roundRect(x, pad, bw, inner, rad, o.mono ? COLORS.white : COLORS[key], o.mono ? 0.22 : 0.26);
      const fh = valid(v) ? Math.max(Math.min(rad * 2, inner), (inner * Math.min(100, v)) / 100) : 0;
      r.roundRect(x, pad + inner - fh, bw, fh, rad, col, 1);
    });
  } else {
    const key = o.mode === 'gpu-history' ? 'gpu' : 'cpu';
    const cols = S >= 32 ? 9 : 7;
    const gap = S * 0.045;
    const bw = (inner - gap * (cols - 1)) / cols;
    const vals = (o.history || []).slice(-cols);
    while (vals.length < cols) vals.unshift(0);
    r.roundRect(pad, pad + inner - S * 0.06, inner, S * 0.06, S * 0.03, COLORS.white, 0.25);
    vals.forEach((v, i) => {
      const x = pad + i * (bw + gap);
      const fh = Math.max(S * 0.08, (inner * Math.min(100, valid(v) ? v : 0)) / 100);
      const last = i === cols - 1;
      r.roundRect(x, pad + inner - fh, bw, fh, bw * 0.4, tint(key, v), last ? 1 : 0.55 + (0.35 * i) / cols);
    });
  }
  return r;
}

/** Pixmaps for StatusNotifierItem.IconPixmap: [[w, h, Buffer], ...] */
function renderTrayPixmaps(o) {
  return SIZES.map((S) => [S, S, draw(S, o).toARGB()]);
}

/** BGRA bitmap for nativeImage.createFromBitmap */
function renderBitmap(S, o) {
  return draw(S, o).toBGRA();
}

module.exports = { renderTrayPixmaps, renderBitmap };
