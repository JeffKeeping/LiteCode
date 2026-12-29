import { useCallback, useSyncExternalStore } from 'react';
import type { LiveSessionStream, StreamingEditState } from '../types';

export interface RetryWaitState {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  retryAtMs: number;
  reason: string;
}

export interface LiveSessionState {
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
  thinking: string;
  text: string;
  streamingEdits?: Record<string, StreamingEditState>;
  retryWait?: RetryWaitState | null;
}

export interface LiveTimerSnapshot {
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
}

export const EMPTY_LIVE_STATE: LiveSessionState = Object.freeze({
  running: false,
  startedAt: null,
  lastDurationMs: null,
  tokensPerSec: null,
  thinking: '',
  text: '',
  streamingEdits: undefined,
  retryWait: null,
});

export const EMPTY_TIMER_SNAPSHOT: LiveTimerSnapshot = Object.freeze({
  running: false,
  startedAt: null,
  lastDurationMs: null,
  tokensPerSec: null,
});

const STREAM_COMMIT_INTERVAL_MS = 36;

function takeAdaptiveSmoothChunk(raw: string): { chunk: string; rest: string } {
  const len = raw.length;
  if (len <= 0) return { chunk: '', rest: '' };
  let count: number;
  if (len <= 10) count = Math.min(len, 3);
  else if (len <= 48) count = Math.ceil(len / 5);
  else if (len <= 200) count = Math.ceil(len / 3.5);
  else count = Math.ceil(len / 2);

  if (count < len) {
    const code = raw.charCodeAt(count - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      count += 1;
    }
  }
  return {
    chunk: raw.slice(0, count),
    rest: raw.slice(count),
  };
}

/**
 * Round-26 P0 (Zero Full-App Re-Render Storm):
 * Isolated external store for high-frequency streaming text/thinking/timer/throughput state.
 * Subscribed strictly by leaf components (`LiveTurnTail`, `PinnedExecutionTimer`, and boolean `running`),
 * so 36ms streaming updates trigger ZERO re-renders of `App`, `Sidebar`, `TitleBar`, `PromptComposer`,
 * `SettingsModal`, or any historical message row!
 */
class LiveStreamStore {
  private readonly states = new Map<string, LiveSessionState>();
  private readonly timerSnapshots = new Map<string, LiveTimerSnapshot>();
  private readonly streamListeners = new Map<string, Set<() => void>>();
  private readonly timerListeners = new Map<string, Set<() => void>>();
  private readonly runningListeners = new Map<string, Set<() => void>>();

  private readonly pendingDeltas = new Map<string, { thinking: string; text: string }>();
  private rafId: number | null = null;
  private bgDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private rafWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCommitAt = 0;

  getState(sessionId: string | null): LiveSessionState {
    if (!sessionId) return EMPTY_LIVE_STATE;
    return this.states.get(sessionId) ?? EMPTY_LIVE_STATE;
  }

  getTimerSnapshot(sessionId: string | null): LiveTimerSnapshot {
    if (!sessionId) return EMPTY_TIMER_SNAPSHOT;
    return this.timerSnapshots.get(sessionId) ?? EMPTY_TIMER_SNAPSHOT;
  }

  isRunning(sessionId: string | null): boolean {
    if (!sessionId) return false;
    return Boolean(this.states.get(sessionId)?.running);
  }

  hasPendingDeltas(sessionId?: string): boolean {
    if (sessionId) return this.pendingDeltas.has(sessionId);
    return this.pendingDeltas.size > 0;
  }

  subscribeStream(sessionId: string | null, cb: () => void): () => void {
    if (!sessionId) return () => {};
    let set = this.streamListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.streamListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.streamListeners.delete(sessionId);
    };
  }

  subscribeTimer(sessionId: string | null, cb: () => void): () => void {
    if (!sessionId) return () => {};
    let set = this.timerListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.timerListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.timerListeners.delete(sessionId);
    };
  }

  subscribeRunning(sessionId: string | null, cb: () => void): () => void {
    if (!sessionId) return () => {};
    let set = this.runningListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.runningListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.runningListeners.delete(sessionId);
    };
  }

  private emitSet(map: Map<string, Set<() => void>>, sessionId: string): void {
    const set = map.get(sessionId);
    if (!set || set.size === 0) return;
    for (const cb of Array.from(set)) {
      cb();
    }
  }

  private updateState(
    sessionId: string,
    updater: (cur: LiveSessionState) => LiveSessionState | null
  ): void {
    const prev = this.states.get(sessionId) ?? EMPTY_LIVE_STATE;
    const next = updater(prev);
    if (!next || next === prev) return;
    this.states.set(sessionId, next);

    const runningChanged = prev.running !== next.running;
    const timerChanged =
      runningChanged ||
      prev.startedAt !== next.startedAt ||
      prev.lastDurationMs !== next.lastDurationMs ||
      prev.tokensPerSec !== next.tokensPerSec;
    const streamChanged =
      runningChanged ||
      prev.thinking !== next.thinking ||
      prev.text !== next.text ||
      prev.streamingEdits !== next.streamingEdits ||
      prev.retryWait !== next.retryWait;

    if (timerChanged) {
      this.timerSnapshots.set(sessionId, {
        running: next.running,
        startedAt: next.startedAt,
        lastDurationMs: next.lastDurationMs,
        tokensPerSec: next.tokensPerSec,
      });
      this.emitSet(this.timerListeners, sessionId);
    }
    if (runningChanged) {
      this.emitSet(this.runningListeners, sessionId);
    }
    if (streamChanged) {
      this.emitSet(this.streamListeners, sessionId);
    }
  }

  stopSchedulers(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.bgDrainTimer !== null) {
      clearTimeout(this.bgDrainTimer);
      this.bgDrainTimer = null;
    }
    if (this.rafWatchdogTimer !== null) {
      clearTimeout(this.rafWatchdogTimer);
      this.rafWatchdogTimer = null;
    }
  }

  clearAllPending(): void {
    this.stopSchedulers();
    this.pendingDeltas.clear();
  }

  dropPendingDeltas(sessionId: string): void {
    this.pendingDeltas.delete(sessionId);
    if (this.pendingDeltas.size === 0) {
      this.stopSchedulers();
    }
  }

  flushPendingDeltas(onlySessionId?: string): void {
    if (!onlySessionId) {
      this.stopSchedulers();
    }
    if (this.pendingDeltas.size === 0) return;

    const batch: Array<[string, { thinking: string; text: string }]> = [];
    if (onlySessionId) {
      const slot = this.pendingDeltas.get(onlySessionId);
      if (slot) {
        batch.push([onlySessionId, slot]);
        this.pendingDeltas.delete(onlySessionId);
      }
      if (this.pendingDeltas.size === 0) {
        this.stopSchedulers();
      }
    } else {
      for (const entry of this.pendingDeltas.entries()) {
        batch.push(entry);
      }
      this.pendingDeltas.clear();
    }

    for (const [sid, delta] of batch) {
      if (!delta.thinking && !delta.text) continue;
      this.updateState(sid, (cur) => ({
        ...cur,
        running: true,
        thinking: delta.thinking ? cur.thinking + delta.thinking : cur.thinking,
        text: delta.text ? cur.text + delta.text : cur.text,
        retryWait: null,
      }));
    }
  }

  enqueueDelta(sessionId: string, kind: 'thinking' | 'text', chunk: string): void {
    if (!chunk) return;
    let slot = this.pendingDeltas.get(sessionId);
    if (!slot) {
      slot = { thinking: '', text: '' };
      this.pendingDeltas.set(sessionId, slot);
    }
    if (kind === 'thinking') slot.thinking += chunk;
    else slot.text += chunk;
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.pendingDeltas.size === 0) return;

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      if (this.bgDrainTimer === null) {
        this.bgDrainTimer = setTimeout(() => {
          this.bgDrainTimer = null;
          this.flushPendingDeltas();
        }, 120);
      }
      return;
    }

    if (this.rafId !== null) return;

    const armWatchdog = () => {
      if (this.rafWatchdogTimer !== null) clearTimeout(this.rafWatchdogTimer);
      this.rafWatchdogTimer = setTimeout(() => {
        this.rafWatchdogTimer = null;
        if (this.pendingDeltas.size > 0) {
          this.flushPendingDeltas();
        }
      }, 250);
    };

    const stepFrame = (frameNow: number) => {
      this.rafId = null;
      if (this.rafWatchdogTimer !== null) {
        clearTimeout(this.rafWatchdogTimer);
        this.rafWatchdogTimer = null;
      }
      if (this.pendingDeltas.size === 0) return;

      if (frameNow - this.lastCommitAt < STREAM_COMMIT_INTERVAL_MS) {
        this.rafId = requestAnimationFrame(stepFrame);
        armWatchdog();
        return;
      }
      this.lastCommitAt = frameNow;

      for (const [sid, slot] of Array.from(this.pendingDeltas.entries())) {
        let tChunk = '';
        let xChunk = '';
        if (slot.thinking.length > 0) {
          const res = takeAdaptiveSmoothChunk(slot.thinking);
          tChunk = res.chunk;
          slot.thinking = res.rest;
        }
        if (slot.text.length > 0) {
          const res = takeAdaptiveSmoothChunk(slot.text);
          xChunk = res.chunk;
          slot.text = res.rest;
        }
        if (!slot.thinking && !slot.text) {
          this.pendingDeltas.delete(sid);
        }
        if (tChunk || xChunk) {
          this.updateState(sid, (cur) => ({
            ...cur,
            running: true,
            thinking: tChunk ? cur.thinking + tChunk : cur.thinking,
            text: xChunk ? cur.text + xChunk : cur.text,
            retryWait: null,
          }));
        }
      }

      if (this.pendingDeltas.size > 0) {
        this.rafId = requestAnimationFrame(stepFrame);
        armWatchdog();
      }
    };

    this.rafId = requestAnimationFrame(stepFrame);
    armWatchdog();
  }

  markOptimisticRunning(sessionId: string, startedAt: number): void {
    this.updateState(sessionId, (cur) =>
      cur.running
        ? null
        : {
            ...cur,
            running: true,
            startedAt,
            tokensPerSec: null,
          }
    );
  }

  setStatus(sessionId: string, isRunning: boolean): void {
    if (!isRunning) {
      if (this.pendingDeltas.has(sessionId)) {
        this.flushPendingDeltas(sessionId);
      }
      this.dropPendingDeltas(sessionId);
    } else {
      this.flushPendingDeltas();
    }
    this.updateState(sessionId, (cur) => {
      const computedDuration =
        !isRunning && cur.startedAt ? Math.max(0, Date.now() - cur.startedAt) : cur.lastDurationMs;
      return {
        ...cur,
        running: isRunning,
        startedAt: isRunning ? (cur.startedAt ?? Date.now()) : null,
        lastDurationMs: computedDuration,
        thinking: isRunning ? cur.thinking : '',
        text: isRunning ? cur.text : '',
        streamingEdits: isRunning ? cur.streamingEdits : undefined,
        retryWait: isRunning ? cur.retryWait : null,
      };
    });
  }

  setRetryWait(sessionId: string, retryWait: RetryWaitState | null): void {
    this.updateState(sessionId, (cur) => ({
      ...cur,
      running: true,
      retryWait,
    }));
  }

  setThroughput(sessionId: string, tokensPerSec: number): void {
    this.updateState(sessionId, (cur) =>
      cur.tokensPerSec === tokensPerSec ? null : { ...cur, tokensPerSec }
    );
  }

  setStreamingEdit(sessionId: string, edit: StreamingEditState): void {
    this.updateState(sessionId, (cur) => ({
      ...cur,
      running: true,
      streamingEdits: {
        ...(cur.streamingEdits ?? {}),
        [edit.toolCallId]: edit,
      },
    }));
  }

  clearStreamingEdit(sessionId: string, toolCallId: string): void {
    this.updateState(sessionId, (cur) => {
      if (!cur.streamingEdits || !(toolCallId in cur.streamingEdits)) return null;
      const copy = { ...cur.streamingEdits };
      delete copy[toolCallId];
      return {
        ...cur,
        streamingEdits: Object.keys(copy).length > 0 ? copy : undefined,
      };
    });
  }

  onStepStart(sessionId: string): void {
    this.dropPendingDeltas(sessionId);
    this.updateState(sessionId, (cur) => ({
      ...cur,
      running: true,
      thinking: '',
      text: '',
      streamingEdits: undefined,
      retryWait: null,
    }));
  }

  onSessionEvent(
    sessionId: string,
    evType: string,
    payload: Record<string, any> | undefined
  ): void {
    if (evType === 'assistant/message') {
      this.dropPendingDeltas(sessionId);
      this.updateState(sessionId, (cur) =>
        cur.thinking || cur.text ? { ...cur, thinking: '', text: '' } : null
      );
    } else if (evType === 'turn/start') {
      const startedAt = typeof payload?.startedAt === 'number' ? payload.startedAt : Date.now();
      this.updateState(sessionId, (cur) => ({
        ...cur,
        running: true,
        startedAt,
        tokensPerSec: null,
      }));
    } else if (evType === 'turn/end') {
      if (this.pendingDeltas.has(sessionId)) {
        this.flushPendingDeltas(sessionId);
      }
      const durationMs =
        typeof payload?.durationMs === 'number' ? payload.durationMs : undefined;
      const tps =
        typeof payload?.tokensPerSec === 'number' && payload.tokensPerSec > 0
          ? payload.tokensPerSec
          : undefined;
      this.updateState(sessionId, (cur) => ({
        ...cur,
        startedAt: null,
        lastDurationMs: durationMs ?? cur.lastDurationMs,
        tokensPerSec: tps ?? cur.tokensPerSec,
        thinking: '',
        text: '',
        streamingEdits: undefined,
        retryWait: null,
      }));
    } else if (evType === 'tool/result' && typeof payload?.toolCallId === 'string') {
      this.clearStreamingEdit(sessionId, payload.toolCallId);
    } else if (this.pendingDeltas.has(sessionId)) {
      this.flushPendingDeltas(sessionId);
    }
  }

  hydrate(
    sessionId: string,
    live: LiveSessionStream | null,
    isRunning: boolean,
    persistedDuration: number | null,
    persistedTps: number | null
  ): void {
    this.updateState(sessionId, (existing) => {
      const mergedThinking =
        live?.thinking && live.thinking.length >= existing.thinking.length
          ? live.thinking
          : isRunning
            ? (existing.thinking || live?.thinking || '')
            : '';
      const mergedText =
        live?.text && live.text.length >= existing.text.length
          ? live.text
          : isRunning
            ? (existing.text || live?.text || '')
            : '';
      return {
        running: isRunning,
        startedAt: isRunning ? (live?.startedAt ?? existing.startedAt ?? Date.now()) : null,
        lastDurationMs: persistedDuration ?? existing.lastDurationMs,
        tokensPerSec: persistedTps ?? existing.tokensPerSec,
        thinking: mergedThinking,
        text: mergedText,
        streamingEdits: isRunning ? (live?.streamingEdits ?? existing.streamingEdits) : undefined,
      };
    });
  }
}

export const liveStreamStore = new LiveStreamStore();

export function useSessionLiveStream(sessionId: string | null): LiveSessionState {
  const subscribe = useCallback(
    (cb: () => void) => liveStreamStore.subscribeStream(sessionId, cb),
    [sessionId]
  );
  const getSnapshot = useCallback(() => liveStreamStore.getState(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSessionTimer(sessionId: string | null): LiveTimerSnapshot {
  const subscribe = useCallback(
    (cb: () => void) => liveStreamStore.subscribeTimer(sessionId, cb),
    [sessionId]
  );
  const getSnapshot = useCallback(() => liveStreamStore.getTimerSnapshot(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSessionRunning(sessionId: string | null): boolean {
  const subscribe = useCallback(
    (cb: () => void) => liveStreamStore.subscribeRunning(sessionId, cb),
    [sessionId]
  );
  const getSnapshot = useCallback(() => liveStreamStore.isRunning(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
