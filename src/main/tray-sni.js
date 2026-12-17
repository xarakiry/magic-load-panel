'use strict';
/*
 * Minimal StatusNotifierItem + com.canonical.dbusmenu implementation over D-Bus.
 *
 * Electron's built-in Tray cannot show text next to the icon on Linux. The GNOME
 * "AppIndicator and KStatusNotifierItem Support" extension (enabled by default on
 * Ubuntu) renders the XAyatanaLabel property as text in the top bar, and calls
 * Activate(x, y) on left click when ItemIsMenu is false — so we speak the protocol
 * ourselves.
 */
const EventEmitter = require('events');
const dbus = require('dbus-next');

const { Interface, ACCESS_READ } = dbus.interface;
const { Variant } = dbus;

const ITEM_PATH = '/StatusNotifierItem';
const MENU_PATH = '/MenuBar';
const WATCHER = 'org.kde.StatusNotifierWatcher';

const ro = (signature) => ({ signature, access: ACCESS_READ });

class ItemInterface extends Interface {
  constructor(owner) { super('org.kde.StatusNotifierItem'); this._o = owner; }
  get Category() { return 'Hardware'; }
  get Id() { return this._o.id; }
  get Title() { return this._o.title; }
  get Status() { return 'Active'; }
  get WindowId() { return 0; }
  get IconName() { return ''; }
  get IconThemePath() { return ''; }
  get IconPixmap() { return this._o.pixmaps; }
  get OverlayIconName() { return ''; }
  get OverlayIconPixmap() { return []; }
  get AttentionIconName() { return ''; }
  get AttentionIconPixmap() { return []; }
  get AttentionMovieName() { return ''; }
  get ToolTip() { return ['', [], this._o.title, this._o.tooltip]; }
  get ItemIsMenu() { return false; }
  get Menu() { return MENU_PATH; }
  get XAyatanaLabel() { return this._o.label; }
  get XAyatanaLabelGuide() { return ''; }
  get XAyatanaOrderingIndex() { return 0; }

  Activate(x, y) { this._o.emit('activate', x, y); }
  SecondaryActivate(x, y) { this._o.emit('secondary-activate', x, y); }
  ContextMenu(x, y) { this._o.emit('context-menu', x, y); }
  Scroll(_delta, _orientation) { /* unused */ }

  // Signals: the return value is the signal body.
  NewTitle() {}
  NewIcon() {}
  NewToolTip() {}
  NewStatus(status) { return status; }
  XAyatanaNewLabel(label, guide) { return [label, guide]; }
}

ItemInterface.configureMembers({
  properties: {
    Category: ro('s'), Id: ro('s'), Title: ro('s'), Status: ro('s'), WindowId: ro('i'),
    IconName: ro('s'), IconThemePath: ro('s'), IconPixmap: ro('a(iiay)'),
    OverlayIconName: ro('s'), OverlayIconPixmap: ro('a(iiay)'),
    AttentionIconName: ro('s'), AttentionIconPixmap: ro('a(iiay)'), AttentionMovieName: ro('s'),
    ToolTip: ro('(sa(iiay)ss)'), ItemIsMenu: ro('b'), Menu: ro('o'),
    XAyatanaLabel: ro('s'), XAyatanaLabelGuide: ro('s'), XAyatanaOrderingIndex: ro('u'),
  },
  methods: {
    Activate: { inSignature: 'ii', outSignature: '' },
    SecondaryActivate: { inSignature: 'ii', outSignature: '' },
    ContextMenu: { inSignature: 'ii', outSignature: '' },
    Scroll: { inSignature: 'is', outSignature: '' },
  },
  signals: {
    NewTitle: { signature: '' },
    NewIcon: { signature: '' },
    NewToolTip: { signature: '' },
    NewStatus: { signature: 's' },
    XAyatanaNewLabel: { signature: 'ss' },
  },
});

class MenuInterface extends Interface {
  constructor(owner) { super('com.canonical.dbusmenu'); this._o = owner; }
  get Version() { return 3; }
  get TextDirection() { return 'ltr'; }
  get Status() { return 'normal'; }
  get IconThemePath() { return []; }

  GetLayout(parentId, _depth, _props) { return [this._o.menuRevision, this._o._layout(parentId)]; }
  GetGroupProperties(ids, _names) {
    const all = ids.length ? ids : this._o.menu.map((m) => m.id);
    return all.map((id) => [id, this._o._props(id)]);
  }
  GetProperty(id, name) { return this._o._props(id)[name] || new Variant('s', ''); }
  Event(id, eventId, _data, _ts) { if (eventId === 'clicked') this._o.emit('menu', id); }
  EventGroup(events) { for (const [id, ev, data, ts] of events) this.Event(id, ev, data, ts); return []; }
  AboutToShow(_id) { return false; }
  AboutToShowGroup(_ids) { return [[], []]; }

  ItemsPropertiesUpdated(updated, removed) { return [updated, removed]; }
  LayoutUpdated(revision, parent) { return [revision, parent]; }
  ItemActivationRequested(id, ts) { return [id, ts]; }
}

MenuInterface.configureMembers({
  properties: { Version: ro('u'), TextDirection: ro('s'), Status: ro('s'), IconThemePath: ro('as') },
  methods: {
    GetLayout: { inSignature: 'iias', outSignature: 'u(ia{sv}av)' },
    GetGroupProperties: { inSignature: 'aias', outSignature: 'a(ia{sv})' },
    GetProperty: { inSignature: 'is', outSignature: 'v' },
    Event: { inSignature: 'isvu', outSignature: '' },
    EventGroup: { inSignature: 'a(isvu)', outSignature: 'ai' },
    AboutToShow: { inSignature: 'i', outSignature: 'b' },
    AboutToShowGroup: { inSignature: 'ai', outSignature: 'aiai' },
  },
  signals: {
    ItemsPropertiesUpdated: { signature: 'a(ia{sv})a(ias)' },
    LayoutUpdated: { signature: 'ui' },
    ItemActivationRequested: { signature: 'iu' },
  },
});

class StatusNotifierItem extends EventEmitter {
  /**
   * @param {{id: string, title: string, menu: Array<{id: number, label?: string, type?: 'separator'}>}} opts
   * Events: 'activate' (x, y), 'secondary-activate' (x, y), 'menu' (id)
   */
  constructor({ id, title, menu }) {
    super();
    this.id = id;
    this.title = title;
    this.menu = menu;
    this.menuRevision = 1;
    this.label = '';
    this.tooltip = '';
    this.pixmaps = [];
    this.item = new ItemInterface(this);
    this.menuIface = new MenuInterface(this);
    this.serviceName = `org.kde.StatusNotifierItem-${process.pid}-1`;
  }

  async start() {
    this.bus = dbus.sessionBus();
    this.bus.on('error', (e) => console.error('[tray] dbus error:', e.message));
    this.bus.export(ITEM_PATH, this.item);
    this.bus.export(MENU_PATH, this.menuIface);
    await this.bus.requestName(this.serviceName, 0);

    // Re-register whenever GNOME Shell (the watcher) restarts.
    const dbusObj = await this.bus.getProxyObject('org.freedesktop.DBus', '/org/freedesktop/DBus');
    dbusObj.getInterface('org.freedesktop.DBus').on('NameOwnerChanged', (name, _old, owner) => {
      if (name === WATCHER && owner) setTimeout(() => this._register().catch(() => {}), 500);
    });
    await this._register();
  }

  async _register() {
    const obj = await this.bus.getProxyObject(WATCHER, '/StatusNotifierWatcher');
    await obj.getInterface(WATCHER).RegisterStatusNotifierItem(this.serviceName);
  }

  /** Update any of label / pixmaps / tooltip; emits change signals only when needed. */
  update({ label, pixmaps, tooltip }) {
    if (!this.bus) return;
    if (label !== undefined && label !== this.label) {
      this.label = label;
      this.item.XAyatanaNewLabel(label, '');
    }
    if (pixmaps && !samePixmaps(pixmaps, this.pixmaps)) {
      this.pixmaps = pixmaps;
      this.item.NewIcon();
    }
    if (tooltip !== undefined && tooltip !== this.tooltip) {
      this.tooltip = tooltip;
      this.item.NewToolTip();
    }
  }

  _props(id) {
    if (id === 0) return { 'children-display': new Variant('s', 'submenu') };
    const m = this.menu.find((x) => x.id === id);
    if (!m) return {};
    if (m.type === 'separator') return { type: new Variant('s', 'separator') };
    return {
      label: new Variant('s', m.label),
      enabled: new Variant('b', true),
      visible: new Variant('b', true),
    };
  }

  _layout(parentId) {
    const children = parentId === 0
      ? this.menu.map((m) => new Variant('(ia{sv}av)', [m.id, this._props(m.id), []]))
      : [];
    return [parentId, this._props(parentId), children];
  }

  stop() {
    try { this.bus && this.bus.disconnect(); } catch { /* ignore */ }
    this.bus = null;
  }
}

function samePixmaps(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || !a[i][2].equals(b[i][2])) return false;
  }
  return true;
}

module.exports = { StatusNotifierItem };
