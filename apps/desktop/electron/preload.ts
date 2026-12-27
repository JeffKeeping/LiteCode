import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('liteAgentElectron', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  setWindowThemeBg: (theme: 'light' | 'dark') => ipcRenderer.invoke('window:set-theme-bg', theme),
  getRpcUrl: () => ipcRenderer.invoke('rpc:get-url'),
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  selectFiles: () => ipcRenderer.invoke('dialog:select-files'),
  saveAttachmentCopy: (params: {
    sourcePath?: string;
    dataUrl?: string;
    mediaUrl?: string;
    defaultName: string;
  }) => ipcRenderer.invoke('shell:save-file', params),
  showItemInFolder: (filePath: string) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  onMaximizedChange: (cb: (maximized: boolean) => void) => {
    const listener = (_ev: unknown, val: boolean) => cb(val);
    ipcRenderer.on('window:maximized', listener);
    return () => ipcRenderer.removeListener('window:maximized', listener);
  },
});
