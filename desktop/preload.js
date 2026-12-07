const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('notizbuchDesktop', {
  getServer: () => ipcRenderer.invoke('nb:getServer'),
  setServer: (s) => ipcRenderer.invoke('nb:setServer', s),
  version: () => ipcRenderer.invoke('nb:version'),
  pendingCert: () => ipcRenderer.invoke('nb:pendingCert'),
  trustCert: (host, fp) => ipcRenderer.invoke('nb:trustCert', host, fp),
  shellApi: 3,
  convertToPdf: (bytes, name) => ipcRenderer.invoke('nb:convertToPdf', bytes, name),
  openLog: () => ipcRenderer.invoke('nb:openLog'),
  onUpdate: (cb) => ipcRenderer.on('nb:update', (_e, d) => cb(d)),
  checkUpdates: () => ipcRenderer.invoke('nb:checkUpdates'),
  installUpdate: () => ipcRenderer.invoke('nb:installUpdate'),
  reloadUi: () => ipcRenderer.invoke('nb:reloadUi'),
  uiInfo: () => ipcRenderer.invoke('nb:uiInfo'),
});
