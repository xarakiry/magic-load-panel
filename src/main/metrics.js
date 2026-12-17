'use strict';
/*
 * System metric collectors. Everything is read straight from /proc and /sys
 * (cheap, no child processes), except NVIDIA GPUs, which come from a single
 * long-running `nvidia-smi --loop-ms` process.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const EventEmitter = require('events');

const CLK_TCK = 100;
const PAGE_SIZE = 4096;
const HISTORY = 120;
const SERIES = ['cpu', 'cpuSys', 'cpuTemp', 'ram', 'swap', 'gpu', 'gpuTemp', 'vram', 'gpuPower', 'netRx', 'netTx', 'diskR', 'diskW'];

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readNum = (p) => {
  const t = read(p);
  if (t == null) return null;
  const n = Number(t.trim());
  return Number.isFinite(n) ? n : null;
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ---------------------------------------------------------------- CPU */
class CpuSampler {
  constructor() { this.prev = null; }

  sample() {
    const rows = [];
    let procsRunning = 0;
    for (const line of (read('/proc/stat') || '').split('\n')) {
      if (line.startsWith('cpu')) {
        const v = line.trim().split(/\s+/).slice(1, 9).map(Number);
        while (v.length < 8) v.push(0);
        const [user, nice, system, idle, iowait, irq, softirq, steal] = v;
        rows.push({
          user: user + nice,
          system: system + irq + softirq,
          idle: idle + iowait,
          iowait,
          steal,
          total: v.reduce((a, b) => a + b, 0),
        });
      } else if (line.startsWith('procs_running')) {
        procsRunning = Number(line.split(/\s+/)[1]) || 0;
      }
    }
    const zero = { total: 0, user: 0, system: 0, iowait: 0 };
    const usage = (a, b) => {
      if (!b) return zero;
      const dt = a.total - b.total;
      if (dt <= 0) return zero;
      return {
        total: clamp(100 * (1 - (a.idle - b.idle) / dt), 0, 100),
        user: clamp(100 * (a.user - b.user) / dt, 0, 100),
        system: clamp(100 * (a.system - b.system) / dt, 0, 100),
        iowait: clamp(100 * (a.iowait - b.iowait) / dt, 0, 100),
      };
    };
    const out = this.prev ? rows.map((r, i) => usage(r, this.prev[i])) : rows.map(() => zero);
    this.prev = rows;

    const freqs = [];
    for (let i = 0; i < rows.length - 1; i++) {
      const f = readNum(`/sys/devices/system/cpu/cpu${i}/cpufreq/scaling_cur_freq`);
      if (f != null) freqs.push(f);
    }
    const freqAvg = freqs.length ? freqs.reduce((a, b) => a + b, 0) / freqs.length : null;
    const freqMax = freqs.length ? Math.max(...freqs) : null;

    return {
      total: out[0].total,
      user: out[0].user,
      system: out[0].system,
      iowait: out[0].iowait,
      cores: out.slice(1).map((c) => c.total),
      freqs, freqAvg, freqMax,
      load: os.loadavg(),
      procsRunning,
      temp: null,
    };
  }
}

/* ------------------------------------------------------------- Memory */
function readMemory() {
  const m = {};
  for (const line of (read('/proc/meminfo') || '').split('\n')) {
    const mm = /^([\w()]+):\s+(\d+)/.exec(line);
    if (mm) m[mm[1]] = Number(mm[2]) * 1024;
  }
  const total = m.MemTotal || 0;
  const available = m.MemAvailable ?? m.MemFree ?? 0;
  const used = total - available;
  const swapTotal = m.SwapTotal || 0;
  const swapUsed = swapTotal - (m.SwapFree || 0);
  return {
    total, available, used,
    free: m.MemFree || 0,
    cached: (m.Cached || 0) + (m.Buffers || 0) + (m.SReclaimable || 0),
    shmem: m.Shmem || 0,
    percent: total ? (used / total) * 100 : 0,
    swapTotal, swapUsed,
    swapPercent: swapTotal ? (swapUsed / swapTotal) * 100 : 0,
  };
}

/* ------------------------------------------------------------ Network */
class NetSampler {
  constructor() { this.prev = null; this.prevT = 0; }

  defaultIface() {
    for (const line of (read('/proc/net/route') || '').split('\n').slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p[1] === '00000000' && p[0]) return p[0];
    }
    return null;
  }

  sample() {
    const now = Date.now();
    const dt = this.prevT ? (now - this.prevT) / 1000 : 0;
    const cur = {};
    for (const line of (read('/proc/net/dev') || '').split('\n').slice(2)) {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const name = line.slice(0, idx).trim();
      const f = line.slice(idx + 1).trim().split(/\s+/).map(Number);
      cur[name] = { rxBytes: f[0], txBytes: f[8] };
    }
    const addrs = os.networkInterfaces();
    const def = this.defaultIface();
    const ifaces = [];
    let rx = 0, tx = 0, rxTotal = 0, txTotal = 0;
    for (const [name, c] of Object.entries(cur)) {
      // Physical interfaces have a backing device; skips lo, docker, veth, bridges, VPN tunnels.
      const physical = fs.existsSync(`/sys/class/net/${name}/device`);
      const p = this.prev && this.prev[name];
      const r = p && dt > 0 ? Math.max(0, (c.rxBytes - p.rxBytes) / dt) : 0;
      const t = p && dt > 0 ? Math.max(0, (c.txBytes - p.txBytes) / dt) : 0;
      const state = (read(`/sys/class/net/${name}/operstate`) || '').trim();
      if (physical) { rx += r; tx += t; rxTotal += c.rxBytes; txTotal += c.txBytes; }
      if (name === 'lo') continue;
      const ipv4 = (addrs[name] || []).find((a) => a.family === 'IPv4');
      ifaces.push({
        name, physical, state, rx: r, tx: t, rxBytes: c.rxBytes, txBytes: c.txBytes,
        ip: ipv4 ? ipv4.address : null,
        wireless: fs.existsSync(`/sys/class/net/${name}/wireless`),
        isDefault: name === def,
      });
    }
    this.prev = cur;
    this.prevT = now;
    ifaces.sort((a, b) => (b.isDefault - a.isDefault) || (b.physical - a.physical) || (b.rxBytes - a.rxBytes));
    return { rx, tx, rxTotal, txTotal, defaultIface: def, ifaces };
  }
}

/* -------------------------------------------------------------- Disks */
class DiskSampler {
  constructor() { this.prev = null; this.prevT = 0; this.scan(); }

  scan() {
    this.devices = new Map();
    let names = [];
    try { names = fs.readdirSync('/sys/block'); } catch { /* none */ }
    for (const name of names) {
      // Only real block devices (loop, zram, dm-*, md* have no ./device and would double count).
      if (!fs.existsSync(`/sys/block/${name}/device`)) continue;
      const model = (read(`/sys/block/${name}/device/model`) || '').trim();
      const size = (readNum(`/sys/block/${name}/size`) || 0) * 512;
      const rotational = readNum(`/sys/block/${name}/queue/rotational`) === 1;
      if (size === 0) continue;
      this.devices.set(name, { name, model, size, rotational });
    }
    this.scannedAt = Date.now();
  }

  sample() {
    if (Date.now() - this.scannedAt > 60000) this.scan();
    const now = Date.now();
    const dt = this.prevT ? (now - this.prevT) / 1000 : 0;
    const cur = {};
    for (const line of (read('/proc/diskstats') || '').split('\n')) {
      const p = line.trim().split(/\s+/);
      if (p.length < 14 || !this.devices.has(p[2])) continue;
      cur[p[2]] = { r: Number(p[5]) * 512, w: Number(p[9]) * 512, io: Number(p[12]) };
    }
    let read_ = 0, write = 0;
    const devices = [];
    for (const [name, c] of Object.entries(cur)) {
      const p = this.prev && this.prev[name];
      const r = p && dt > 0 ? Math.max(0, (c.r - p.r) / dt) : 0;
      const w = p && dt > 0 ? Math.max(0, (c.w - p.w) / dt) : 0;
      const busy = p && dt > 0 ? clamp(((c.io - p.io) / (dt * 1000)) * 100, 0, 100) : 0;
      read_ += r; write += w;
      devices.push({ ...this.devices.get(name), read: r, write: w, busy });
    }
    this.prev = cur;
    this.prevT = now;
    return { read: read_, write, busy: devices.reduce((m, d) => Math.max(m, d.busy), 0), devices };
  }
}

const FS_TYPES = new Set(['ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'zfs', 'jfs', 'bcachefs']);

function readFilesystems() {
  const seen = new Set();
  const out = [];
  for (const line of (read('/proc/mounts') || '').split('\n')) {
    const [dev, rawMnt, type] = line.split(' ');
    if (!FS_TYPES.has(type) || seen.has(dev)) continue;
    const mount = rawMnt.replace(/\\040/g, ' ');
    if (mount.startsWith('/snap') || mount.startsWith('/var/snap')) continue;
    seen.add(dev);
    try {
      const st = fs.statfsSync(mount);
      const total = st.blocks * st.bsize;
      const used = total - st.bfree * st.bsize;
      const avail = st.bavail * st.bsize;
      out.push({ dev, mount, type, total, used, free: avail, percent: used + avail ? (used / (used + avail)) * 100 : 0 });
    } catch { /* not accessible */ }
  }
  return out.sort((a, b) => a.mount.localeCompare(b.mount));
}

/* ------------------------------------------------------------ Sensors */
const CHIP_NAMES = {
  coretemp: 'Процессор', k10temp: 'Процессор', zenpower: 'Процессор',
  nvme: 'NVMe SSD', drivetemp: 'Диск', acpitz: 'Материнская плата (ACPI)',
  amdgpu: 'Видеокарта', nouveau: 'Видеокарта', iwlwifi_1: 'Wi‑Fi', pch_cannonlake: 'Чипсет',
};

const CPU_CHIPS = new Set(['coretemp', 'k10temp', 'zenpower', 'acpitz']);

class Sensors {
  constructor() { this.scan(); }

  scan() {
    this.items = [];
    let dirs = [];
    try { dirs = fs.readdirSync('/sys/class/hwmon'); } catch { /* none */ }
    for (const d of dirs) {
      const base = path.join('/sys/class/hwmon', d);
      const chip = (read(base + '/name') || d).trim();
      let files = [];
      try { files = fs.readdirSync(base); } catch { continue; }
      for (const f of files.sort()) {
        let m = /^temp(\d+)_input$/.exec(f);
        if (m) {
          const n = m[1];
          const lim = (x) => { const v = readNum(`${base}/temp${n}_${x}`); return v != null && v > 0 && v < 200000 ? v / 1000 : null; };
          this.items.push({
            id: `${d}/temp${n}`, kind: 'temp', chip, chipName: CHIP_NAMES[chip] || chip,
            label: (read(`${base}/temp${n}_label`) || '').trim() || `Датчик ${n}`,
            path: `${base}/${f}`, max: lim('max'), crit: lim('crit'),
          });
          continue;
        }
        m = /^fan(\d+)_input$/.exec(f);
        if (m) {
          this.items.push({
            id: `${d}/fan${m[1]}`, kind: 'fan', chip, chipName: CHIP_NAMES[chip] || chip,
            label: (read(`${base}/fan${m[1]}_label`) || '').trim() || `Вентилятор ${m[1]}`,
            path: `${base}/${f}`,
          });
        }
      }
    }
    this.scannedAt = Date.now();
  }

  /** @param {boolean} cpuOnly read just the CPU sensors (enough for the tray) */
  read(cpuOnly = false) {
    if (Date.now() - this.scannedAt > 60000) this.scan();
    const out = [];
    for (const it of this.items) {
      if (cpuOnly && !CPU_CHIPS.has(it.chip)) continue;
      const raw = readNum(it.path);
      if (raw == null) continue;
      const { path: _p, ...meta } = it;
      out.push({ ...meta, value: it.kind === 'temp' ? raw / 1000 : raw });
    }
    return out;
  }

  static cpuTemp(list) {
    const temps = list.filter((s) => s.kind === 'temp');
    const pick = (chip, re) => temps.find((s) => s.chip === chip && re.test(s.label));
    const hit = pick('coretemp', /^Package/i) || pick('k10temp', /Tctl|Tdie/i) || pick('zenpower', /Tdie|Tctl/i);
    if (hit) return hit.value;
    const cores = temps.filter((s) => s.chip === 'coretemp' || s.chip === 'k10temp');
    if (cores.length) return Math.max(...cores.map((s) => s.value));
    const acpi = temps.find((s) => s.chip === 'acpitz');
    return acpi ? acpi.value : null;
  }
}

/* ------------------------------------------------------- NVIDIA GPUs */
const GPU_FIELDS = [
  'index', 'name', 'utilization.gpu', 'utilization.memory', 'memory.used', 'memory.total',
  'temperature.gpu', 'power.draw', 'power.limit', 'clocks.gr', 'clocks.mem', 'clocks.max.gr',
  'clocks.max.mem', 'fan.speed', 'pstate', 'driver_version', 'pcie.link.gen.current', 'pcie.link.width.current',
];

class NvidiaSampler {
  constructor() {
    this.gpus = new Map();
    this.proc = null;
    this.interval = 1000;
    this.failures = 0;
    this.stopped = false;
    this.disabled = false;
  }

  start(interval) { this.interval = interval; this._spawn(); }

  _spawn() {
    if (this.stopped || this.disabled || this.proc) return;
    let gotLine = false;
    let p;
    try {
      p = spawn('nvidia-smi', [
        `--query-gpu=${GPU_FIELDS.join(',')}`, '--format=csv,noheader,nounits', `--loop-ms=${this.interval}`,
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { this.disabled = true; return; }
    this.proc = p;
    p.on('error', () => { this.disabled = true; }); // ENOENT: no NVIDIA driver
    readline.createInterface({ input: p.stdout }).on('line', (line) => {
      if (this._parse(line)) { gotLine = true; this.failures = 0; }
    });
    p.on('close', () => {
      if (this.proc === p) this.proc = null;
      if (this.stopped || this.disabled) return;
      if (!gotLine && ++this.failures >= 3) { this.disabled = true; return; }
      setTimeout(() => this._spawn(), this._restartNow ? 0 : 3000);
      this._restartNow = false;
    });
  }

  _parse(line) {
    const v = line.split(',').map((s) => s.trim());
    if (v.length < GPU_FIELDS.length) return false;
    const num = (s) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
    const mib = (s) => { const n = num(s); return n == null ? null : n * 1048576; };
    const index = num(v[0]);
    if (index == null) return false;
    this.gpus.set(index, {
      index, name: v[1],
      util: num(v[2]), memUtil: num(v[3]),
      memUsed: mib(v[4]), memTotal: mib(v[5]),
      temp: num(v[6]), power: num(v[7]), powerLimit: num(v[8]),
      clock: num(v[9]), memClock: num(v[10]), clockMax: num(v[11]), memClockMax: num(v[12]),
      fan: num(v[13]), pstate: v[14], driver: v[15], pcieGen: num(v[16]), pcieWidth: num(v[17]),
      at: Date.now(),
    });
    return true;
  }

  restart(interval) {
    this.interval = interval;
    if (this.proc) { this._restartNow = true; this.proc.kill(); } else this._spawn();
  }

  stop() { this.stopped = true; if (this.proc) this.proc.kill(); }

  list() {
    const fresh = Date.now() - 15000;
    return [...this.gpus.values()].filter((g) => g.at > fresh).sort((a, b) => a.index - b.index);
  }
}

/* --------------------------------------------------------- Processes */
class ProcSampler {
  constructor() {
    this.prev = new Map();
    this.prevT = 0;
    this.ncpu = os.cpus().length || 1;
    this.cmdCache = new Map();
  }

  async sample() {
    const now = Date.now();
    const dt = this.prevT ? (now - this.prevT) / 1000 : 0;
    // Sync reads on purpose: ~600 tiny procfs files cost far less than 600 promises.
    const pids = fs.readdirSync('/proc').filter((e) => e.charCodeAt(0) <= 57);
    const stats = pids.map((pid) => { const t = read(`/proc/${pid}/stat`); return t ? [pid, t] : null; });

    const next = new Map();
    const list = [];
    let threads = 0;
    let kthreads = 0;
    for (const r of stats) {
      if (!r) continue;
      const [pid, s] = r;
      const close = s.lastIndexOf(')');
      const comm = s.slice(s.indexOf('(') + 1, close);
      const f = s.slice(close + 2).split(' ');
      const ppid = Number(f[1]);
      const ticks = Number(f[11]) + Number(f[12]);
      const nthreads = Number(f[17]);
      const start = f[19];
      const rss = Number(f[21]) * PAGE_SIZE;
      next.set(pid, { ticks, start });
      threads += nthreads;
      if (pid === '2' || ppid === 2) { kthreads++; continue; }
      const p = this.prev.get(pid);
      const cpu = p && p.start === start && dt > 0
        ? clamp(((ticks - p.ticks) / CLK_TCK / dt) * 100 / this.ncpu, 0, 100) : 0;
      list.push({ pid: Number(pid), ppid, name: comm, cpu, mem: rss, threads: nthreads, state: f[0], key: `${pid}:${start}` });
    }
    this.prev = next;
    this.prevT = now;

    // Full command lines only for the entries likely to be shown.
    const byCpu = [...list].sort((a, b) => b.cpu - a.cpu).slice(0, 80);
    const byMem = [...list].sort((a, b) => b.mem - a.mem).slice(0, 80);
    const top = new Set([...byCpu, ...byMem]);
    for (const p of top) {
      let cmd = this.cmdCache.get(p.key);
      if (cmd === undefined) {
        cmd = (read(`/proc/${p.pid}/cmdline`) || '').replace(/\0+$/, '').replace(/\0/g, ' ').slice(0, 300);
        this.cmdCache.set(p.key, cmd);
      }
      p.cmd = cmd;
    }
    const alive = new Set(list.map((p) => p.key));
    for (const k of this.cmdCache.keys()) if (!alive.has(k)) this.cmdCache.delete(k);
    for (const p of list) delete p.key;

    return { list, total: list.length + kthreads, threads, kthreads };
  }
}

/* -------------------------------------------------------- Static info */
function staticInfo() {
  const osr = read('/etc/os-release') || '';
  const pretty = (/PRETTY_NAME="?([^"\n]+)/.exec(osr) || [])[1] || os.type();
  const cpuinfo = read('/proc/cpuinfo') || '';
  const rawModel = (/model name\s*:\s*(.+)/.exec(cpuinfo) || [])[1] || (os.cpus()[0] || {}).model || 'CPU';
  const cpuModel = rawModel.replace(/\((R|TM)\)/gi, '').replace(/\s+CPU\s+@.*$/i, '').replace(/\s+/g, ' ').trim();
  const physical = new Set();
  let phys = '0';
  for (const line of cpuinfo.split('\n')) {
    if (line.startsWith('physical id')) phys = line.split(':')[1].trim();
    else if (line.startsWith('core id')) physical.add(phys + ':' + line.split(':')[1].trim());
  }
  return {
    hostname: os.hostname(),
    user: os.userInfo().username,
    os: pretty,
    kernel: os.release(),
    cpuModel,
    threads: os.cpus().length,
    cores: physical.size || os.cpus().length,
    memTotal: os.totalmem(),
  };
}

/* ---------------------------------------------------------- Collector */
class Collector extends EventEmitter {
  constructor({ interval }) {
    super();
    this.interval = interval;
    this.cpu = new CpuSampler();
    this.net = new NetSampler();
    this.disk = new DiskSampler();
    this.sensors = new Sensors();
    this.gpu = new NvidiaSampler();
    this.procs = new ProcSampler();
    this.view = null; // visible panel tab, or null when hidden
    this.fs = null;
    this.procData = null;
    this.tickN = 0;
    this.last = null;
    this.hist = Object.fromEntries(SERIES.map((k) => [k, []]));
  }

  start() {
    this.gpu.start(this.interval);
    this.cpu.sample();
    this.net.sample();
    this.disk.sample();
    this._schedule(Math.min(this.interval, 500));
  }

  stop() { clearTimeout(this.timer); this.gpu.stop(); }

  _schedule(delay = this.interval) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this._tick().catch((e) => console.error('tick failed:', e)).finally(() => this._schedule());
    }, delay);
  }

  /** Run the next tick soon (e.g. right after the panel opened). */
  kick(delay = 300) { this._schedule(delay); }

  setInterval(ms) {
    this.interval = ms;
    this.gpu.restart(ms);
    this._schedule();
  }

  /** Expensive data is collected only for the tab that shows it: processes, filesystems. */
  async setView(view) {
    const prev = this.view;
    this.view = view;
    if (view === 'overview' && prev !== 'overview') this.fs = readFilesystems();
    if (view === 'procs' && prev !== 'procs') {
      await this.procs.sample().catch(() => null); // primes CPU deltas
      this.kick(400);
    }
    if (view !== 'procs') this.procData = null;
  }

  _push(key, v) {
    const arr = this.hist[key];
    arr.push(v == null || !Number.isFinite(v) ? null : v);
    if (arr.length > HISTORY) arr.shift();
  }

  async _tick() {
    this.tickN++;
    const cpu = this.cpu.sample();
    const mem = readMemory();
    const net = this.net.sample();
    const disk = this.disk.sample();
    const sensors = this.sensors.read(this.view === null);
    const gpus = this.gpu.list();
    cpu.temp = Sensors.cpuTemp(sensors);

    let procCount = null;
    if (this.view === 'procs') this.procData = await this.procs.sample().catch(() => this.procData);
    if (this.view === 'overview') {
      if (!this.fs || this.tickN % 5 === 0) this.fs = readFilesystems();
      try { procCount = fs.readdirSync('/proc').filter((e) => e.charCodeAt(0) <= 57).length; } catch { /* ignore */ }
    }

    const g = gpus[0];
    this._push('cpu', cpu.total);
    this._push('cpuSys', cpu.system);
    this._push('cpuTemp', cpu.temp);
    this._push('ram', mem.percent);
    this._push('swap', mem.swapPercent);
    this._push('gpu', g ? g.util : null);
    this._push('gpuTemp', g ? g.temp : null);
    this._push('vram', g && g.memTotal ? (g.memUsed / g.memTotal) * 100 : null);
    this._push('gpuPower', g ? g.power : null);
    this._push('netRx', net.rx);
    this._push('netTx', net.tx);
    this._push('diskR', disk.read);
    this._push('diskW', disk.write);

    this.last = {
      ts: Date.now(),
      uptime: os.uptime(),
      cpu, mem, net, disk, sensors, gpus,
      procCount,
      fs: this.view === 'overview' ? this.fs : null,
      procs: this.view === 'procs' ? this.procData : null,
    };
    this.emit('tick', this.last);
  }
}

module.exports = { Collector, staticInfo, HISTORY };
