import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type {
  SessionEvent,
  SessionEventType,
  SessionMetadata,
  SurfaceOp,
  TurnOutlineItem,
  WorkspaceSessionGroup,
} from './types.js';
import { SessionSurface } from './surface.js';
import { ProjectionRegistry } from './projection.js';
import { ContentAddressedBlobStore } from './blob-store.js';

export function isVisibleUserTurnEvent(ev: SessionEvent): boolean {
  return ev.type === 'user/message' && ev.source !== 'plugin' && ev.source !== 'system';
}

function summarizeTurnPrompt(ev: SessionEvent): string {
  const raw =
    typeof ev.payload.text === 'string'
      ? ev.payload.text
      : typeof ev.payload.content === 'string'
        ? ev.payload.content
        : '';
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat) {
    return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
  }
  const atts = Array.isArray(ev.payload.attachments)
    ? (ev.payload.attachments as Array<{ name?: string }>)
    : [];
  if (atts.length > 0) {
    const names = atts
      .map((a) => a?.name)
      .filter((n): n is string => Boolean(n))
      .slice(0, 2)
      .join(', ');
    return names ? `[附件] ${names}` : '[附件]';
  }
  return '…';
}

export function extractTurnOutlineFromEvents(events: readonly SessionEvent[]): TurnOutlineItem[] {
  const out: TurnOutlineItem[] = [];
  for (const ev of events) {
    if (!isVisibleUserTurnEvent(ev)) continue;
    out.push({
      id: ev.id,
      seq: ev.seq,
      index: out.length + 1,
      summary: summarizeTurnPrompt(ev),
      timestamp: ev.timestamp,
    });
  }
  return out;
}

function sliceTailByTurns(
  events: readonly SessionEvent[],
  tailTurns: number
): { startIdx: number; hasEarlierVisible: boolean } {
  const safeTurns = Math.max(1, Math.min(50, Math.round(tailTurns)));
  const turnIndices: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (isVisibleUserTurnEvent(events[i]!)) {
      turnIndices.push(i);
    }
  }
  if (turnIndices.length <= safeTurns) {
    return { startIdx: 0, hasEarlierVisible: false };
  }
  return {
    startIdx: turnIndices[turnIndices.length - safeTurns]!,
    hasEarlierVisible: true,
  };
}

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
  readonly blobs: ContentAddressedBlobStore;
  private readonly sessionsDir: string;
  private readonly metaIndexPath: string;
  private readonly handles = new Map<string, ActiveSessionHandle>();
  private readonly metadataMap = new Map<string, SessionMetadata>();
  private readonly turnOutlineCache = new Map<string, TurnOutlineItem[]>();
  private readonly projections: ProjectionRegistry;
  private readonly eventListeners = new Set<(event: SessionEvent) => void>();

  constructor(dataDir: string, projections: ProjectionRegistry) {
    this.blobs = new ContentAddressedBlobStore(dataDir);
    this.sessionsDir = path.join(dataDir, 'sessions');
    this.metaIndexPath = path.join(this.sessionsDir, 'metadata.json');
    this.projections = projections;
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.loadMetadataIndex();
  }

  hydrateEvent<T extends SessionEvent>(ev: T): T {
    if (!ev?.payload || typeof ev.payload !== 'object') return ev;
    const hydrated = this.blobs.hydrateEventPayload(ev.payload);
    return hydrated === ev.payload ? ev : { ...ev, payload: hydrated };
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
          events.push(this.hydrateEvent(JSON.parse(trimmed) as SessionEvent));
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
          events.push(this.hydrateEvent(JSON.parse(trimmed) as SessionEvent));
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

  /**
   * Round-13 Item 2(1): O(window) Tail-Windowed Async Reader for instant cold session opens.
   * Reads only the trailing byte window of large JSONL logs (>512KB) instead of decoding
   * the entire history from byte 0 on first click.
   */
  async readTailWindowAsync(
    sessionId: string,
    options: { tailEvents?: number; tailTurns?: number } = {}
  ): Promise<{
    events: SessionEvent[];
    hasMoreBefore: boolean;
    oldestSeq: number;
    projection: ReturnType<ProjectionRegistry['getSnapshot']>;
    fromTailScan: boolean;
    turnOutline: TurnOutlineItem[];
    turnOutlineComplete: boolean;
  }> {
    const useTurns = typeof options.tailTurns === 'number' && options.tailTurns > 0;
    const tailTurns = useTurns ? Math.max(1, Math.min(50, Math.round(options.tailTurns!))) : 0;
    const tailLimit = Math.max(20, Math.min(400, Math.round(options.tailEvents ?? 80)));

    // Fast path: full handle already warm in memory -> O(1) tail slice
    const warm = this.handles.get(sessionId);
    if (warm) {
      const fullOutline = extractTurnOutlineFromEvents(warm.events);
      this.turnOutlineCache.set(sessionId, fullOutline);
      if (useTurns) {
        const { startIdx, hasEarlierVisible } = sliceTailByTurns(warm.events, tailTurns);
        const slice = warm.events.slice(startIdx);
        return {
          events: slice,
          hasMoreBefore: hasEarlierVisible,
          oldestSeq: slice[0]?.seq ?? 0,
          projection: this.projections.getSnapshot(sessionId),
          fromTailScan: false,
          turnOutline: fullOutline,
          turnOutlineComplete: true,
        };
      }
      const start = Math.max(0, warm.events.length - tailLimit);
      const slice = warm.events.slice(start);
      return {
        events: slice,
        hasMoreBefore: start > 0,
        oldestSeq: slice[0]?.seq ?? 0,
        projection: this.projections.getSnapshot(sessionId),
        fromTailScan: false,
        turnOutline: fullOutline,
        turnOutlineComplete: true,
      };
    }

    const logPath = this.getLogPath(sessionId);
    let fileSize = 0;
    try {
      const st = await fs.promises.stat(logPath);
      fileSize = st.size;
    } catch {
      return {
        events: [],
        hasMoreBefore: false,
        oldestSeq: 0,
        projection: this.projections.getSnapshot(sessionId),
        fromTailScan: false,
        turnOutline: [],
        turnOutlineComplete: true,
      };
    }

    const SMALL_FILE_THRESHOLD = 512 * 1024;
    if (fileSize <= SMALL_FILE_THRESHOLD) {
      await this.ensureHandleAsync(sessionId);
      const handle = this.handles.get(sessionId);
      const all = handle?.events ?? [];
      const fullOutline = extractTurnOutlineFromEvents(all);
      this.turnOutlineCache.set(sessionId, fullOutline);
      if (useTurns) {
        const { startIdx, hasEarlierVisible } = sliceTailByTurns(all, tailTurns);
        const slice = all.slice(startIdx);
        return {
          events: slice,
          hasMoreBefore: hasEarlierVisible,
          oldestSeq: slice[0]?.seq ?? 0,
          projection: this.projections.getSnapshot(sessionId),
          fromTailScan: false,
          turnOutline: fullOutline,
          turnOutlineComplete: true,
        };
      }
      const start = Math.max(0, all.length - tailLimit);
      const slice = all.slice(start);
      return {
        events: slice,
        hasMoreBefore: start > 0,
        oldestSeq: slice[0]?.seq ?? 0,
        projection: this.projections.getSnapshot(sessionId),
        fromTailScan: false,
        turnOutline: fullOutline,
        turnOutlineComplete: true,
      };
    }

    // Round-13 + Round-26 P0: Progressive tail window (1MB -> 4MB -> 12MB) so even sessions with
    // multi-MB legacy image tool/result lines NEVER force a full 158MB RAM load just to render tail turns!
    const windowSteps = [1024 * 1024, 4 * 1024 * 1024, 12 * 1024 * 1024];
    let parsedTail: SessionEvent[] = [];
    let readStart = 0;

    for (const winBytes of windowSteps) {
      readStart = Math.max(0, fileSize - winBytes);
      const readLen = fileSize - readStart;
      const fh = await fs.promises.open(logPath, 'r');
      const buf = Buffer.allocUnsafe(readLen);
      try {
        await fh.read(buf, 0, readLen, readStart);
      } finally {
        await fh.close();
      }

      const rawText = buf.toString('utf8');
      const rawLines = rawText.split('\n');
      if (readStart > 0 && rawLines.length > 0) {
        rawLines.shift();
      }
      parsedTail = [];
      for (const line of rawLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          parsedTail.push(JSON.parse(trimmed) as SessionEvent);
        } catch {
          // ignore partial line
        }
      }
      if (!useTurns || readStart === 0 || parsedTail.some(isVisibleUserTurnEvent)) {
        break;
      }
    }

    if (useTurns) {
      const tailTurnIndices: number[] = [];
      for (let i = 0; i < parsedTail.length; i++) {
        if (isVisibleUserTurnEvent(parsedTail[i]!)) {
          tailTurnIndices.push(i);
        }
      }
      // If even a 12MB trailing window contained zero user/message boundaries, stream line-by-line
      // keeping ONLY a bounded ring buffer of the last `tailTurns` turns (never loading 158MB into RAM)!
      if (tailTurnIndices.length === 0) {
        const boundedEvents: SessionEvent[] = [];
        const turnPositions: number[] = [];
        const stream = fs.createReadStream(logPath, { encoding: 'utf8' });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of rl) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const ev = JSON.parse(trimmed) as SessionEvent;
              if (isVisibleUserTurnEvent(ev)) {
                turnPositions.push(boundedEvents.length);
                if (turnPositions.length > tailTurns + 1) {
                  const dropCount = turnPositions.shift()!;
                  if (dropCount > 0) {
                    boundedEvents.splice(0, dropCount);
                    for (let k = 0; k < turnPositions.length; k++) {
                      turnPositions[k] = turnPositions[k]! - dropCount;
                    }
                  }
                }
              }
              boundedEvents.push(ev);
            } catch {
              // ignore malformed line
            }
          }
        } finally {
          rl.close();
          stream.destroy();
        }
        const { startIdx, hasEarlierVisible } = sliceTailByTurns(boundedEvents, tailTurns);
        const slice = boundedEvents.slice(startIdx);
        const tailProjection = this.projections.replay(sessionId, slice);
        const cachedOutline = this.turnOutlineCache.get(sessionId);
        return {
          events: slice,
          hasMoreBefore: hasEarlierVisible || readStart > 0,
          oldestSeq: slice[0]?.seq ?? 0,
          projection: tailProjection,
          fromTailScan: true,
          turnOutline: cachedOutline ?? extractTurnOutlineFromEvents(slice),
          turnOutlineComplete: Boolean(cachedOutline) || !hasEarlierVisible,
        };
      }

      let sliceStart = 0;
      let hasMoreBefore = false;
      if (tailTurnIndices.length > tailTurns) {
        sliceStart = tailTurnIndices[tailTurnIndices.length - tailTurns]!;
        hasMoreBefore = true;
      } else if (readStart > 0) {
        // Start cleanly at the first complete user turn inside the tail chunk
        sliceStart = tailTurnIndices[0]!;
        hasMoreBefore = true;
      } else {
        sliceStart = 0;
        hasMoreBefore = false;
      }

      const slice = parsedTail.slice(sliceStart);
      const tailProjection = this.projections.replay(sessionId, parsedTail);
      const cachedOutline = this.turnOutlineCache.get(sessionId);
      const outline = cachedOutline ?? extractTurnOutlineFromEvents(slice);
      return {
        events: slice,
        hasMoreBefore,
        oldestSeq: slice[0]?.seq ?? 0,
        projection: tailProjection,
        fromTailScan: true,
        turnOutline: outline,
        turnOutlineComplete: Boolean(cachedOutline) || !hasMoreBefore,
      };
    }

    const sliceStart = Math.max(0, parsedTail.length - tailLimit);
    const slice = parsedTail.slice(sliceStart);
    const hasMoreBefore = readStart > 0 || sliceStart > 0;
    const tailProjection = this.projections.replay(sessionId, parsedTail);
    const cachedOutline = this.turnOutlineCache.get(sessionId);
    return {
      events: slice,
      hasMoreBefore,
      oldestSeq: slice[0]?.seq ?? 0,
      projection: tailProjection,
      fromTailScan: true,
      turnOutline: cachedOutline ?? extractTurnOutlineFromEvents(slice),
      turnOutlineComplete: Boolean(cachedOutline) || !hasMoreBefore,
    };
  }

  /**
   * Fast full-session Turn Outline extractor for the Floating Turn Minimap.
   * For large cold JSONL files, streams line-by-line and pre-filters `"user/message"`
   * before JSON.parse so bulky tool diffs and base64 blobs are skipped in ~2-5ms.
   */
  async readTurnOutlineAsync(sessionId: string): Promise<TurnOutlineItem[]> {
    const cached = this.turnOutlineCache.get(sessionId);
    if (cached) {
      return cached.map((item) => ({ ...item }));
    }

    const warm = this.handles.get(sessionId);
    if (warm) {
      const outline = extractTurnOutlineFromEvents(warm.events);
      this.turnOutlineCache.set(sessionId, outline);
      return outline.map((item) => ({ ...item }));
    }

    const logPath = this.getLogPath(sessionId);
    if (!fs.existsSync(logPath)) {
      return [];
    }

    const outline: TurnOutlineItem[] = [];
    const stream = fs.createReadStream(logPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line || !line.includes('"user/message"')) continue;
        try {
          const ev = JSON.parse(line) as SessionEvent;
          if (!isVisibleUserTurnEvent(ev)) continue;
          outline.push({
            id: ev.id,
            seq: ev.seq,
            index: outline.length + 1,
            summary: summarizeTurnPrompt(ev),
            timestamp: ev.timestamp,
          });
        } catch {
          // ignore malformed line
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }

    this.turnOutlineCache.set(sessionId, outline);
    return outline.map((item) => ({ ...item }));
  }

  /**
   * Paginated older-history loader strictly before `beforeSeq` (async non-blocking).
   * - Numeric `optionsOrLimit`: legacy raw-event paging (up to N raw events before `beforeSeq`).
   * - Object `{ turns?, targetSeq? }`: Round-14 turn-based paging that guarantees each click
   *   loads complete User-Assistant turns (or jumps straight to `targetSeq` for Minimap navigation).
   */
  async readHistoryPageBeforeAsync(
    sessionId: string,
    beforeSeq: number,
    optionsOrLimit: number | { limit?: number; turns?: number; targetSeq?: number } = 80
  ): Promise<{
    events: SessionEvent[];
    hasMoreBefore: boolean;
    oldestSeq: number;
    loadedTurns: number;
    turnOutline: TurnOutlineItem[];
  }> {
    await this.ensureHandleAsync(sessionId);
    const all = this.handles.get(sessionId)?.events ?? [];
    const fullOutline = extractTurnOutlineFromEvents(all);
    this.turnOutlineCache.set(sessionId, fullOutline);

    // Legacy raw-event limit mode (when called with a number or explicit limit without turns/targetSeq)
    if (
      typeof optionsOrLimit === 'number' ||
      (typeof optionsOrLimit.turns !== 'number' && typeof optionsOrLimit.targetSeq !== 'number')
    ) {
      const rawLimit = typeof optionsOrLimit === 'number' ? optionsOrLimit : (optionsOrLimit.limit ?? 80);
      const safeLimit = Math.max(20, Math.min(400, Math.round(rawLimit)));
      const older = beforeSeq > 0 ? all.filter((e) => e.seq < beforeSeq) : all;
      const start = Math.max(0, older.length - safeLimit);
      const page = older.slice(start);
      return {
        events: page,
        hasMoreBefore: start > 0,
        oldestSeq: page[0]?.seq ?? 0,
        loadedTurns: page.filter(isVisibleUserTurnEvent).length,
        turnOutline: fullOutline,
      };
    }

    // Round-14 Turn-Based Pagination & Direct Turn Jump
    let endIdx = all.length;
    if (beforeSeq > 0) {
      const found = all.findIndex((e) => e.seq >= beforeSeq);
      endIdx = found === -1 ? all.length : found;
    }

    const priorTurnIndices: number[] = [];
    for (let i = 0; i < endIdx; i++) {
      if (isVisibleUserTurnEvent(all[i]!)) {
        priorTurnIndices.push(i);
      }
    }

    // No earlier visible user turns remain before `beforeSeq` -> drain remaining prelude & finish cleanly
    if (priorTurnIndices.length === 0) {
      const page = all.slice(0, endIdx);
      return {
        events: page,
        hasMoreBefore: false,
        oldestSeq: page[0]?.seq ?? 0,
        loadedTurns: 0,
        turnOutline: fullOutline,
      };
    }

    let sliceStart = 0;
    let hasMoreBefore = false;

    if (typeof optionsOrLimit.targetSeq === 'number' && optionsOrLimit.targetSeq > 0) {
      const targetSeq = optionsOrLimit.targetSeq;
      let targetAnchorIdx = priorTurnIndices[0]!;
      for (const idx of priorTurnIndices) {
        if (all[idx]!.seq <= targetSeq) {
          targetAnchorIdx = idx;
        } else {
          break;
        }
      }
      if (targetAnchorIdx === priorTurnIndices[0]!) {
        sliceStart = 0;
        hasMoreBefore = false;
      } else {
        sliceStart = targetAnchorIdx;
        hasMoreBefore = true;
      }
    } else {
      const turnsToLoad = Math.max(1, Math.min(30, Math.round(optionsOrLimit.turns ?? 6)));
      if (priorTurnIndices.length <= turnsToLoad) {
        sliceStart = 0;
        hasMoreBefore = false;
      } else {
        sliceStart = priorTurnIndices[priorTurnIndices.length - turnsToLoad]!;
        hasMoreBefore = true;
      }
    }

    const page = all.slice(sliceStart, endIdx);
    const loadedTurns = page.filter(isVisibleUserTurnEvent).length;
    return {
      events: page,
      hasMoreBefore,
      oldestSeq: page[0]?.seq ?? 0,
      loadedTurns,
      turnOutline: fullOutline,
    };
  }

  async getEventByIdAsync(sessionId: string, eventId: string): Promise<SessionEvent | undefined> {
    await this.ensureHandleAsync(sessionId);
    const all = this.handles.get(sessionId)?.events ?? [];
    const found = all.find((e) => e.id === eventId);
    return found ? this.hydrateEvent(found) : undefined;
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
      timestamp: typeof (input as { timestamp?: number }).timestamp === 'number'
        ? (input as { timestamp?: number }).timestamp!
        : Date.now(),
      type: input.type,
      source: input.source,
      payload: input.payload,
      surfaceOp: input.surfaceOp,
      sourceEventSeqs: input.sourceEventSeqs,
    };

    handle.events.push(event);
    handle.surface.applyEvent(event);
    // Round-28 (OpenCode BlobStore): Externalize >8KB blobs when serializing to disk JSONL
    const diskPayload = this.blobs.externalizeEventPayload(event.type, event.payload);
    const diskEvent = diskPayload === event.payload ? event : { ...event, payload: diskPayload };
    handle.pendingLines.push(JSON.stringify(diskEvent));
    this.projections.applyEvent(event);

    // Update metadata index for user-visible messages
    handle.meta.updatedAt = event.timestamp;
    if (isVisibleUserTurnEvent(event)) {
      const cachedOutline = this.turnOutlineCache.get(sessionId);
      if (cachedOutline) {
        cachedOutline.push({
          id: event.id,
          seq: event.seq,
          index: cachedOutline.length + 1,
          summary: summarizeTurnPrompt(event),
          timestamp: event.timestamp,
        });
      }
    }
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
  recallFromEvent(
    sessionId: string,
    eventId: string
  ): {
    recalled: boolean;
    recalledText: string;
    remainingCount: number;
    snapshotTreeBefore?: string;
  } {
    const handle = this.ensureHandle(sessionId);
    const idx = handle.events.findIndex((e) => e.id === eventId);
    if (idx === -1) {
      return { recalled: false, recalledText: '', remainingCount: handle.events.length };
    }
    const targetEv = handle.events[idx]!;
    const recalledText = String(targetEv.payload.text ?? targetEv.payload.content ?? '');
    const snapshotTreeBefore =
      typeof targetEv.payload.snapshotTreeBefore === 'string' &&
      /^[0-9a-f]{40}$/i.test(targetEv.payload.snapshotTreeBefore)
        ? targetEv.payload.snapshotTreeBefore
        : undefined;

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

    // Atomic rewrite of JSONL log on disk (re-externalizing heavy blobs)
    const logPath = this.getLogPath(sessionId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const tmp = `${logPath}.${process.pid}.tmp`;
    const body =
      kept
        .map((e) => {
          const dp = this.blobs.externalizeEventPayload(e.type, e.payload);
          return JSON.stringify(dp === e.payload ? e : { ...e, payload: dp });
        })
        .join('\n') + (kept.length > 0 ? '\n' : '');
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, logPath);

    handle.surface.rebuild(kept);
    this.projections.replay(sessionId, kept);
    this.turnOutlineCache.delete(sessionId);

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

    return { recalled: true, recalledText, remainingCount: kept.length, snapshotTreeBefore };
  }

  /**
   * Round-31 P1 (Model Switch Divider — Non-Payload Persisted Event with Consecutive Deduplication):
   * - Skips blank sessions (0 visible user/assistant messages).
   * - If the user switches models repeatedly (A -> B -> C) before sending a new message,
   *   updates the trailing `model/switch` event in-place instead of stacking duplicate dividers.
   * - Never enters `SessionSurface` conversation messages sent to the LLM API.
   */
  recordOrMergeModelSwitch(
    sessionId: string,
    payload: {
      providerId: string;
      modelId: string;
      modelName: string;
      reasoningEffort?: string;
      supportsReasoning?: boolean;
    }
  ): { event: SessionEvent; updated: boolean } | null {
    const handle = this.ensureHandle(sessionId);
    const hasConversation = handle.events.some(
      (e) =>
        isVisibleUserTurnEvent(e) ||
        (e.type === 'assistant/message' && !(e.source === 'system' && e.payload?.error))
    );
    if (!hasConversation) return null;

    // Inspect trailing visible event (skipping internal book-keeping events like turn/end, step/start)
    let trailingSwitchIdx = -1;
    let lastTurnConfig: { providerId?: string; modelId?: string; reasoningEffort?: string } | null = null;
    for (let i = handle.events.length - 1; i >= 0; i--) {
      const ev = handle.events[i]!;
      if (ev.type === 'model/switch') {
        trailingSwitchIdx = i;
        break;
      }
      if (ev.type === 'user/message' && isVisibleUserTurnEvent(ev)) {
        break;
      }
      if (ev.type === 'assistant/message') {
        break;
      }
    }

    // Find the last executed turn config to avoid emitting a no-op switch divider
    for (let i = handle.events.length - 1; i >= 0; i--) {
      const ev = handle.events[i]!;
      if (ev.type === 'turn/start') {
        lastTurnConfig = {
          providerId: typeof ev.payload?.providerId === 'string' ? ev.payload.providerId : undefined,
          modelId: typeof ev.payload?.modelId === 'string' ? ev.payload.modelId : undefined,
          reasoningEffort:
            typeof ev.payload?.reasoningEffort === 'string' ? ev.payload.reasoningEffort : undefined,
        };
        break;
      }
    }

    const effPrevProvider = lastTurnConfig?.providerId ?? handle.meta.providerId;
    const effPrevModel = lastTurnConfig?.modelId ?? handle.meta.modelId;
    const effPrevEffort = lastTurnConfig?.reasoningEffort ?? handle.meta.reasoningEffort ?? 'off';
    const supportsReasoning = payload.supportsReasoning !== false;
    const nextEffort = supportsReasoning ? (payload.reasoningEffort ?? 'off') : 'off';
    const normalizedPrevEffort = supportsReasoning ? effPrevEffort : 'off';
    const matchesPreviousTurn =
      effPrevProvider === payload.providerId &&
      effPrevModel === payload.modelId &&
      normalizedPrevEffort === nextEffort;

    if (trailingSwitchIdx !== -1) {
      // Round-34 P1: If user switched away and back to the previous turn's model/effort before sending,
      // remove the stale trailing divider cleanly so zero redundant divider remains!
      if (matchesPreviousTurn) {
        handle.events.splice(trailingSwitchIdx, 1);
        this.flush(sessionId);
        const logPath = this.getLogPath(sessionId);
        const serialized =
          handle.events
            .map((e) => {
              const diskPayload = this.blobs.externalizeEventPayload(e.type, e.payload);
              const diskEv = diskPayload === e.payload ? e : { ...e, payload: diskPayload };
              return JSON.stringify(diskEv);
            })
            .join('\n') + (handle.events.length > 0 ? '\n' : '');
        const tmpPath = `${logPath}.tmp`;
        fs.writeFileSync(tmpPath, serialized, 'utf8');
        fs.renameSync(tmpPath, logPath);
        return null;
      }

      const existing = handle.events[trailingSwitchIdx]!;
      const nextPayload = {
        providerId: payload.providerId,
        modelId: payload.modelId,
        modelName: payload.modelName,
        reasoningEffort: nextEffort,
        supportsReasoning,
      };
      if (
        existing.payload?.providerId === nextPayload.providerId &&
        existing.payload?.modelId === nextPayload.modelId &&
        existing.payload?.reasoningEffort === nextPayload.reasoningEffort
      ) {
        return null;
      }
      const updatedEvent: SessionEvent = {
        ...existing,
        timestamp: Date.now(),
        payload: nextPayload,
      };
      handle.events[trailingSwitchIdx] = updatedEvent;
      // Atomically persist the merged trailing switch event on disk
      this.flush(sessionId);
      const logPath = this.getLogPath(sessionId);
      const serialized =
        handle.events
          .map((e) => {
            const diskPayload = this.blobs.externalizeEventPayload(e.type, e.payload);
            const diskEv = diskPayload === e.payload ? e : { ...e, payload: diskPayload };
            return JSON.stringify(diskEv);
          })
          .join('\n') + (handle.events.length > 0 ? '\n' : '');
      const tmpPath = `${logPath}.tmp`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, logPath);
      handle.meta.updatedAt = updatedEvent.timestamp;
      this.saveMetadataIndex();
      return { event: updatedEvent, updated: true };
    }

    if (matchesPreviousTurn) {
      return null;
    }

    const event = this.append(sessionId, {
      type: 'model/switch',
      source: 'system',
      payload: {
        providerId: payload.providerId,
        modelId: payload.modelId,
        modelName: payload.modelName,
        reasoningEffort: nextEffort,
        supportsReasoning,
      },
    });
    this.flush(sessionId);
    return { event, updated: false };
  }

  /**
   * Round-28 (OpenCode-inspired Session Fork):
   * Creates a branched session copying all persisted events up through `upToEventId` (inclusive),
   * enabling non-destructive exploration from any historical turn without altering the original thread.
   */
  forkFromEvent(sourceSessionId: string, upToEventId?: string): SessionMetadata {
    const srcHandle = this.ensureHandle(sourceSessionId);
    let endIdx = srcHandle.events.length;
    if (upToEventId) {
      const hitIdx = srcHandle.events.findIndex((e) => e.id === upToEventId);
      if (hitIdx !== -1) {
        // Include the target user turn plus any subsequent events up to (not including) the next visible user turn
        endIdx = hitIdx + 1;
        while (endIdx < srcHandle.events.length && !isVisibleUserTurnEvent(srcHandle.events[endIdx]!)) {
          endIdx++;
        }
      }
    }

    const baseTitle = srcHandle.meta.title || '新任务';
    const forkedMeta = this.createSession({
      workspacePath: srcHandle.meta.workspacePath,
      title: `${baseTitle.slice(0, 34)} (分支)`,
      reuseBlank: false,
      providerId: srcHandle.meta.providerId,
      modelId: srcHandle.meta.modelId,
      reasoningEffort: srcHandle.meta.reasoningEffort,
    });

    const slice = srcHandle.events.slice(0, endIdx);
    for (const ev of slice) {
      if (ev.type === 'session/created') continue;
      this.append(forkedMeta.id, {
        type: ev.type,
        source: ev.source,
        payload: structuredClone(ev.payload),
        surfaceOp: ev.surfaceOp,
        sourceEventSeqs: ev.sourceEventSeqs,
      });
    }
    this.flush(forkedMeta.id);
    return this.updateMetadata(forkedMeta.id, {
      title: `${baseTitle.slice(0, 34)} (分支)`,
      userRenamed: true,
    });
  }

  /**
   * Round-28 (OpenCode-inspired Orphan Tool Call Reconciliation):
   * Repairs sessions interrupted by crashes/hard restarts where a persisted `tool/call` lacks
   * a paired `tool/result`, preventing upstream API tool_call_id pairing errors on resume.
   */
  reconcileOrphanToolCalls(sessionId: string): string[] {
    const handle = this.ensureHandle(sessionId);
    const resolvedIds = new Set<string>();
    for (const ev of handle.events) {
      if (ev.type === 'tool/result' && typeof ev.payload?.toolCallId === 'string') {
        resolvedIds.add(ev.payload.toolCallId);
      }
    }

    const orphans: Array<{ id: string; name: string }> = [];
    for (const ev of handle.events) {
      if (ev.type === 'tool/call' && typeof ev.payload?.toolCallId === 'string') {
        const cid = ev.payload.toolCallId;
        if (!resolvedIds.has(cid)) {
          resolvedIds.add(cid);
          orphans.push({
            id: cid,
            name: String(ev.payload.toolName ?? 'tool'),
          });
        }
      }
    }

    if (orphans.length === 0) return [];
    for (const o of orphans) {
      this.append(sessionId, {
        type: 'tool/result',
        source: 'system',
        payload: {
          toolCallId: o.id,
          toolName: o.name,
          ok: false,
          isError: true,
          content: 'ABORTED_ON_RESTART: Previous process terminated before this tool call completed.',
          resultCard: {
            kind: 'generic',
            title: o.name,
            status: 'error',
            summary: 'ABORTED_ON_RESTART',
          },
        },
      });
    }
    this.flush(sessionId);
    return orphans.map((o) => o.id);
  }

  deleteSession(sessionId: string): { deleted: boolean; deletedFiles: string[] } {
    const impact = this.getDeleteImpact(sessionId);
    this.handles.delete(sessionId);
    this.turnOutlineCache.delete(sessionId);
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
