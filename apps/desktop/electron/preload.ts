import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('liteAgentElectron', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  getRpcUrl: () => ipcRenderer.invoke('rpc:get-url'),
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  showItemInFolder: (filePath: string) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  onMaximizedChange: (cb: (maximized: boolean) => void) => {
    const listener = (_ev: unknown, val: boolean) => cb(val);
    ipcRenderer.on('window:maximized', listener);
    return () => ipcRenderer.removeListener('window:maximized', listener);
  },
});
