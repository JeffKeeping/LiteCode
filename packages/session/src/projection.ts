import type { ProjectionDef, ProjectionSnapshot, SessionEvent } from './types.js';

/**
 * Pure-function ProjectionRegistry with Object.is zero-overhead change detection
 * delivering consistent { asOfSeq, values } snapshots to UI subscribers.
 */
export class ProjectionRegistry {
  private readonly defs = new Map<string, ProjectionDef<any>>();
  private readonly states = new Map<string, Record<string, unknown>>();
  private readonly seqs = new Map<string, number>();
  private readonly listeners = new Set<(snapshot: ProjectionSnapshot, changedKeys: string[]) => void>();

  register<TState>(def: ProjectionDef<TState>): () => void {
    this.defs.set(def.key, def);
    for (const [sessionId, bucket] of this.states.entries()) {
      if (!(def.key in bucket)) {
        bucket[def.key] = def.init();
      }
      this.states.set(sessionId, bucket);
    }
    return () => {
      this.defs.delete(def.key);
    };
  }

  private ensureSession(sessionId: string): Record<string, unknown> {
    let bucket = this.states.get(sessionId);
    if (!bucket) {
      bucket = {};
      for (const [key, def] of this.defs.entries()) {
        bucket[key] = def.init();
      }
      this.states.set(sessionId, bucket);
      this.seqs.set(sessionId, 0);
    }
    return bucket;
  }

  applyEvent(event: SessionEvent): string[] {
    const bucket = this.ensureSession(event.sessionId);
    const changedKeys: string[] = [];

    for (const [key, def] of this.defs.entries()) {
      const prev = bucket[key];
      const next = def.apply(prev, event);
      if (!Object.is(prev, next)) {
        if (def.validate && !def.validate(next)) {
          throw new Error(`Projection "${key}" produced invalid state at seq ${event.seq}`);
        }
        bucket[key] = next;
        changedKeys.push(key);
      }
    }

    this.seqs.set(event.sessionId, event.seq);
    if (changedKeys.length > 0) {
      const snap = this.getSnapshot(event.sessionId);
      for (const fn of this.listeners) {
        fn(snap, changedKeys);
      }
    }
    return changedKeys;
  }

  replay(sessionId: string, events: readonly SessionEvent[]): ProjectionSnapshot {
    const bucket: Record<string, unknown> = {};
    for (const [key, def] of this.defs.entries()) {
      bucket[key] = def.init();
    }
    let lastSeq = 0;
    for (const ev of events) {
      for (const [key, def] of this.defs.entries()) {
        bucket[key] = def.apply(bucket[key], ev);
      }
      lastSeq = ev.seq;
    }
    this.states.set(sessionId, bucket);
    this.seqs.set(sessionId, lastSeq);
    return this.getSnapshot(sessionId);
  }

  getSnapshot(sessionId: string): ProjectionSnapshot {
    const bucket = this.ensureSession(sessionId);
    return {
      sessionId,
      asOfSeq: this.seqs.get(sessionId) ?? 0,
      values: { ...bucket },
    };
  }

  /**
   * Round-37 Item 3: Immediately synchronizes live tokenMeter denominator & utilization
   * when the user switches a model's active context window tier from the composer flyout.
   */
  updateTokenMeterContextWindow(sessionId: string, contextWindow: number): boolean {
    if (!sessionId || !Number.isFinite(contextWindow) || contextWindow <= 0) return false;
    const bucket = this.ensureSession(sessionId);
    const prev = bucket.tokenMeter as TokenMeterState | undefined;
    if (!prev) return false;
    const nextCtx = Math.round(contextWindow);
    const nextUtil = nextCtx > 0 ? Math.min(1, prev.inputTokens / nextCtx) : 0;
    if (prev.contextWindow === nextCtx && prev.utilization === nextUtil) return false;
    bucket.tokenMeter = {
      ...prev,
      contextWindow: nextCtx,
      utilization: nextUtil,
    };
    const snap = this.getSnapshot(sessionId);
    for (const fn of this.listeners) {
      fn(snap, ['tokenMeter']);
    }
    return true;
  }

  subscribe(fn: (snapshot: ProjectionSnapshot, changedKeys: string[]) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export interface TodoItem {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ContextBreakdownState {
  systemPromptTokens: number;
  toolDefinitionTokens: number;
  messageTokens: number;
}

export interface TokenMeterState {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  contextWindow: number;
  utilization: number;
  compactionCount: number;
  breakdown?: ContextBreakdownState;
}

export interface SubagentSummary {
  id: string;
  kind: 'fork' | 'spawn' | 'goal' | 'workflow' | 'ralph';
  role: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  worktreePath?: string;
  lastReport?: string;
  updatedAt: number;
}

export interface PermissionViewState {
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'ask' | 'never';
  planMode: boolean;
  autoFastPath?: boolean;
  preset: 'strict' | 'review' | 'full' | 'custom';
}

export interface PendingApprovalItem {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  summary: string;
  argsPreview: unknown;
  requestedMode?: string;
  justification?: string;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  createdAt: number;
}

export interface RecordedDiffItem {
  path: string;
  before: string;
  after: string;
  timestamp: number;
}

export interface InboxQueueState {
  followup: Array<{ id: string; text: string; createdAt: number }>;
  steer: Array<{ id: string; text: string; createdAt: number }>;
}

export function normalizeTodoStatus(raw: unknown): TodoItem['status'] {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished' || s === 'checked') {
    return 'done';
  }
  if (
    s === 'in_progress' ||
    s === 'in-progress' ||
    s === 'inprogress' ||
    s === 'active' ||
    s === 'running' ||
    s === 'working'
  ) {
    return 'in_progress';
  }
  return 'pending';
}

export function applyTodoUpdatePayload(
  prev: readonly TodoItem[],
  payload: Record<string, unknown>
): TodoItem[] {
  const rawList = Array.isArray(payload.todos) ? payload.todos : null;
  if (!rawList) return [...prev];

  const mergeRequested = payload.merge === true || payload.mode === 'merge';
  const isPartialDelta =
    mergeRequested ||
    (prev.length > 0 &&
      rawList.length > 0 &&
      rawList.every(
        (item: any) =>
          item &&
          typeof item.id === 'string' &&
          prev.some((existing) => existing.id === item.id) &&
          (typeof item.text !== 'string' || !item.text.trim())
      ));

  if (isPartialDelta) {
    const byId = new Map<string, TodoItem>(prev.map((item) => [item.id, { ...item }]));
    const order = prev.map((item) => item.id);
    for (let i = 0; i < rawList.length; i++) {
      const raw = rawList[i] as any;
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id ?? `todo_${i + 1}`);
      const existing = byId.get(id);
      const text =
        typeof raw.text === 'string' && raw.text.trim()
          ? raw.text.trim()
          : (existing?.text ?? id);
      const status =
        raw.status !== undefined
          ? normalizeTodoStatus(raw.status)
          : (existing?.status ?? 'pending');
      byId.set(id, { id, text, status });
      if (!order.includes(id)) order.push(id);
    }
    return order.map((id) => byId.get(id)!).filter(Boolean);
  }

  return rawList
    .filter((raw: any) => raw && typeof raw === 'object')
    .map((raw: any, idx: number) => ({
      id: String(raw.id ?? `todo_${idx + 1}`),
      text: String(raw.text ?? raw.content ?? raw.title ?? `Step ${idx + 1}`).trim(),
      status: normalizeTodoStatus(raw.status),
    }))
    .filter((item) => item.text.length > 0);
}

/**
 * Registers the standard Lite Code projections consumed by the desktop Inspector & UI.
 */
export function registerDefaultProjections(registry: ProjectionRegistry): void {
  registry.register<TodoItem[]>({
    key: 'todos',
    init: () => [],
    apply: (state, ev) => {
      // Round-16 Item 2 (P1): Strict Turn-Scoped Todo Lifecycle Isolation.
      // Starting a new user turn immediately archives/clears prior turn's todos so finished checklists
      // NEVER resurrect when the user starts a new conversation turn. Only explicit `todo_write`
      // inside the new turn re-populates active todos. (Mid-turn steered messages keep current todos.)
      if (
        ev.type === 'turn/start' ||
        (ev.type === 'user/message' &&
          ev.source !== 'plugin' &&
          ev.source !== 'system' &&
          ev.payload.steered !== true)
      ) {
        return state.length === 0 ? state : [];
      }
      if (ev.type === 'todo/update' && Array.isArray(ev.payload.todos)) {
        return applyTodoUpdatePayload(state, ev.payload);
      }
      return state;
    },
  });

  registry.register<TokenMeterState>({
    key: 'tokenMeter',
    init: () => ({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      contextWindow: 128_000,
      utilization: 0,
      compactionCount: 0,
    }),
    apply: (state, ev) => {
      if (ev.type === 'assistant/message' && ev.payload.usage) {
        const u = ev.payload.usage as Partial<TokenMeterState>;
        const contextWindow = u.contextWindow ?? state.contextWindow;
        const inputTokens = u.inputTokens ?? state.inputTokens;
        const outputTokens = u.outputTokens ?? state.outputTokens;
        const cachedTokens = u.cachedTokens ?? state.cachedTokens;
        const breakdown = u.breakdown ?? state.breakdown;
        return {
          inputTokens,
          outputTokens,
          cachedTokens,
          contextWindow,
          utilization: contextWindow > 0 ? Math.min(1, inputTokens / contextWindow) : 0,
          compactionCount: state.compactionCount,
          breakdown,
        };
      }
      // Only real L2 (AutoCompact / Hot-Swap) & L3 (Emergency Compaction) summary events count as compactions.
      // L1 zero-model-cost microcompact (`compaction/prune`) is an internal memory optimization and must NOT increment compactionCount.
      if (ev.type === 'compaction/summary') {
        const nextTokens =
          typeof ev.payload.estimatedTokensAfter === 'number'
            ? ev.payload.estimatedTokensAfter
            : Math.floor(state.inputTokens * 0.45);
        return {
          ...state,
          inputTokens: nextTokens,
          utilization: state.contextWindow > 0 ? Math.min(1, nextTokens / state.contextWindow) : 0,
          compactionCount: state.compactionCount + 1,
        };
      }
      return state;
    },
  });

  registry.register<SubagentSummary[]>({
    key: 'subagents',
    init: () => [],
    apply: (state, ev) => {
      if (ev.type !== 'subagent/update') return state;
      const incoming = ev.payload as unknown as SubagentSummary;
      if (!incoming?.id) return state;
      const idx = state.findIndex((s) => s.id === incoming.id);
      if (idx === -1) return [...state, incoming];
      const next = state.slice();
      next[idx] = { ...state[idx]!, ...incoming };
      return next;
    },
  });

  registry.register<PermissionViewState>({
    key: 'permissions',
    init: () => ({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'ask',
      planMode: false,
      autoFastPath: true,
      preset: 'review',
    }),
    apply: (state, ev) => {
      let next = state;
      if (ev.type === 'sandbox/mode' && typeof ev.payload.mode === 'string') {
        next = { ...next, sandboxMode: ev.payload.mode as PermissionViewState['sandboxMode'] };
      } else if (ev.type === 'approval/policy' && typeof ev.payload.policy === 'string') {
        next = {
          ...next,
          approvalPolicy: ev.payload.policy as PermissionViewState['approvalPolicy'],
          ...(typeof ev.payload.autoFastPath === 'boolean'
            ? { autoFastPath: ev.payload.autoFastPath }
            : {}),
        };
      } else if (ev.type === 'plan/mode' && typeof ev.payload.enabled === 'boolean') {
        next = { ...next, planMode: ev.payload.enabled };
      } else {
        return state;
      }
      const preset =
        next.sandboxMode === 'workspace-write' && next.approvalPolicy === 'ask'
          ? next.autoFastPath === false
            ? 'strict'
            : 'review'
          : next.sandboxMode === 'danger-full-access' && next.approvalPolicy === 'never'
            ? 'full'
            : 'custom';
      return { ...next, preset };
    },
  });

  registry.register<PendingApprovalItem[]>({
    key: 'pendingApprovals',
    init: () => [],
    apply: (state, ev) => {
      if (ev.type === 'approval/request') {
        const item = ev.payload as unknown as PendingApprovalItem;
        if (!item?.requestId) return state;
        return [...state.filter((a) => a.requestId !== item.requestId), item];
      }
      if (ev.type === 'approval/decision') {
        const id = String(ev.payload.requestId ?? '');
        return state.filter((a) => a.requestId !== id);
      }
      return state;
    },
  });

  registry.register<RecordedDiffItem[]>({
    key: 'diffs',
    init: () => [],
    apply: (state, ev) => {
      if (ev.type === 'diff/recorded') {
        const item = ev.payload as unknown as RecordedDiffItem;
        if (!item?.path) return state;
        return [...state.filter((d) => d.path !== item.path), item];
      }
      return state;
    },
  });

  registry.register<InboxQueueState>({
    key: 'inbox',
    init: () => ({ followup: [], steer: [] }),
    apply: (state, ev) => {
      if (ev.type === 'agent/inbox/spliced') {
        return {
          followup: Array.isArray(ev.payload.followup) ? (ev.payload.followup as InboxQueueState['followup']) : state.followup,
          steer: Array.isArray(ev.payload.steer) ? (ev.payload.steer as InboxQueueState['steer']) : state.steer,
        };
      }
      return state;
    },
  });
}
