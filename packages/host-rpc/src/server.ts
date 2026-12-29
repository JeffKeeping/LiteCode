import fs from 'node:fs';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  OffscreenVideoDecoder,
  PageCaptureRequest,
  PageCaptureResult,
} from '@lite-agent/tools';
import { LiteAgentRuntime, type HostPushMessage } from './runtime.js';

export interface RpcRequestEnvelope {
  id: string;
  method: string;
  params?: Record<string, any>;
}

export interface RpcResponseEnvelope {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export class HostRpcServer {
  readonly runtime: LiteAgentRuntime;
  private readonly host: string;
  private port: number;
  private readonly onWakeWindow?: () => void;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly clients = new Set<WebSocket>();
  private unsubscribeRuntime: (() => void) | null = null;

  constructor(
    options: {
      runtime?: LiteAgentRuntime;
      host?: string;
      port?: number;
      pageCaptureHandler?: (req: PageCaptureRequest) => Promise<PageCaptureResult>;
      videoDecoder?: OffscreenVideoDecoder;
      onWakeWindow?: () => void;
    } = {}
  ) {
    this.runtime =
      options.runtime ??
      new LiteAgentRuntime({
        pageCaptureHandler: options.pageCaptureHandler,
        videoDecoder: options.videoDecoder,
      });
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? this.runtime.settingsScope.getSnapshot().value.developer.rpcPort ?? 17321;
    this.onWakeWindow = options.onWakeWindow;
  }

  get url(): string {
    return `ws://${this.host}:${this.port}`;
  }

  async start(): Promise<{ host: string; port: number; wsUrl: string }> {
    if (this.httpServer) {
      return { host: this.host, port: this.port, wsUrl: this.url };
    }

    this.runtime.setHttpBaseUrl(`http://${this.host}:${this.port}`);

    this.httpServer = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, app: 'Lite Code Host RPC', port: this.port }));
        return;
      }
      if (req.url === '/wake' && req.method === 'POST') {
        this.onWakeWindow?.();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, woken: true }));
        return;
      }
      const parsedUrl = new URL(req.url || '/', `http://${this.host}:${this.port}`);
      if (req.method === 'GET' && parsedUrl.pathname.startsWith('/media/')) {
        const assetId = decodeURIComponent(parsedUrl.pathname.slice('/media/'.length));
        const asset = this.runtime.resolveMediaAsset(assetId);
        if (!asset || !fs.existsSync(asset.filePath)) {
          res.writeHead(404);
          res.end('Media Not Found');
          return;
        }
        try {
          const stat = fs.statSync(asset.filePath);
          const total = stat.size;
          const rangeHeader = req.headers.range;
          if (rangeHeader && /^bytes=/i.test(rangeHeader)) {
            const match = rangeHeader.replace(/^bytes=/i, '').split('-');
            const start = match[0] ? Math.max(0, parseInt(match[0], 10)) : 0;
            const end = match[1] ? Math.min(total - 1, parseInt(match[1], 10)) : total - 1;
            if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}` });
              res.end();
              return;
            }
            const chunkSize = end - start + 1;
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunkSize,
              'Content-Type': asset.mimeType,
              'Cache-Control': 'private, max-age=3600',
            });
            fs.createReadStream(asset.filePath, { start, end }).pipe(res);
            return;
          }
          res.writeHead(200, {
            'Content-Length': total,
            'Accept-Ranges': 'bytes',
            'Content-Type': asset.mimeType,
            'Cache-Control': 'private, max-age=3600',
          });
          fs.createReadStream(asset.filePath).pipe(res);
          return;
        } catch {
          res.writeHead(500);
          res.end('Media Stream Error');
          return;
        }
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: 64 * 1024 * 1024,
    });
    // Prevent unhandled 'error' re-emission from ws when httpServer encounters EADDRINUSE
    this.wss.on('error', () => {
      // Handled via httpServer 'error' rejection below
    });
    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      // Guard per-client WS protocol errors (e.g. RangeError: Max payload size exceeded)
      // so a single oversized frame NEVER crashes the Electron main process!
      ws.on('error', () => {
        this.clients.delete(ws);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
      ws.on('close', () => {
        this.clients.delete(ws);
      });
      ws.on('message', (raw) => {
        void this.handleMessage(ws, raw.toString('utf8'));
      });
    });

    this.unsubscribeRuntime = this.runtime.subscribe((push: HostPushMessage) => {
      const encoded = JSON.stringify({ push });
      for (const client of this.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(encoded);
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        this.httpServer?.off('listening', onListen);
        this.wss?.close();
        this.wss = null;
        this.httpServer = null;
        reject(err);
      };
      const onListen = () => {
        this.httpServer?.off('error', onErr);
        const addr = this.httpServer?.address();
        if (addr && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
          this.port = addr.port;
          this.runtime.setHttpBaseUrl(`http://${this.host}:${this.port}`);
        }
        resolve();
      };
      this.httpServer!.once('error', onErr);
      this.httpServer!.once('listening', onListen);
      this.httpServer!.listen(this.port, this.host);
    });

    return { host: this.host, port: this.port, wsUrl: this.url };
  }

  async stop(): Promise<void> {
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    for (const c of this.clients) {
      c.close();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => {
      this.wss?.close(() => resolve());
      if (!this.wss) resolve();
    });
    await new Promise<void>((resolve) => {
      this.httpServer?.close(() => resolve());
      if (!this.httpServer) resolve();
    });
    this.wss = null;
    this.httpServer = null;
    await this.runtime.dispose();
  }

  async dispatchRpc(method: string, params: Record<string, any> = {}): Promise<unknown> {
    const rt = this.runtime;
    switch (method) {
      case 'app.bootstrap':
        return rt.getBootstrapState();
      case 'session.create':
        return rt.createSession(params);
      case 'session.listGrouped':
        return rt.getGroupedSessions();
      case 'workspace.mount':
        return rt.mountWorkspace(String(params.workspacePath ?? ''));
      case 'workspace.createFolder':
        return rt.createWorkspaceFolder({
          name: String(params.name ?? ''),
          parentPath: params.parentPath ?? null,
        });
      case 'workspace.unmount':
        return rt.unmountWorkspace(String(params.workspacePath ?? ''));
      case 'session.get':
        return rt.getSessionDetailAsync(String(params.sessionId), {
          tailEvents: typeof params.tailEvents === 'number' ? params.tailEvents : undefined,
          tailTurns: typeof params.tailTurns === 'number' ? params.tailTurns : undefined,
        });
      case 'session.getHistoryPage':
        return rt.getSessionHistoryPageAsync(
          String(params.sessionId),
          Number(params.beforeSeq ?? 0),
          typeof params.turns === 'number' || typeof params.targetSeq === 'number'
            ? {
                turns: typeof params.turns === 'number' ? params.turns : undefined,
                targetSeq: typeof params.targetSeq === 'number' ? params.targetSeq : undefined,
                limit: typeof params.limit === 'number' ? params.limit : undefined,
              }
            : typeof params.limit === 'number'
              ? params.limit
              : 80
        );
      case 'session.getTurnOutline':
        return rt.getSessionTurnOutlineAsync(String(params.sessionId));
      case 'session.getToolDiff':
        return rt.getToolDiffAsync(
          String(params.sessionId),
          String(params.eventId ?? ''),
          typeof params.beforeEventId === 'string' && params.beforeEventId
            ? params.beforeEventId
            : undefined
        );
      case 'session.deleteImpact':
        return rt.getSessionDeleteImpact(String(params.sessionId));
      case 'session.delete':
        return rt.deleteSession(String(params.sessionId));
      case 'session.recallMessage':
        return rt.recallSessionMessageAsync(String(params.sessionId), String(params.eventId), {
          restoreFiles: Boolean(params.restoreFiles),
        });
      case 'session.fork':
        return rt.forkSessionFromEvent(
          String(params.sessionId),
          typeof params.upToEventId === 'string' ? params.upToEventId : undefined
        );
      case 'session.setWorkspace':
        return rt.setSessionWorkspace(String(params.sessionId), params.workspacePath ?? null);
      case 'session.rename':
        return rt.renameSession(String(params.sessionId), String(params.title ?? ''));
      case 'session.sendMessage':
        return rt.sendMessage(params as any);
      case 'session.editQueued':
        return { ok: rt.editQueuedMessage(String(params.sessionId), String(params.messageId), String(params.text)) };
      case 'session.cancelQueued':
        return { ok: rt.cancelQueuedMessage(String(params.sessionId), String(params.messageId)) };
      case 'session.cancel':
        return { cancelled: rt.cancelSession(String(params.sessionId)) };
      case 'session.recordModelSwitch':
        return rt.recordSessionModelSwitch(String(params.sessionId), {
          providerId: String(params.providerId ?? ''),
          modelId: String(params.modelId ?? ''),
          reasoningEffort:
            typeof params.reasoningEffort === 'string'
              ? (params.reasoningEffort as any)
              : undefined,
        });
      case 'session.search':
        return rt.searchSessions(String(params.query ?? ''), params.activeSessionId);
      case 'analytics.getSummary':
        return rt.getUsageAnalyticsAsync();
      case 'session.uploadAttachment':
        return rt.uploadAttachment(params as any);
      case 'attachment.importLocal':
        return rt.importLocalFiles(Array.isArray(params.filePaths) ? params.filePaths.map(String) : []);
      case 'permissions.setPreset':
        return rt.setPermissionPreset(String(params.sessionId), params.preset);
      case 'permissions.setPlanMode':
        return rt.setPlanMode(String(params.sessionId), Boolean(params.enabled));
      case 'permissions.resolveApproval':
        return { resolved: rt.resolveApproval(String(params.requestId), params.resolution) };
      case 'tools.setMode':
        return rt.setToolMode(String(params.sessionId), params.mode);
      case 'providers.list':
        return rt.catalog.listConfigurableProviders();
      case 'providers.scan':
        return rt.scanProvider(params.providerId);
      case 'providers.probe':
        return rt.probeEndpoint(params as any);
      case 'providers.add':
        return rt.addProvider(params as any);
      case 'providers.update':
        return rt.updateProvider(params as any);
      case 'providers.setModelContextWindow':
        return rt.setModelContextWindow({
          providerId: String(params.providerId ?? ''),
          modelId: String(params.modelId ?? ''),
          contextWindow: Number(params.contextWindow ?? 0),
          sessionId: typeof params.sessionId === 'string' ? params.sessionId : null,
        });
      case 'providers.remove':
        return rt.removeProvider(String(params.providerId));
      case 'settings.patch':
        return rt.patchSettings(Number(params.expectedRevision), params.patch ?? {});
      case 'credentials.set':
        return rt.setCredential(String(params.keyRef), String(params.value ?? ''));
      case 'memory.list':
        return rt.memory.listAll(params.category);
      case 'memory.save':
        return rt.saveMemory(params as any);
      case 'memory.delete':
        return { deleted: rt.deleteMemory(String(params.id)) };
      case 'memory.autoDream':
        return rt.runAutoDream(params.workspacePath);
      case 'skills.list':
        return rt.skills.list();
      case 'skills.toggle':
        return rt.toggleSkill(String(params.id), Boolean(params.enabled));
      case 'subagents.fork':
        return rt.runParallelForks(String(params.sessionId), params.branches ?? []);
      case 'mcp.connect':
        return rt.connectMcpServer(params.config);
      case 'mcp.list':
        return rt.mcp.listConnected();
      case 'sandbox.capabilities':
        return rt.getSandboxCapabilities();
      case 'terminals.list':
        return {
          terminals: rt.getDetectedTerminals(Boolean(params.refresh)),
          active: rt.resolveActiveTerminal(),
        };
      case 'file.preview':
        return rt.previewFile({
          filePath: String(params.filePath ?? ''),
          sessionId: params.sessionId ?? null,
          workspacePath: params.workspacePath ?? null,
        });
      case 'file.stat':
        return rt.statFile({
          filePath: String(params.filePath ?? ''),
          sessionId: params.sessionId ?? null,
          workspacePath: params.workspacePath ?? null,
        });
      case 'file.revealInExplorer':
        return rt.revealInFileExplorer({
          filePath: String(params.filePath ?? ''),
          sessionId: params.sessionId ?? null,
          workspacePath: params.workspacePath ?? null,
        });
      case 'file.openExternal':
        return rt.openFileExternal({
          filePath: String(params.filePath ?? ''),
          sessionId: params.sessionId ?? null,
          workspacePath: params.workspacePath ?? null,
        });
      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  private async handleMessage(ws: WebSocket, raw: string): Promise<void> {
    let req: RpcRequestEnvelope;
    try {
      req = JSON.parse(raw) as RpcRequestEnvelope;
    } catch {
      return;
    }
    const resp: RpcResponseEnvelope = { id: req.id, ok: true };
    try {
      resp.result = await this.dispatchRpc(req.method, req.params ?? {});
    } catch (err) {
      resp.ok = false;
      resp.error = err instanceof Error ? err.message : String(err);
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(resp));
    }
  }
}
