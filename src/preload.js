const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  showOpenDialog: (opts) => ipcRenderer.invoke('show-open-dialog', opts),
  onWatcherLog: (cb) => ipcRenderer.on('watcher-log', (evt, msg) => cb(msg))
});
