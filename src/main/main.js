'use strict';
const { app, BrowserWindow, ipcMain, screen, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Collector, staticInfo } = require('./metrics');
const { StatusNotifierItem } = require('./tray-sni');
const { renderTrayPixmaps, renderBitmap } = require('./icon');
const { Settings } = require('./settings');
const Catalog = require('../shared/catalog');

const ARGV = process.argv.slice(1);
const SNAPSHOT = ARGV.includes('--snapshot');
const PANEL_W = 460;
const PANEL_H = 780;
const SHADOW = 10; // transparent margin around the panel for its CSS shadow
const AUTOSTART_FILE = path.join(os.homedir(), '.config', 'autostart', 'magic-load-panel.desktop');

app.setName('Magic Load Panel');
if (!SNAPSHOT && !app.requestSingleInstanceLock()) app.exit(0);

let settings;
let collector;
let tray = null;
let panel = null;
let info;
let pinned = false;
let quitting = false;
let lastBlurHide = 0;

const MENU = [
  { id: 1, label: 'Открыть панель' },
  { id: 2, label: 'Процессы' },
  { id: 3, label: 'Настройки' },
  { id: 4, type: 'separator' },
  { id: 5, label: 'Выход' },
];

app.on('second-instance', () => showPanel());
app.on('window-all-closed', () => { /* lives in the tray */ });
// SIGTERM / logout / app.quit(): let the panel's close handler stop hiding and actually close.
app.on('before-quit', () => { quitting = true; });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => quit());

app.whenReady().then(async () => {
  settings = new Settings(app.getPath('userData'));
  pinned = settings.get().pinned;
  info = staticInfo();
  // Screenshots end up in the public README: hide machine-identifying details.
  if (SNAPSHOT) Object.assign(info, { hostname: 'workstation', user: 'user', cpuModel: DEMO_HW.cpu });
  collector = new Collector({ interval: settings.get().interval });
  createPanel();
  collector.on('tick', onTick);
  collector.start();

  if (SNAPSHOT) { runSnapshot(); return; }

  tray = new StatusNotifierItem({ id: 'magic-load-panel', title: 'Magic Load Panel', menu: MENU });
  tray.on('activate', (x, y) => togglePanel(x, y));
  tray.on('secondary-activate', (x, y) => togglePanel(x, y));
  tray.on('menu', (id) => {
    if (id === 1) showPanel(0, 0, 'overview');
    else if (id === 2) showPanel(0, 0, 'procs');
    else if (id === 3) showPanel(0, 0, 'settings');
    else if (id === 5) quit();
  });
  try {
    await tray.start();
  } catch (e) {
    console.error('[tray] registration failed — is the AppIndicator extension enabled?', e.message);
    tray = null;
    showPanel();
  }
  if (settings.get().autostart) syncAutostart();
});

/* ------------------------------------------------------------------ tick */
function iconOptions(s) {
  const snap = collector.last;
  return {
    mode: s.iconMode,
    mono: s.iconColor === 'mono',
    values: snap ? { cpu: snap.cpu.total, ram: snap.mem.percent, gpu: snap.gpus[0] ? snap.gpus[0].util : null } : { cpu: 0, ram: 0, gpu: null },
    history: collector.hist[s.iconMode === 'gpu-history' ? 'gpu' : 'cpu'],
  };
}

let lastIconKey = '';
let trayPixmaps = [];
function iconKey(o) {
  // Quantize to what a ~24 px icon can actually show (≈5% per pixel), so the icon,
  // and the D-Bus round-trip that follows, change only when the picture does.
  const r = (v) => (typeof v === 'number' ? Math.round(v / 5) : '-');
  const vals = o.mode === 'bars' ? [o.values.cpu, o.values.ram, o.values.gpu] : o.history.slice(-9);
  return `${o.mode}|${o.mono}|${vals.map(r).join(',')}`;
}

// Snapshot mode: stock Ubuntu components stand in for the real process names.
const DEMO_PROCS = [
  'gnome-shell', 'Xwayland', 'systemd', 'pipewire', 'nautilus', 'gnome-terminal-server', 'wireplumber',
  'tracker-miner-fs-3', 'evolution-data-server', 'gnome-software', 'snapd', 'NetworkManager', 'ibus-daemon',
  'xdg-desktop-portal', 'dbus-daemon', 'gsd-color', 'gvfsd', 'update-notifier', 'at-spi2-registryd', 'gsd-power',
];

// Snapshot mode: stand-in hardware, consistent with the real shape (6c/12t Intel, 8 GB GPU).
const DEMO_HW = {
  cpu: 'Intel Core i5-12400',
  gpu: 'NVIDIA GeForce RTX 3060 Ti',
  disks: ['Samsung SSD 870 EVO', 'WD Blue SN570', 'Crucial MX500'],
  mounts: ['/mnt/data', '/mnt/backup', '/mnt/media'],
};

/** Snapshot mode: mask IP, hardware names, mount points, process names and command lines. */
function scrub(snap) {
  let extraMount = 0;
  const out = {
    ...snap,
    net: { ...snap.net, ifaces: snap.net.ifaces.map((i) => ({ ...i, ip: i.ip ? '192.168.1.10' : null })) },
    gpus: snap.gpus.map((g) => ({ ...g, name: DEMO_HW.gpu })),
    disk: { ...snap.disk, devices: snap.disk.devices.map((d, i) => ({ ...d, model: DEMO_HW.disks[i % DEMO_HW.disks.length] })) },
    fs: snap.fs && snap.fs.map((f) => (['/', '/home', '/boot', '/boot/efi'].includes(f.mount)
      ? f : { ...f, mount: DEMO_HW.mounts[extraMount++ % DEMO_HW.mounts.length] })),
  };
  if (snap.procs) {
    const names = new Map();
    const busiest = new Map();
    for (const p of snap.procs.list) busiest.set(p.name, Math.max(busiest.get(p.name) || 0, p.cpu * 1e6 + p.mem / 1e6));
    [...busiest.entries()].sort((a, b) => b[1] - a[1])
      .forEach(([n], i) => names.set(n, DEMO_PROCS[i] || `process-${i + 1}`));
    out.procs = { ...snap.procs, list: snap.procs.list.map((p) => ({ ...p, name: names.get(p.name), cmd: '' })) };
  }
  return out;
}

function iconDataURL(S, opts) {
  return nativeImage.createFromBitmap(renderBitmap(S, opts), { width: S, height: S }).toDataURL();
}

function onTick(snap) {
  const s = settings.get();
  const label = Catalog.formatTray(snap, s);
  const opts = iconOptions(s);
  if (tray) {
    const key = iconKey(opts);
    if (key !== lastIconKey) { lastIconKey = key; trayPixmaps = renderTrayPixmaps(opts); }
    // No live tooltip: GNOME does not show it, and every change costs a D-Bus re-read.
    tray.update({ label, pixmaps: trayPixmaps });
  }
  if (panel && panel.isVisible()) {
    panel.webContents.send('state', {
      snap: SNAPSHOT ? scrub(snap) : snap,
      hist: collector.hist,
      tray: { label, icon: collector.view === 'settings' ? iconDataURL(48, opts) : null },
    });
  }
}

/* ----------------------------------------------------------------- panel */
function createPanel() {
  panel = new BrowserWindow({
    width: PANEL_W + SHADOW * 2,
    height: PANEL_H + SHADOW * 2,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: 'Magic Load Panel',
    icon: nativeImage.createFromBitmap(
      renderBitmap(64, { mode: 'bars', mono: false, values: { cpu: 55, ram: 80, gpu: 35 } }), { width: 64, height: 64 }),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  panel.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  panel.webContents.on('will-navigate', (e) => e.preventDefault());
  panel.on('blur', () => {
    if (pinned || SNAPSHOT || !panel.isVisible()) return;
    hidePanel();
    lastBlurHide = Date.now();
  });
  panel.on('close', (e) => {
    if (!quitting) { e.preventDefault(); hidePanel(); }
  });
}

function togglePanel(x, y) {
  if (panel.isVisible()) { hidePanel(); return; }
  // A click on the tray icon blurs the panel first; don't reopen it immediately.
  if (Date.now() - lastBlurHide < 350) return;
  showPanel(x, y);
}

async function showPanel(x = 0, y = 0, tab) {
  if (!panel) return;
  if (!panel.isVisible()) {
    const point = x || y ? { x, y } : null;
    const display = point ? screen.getDisplayNearestPoint(point) : screen.getPrimaryDisplay();
    const wa = display.workArea;
    const w = PANEL_W + SHADOW * 2;
    const h = Math.min(PANEL_H + SHADOW * 2, wa.height);
    let px = point ? Math.round(point.x - w / 2) : wa.x + wa.width - w;
    px = Math.max(wa.x, Math.min(px, wa.x + wa.width - w));
    panel.setBounds({ x: px, y: wa.y, width: w, height: h });
    panel.show();
    if (collector.last) onTick(collector.last);
  }
  panel.focus();
  panel.webContents.send('panel:shown', { tab });
}

function hidePanel() {
  if (!panel || !panel.isVisible()) return;
  panel.hide();
  collector.setView(null);
}

function quit() {
  quitting = true;
  if (tray) tray.stop();
  collector.stop();
  app.quit();
}

/* ------------------------------------------------------------- settings */
function syncAutostart() {
  if (settings.get().autostart) {
    const exec = `"${process.execPath}" --no-sandbox --ozone-platform=x11 "${app.getAppPath()}"`;
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Magic Load Panel',
      'Comment=Системный монитор в трее',
      `Exec=${exec}`,
      `Icon=${path.join(app.getAppPath(), 'assets', 'icon.svg')}`,
      'X-GNOME-Autostart-enabled=true',
      'X-GNOME-Autostart-Delay=3',
      '',
    ].join('\n');
    fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
    fs.writeFileSync(AUTOSTART_FILE, entry);
  } else if (fs.existsSync(AUTOSTART_FILE)) {
    fs.unlinkSync(AUTOSTART_FILE);
  }
}

ipcMain.handle('info', () => info);
ipcMain.handle('settings:get', () => settings.get());
ipcMain.handle('settings:set', (_e, patch) => {
  const prev = settings.get();
  const next = settings.set(patch);
  if (next.interval !== prev.interval) collector.setInterval(next.interval);
  if (next.autostart !== prev.autostart) syncAutostart();
  pinned = next.pinned;
  if (collector.last) onTick(collector.last);
  return next;
});
ipcMain.on('panel:hide', () => hidePanel());
ipcMain.on('panel:view', (_e, view) => { if (panel.isVisible()) collector.setView(String(view)); });
ipcMain.on('app:quit', () => quit());

/* ------------------------------------------------------------- snapshot */
// `npm run snapshot` renders every tab to PNG files (SNAPSHOT_DIR or $TMPDIR/mlp-snapshot) and exits.
async function runSnapshot() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const dir = process.env.SNAPSHOT_DIR || path.join(os.tmpdir(), 'mlp-snapshot');
  fs.mkdirSync(dir, { recursive: true });
  panel.setBounds({ x: 80, y: 40, width: PANEL_W + SHADOW * 2, height: PANEL_H + SHADOW * 2 });
  panel.show();
  panel.webContents.send('panel:shown', { tab: 'overview' });
  await wait(6000);
  const shoot = async (name, js) => {
    await panel.webContents.executeJavaScript(js);
    await wait(1200);
    fs.writeFileSync(path.join(dir, name + '.png'), (await panel.webContents.capturePage()).toPNG());
  };
  await shoot('overview', "window.__setTab('overview')");
  await shoot('overview-2', "document.querySelector('[data-view=overview]').scrollTop = 640");
  await shoot('overview-3', "document.querySelector('[data-view=overview]').scrollTop = 99999");
  await shoot('procs', "window.__setTab('procs')");
  await shoot('sensors', "window.__setTab('sensors')");
  await shoot('settings', "window.__setTab('settings')");
  // Cropped "top bar" image from the live preview on the settings tab.
  const r = await panel.webContents.executeJavaScript(
    "(() => { const b = document.querySelector('.topbar-mock').getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })()");
  const crop = { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) };
  fs.writeFileSync(path.join(dir, 'tray.png'), (await panel.webContents.capturePage(crop)).toPNG());
  const s = settings.get();
  for (const S of [24, 64]) {
    fs.writeFileSync(path.join(dir, `icon-${S}.png`),
      nativeImage.createFromBitmap(renderBitmap(S, iconOptions(s)), { width: S, height: S }).toPNG());
  }
  console.log('label:', JSON.stringify(Catalog.formatTray(collector.last, s)));
  console.log('snapshots written to', dir);
  quitting = true;
  collector.stop();
  app.exit(0);
}
