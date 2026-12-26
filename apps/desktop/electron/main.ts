import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { HostRpcServer } from '@lite-agent/host-rpc';

let mainWindow: BrowserWindow | null = null;
let rpcServer: HostRpcServer | null = null;
let rpcWsUrl = 'ws://127.0.0.1:17321';

if (process.platform === 'win32') {
  app.setAppUserModelId('com.liteagent.desktop');
}

// Single instance lock so launching Lite Agent twice focuses existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function createMainWindow(): Promise<void> {
  const port = Number(process.env.LITE_AGENT_PORT ?? 17321);
  if (!process.env.LITE_AGENT_EXTERNAL_HOST) {
    rpcServer = new HostRpcServer({ port });
    try {
      const started = await rpcServer.start();
      rpcWsUrl = started.wsUrl;
    } catch {
      rpcWsUrl = `ws://127.0.0.1:${port}`;
    }
  } else {
    rpcWsUrl = process.env.LITE_AGENT_RPC_URL ?? `ws://127.0.0.1:${port}`;
  }

  const appRoot = app.getAppPath();
  const preloadPath = path.join(appRoot, 'dist-electron', 'preload.cjs');
  const iconPath = path.join(
    appRoot,
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: 'Lite Agent',
    icon: iconPath,
    frame: false,
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // Auto-recover renderer process if Chromium GPU/OOM reset occurs while backgrounded
  mainWindow.webContents.on('render-process-gone', (_ev, details) => {
    console.error('[Lite Agent] render-process-gone:', details.reason);
    if (mainWindow && !mainWindow.isDestroyed()) {
      const devUrl = process.env.LITE_AGENT_DEV_URL;
      if (devUrl) void mainWindow.loadURL(devUrl);
      else void mainWindow.loadFile(path.join(appRoot, 'dist', 'index.html'));
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('maximize', () => mainWindow?.webContents.send('window:maximized', true));
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximized', false));

  const devUrl = process.env.LITE_AGENT_DEV_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(path.join(appRoot, 'dist', 'index.html'));
  }
}

ipcMain.handle('window:minimize', () => mainWindow?.minimize());
ipcMain.handle('window:toggle-maximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('window:close', () => mainWindow?.close());
ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false);
ipcMain.handle('rpc:get-url', () => rpcWsUrl);
ipcMain.handle('dialog:select-folder', async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择工作区文件夹',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : (res.filePaths[0] ?? null);
});
ipcMain.handle('shell:show-in-folder', (_ev, targetPath: string) => {
  if (typeof targetPath === 'string' && targetPath.trim()) {
    shell.showItemInFolder(targetPath);
    return true;
  }
  return false;
});

app.whenReady().then(createMainWindow);

app.on('window-all-closed', () => {
  void rpcServer?.stop().finally(() => {
    if (process.platform !== 'darwin') app.quit();
  });
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createMainWindow();
  }
});
