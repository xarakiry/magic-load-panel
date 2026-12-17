'use strict';
/* Lightweight canvas area charts (no dependencies). */
(function () {
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function withAlpha(color, a) {
    const m = /^#([0-9a-f]{6})$/i.exec(color);
    if (!m) return color;
    const n = parseInt(m[1], 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  function niceMax(v, floor) {
    v = Math.max(v, floor || 1);
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  }

  class Chart {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({
        max: 100, grid: true, capacity: 120, floor: 1, format: null,
        lineWidth: 1.75, fillAlpha: 0.32, dot: true,
      }, opts);
      this.series = null;
      this.w = 0;
      this.h = 0;
      new ResizeObserver(() => { this.resize(); this.render(); }).observe(canvas);
    }

    resize() {
      const r = this.canvas.getBoundingClientRect();
      if (!r.width || !r.height) { this.w = 0; return; }
      const dpr = window.devicePixelRatio || 1;
      this.w = r.width;
      this.h = r.height;
      const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
      if (this.canvas.width !== W) this.canvas.width = W;
      if (this.canvas.height !== H) this.canvas.height = H;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    /** series: [{ values: number[], color: '#hex', fill?: bool, dashed?: bool }] */
    draw(series) {
      this.series = series;
      if (!this.w) this.resize();
      this.render();
    }

    render() {
      const { ctx, w, h, opts, series } = this;
      if (!w || !series) return;
      ctx.clearRect(0, 0, w, h);

      let max = opts.max;
      if (max === 'auto') {
        let m = 0;
        for (const s of series) for (const v of s.values) if (v > m) m = v;
        max = niceMax(m * 1.15, opts.floor);
      }
      const top = opts.grid ? 8 : 3;
      const bottom = h - 1;
      const y = (v) => bottom - (Math.max(0, Math.min(v || 0, max)) / max) * (bottom - top);

      if (opts.grid) {
        ctx.strokeStyle = cssVar('--grid');
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        for (const f of [0.25, 0.5, 0.75, 1]) {
          const yy = Math.round(top + (bottom - top) * (1 - f)) + 0.5;
          ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w, yy); ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      const step = w / (opts.capacity - 1);
      for (const s of series) {
        const vals = s.values.slice(-opts.capacity);
        if (vals.length < 2 || vals.every((v) => v == null)) continue;
        const pts = vals.map((v, i) => [w - (vals.length - 1 - i) * step, y(v)]);
        const line = new Path2D();
        line.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) {
          const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
          line.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
        }
        const last = pts[pts.length - 1];
        line.lineTo(last[0], last[1]);

        if (s.fill !== false) {
          const area = new Path2D(line);
          area.lineTo(last[0], h);
          area.lineTo(pts[0][0], h);
          area.closePath();
          const g = ctx.createLinearGradient(0, top, 0, h);
          g.addColorStop(0, withAlpha(s.color, s.fillAlpha ?? opts.fillAlpha));
          g.addColorStop(1, withAlpha(s.color, 0));
          ctx.fillStyle = g;
          ctx.fill(area);
        }
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.lineWidth || opts.lineWidth;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        if (s.dashed) ctx.setLineDash([3, 3]);
        ctx.stroke(line);
        ctx.setLineDash([]);

        if (opts.dot && s.dot !== false) {
          ctx.fillStyle = withAlpha(s.color, 0.22);
          ctx.beginPath(); ctx.arc(last[0] - 3, last[1], 6, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = s.color;
          ctx.beginPath(); ctx.arc(last[0] - 3, last[1], 2.6, 0, Math.PI * 2); ctx.fill();
        }
      }

      if (opts.format) {
        ctx.font = '500 10px "Inter Variable", "Ubuntu Sans", sans-serif';
        ctx.fillStyle = cssVar('--faint');
        ctx.fillText(opts.format(max), 2, top + 10);
      }
    }
  }

  window.Chart = Chart;
  window.cssVar = cssVar;
})();
