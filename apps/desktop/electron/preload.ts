import { contextBridge, ipcRenderer, webUtils } from 'electron';

contextBridge.exposeInMainWorld('liteAgentElectron', {
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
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
    content?: string;
    defaultName: string;
  }) => ipcRenderer.invoke('shell:save-file', params),
  showItemInFolder: (filePath: string) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  openPath: (targetPath: string) => ipcRenderer.invoke('shell:open-path', targetPath),
  getUpdateState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdateStateChange: (cb: (state: any) => void) => {
    const listener = (_ev: unknown, state: any) => cb(state);
    ipcRenderer.on('updater:state', listener);
    return () => ipcRenderer.removeListener('updater:state', listener);
  },
  onMaximizedChange: (cb: (maximized: boolean) => void) => {
    const listener = (_ev: unknown, val: boolean) => cb(val);
    ipcRenderer.on('window:maximized', listener);
    return () => ipcRenderer.removeListener('window:maximized', listener);
  },
});
