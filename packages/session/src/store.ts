import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  SessionEvent,
  SessionEventType,
  SessionMetadata,
  SurfaceOp,
  WorkspaceSessionGroup,
} from './types.js';
import { SessionSurface } from './surface.js';
import { ProjectionRegistry } from './projection.js';

interface ActiveSessionHandle {
  meta: SessionMetadata;
  events: SessionEvent[];
  surface: SessionSurface;
  lastSeq: number;
  pendingLines: string[];
}

export interface AppendEventInput<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  type: SessionEventType;
  payload: TPayload;
  source?: 'user' | 'assistant' | 'plugin' | 'system';
  surfaceOp?: SurfaceOp;
  sourceEventSeqs?: number[];
}

/**
 * Append-Only JSONL Session Store (Single Source of Truth).
 * Restarting or resuming replays the exact JSONL stream with zero hidden in-memory state.
 */
export class JsonlSessionStore {
  private readonly sessionsDir: string;
  private readonly metaIndexPath: string;
  private readonly handles = new Map<string, ActiveSessionHandle>();
  private readonly metadataMap = new Map<string, SessionMetadata>();
  private readonly projections: ProjectionRegistry;
  private readonly eventListeners = new Set<(event: SessionEvent) => void>();

  constructor(dataDir: string, projections: ProjectionRegistry) {
    this.sessionsDir = path.join(dataDir, 'sessions');
    this.metaIndexPath = path.join(this.sessionsDir, 'metadata.json');
    this.projections = projections;
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.loadMetadataIndex();
  }

  private getLogPath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  private loadMetadataIndex(): void {
    if (fs.existsSync(this.metaIndexPath)) {
      try {
        const list = JSON.parse(fs.readFileSync(this.metaIndexPath, 'utf8')) as SessionMetadata[];
        for (const item of list) {
          this.metadataMap.set(item.id, item);
        }
      } catch {
        // Recover from JSONL files below
      }
    }
    // Discover any JSONL files not yet indexed
    if (fs.existsSync(this.sessionsDir)) {
      for (const file of fs.readdirSync(this.sessionsDir)) {
        if (!file.endsWith('.jsonl')) continue;
        const id = file.slice(0, -'.jsonl'.length);
        if (!this.metadataMap.has(id)) {
          const handle = this.loadHandleFromDisk(id);
          this.metadataMap.set(id, handle.meta);
        }
      }
    }
  }

  private saveMetadataIndex(): void {
    const tmp = `${this.metaIndexPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(this.metadataMap.values()), null, 2), 'utf8');
    fs.renameSync(tmp, this.metaIndexPath);
  }

  private loadHandleFromDisk(sessionId: string): ActiveSessionHandle {
    const logPath = this.getLogPath(sessionId);
    const events: SessionEvent[] = [];
    if (fs.existsSync(logPath)) {
      const content = fs.readFileSync(logPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed) as SessionEvent);
        } catch {
          // Ignore partial trailing line after hard crash
        }
      }
    }
    const surface = new SessionSurface();
    surface.rebuild(events);
    this.projections.replay(sessionId, events);

    const existingMeta = this.metadataMap.get(sessionId);
    const createdAt = events[0]?.timestamp ?? existingMeta?.createdAt ?? Date.now();
    const updatedAt = events[events.length - 1]?.timestamp ?? existingMeta?.updatedAt ?? createdAt;
    const userMessages = events.filter((e) => e.type === 'user/message' && e.source !== 'plugin');
    const firstUserText = String(userMessages[0]?.payload.text ?? userMessages[0]?.payload.content ?? '');
    const lastUserOrAssistant = [...events]
      .reverse()
      .find((e) => e.type === 'assistant/message' || (e.type === 'user/message' && e.source !== 'plugin'));

    const meta: SessionMetadata = existingMeta ?? {
      id: sessionId,
      title: firstUserText ? firstUserText.slice(0, 42) : '新任务',
      workspacePath: null,
      folderName: null,
      createdAt,
      updatedAt,
      blank: userMessages.length === 0,
      messageCount: userMessages.length,
      lastPreview: lastUserOrAssistant
        ? String(lastUserOrAssistant.payload.text ?? '').slice(0, 80)
        : '',
    };

    const handle: ActiveSessionHandle = {
      meta,
      events,
      surface,
      lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
      pendingLines: [],
    };
    this.handles.set(sessionId, handle);
    return handle;
  }

  private ensureHandle(sessionId: string): ActiveSessionHandle {
    const existing = this.handles.get(sessionId);
    if (existing) return existing;
    return this.loadHandleFromDisk(sessionId);
  }

  /**
   * Round-12 Item 3: Non-blocking async JSONL loader so switching to cold large sessions
   * never stalls the Node host event loop.
   */
  async ensureHandleAsync(sessionId: string): Promise<void> {
    if (this.handles.has(sessionId)) return;
    const logPath = this.getLogPath(sessionId);
    const events: SessionEvent[] = [];
    try {
      const content = await fs.promises.readFile(logPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed) as SessionEvent);
        } catch {
          // Ignore partial trailing line after hard crash
        }
      }
    } catch {
      // Missing log file -> start empty
    }
    if (this.handles.has(sessionId)) return;

    const surface = new SessionSurface();
    surface.rebuild(events);
    this.projections.replay(sessionId, events);

    const existingMeta = this.metadataMap.get(sessionId);
    const createdAt = events[0]?.timestamp ?? existingMeta?.createdAt ?? Date.now();
    const updatedAt = events[events.length - 1]?.timestamp ?? existingMeta?.updatedAt ?? createdAt;
    const userMessages = events.filter((e) => e.type === 'user/message' && e.source !== 'plugin');
    const firstUserText = String(userMessages[0]?.payload.text ?? userMessages[0]?.payload.content ?? '');
    const lastUserOrAssistant = [...events]
      .reverse()
      .find((e) => e.type === 'assistant/message' || (e.type === 'user/message' && e.source !== 'plugin'));

    const meta: SessionMetadata = existingMeta ?? {
      id: sessionId,
      title: firstUserText ? firstUserText.slice(0, 42) : '新任务',
      workspacePath: null,
      folderName: null,
      createdAt,
      updatedAt,
      blank: userMessages.length === 0,
      messageCount: userMessages.length,
      lastPreview: lastUserOrAssistant
        ? String(lastUserOrAssistant.payload.text ?? '').slice(0, 80)
        : '',
    };

    this.handles.set(sessionId, {
      meta,
      events,
      surface,
      lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
      pendingLines: [],
    });
  }

  createSession(options: {
    workspacePath?: string | null;
    title?: string;
    reuseBlank?: boolean;
    providerId?: string;
    modelId?: string;
    reasoningEffort?: string;
  } = {}): SessionMetadata {
    const wsPath = options.workspacePath ? path.resolve(options.workspacePath) : null;
    const folderName = wsPath ? path.basename(wsPath) : null;

    // Blank session reuse matching sidebar spec
    if (options.reuseBlank !== false) {
      for (const meta of this.metadataMap.values()) {
        if (meta.blank && meta.workspacePath === wsPath) {
          meta.updatedAt = Date.now();
          this.saveMetadataIndex();
          return { ...meta };
        }
      }
    }

    const id = `sess_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const meta: SessionMetadata = {
      id,
      title: options.title ?? '新任务',
      workspacePath: wsPath,
      folderName,
      createdAt: now,
      updatedAt: now,
      blank: true,
      messageCount: 0,
      lastPreview: '',
      providerId: options.providerId,
      modelId: options.modelId,
      reasoningEffort: options.reasoningEffort,
      permissionPreset: 'review',
      toolMode: 'native',
    };

    const handle: ActiveSessionHandle = {
      meta,
      events: [],
      surface: new SessionSurface(),
      lastSeq: 0,
      pendingLines: [],
    };
    this.handles.set(id, handle);
    this.metadataMap.set(id, meta);
    this.append(id, {
      type: 'session/created',
      source: 'system',
      payload: { workspacePath: wsPath, folderName },
    });
    this.flush(id);
    this.saveMetadataIndex();
    return { ...meta };
  }

  append<TPayload extends Record<string, unknown>>(
    sessionId: string,
    input: AppendEventInput<TPayload>
  ): SessionEvent<TPayload> {
    const handle = this.ensureHandle(sessionId);
    const seq = handle.lastSeq + 1;
    handle.lastSeq = seq;
    const event: SessionEvent<TPayload> = {
      seq,
      id: `ev_${seq}_${crypto.randomBytes(3).toString('hex')}`,
      sessionId,
      timestamp: Date.now(),
      type: input.type,
      source: input.source,
      payload: input.payload,
      surfaceOp: input.surfaceOp,
      sourceEventSeqs: input.sourceEventSeqs,
    };

    handle.events.push(event);
    handle.surface.applyEvent(event);
    handle.pendingLines.push(JSON.stringify(event));
    this.projections.applyEvent(event);

    // Update metadata index for user-visible messages
    handle.meta.updatedAt = event.timestamp;
    if (event.type === 'user/message' && event.source !== 'plugin') {
      const text = String(event.payload.text ?? event.payload.content ?? '').trim();
      if (handle.meta.blank && text) {
        handle.meta.title = text.replace(/\s+/g, ' ').slice(0, 42);
      }
      handle.meta.blank = false;
      handle.meta.messageCount += 1;
      handle.meta.lastPreview = text.slice(0, 96);
      this.saveMetadataIndex();
    } else if (event.type === 'assistant/message') {
      const text = String(event.payload.text ?? '').trim();
      if (text) {
        handle.meta.lastPreview = text.slice(0, 96);
        this.saveMetadataIndex();
      }
    }

    for (const listener of this.eventListeners) {
      listener(event);
    }
    return event;
  }

  /**
   * Synchronous WAL flush with fsync to guarantee crash recovery before side effects.
   */
  flush(sessionId: string): void {
    const handle = this.handles.get(sessionId);
    if (!handle || handle.pendingLines.length === 0) return;
    const logPath = this.getLogPath(sessionId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const data = handle.pendingLines.join('\n') + '\n';
    const fd = fs.openSync(logPath, 'a');
    try {
      fs.writeSync(fd, data, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    handle.pendingLines.length = 0;
  }

  flushAll(): void {
    for (const id of this.handles.keys()) {
      this.flush(id);
    }
  }

  getEvents(sessionId: string): readonly SessionEvent[] {
    return this.ensureHandle(sessionId).events;
  }

  getSurface(sessionId: string): SessionSurface {
    return this.ensureHandle(sessionId).surface;
  }

  getMetadata(sessionId: string): SessionMetadata | undefined {
    const meta = this.metadataMap.get(sessionId);
    return meta ? { ...meta } : undefined;
  }

  updateMetadata(sessionId: string, patch: Partial<SessionMetadata>): SessionMetadata {
    const handle = this.ensureHandle(sessionId);
    Object.assign(handle.meta, patch, { updatedAt: Date.now() });
    if (patch.workspacePath !== undefined) {
      handle.meta.folderName = patch.workspacePath ? path.basename(patch.workspacePath) : null;
    }
    this.metadataMap.set(sessionId, handle.meta);
    this.saveMetadataIndex();
    return { ...handle.meta };
  }

  getDeleteImpact(sessionId: string): { files: Array<{ path: string; kind: 'session_log' | 'spill' | 'attachment'; sizeBytes: number }> } {
    const files: Array<{ path: string; kind: 'session_log' | 'spill' | 'attachment'; sizeBytes: number }> = [];
    const logPath = this.getLogPath(sessionId);
    if (fs.existsSync(logPath)) {
      files.push({
        path: logPath,
        kind: 'session_log',
        sizeBytes: fs.statSync(logPath).size,
      });
    }
    const dataDir = path.dirname(this.sessionsDir);
    const spillsDir = path.join(dataDir, 'spills');
    if (fs.existsSync(spillsDir)) {
      for (const name of fs.readdirSync(spillsDir)) {
        if (name.startsWith(`${sessionId}_`)) {
          const full = path.join(spillsDir, name);
          if (fs.existsSync(full)) {
            files.push({ path: full, kind: 'spill', sizeBytes: fs.statSync(full).size });
          }
        }
      }
    }
    return { files };
  }

  /**
   * Reverts a session back to immediately before a given user/message eventId.
   * Rewrites the JSONL log atomically and rebuilds SessionSurface & Projections cleanly.
   */
  recallFromEvent(sessionId: string, eventId: string): { recalled: boolean; recalledText: string; remainingCount: number } {
    const handle = this.ensureHandle(sessionId);
    const idx = handle.events.findIndex((e) => e.id === eventId);
    if (idx === -1) {
      return { recalled: false, recalledText: '', remainingCount: handle.events.length };
    }
    const targetEv = handle.events[idx]!;
    const recalledText = String(targetEv.payload.text ?? targetEv.payload.content ?? '');

    // Also strip any immediately preceding plugin-injected recall/skill envelope from that same user turn
    let cutIdx = idx;
    while (
      cutIdx > 0 &&
      handle.events[cutIdx - 1]!.type === 'user/message' &&
      handle.events[cutIdx - 1]!.source === 'plugin'
    ) {
      cutIdx--;
    }

    const kept = handle.events.slice(0, cutIdx);
    handle.events.length = 0;
    handle.events.push(...kept);
    handle.pendingLines.length = 0;
    handle.lastSeq = kept.length > 0 ? kept[kept.length - 1]!.seq : 0;

    // Atomic rewrite of JSONL log on disk
    const logPath = this.getLogPath(sessionId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const tmp = `${logPath}.${process.pid}.tmp`;
    const body = kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length > 0 ? '\n' : '');
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, logPath);

    handle.surface.rebuild(kept);
    this.projections.replay(sessionId, kept);

    const userMsgs = kept.filter((e) => e.type === 'user/message' && e.source !== 'plugin');
    handle.meta.messageCount = userMsgs.length;
    handle.meta.blank = userMsgs.length === 0;
    handle.meta.title =
      userMsgs.length > 0
        ? String(userMsgs[0]!.payload.text ?? userMsgs[0]!.payload.content ?? '').slice(0, 42) || '新任务'
        : '新任务';
    const lastVisible = [...kept]
      .reverse()
      .find((e) => e.type === 'assistant/message' || (e.type === 'user/message' && e.source !== 'plugin'));
    handle.meta.lastPreview = lastVisible ? String(lastVisible.payload.text ?? '').slice(0, 96) : '';
    handle.meta.updatedAt = Date.now();
    this.saveMetadataIndex();

    return { recalled: true, recalledText, remainingCount: kept.length };
  }

  deleteSession(sessionId: string): { deleted: boolean; deletedFiles: string[] } {
    const impact = this.getDeleteImpact(sessionId);
    this.handles.delete(sessionId);
    const existed = this.metadataMap.delete(sessionId);
    const deletedFiles: string[] = [];
    for (const f of impact.files) {
      if (fs.existsSync(f.path)) {
        try {
          fs.unlinkSync(f.path);
          deletedFiles.push(f.path);
        } catch {
          // ignore
        }
      }
    }
    this.saveMetadataIndex();
    return { deleted: existed || deletedFiles.length > 0, deletedFiles };
  }

  listSessions(): SessionMetadata[] {
    return Array.from(this.metadataMap.values())
      .map((m) => ({ ...m }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Groups sessions by workspace folder, placing unassigned sessions under "无文件夹"
   * and ensuring explicitly mounted workspaces always appear as collapsible folders.
   */
  listSessionsGrouped(mountedWorkspaces: readonly string[] = []): WorkspaceSessionGroup[] {
    const groups = new Map<string, WorkspaceSessionGroup>();
    const all = this.listSessions();

    // Ensure "无文件夹" group always exists for local empty state rendering
    groups.set('__no_folder__', {
      groupKey: '__no_folder__',
      label: '无文件夹',
      workspacePath: null,
      sessions: [],
    });

    for (const rawWs of mountedWorkspaces) {
      if (!rawWs || !rawWs.trim()) continue;
      const resolved = path.resolve(rawWs.trim());
      const key = resolved.toLowerCase();
      if (!groups.has(key)) {
        groups.set(key, {
          groupKey: key,
          label: path.basename(resolved) || resolved,
          workspacePath: resolved,
          sessions: [],
        });
      }
    }

    for (const meta of all) {
      if (!meta.workspacePath) {
        groups.get('__no_folder__')!.sessions.push(meta);
      } else {
        const resolved = path.resolve(meta.workspacePath);
        const key = resolved.toLowerCase();
        let group = groups.get(key);
        if (!group) {
          group = {
            groupKey: key,
            label: meta.folderName ?? (path.basename(resolved) || resolved),
            workspacePath: resolved,
            sessions: [],
          };
          groups.set(key, group);
        }
        group.sessions.push(meta);
      }
    }

    const result = Array.from(groups.values());
    // Workspace folders first, "无文件夹" alongside cleanly
    return result.sort((a, b) => {
      if (a.groupKey === '__no_folder__') return 1;
      if (b.groupKey === '__no_folder__') return -1;
      return a.label.localeCompare(b.label);
    });
  }

  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }
}
