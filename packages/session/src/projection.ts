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

export interface TokenMeterState {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  contextWindow: number;
  utilization: number;
  compactionCount: number;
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
  preset: 'review' | 'full' | 'custom';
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

/**
 * Registers the standard Lite Agent projections consumed by the desktop Inspector & UI.
 */
export function registerDefaultProjections(registry: ProjectionRegistry): void {
  registry.register<TodoItem[]>({
    key: 'todos',
    init: () => [],
    apply: (state, ev) => {
      if (ev.type === 'todo/update' && Array.isArray(ev.payload.todos)) {
        return ev.payload.todos as TodoItem[];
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
        return {
          inputTokens,
          outputTokens,
          cachedTokens,
          contextWindow,
          utilization: contextWindow > 0 ? Math.min(1, inputTokens / contextWindow) : 0,
          compactionCount: state.compactionCount,
        };
      }
      if (ev.type === 'compaction/summary' || ev.type === 'compaction/prune') {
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
      preset: 'review',
    }),
    apply: (state, ev) => {
      let next = state;
      if (ev.type === 'sandbox/mode' && typeof ev.payload.mode === 'string') {
        next = { ...next, sandboxMode: ev.payload.mode as PermissionViewState['sandboxMode'] };
      } else if (ev.type === 'approval/policy' && typeof ev.payload.policy === 'string') {
        next = { ...next, approvalPolicy: ev.payload.policy as PermissionViewState['approvalPolicy'] };
      } else if (ev.type === 'plan/mode' && typeof ev.payload.enabled === 'boolean') {
        next = { ...next, planMode: ev.payload.enabled };
      } else {
        return state;
      }
      const preset =
        next.sandboxMode === 'workspace-write' && next.approvalPolicy === 'ask'
          ? 'review'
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
