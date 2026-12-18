'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

function subscribe(channel) {
  return (callback) => {
    const listener = (_event, payload) => {
      try { callback(payload); } catch (err) { console.error(err); }
    };
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('qingniao', {
  getState: () => invoke('app:getState'),
  chooseSaveDir: () => invoke('config:chooseSaveDir'),
  useDefaultSaveDir: () => invoke('config:useDefaultSaveDir'),
  openSaveDir: () => invoke('config:openSaveDir'),

  refreshDevices: () => invoke('devices:refresh'),
  connectDevice: (deviceId) => invoke('devices:connect', deviceId),
  connectManual: (ip) => invoke('devices:connectManual', ip),
  respondIncoming: (requestId, accept) => invoke('incoming:respond', requestId, accept),
  disconnect: () => invoke('session:disconnect'),

  pickFiles: () => invoke('files:pick'),
  inspectPaths: (paths) => invoke('files:inspectPaths', paths),
  startTransfer: (files) => invoke('transfer:start', files),
  cancelTransfer: () => invoke('transfer:cancel'),

  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
  },

  windowMinimize: () => invoke('window:minimize'),
  windowToggleMaximize: () => invoke('window:toggleMaximize'),
  windowClose: () => invoke('window:close'),

  onDevices: subscribe('devices'),
  onIncomingRequest: subscribe('incoming-request'),
  onIncomingCancelled: subscribe('incoming-cancelled'),
  onSession: subscribe('session'),
  onDisconnected: subscribe('disconnected'),
  onTransfer: subscribe('transfer'),
  onConfig: subscribe('config'),
  onNetwork: subscribe('network'),
  onError: subscribe('error')
});
