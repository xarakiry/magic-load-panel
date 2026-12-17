'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mlp', {
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onShown: (cb) => ipcRenderer.on('panel:shown', (_e, d) => cb(d || {})),
  getInfo: () => ipcRenderer.invoke('info'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  setView: (view) => ipcRenderer.send('panel:view', view),
  hide: () => ipcRenderer.send('panel:hide'),
  quit: () => ipcRenderer.send('app:quit'),
});
