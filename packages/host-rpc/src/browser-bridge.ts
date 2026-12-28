import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  BrowserActionResult,
  BrowserControlBridge,
  BrowserOpenResult,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
} from '@lite-agent/tools';

export const DEFAULT_BROWSER_BRIDGE_PORT = 17329;

export interface BrowserBridgeTabInfo {
  tabId: number;
  url: string;
  title: string;
}

export interface BrowserBridgeStatus {
  enabled: boolean;
  listening: boolean;
  connected: boolean;
  paused: boolean;
  port: number;
  wsUrl: string;
  authToken: string;
  extensionVersion?: string;
  browserName?: string;
  activeTab: BrowserBridgeTabInfo | null;
  lastHeartbeatAt?: number;
  extensionDir: string;
  error?: string;
}

export interface BrowserBridgeOptions {
  homeDir: string;
  extensionSourceDir?: string;
  port?: number;
  authToken?: string;
  onStatusChange?: (status: BrowserBridgeStatus) => void;
  persistScreenshot?: (
    shot: BrowserScreenshotResult
  ) => Promise<BrowserScreenshotResult>;
}

interface PendingCommand {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

function timingSafeTokenEqual(expected: string, candidate: string): boolean {
  if (!expected || !candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Local authenticated WebSocket bridge for Background Browser Control (Chrome / Edge MV3).
 * Binds strictly to 127.0.0.1 and validates every connection with a timing-safe auth token.
 */
export class BrowserBridgeServer implements BrowserControlBridge {
  private readonly homeDir: string;
  private readonly extensionSourceDir?: string;
  private readonly extensionInstallDir: string;
  private readonly onStatusChange?: (status: BrowserBridgeStatus) => void;
  private readonly persistScreenshot?: (
    shot: BrowserScreenshotResult
  ) => Promise<BrowserScreenshotResult>;

  private enabled = false;
  private listening = false;
  private port: number;
  private authToken: string;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private paused = false;
  private extensionVersion: string | undefined;
  private browserName: string | undefined;
  private activeTab: BrowserBridgeTabInfo | null = null;
  private lastHeartbeatAt: number | undefined;
  private lastError: string | undefined;
  private readonly pending = new Map<string, PendingCommand>();

  constructor(options: BrowserBridgeOptions) {
    this.homeDir = options.homeDir;
    this.extensionSourceDir = options.extensionSourceDir;
    this.extensionInstallDir = path.join(options.homeDir, 'browser-extension');
    this.port = options.port && options.port > 0 ? Math.round(options.port) : DEFAULT_BROWSER_BRIDGE_PORT;
    this.authToken =
      options.authToken && options.authToken.trim().length >= 16
        ? options.authToken.trim()
        : crypto.randomBytes(16).toString('hex');
    this.onStatusChange = options.onStatusChange;
    this.persistScreenshot = options.persistScreenshot;
  }

  getAuthToken(): string {
    return this.authToken;
  }

  getPort(): number {
    return this.port;
  }

  getExtensionDir(): string {
    return this.extensionInstallDir;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isConnected(): boolean {
    return Boolean(this.activeSocket && this.activeSocket.readyState === WebSocket.OPEN);
  }

  isPaused(): boolean {
    return this.paused;
  }

  getStatus(): BrowserBridgeStatus {
    return {
      enabled: this.enabled,
      listening: this.listening,
      connected: this.isConnected(),
      paused: this.paused,
      port: this.port,
      wsUrl: `ws://127.0.0.1:${this.port}/bridge`,
      authToken: this.authToken,
      extensionVersion: this.extensionVersion,
      browserName: this.browserName,
      activeTab: this.activeTab ? { ...this.activeTab } : null,
      lastHeartbeatAt: this.lastHeartbeatAt,
      extensionDir: this.extensionInstallDir,
      error: this.lastError,
    };
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }

  /**
   * Syncs the bundled MV3 extension assets into a stable, user-writable folder under
   * `~/.lite-agent/browser-extension` and writes `bridge-config.json` for zero-friction pairing.
   */
  prepareExtensionDir(): string {
    const resolvedSrc = this.resolveExtensionSourceDir();
    if (resolvedSrc) {
      copyDirRecursive(resolvedSrc, this.extensionInstallDir);
    } else {
      fs.mkdirSync(this.extensionInstallDir, { recursive: true });
    }
    const cfgPath = path.join(this.extensionInstallDir, 'bridge-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          port: this.port,
          token: this.authToken,
          updatedAt: Date.now(),
        },
        null,
        2
      ),
      'utf8'
    );
    return this.extensionInstallDir;
  }

  private resolveExtensionSourceDir(): string | null {
    const candidates: string[] = [];
    if (this.extensionSourceDir) candidates.push(this.extensionSourceDir);
    candidates.push(
      path.resolve(process.cwd(), 'packages', 'browser-extension'),
      path.resolve(process.cwd(), '..', '..', 'packages', 'browser-extension')
    );
    for (const c of candidates) {
      if (c && fs.existsSync(path.join(c, 'manifest.json'))) {
        return c;
      }
    }
    return null;
  }

  async configure(params: {
    enabled: boolean;
    port?: number;
    authToken?: string;
  }): Promise<BrowserBridgeStatus> {
    const nextPort =
      typeof params.port === 'number' && Number.isFinite(params.port) && params.port >= 0
        ? Math.round(params.port)
        : this.port;
    const nextToken =
      typeof params.authToken === 'string' && params.authToken.trim().length >= 16
        ? params.authToken.trim()
        : this.authToken;

    const needsRestart =
      this.listening && (nextPort !== this.port || nextToken !== this.authToken);

    this.port = nextPort;
    this.authToken = nextToken;
    this.enabled = Boolean(params.enabled);

    if (!this.enabled) {
      await this.stop();
      this.lastError = undefined;
      this.emitStatus();
      return this.getStatus();
    }

    if (needsRestart) {
      await this.stop();
    }
    if (!this.listening) {
      await this.start();
    } else {
      this.prepareExtensionDir();
      this.emitStatus();
    }
    return this.getStatus();
  }

  async start(): Promise<BrowserBridgeStatus> {
    if (this.listening && this.httpServer) {
      this.prepareExtensionDir();
      return this.getStatus();
    }
    this.enabled = true;
    this.lastError = undefined;

    const server = http.createServer((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            bridge: 'Lite Code Browser Bridge',
            connected: this.isConnected(),
            paused: this.paused,
            port: this.port,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const wss = new WebSocketServer({
      server,
      maxPayload: 32 * 1024 * 1024,
    });
    wss.on('error', () => {
      // handled via server error listener
    });
    wss.on('connection', (ws, req) => {
      this.handleIncomingSocket(ws, req);
    });

    const tryListen = (candidatePort: number): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const onErr = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          const addr = server.address();
          resolve(
            addr && typeof addr === 'object' && typeof addr.port === 'number'
              ? addr.port
              : candidatePort
          );
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(candidatePort, '127.0.0.1');
      });

    try {
      let boundPort: number;
      try {
        boundPort = await tryListen(this.port);
      } catch (err: any) {
        if (err?.code === 'EADDRINUSE' && this.port !== 0) {
          boundPort = await tryListen(0);
        } else {
          throw err;
        }
      }
      this.port = boundPort;
      this.httpServer = server;
      this.wss = wss;
      this.listening = true;
      this.lastError = undefined;
      this.prepareExtensionDir();
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      this.listening = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      try {
        wss.close();
      } catch {
        // ignore
      }
      try {
        server.close();
      } catch {
        // ignore
      }
      this.emitStatus();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.listening = false;
    this.rejectAllPending(new Error('后台浏览器控制已关闭'));
    if (this.activeSocket) {
      const sock = this.activeSocket;
      this.activeSocket = null;
      try {
        sock.close(1000, 'Bridge stopped');
      } catch {
        // ignore
      }
    }
    this.paused = false;
    this.activeTab = null;
    this.extensionVersion = undefined;
    this.browserName = undefined;

    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
    });
    this.wss = null;
    this.httpServer = null;
    this.emitStatus();
  }

  private handleIncomingSocket(ws: WebSocket, req: http.IncomingMessage): void {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    } catch {
      ws.close(4000, 'Bad URL');
      return;
    }
    const queryToken = parsedUrl.searchParams.get('token') ?? '';
    const headerToken =
      typeof req.headers['x-lite-token'] === 'string' ? req.headers['x-lite-token'] : '';
    const token = queryToken || headerToken;

    if (!timingSafeTokenEqual(this.authToken, token)) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    // Supersede any stale extension connection cleanly
    if (this.activeSocket && this.activeSocket !== ws) {
      const stale = this.activeSocket;
      this.activeSocket = null;
      try {
        stale.close(1000, 'Superseded by newer extension connection');
      } catch {
        // ignore
      }
    }

    this.activeSocket = ws;
    this.lastHeartbeatAt = Date.now();
    this.lastError = undefined;
    this.emitStatus();

    ws.on('error', () => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.activeTab = null;
        this.rejectAllPending(new Error('浏览器扩展连接中断'));
        this.emitStatus();
      }
    });

    ws.on('close', () => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.activeTab = null;
        this.rejectAllPending(new Error('浏览器扩展已断开连接'));
        this.emitStatus();
      }
    });

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      this.lastHeartbeatAt = Date.now();

      if (msg.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
        return;
      }

      if (msg.type === 'state') {
        this.paused = Boolean(msg.paused);
        if (typeof msg.version === 'string') this.extensionVersion = msg.version;
        if (typeof msg.browserName === 'string') this.browserName = msg.browserName;
        this.activeTab =
          msg.activeTab && typeof msg.activeTab === 'object' && typeof msg.activeTab.tabId === 'number'
            ? {
                tabId: msg.activeTab.tabId,
                url: String(msg.activeTab.url ?? ''),
                title: String(msg.activeTab.title ?? ''),
              }
            : null;
        this.emitStatus();
        return;
      }

      if (msg.type === 'res' && typeof msg.id === 'string') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(String(msg.error ?? 'Browser extension command failed')));
        }
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  private sendCommand<T>(
    action: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 25_000
  ): Promise<T> {
    if (!this.enabled) {
      return Promise.reject(
        new Error('后台浏览器控制未开启：请在「设置 -> 工具与编排 -> 浏览器插件」中开启。')
      );
    }
    const ws = this.activeSocket;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(
          '浏览器扩展未连接：请在 Chrome / Edge 中加载「Lite Code 浏览器控制」扩展程序，并在设置页确认状态显示为「扩展已连接」。'
        )
      );
    }
    if (this.paused) {
      return Promise.reject(
        new Error('浏览器扩展当前处于暂停状态：请在浏览器扩展弹窗中恢复后台控制。')
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Browser command aborted'));
    }

    const id = `bcmd_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          pending.cleanupAbort?.();
          reject(new Error(`Browser action "${action}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          const pending = this.pending.get(id);
          if (pending) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            reject(new Error(`Browser action "${action}" aborted`));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { resolve, reject, timer, cleanupAbort });
      ws.send(JSON.stringify({ type: 'cmd', id, action, params }));
    });
  }

  async open(
    params: { url: string; newTab?: boolean; timeoutMs?: number },
    signal?: AbortSignal
  ): Promise<BrowserOpenResult> {
    const res = await this.sendCommand<BrowserOpenResult>(
      'open',
      params,
      signal,
      Math.max(10_000, (params.timeoutMs ?? 15_000) + 5000)
    );
    if (res && typeof res.tabId === 'number') {
      this.activeTab = { tabId: res.tabId, url: res.url, title: res.title };
      this.emitStatus();
    }
    return res;
  }

  snapshot(
    params: { tabId?: number; maxElements?: number; includeText?: boolean },
    signal?: AbortSignal
  ): Promise<BrowserSnapshotResult> {
    return this.sendCommand<BrowserSnapshotResult>('snapshot', params, signal, 20_000);
  }

  click(
    params: {
      refId?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult> {
    return this.sendCommand<BrowserActionResult>('click', params, signal, 20_000);
  }

  type(
    params: {
      refId?: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult> {
    return this.sendCommand<BrowserActionResult>('type', params, signal, 20_000);
  }

  scroll(
    params: {
      direction?: 'down' | 'up' | 'left' | 'right';
      amount?: number;
      refId?: string;
      tabId?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserActionResult> {
    return this.sendCommand<BrowserActionResult>('scroll', params, signal, 15_000);
  }

  async screenshot(
    params: {
      tabId?: number;
      fullPage?: boolean;
      format?: 'jpeg' | 'png';
      quality?: number;
    },
    signal?: AbortSignal
  ): Promise<BrowserScreenshotResult> {
    const shot = await this.sendCommand<BrowserScreenshotResult>(
      'screenshot',
      params,
      signal,
      25_000
    );
    if (this.persistScreenshot && shot?.ok && shot.imageBase64) {
      return this.persistScreenshot(shot);
    }
    return shot;
  }
}
