const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gd', {
  send: (channel, data) => ipcRenderer.send(channel, data),
  on: (channel, cb) => ipcRenderer.on(channel, (_e, data) => cb(data)),
});
