import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerSaveBlocker,
  shell,
  Tray,
} from 'electron';
import {
  HostRpcServer,
  type OffscreenVideoDecodeRequest,
  type PageCaptureRequest,
  type PageCaptureResult,
  type VideoIngestionResult,
} from '@lite-agent/host-rpc';
import { GitHubReleaseUpdater, type AppUpdateState } from './updater.js';

// Round-13 Item 1 (P0 First-Line Single-Instance Lock):
// MUST execute before ANY port binding, IPC registration, or app.whenReady() hook.
// When a second instance starts (e.g. double-clicking desktop icon while minimized to tray),
// terminate immediately without touching port 17321 so EADDRINUSE can NEVER occur.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.liteagent.desktop');
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  app.exit(0);
}

// Round-31 P0 Stability Redline: Global process-level crash guard + disk crash logging.
// Ensures a single upstream HTTP timeout, socket reset, or stream error NEVER crashes Electron.
function appendCrashLog(kind: string, detail: unknown): void {
  try {
    const home = process.env.LITE_AGENT_HOME ?? path.join(os.homedir(), '.lite-agent');
    const logDir = path.join(home, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const stack =
      detail instanceof Error
        ? `${detail.name}: ${detail.message}\n${detail.stack ?? ''}`
        : typeof detail === 'string'
          ? detail
          : JSON.stringify(detail);
    const entry = `[${new Date().toISOString()}] [${kind}] ${stack}\n\n`;
    fs.appendFileSync(path.join(logDir, 'crash.log'), entry, 'utf8');
  } catch {
    // ignore crash log write failure
  }
}

process.on('uncaughtException', (err) => {
  console.error('[Lite Code][UncaughtException]', err);
  appendCrashLog('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Lite Code][UnhandledRejection]', reason);
  appendCrashLog('unhandledRejection', reason);
});

const BOOT_T0 = Date.now();
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let rpcServer: HostRpcServer | null = null;
let rpcStartPromise: Promise<string> | null = null;
let updater: GitHubReleaseUpdater | null = null;
let rpcWsUrl = 'ws://127.0.0.1:17321';
let isQuitting = false;
let quitPromptOpen = false;
let powerBlockerId: number | null = null;
let unsubscribePowerGuard: (() => void) | null = null;

function readFastInitialThemeHint(): 'light' | 'dark' | 'system' {
  try {
    const home = process.env.LITE_AGENT_HOME ?? path.join(os.homedir(), '.lite-agent');
    const cfgPath = path.join(home, 'settings.yaml');
    if (fs.existsSync(cfgPath)) {
      const head = fs.readFileSync(cfgPath, 'utf8').slice(0, 1200);
      const m = head.match(/\btheme:\s*['"]?(dark|light|system)['"]?/);
      if (m?.[1] === 'dark' || m?.[1] === 'light' || m?.[1] === 'system') return m[1];
    }
  } catch {
    // ignore fast hint failure
  }
  return 'light';
}

function releasePowerSaveBlocker(): void {
  if (powerBlockerId !== null) {
    try {
      if (powerSaveBlocker.isStarted(powerBlockerId)) {
        powerSaveBlocker.stop(powerBlockerId);
      }
    } catch {
      // ignore
    }
    powerBlockerId = null;
  }
}

/**
 * Round-16 Item 1 (P0): Keep OS from suspending Electron while long-running agent tasks execute,
 * and release the power-save lock immediately when all tasks finish or app quits.
 */
function syncPowerSaveBlocker(): void {
  const active = Boolean(rpcServer?.runtime.hasActiveTasks());
  if (active && powerBlockerId === null) {
    try {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } catch {
      powerBlockerId = null;
    }
  } else if (!active && powerBlockerId !== null) {
    releasePowerSaveBlocker();
  }
}

// Round-12 Item 4: Prevent Chromium Windows native occlusion from evicting the GPU framebuffer
// while minimized or hidden, eliminating the 0.5-1s pure white flash upon taskbar restore.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

function resolveThemeBgColor(theme?: string): string {
  if (theme === 'dark') return '#121212';
  if (theme === 'system' && nativeTheme.shouldUseDarkColors) return '#121212';
  return '#ffffff';
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

async function confirmQuitIfTasksRunning(): Promise<boolean> {
  if (quitPromptOpen) return false;
  const hasRunningTasks = Boolean(rpcServer?.runtime.hasActiveTasks());
  if (!hasRunningTasks) return true;

  quitPromptOpen = true;
  try {
    const parentWin =
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'Lite Code',
      message: '工作任务正在执行，关闭会中断任务，是否确认?',
      buttons: ['取消', '确认退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const res = parentWin
      ? await dialog.showMessageBox(parentWin, options)
      : await dialog.showMessageBox(options);
    if (res.response !== 1) {
      return false;
    }
    rpcServer?.runtime.cancelAllSessions();
    return true;
  } finally {
    quitPromptOpen = false;
  }
}

async function requestSafeAppQuit(afterConfirm?: () => void): Promise<void> {
  if (isQuitting) return;
  const confirmed = await confirmQuitIfTasksRunning();
  if (!confirmed) return;

  isQuitting = true;
  updater?.stop();
  unsubscribePowerGuard?.();
  unsubscribePowerGuard = null;
  releasePowerSaveBlocker();
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }
  try {
    await rpcServer?.stop();
  } catch {
    // ignore cleanup error during quit
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }
  afterConfirm?.();
  app.quit();
}

function ensureSystemTray(iconPath: string): void {
  if (tray && !tray.isDestroyed()) return;
  try {
    const img = nativeImage.createFromPath(iconPath);
    tray = new Tray(img.isEmpty() ? iconPath : img);
    tray.setToolTip('Lite Code');

    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示 Lite Code',
        click: () => showAndFocusMainWindow(),
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          void requestSafeAppQuit();
        },
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', () => showAndFocusMainWindow());
    tray.on('double-click', () => showAndFocusMainWindow());
  } catch (err) {
    console.error('[Lite Code] Failed to initialize system tray:', err);
  }
}

if (gotTheLock) {
  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });
}

/**
 * Round-9 Item 4: Native Silent Headless Visual Self-Inspection via hidden offscreen BrowserWindow.
 * Never steals window focus and never appears in taskbar. Captures compressed JPEG + runtime errors.
 */
async function captureHeadlessPage(req: PageCaptureRequest): Promise<PageCaptureResult> {
  const width = Math.max(320, Math.min(1920, Math.round(req.width || 1280)));
  const height = Math.max(240, Math.min(1440, Math.round(req.height || 800)));
  const waitMs = Math.max(0, Math.min(5000, Math.round(req.waitMs ?? 800)));
  const url = /^https?:\/\//i.test(req.target)
    ? req.target
    : pathToFileURL(path.resolve(req.target)).href;

  const consoleErrors: string[] = [];
  const consoleWarnings: string[] = [];
  const pageErrors: string[] = [];

  const win = new BrowserWindow({
    width,
    height,
    show: false,
    skipTaskbar: true,
    focusable: false,
    useContentSize: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  try {
    win.webContents.on('console-message', (_ev, level, message, line, sourceId) => {
      const loc = sourceId ? ` (${path.basename(sourceId)}:${line})` : '';
      if (level >= 3) {
        if (consoleErrors.length < 30) consoleErrors.push(`${message}${loc}`);
      } else if (level === 2) {
        if (consoleWarnings.length < 20) consoleWarnings.push(`${message}${loc}`);
      }
    });

    win.webContents.on('did-fail-load', (_ev, errorCode, errorDescription) => {
      pageErrors.push(`did-fail-load (${errorCode}): ${errorDescription}`);
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Headless page load timed out (15s)')), 15_000);
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timeout);
        resolve();
      });
      void win.loadURL(url).catch((err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    // Collect runtime page exceptions & compact DOM summary
    try {
      await win.webContents.executeJavaScript(`
        (() => {
          window.__liteCaptureErrors = window.__liteCaptureErrors || [];
          window.addEventListener('error', (e) => {
            window.__liteCaptureErrors.push(String(e.message || e.error || 'Uncaught error'));
          });
          window.addEventListener('unhandledrejection', (e) => {
            window.__liteCaptureErrors.push('UnhandledRejection: ' + String(e.reason || ''));
          });
        })();
      `);
    } catch {
      // ignore if CSP blocks eval
    }

    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }

    let domSummary = '';
    try {
      const meta = (await win.webContents.executeJavaScript(`
        (() => {
          const errs = Array.isArray(window.__liteCaptureErrors) ? window.__liteCaptureErrors : [];
          const bodyText = (document.body?.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 180);
          const canvasCount = document.querySelectorAll('canvas').length;
          const svgCount = document.querySelectorAll('svg').length;
          const rect = document.body?.getBoundingClientRect?.() || { width: 0, height: 0 };
          return {
            errs,
            summary: 'elements=' + document.querySelectorAll('*').length +
              ', canvas=' + canvasCount + ', svg=' + svgCount +
              ', body=' + Math.round(rect.width) + 'x' + Math.round(rect.height) +
              (bodyText ? ', text="' + bodyText + '"' : '')
          };
        })();
      `)) as { errs?: string[]; summary?: string };
      if (Array.isArray(meta?.errs)) {
        for (const e of meta.errs.slice(0, 20)) pageErrors.push(String(e));
      }
      domSummary = String(meta?.summary ?? '');
    } catch {
      // ignore summary extraction failure
    }

    const img = await win.webContents.capturePage();
    const size = img.getSize();
    const resized = size.width > 1280 ? img.resize({ width: 1280 }) : img;
    const jpegBuf = resized.toJPEG(82);

    return {
      ok: true,
      url,
      title: win.webContents.getTitle() || undefined,
      viewport: { width, height },
      imageBase64: jpegBuf.toString('base64'),
      mimeType: 'image/jpeg',
      consoleErrors,
      pageErrors,
      consoleWarnings,
      domSummary,
    };
  } catch (err) {
    return {
      ok: false,
      url,
      viewport: { width, height },
      consoleErrors,
      pageErrors,
      consoleWarnings,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (!win.isDestroyed()) {
      try {
        await win.loadURL('about:blank');
      } catch {
        // ignore
      }
      if (!win.isDestroyed()) win.destroy();
    }
  }
}

/**
 * Round-11 Item 2 (Track 2 Engine B): Zero-Dependency Hidden Offscreen HTML5 Video Decoder.
 * Extracts adaptive chronological frames (1-2fps for <=10s, 8-24 frames for >10s) with crisp
 * bottom-right timestamp watermarks ("00:02.4") and immediately destroys the offscreen window.
 */
async function decodeVideoOffscreen(req: OffscreenVideoDecodeRequest): Promise<VideoIngestionResult> {
  const maxFrames = Math.max(4, Math.min(24, Math.round(req.maxFrames ?? 20)));
  const win = new BrowserWindow({
    width: 800,
    height: 600,
    show: false,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><body></body></html>'));

    const result = (await win.webContents.executeJavaScript(`
      (async () => {
        const videoUrl = ${JSON.stringify(req.videoUrl)};
        const maxFrames = ${maxFrames};
        const fmtTs = (sec) => {
          const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
          const hrs = Math.floor(safe / 3600);
          const mins = Math.floor((safe % 3600) / 60);
          const rem = safe % 60;
          const whole = Math.floor(rem);
          const tenths = Math.floor((rem - whole) * 10);
          const p2 = (n) => String(n).padStart(2, '0');
          return hrs > 0 ? p2(hrs) + ':' + p2(mins) + ':' + p2(whole) + '.' + tenths : p2(mins) + ':' + p2(whole) + '.' + tenths;
        };
        const computeTimes = (dur) => {
          if (!Number.isFinite(dur) || dur <= 0.4) return [0];
          let count;
          if (dur <= 10) {
            const fps = dur <= 4 ? 2 : 1.5;
            count = Math.min(Math.min(16, maxFrames), Math.max(4, Math.round(dur * fps)));
          } else {
            count = Math.min(maxFrames, Math.max(8, Math.round(8 + Math.log2(dur / 10) * 5)));
          }
          const startM = Math.min(0.15, dur * 0.03);
          const endM = Math.min(0.2, dur * 0.04);
          const span = Math.max(0.05, dur - startM - endM);
          const arr = [];
          for (let i = 0; i < count; i++) {
            const r = count === 1 ? 0 : i / (count - 1);
            const t = Number((startM + span * r).toFixed(2));
            if (arr.length === 0 || Math.abs(t - arr[arr.length - 1]) >= 0.05) arr.push(t);
          }
          return arr;
        };

        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.src = videoUrl;
        document.body.appendChild(video);

        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Video metadata timeout')), 12000);
          video.onloadedmetadata = () => { clearTimeout(timer); resolve(); };
          video.onerror = () => { clearTimeout(timer); reject(new Error('Video decode error')); };
        });

        const dur = Number.isFinite(video.duration) ? video.duration : 0;
        const vw = video.videoWidth || 640;
        const vh = video.videoHeight || 360;
        const scale = vw > 768 ? 768 / vw : 1;
        const cw = Math.max(2, Math.round(vw * scale));
        const ch = Math.max(2, Math.round(vh * scale));

        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');

        const timestamps = computeTimes(dur);
        const frames = [];

        for (const t of timestamps) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 2500);
            const done = () => { clearTimeout(timer); resolve(); };
            video.onseeked = done;
            try { video.currentTime = Math.min(Math.max(0, t), Math.max(0, dur - 0.05)); } catch { done(); }
          });
          if (ctx) {
            ctx.drawImage(video, 0, 0, cw, ch);
            const label = fmtTs(t);
            const fontSize = Math.max(12, Math.round(cw * 0.022));
            ctx.font = '600 ' + fontSize + 'px Consolas, monospace';
            const tw = ctx.measureText(label).width;
            const padX = 6;
            const padY = 4;
            const boxW = tw + padX * 2;
            const boxH = fontSize + padY * 2;
            const bx = cw - boxW - 8;
            const by = ch - boxH - 8;
            ctx.fillStyle = 'rgba(10, 12, 16, 0.72)';
            ctx.fillRect(bx, by, boxW, boxH);
            ctx.fillStyle = '#ffffff';
            ctx.textBaseline = 'middle';
            ctx.fillText(label, bx + padX, by + boxH / 2 + 0.5);

            const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
            const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
            frames.push({
              timestampSec: t,
              timestampLabel: label,
              mimeType: 'image/jpeg',
              base64: b64,
              width: cw,
              height: ch,
            });
          }
        }

        const hasAudio = Boolean(
          (video.audioTracks && video.audioTracks.length > 0) ||
          video.mozHasAudio ||
          (typeof video.webkitAudioDecodedByteCount === 'number' && video.webkitAudioDecodedByteCount > 0)
        );

        video.pause();
        video.removeAttribute('src');
        video.load();
        video.remove();

        return {
          ok: frames.length > 0,
          engine: 'electron-offscreen',
          durationSec: dur,
          width: vw,
          height: vh,
          hasAudio,
          frames,
          transcript: [],
        };
      })()
    `)) as VideoIngestionResult;

    return result;
  } catch (err) {
    return {
      ok: false,
      engine: 'electron-offscreen',
      durationSec: 0,
      hasAudio: false,
      frames: [],
      transcript: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (!win.isDestroyed()) {
      try {
        await win.loadURL('about:blank');
      } catch {
        // ignore
      }
      if (!win.isDestroyed()) win.destroy();
    }
  }
}

async function createMainWindow(): Promise<void> {
  if (!gotTheLock) return;
  const tReady = Date.now() - BOOT_T0;
  const port = Number(process.env.LITE_AGENT_PORT ?? 17321);
  rpcWsUrl = process.env.LITE_AGENT_RPC_URL ?? `ws://127.0.0.1:${port}`;

  // Instant Window Paint: Start local Host RPC server CONCURRENTLY with BrowserWindow
  // creation & HTML load instead of blocking window paint on backend initialization!
  if (!process.env.LITE_AGENT_EXTERNAL_HOST) {
    rpcStartPromise = (async () => {
      rpcServer = new HostRpcServer({
        port,
        pageCaptureHandler: captureHeadlessPage,
        videoDecoder: decodeVideoOffscreen,
        onWakeWindow: showAndFocusMainWindow,
      });
      try {
        const started = await rpcServer.start();
        rpcWsUrl = started.wsUrl;
        unsubscribePowerGuard?.();
        unsubscribePowerGuard = rpcServer.runtime.subscribe((msg) => {
          if (msg.type === 'session/status') {
            syncPowerSaveBlocker();
          }
        });
        console.info(`[LiteCode][ColdStart] rpcReady=${Date.now() - BOOT_T0}ms`);
        return rpcWsUrl;
      } catch (err: any) {
        if (err?.code === 'EADDRINUSE') {
          try {
            await fetch(`http://127.0.0.1:${port}/wake`, {
              method: 'POST',
              signal: AbortSignal.timeout(1500),
            });
          } catch {
            // ignore
          }
          isQuitting = true;
          app.quit();
          app.exit(0);
          return rpcWsUrl;
        }
        return rpcWsUrl;
      }
    })();
  } else {
    rpcStartPromise = Promise.resolve(rpcWsUrl);
  }

  const appRoot = app.getAppPath();
  const preloadPath = path.join(appRoot, 'dist-electron', 'preload.cjs');
  const iconPath = path.join(
    appRoot,
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );
  const initialTheme = readFastInitialThemeHint();
  const initialBgColor = resolveThemeBgColor(initialTheme);

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: 'Lite Code',
    icon: iconPath,
    frame: false,
    backgroundColor: initialBgColor,
    show: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Round-12 Item 4: Keep GPU framebuffer resident across minimize/restore (zero white flash)
      backgroundThrottling: false,
    },
  });
  console.info(
    `[LiteCode][ColdStart] ready=${tReady}ms | windowCreatedAndShown=${Date.now() - BOOT_T0}ms`
  );

  mainWindow.on('close', (ev) => {
    if (!isQuitting) {
      ev.preventDefault();
      mainWindow?.hide();
    }
  });

  // Auto-recover renderer process if Chromium GPU/OOM reset occurs while backgrounded
  mainWindow.webContents.on('render-process-gone', (_ev, details) => {
    console.error('[Lite Code] render-process-gone:', details.reason);
    if (mainWindow && !mainWindow.isDestroyed()) {
      const devUrl = process.env.LITE_AGENT_DEV_URL;
      if (devUrl) void mainWindow.loadURL(devUrl);
      else void mainWindow.loadFile(path.join(appRoot, 'dist', 'index.html'));
    }
  });

  // Defer non-first-paint OS tray & background updater until AFTER renderer did-finish-load
  mainWindow.webContents.once('did-finish-load', () => {
    console.info(`[LiteCode][ColdStart] didFinishLoad=${Date.now() - BOOT_T0}ms`);
    setImmediate(() => {
      ensureSystemTray(iconPath);
      updater = new GitHubReleaseUpdater({
        currentVersion: app.getVersion(),
        onStateChange: (nextState: AppUpdateState) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('updater:state', nextState);
          }
        },
      });
      updater.startBackgroundChecks();
    });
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
ipcMain.handle('window:set-theme-bg', (_ev, theme: 'light' | 'dark') => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(resolveThemeBgColor(theme));
  }
});
ipcMain.handle('rpc:get-url', async () => {
  if (rpcStartPromise) {
    try {
      return await rpcStartPromise;
    } catch {
      return rpcWsUrl;
    }
  }
  return rpcWsUrl;
});
ipcMain.handle('dialog:select-folder', async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择工作区文件夹',
    properties: ['openDirectory'],
  });
  return res.canceled ? null : (res.filePaths[0] ?? null);
});
ipcMain.handle('dialog:select-files', async () => {
  if (!mainWindow) return [];
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '导入文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: '全部支持的文件',
        extensions: [
          'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg',
          'mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v',
          'doc', 'docx', 'ppt', 'pptx', 'pdf',
          'md', 'markdown', 'txt', 'json', 'yaml', 'yml', 'toml', 'xml', 'csv', 'log',
          'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'c', 'cpp', 'h', 'hpp', 'cs', 'html', 'htm', 'css', 'scss', 'sql', 'sh', 'ps1',
        ],
      },
      { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'] },
      { name: '视频', extensions: ['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'] },
      { name: '办公文档 (Word / PPT / PDF)', extensions: ['doc', 'docx', 'ppt', 'pptx', 'pdf'] },
      { name: '文本与代码', extensions: ['md', 'markdown', 'txt', 'json', 'ts', 'tsx', 'js', 'jsx', 'py', 'html', 'css', 'yaml', 'yml', 'csv', 'log'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  return res.canceled ? [] : res.filePaths;
});
function detectMagicImageExt(buf: Buffer): string {
  if (!buf || buf.length < 4) return '';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return '.webp';
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';
  return '';
}

function ensureFileHasOsExtension(targetPath: string): string {
  const clean = String(targetPath ?? '').trim();
  if (!clean || !fs.existsSync(clean)) return clean;
  try {
    const stat = fs.statSync(clean);
    if (!stat.isFile() || path.extname(clean)) return clean;
    const fd = fs.openSync(clean, 'r');
    const head = Buffer.alloc(Math.min(stat.size, 32));
    try {
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const isAttachment = /[\\/]attachments[\\/]/i.test(clean);
    const ext = detectMagicImageExt(head) || (isAttachment ? '.png' : '');
    if (!ext) return clean;
    const sibling = `${clean}${ext}`;
    if (!fs.existsSync(sibling)) {
      fs.copyFileSync(clean, sibling);
    }
    return sibling;
  } catch {
    return clean;
  }
}

ipcMain.handle(
  'shell:save-file',
  async (
    _ev,
    params: {
      sourcePath?: string;
      dataUrl?: string;
      mediaUrl?: string;
      content?: string;
      defaultName?: string;
    }
  ) => {
    if (!mainWindow) return { saved: false };
    let defaultName = path.basename(params?.defaultName || 'attachment');
    const fixedSource = params?.sourcePath ? ensureFileHasOsExtension(params.sourcePath) : undefined;
    if (!path.extname(defaultName)) {
      if (fixedSource && path.extname(fixedSource)) {
        defaultName = `${defaultName}${path.extname(fixedSource)}`;
      } else if (params?.dataUrl?.startsWith('data:image/')) {
        const m = params.dataUrl.match(/^data:image\/([a-z0-9+.-]+);/i);
        const rawExt = m?.[1]?.toLowerCase() ?? 'png';
        const ext = rawExt === 'jpeg' ? '.jpg' : rawExt.includes('svg') ? '.svg' : `.${rawExt}`;
        defaultName = `${defaultName}${ext}`;
      }
    }
    const saveRes = await dialog.showSaveDialog(mainWindow, {
      title: '另存为',
      defaultPath: defaultName,
    });
    if (saveRes.canceled || !saveRes.filePath) {
      return { saved: false };
    }
    try {
      if (fixedSource && fs.existsSync(fixedSource)) {
        fs.copyFileSync(fixedSource, saveRes.filePath);
        return { saved: true, path: saveRes.filePath };
      }
      if (params?.dataUrl && params.dataUrl.startsWith('data:')) {
        const comma = params.dataUrl.indexOf(',');
        if (comma !== -1) {
          const b64 = params.dataUrl.slice(comma + 1);
          fs.writeFileSync(saveRes.filePath, Buffer.from(b64, 'base64'));
          return { saved: true, path: saveRes.filePath };
        }
      }
      if (params?.mediaUrl && /^https?:\/\/127\.0\.0\.1:\d+\/media\//i.test(params.mediaUrl)) {
        const resp = await fetch(params.mediaUrl);
        if (resp.ok) {
          const ab = await resp.arrayBuffer();
          fs.writeFileSync(saveRes.filePath, Buffer.from(ab));
          return { saved: true, path: saveRes.filePath };
        }
      }
      if (typeof params?.content === 'string') {
        fs.writeFileSync(saveRes.filePath, params.content, 'utf8');
        return { saved: true, path: saveRes.filePath };
      }
      return { saved: false };
    } catch {
      return { saved: false };
    }
  }
);
ipcMain.handle('shell:show-in-folder', (_ev, targetPath: string) => {
  if (typeof targetPath === 'string' && targetPath.trim()) {
    const fixed = ensureFileHasOsExtension(targetPath);
    shell.showItemInFolder(fixed);
    return true;
  }
  return false;
});
ipcMain.handle('shell:open-path', async (_ev, targetPath: string) => {
  if (typeof targetPath === 'string' && targetPath.trim()) {
    const fixed = ensureFileHasOsExtension(targetPath);
    const err = await shell.openPath(fixed);
    return !err;
  }
  return false;
});
ipcMain.handle('updater:get-state', () => {
  return updater?.getState() ?? { status: 'idle', currentVersion: app.getVersion() };
});
ipcMain.handle('updater:check', async () => {
  if (!updater) return { status: 'idle', currentVersion: app.getVersion() };
  return updater.checkForUpdates();
});
ipcMain.handle('updater:download', async () => {
  if (!updater) return { status: 'idle', currentVersion: app.getVersion() };
  return updater.downloadUpdate();
});
ipcMain.handle('updater:install', async () => {
  if (!updater) return false;
  const st = updater.getState();
  if (st.status !== 'ready') return false;
  await requestSafeAppQuit(() => {
    updater?.launchDownloadedInstaller();
  });
  return true;
});

if (gotTheLock) {
  app.whenReady().then(createMainWindow);

  app.on('before-quit', () => {
    isQuitting = true;
    updater?.stop();
    unsubscribePowerGuard?.();
    unsubscribePowerGuard = null;
    releasePowerSaveBlocker();
  });

  app.on('window-all-closed', () => {
    if (!isQuitting) {
      // Stay resident in system tray until user explicitly clicks Tray -> Quit
      return;
    }
    void rpcServer?.stop().finally(() => {
      if (process.platform !== 'darwin') app.quit();
    });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    } else {
      showAndFocusMainWindow();
    }
  });
}
