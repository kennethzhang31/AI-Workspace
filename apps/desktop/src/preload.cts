import { contextBridge, ipcRenderer } from 'electron';

// Only the offline page uses these two calls.
contextBridge.exposeInMainWorld('desktop', {
  startEngine: () => ipcRenderer.send('engine:start'),
  retry: () => ipcRenderer.send('engine:retry'),
});
