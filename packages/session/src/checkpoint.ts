import type { LitePlugin } from '@lite-agent/kernel';
import type { JsonlSessionStore } from './store.js';
import type { SessionEvent } from './types.js';

/**
 * Semantic WAL checkpoint middleware plugin:
 * wraps llm/stream, tools/execute, and agent/pre-step via waterfall to enforce
 * synchronous session/flush before any external model call or tool side effect.
 */
export const checkpointPolicyPlugin: LitePlugin<{ store: JsonlSessionStore }> = {
  name: 'checkpoint-policy',
  apply(ctx, config) {
    const { store } = config;

    const flushGuard = async (payload: { sessionId?: string }, next: () => Promise<any>) => {
      if (payload?.sessionId) {
        store.flush(payload.sessionId);
      }
      try {
        return await next();
      } finally {
        if (payload?.sessionId) {
          store.flush(payload.sessionId);
        }
      }
    };

    ctx.onWaterfall('llm/stream', flushGuard);
    ctx.onWaterfall('tools/execute', flushGuard);
    ctx.onWaterfall('agent/pre-step', flushGuard);

    ctx.registerInvariant({
      name: 'session-event-pairing-balance',
      check: () => {
        for (const meta of store.listSessions()) {
          const events = store.getEvents(meta.id);
          const result = checkEventPairingBalance(events);
          if (!result.ok) {
            return {
              ok: false,
              message: `Session ${meta.id}: ${result.message}`,
              details: result,
            };
          }
        }
        return { ok: true };
      },
    });
  },
};

export function checkEventPairingBalance(events: readonly SessionEvent[]): {
  ok: boolean;
  message?: string;
  unclosedToolCalls?: string[];
  unclosedTurns?: number;
} {
  let openTurns = 0;
  const openTools = new Set<string>();
  for (const ev of events) {
    if (ev.type === 'turn/start') openTurns++;
    else if (ev.type === 'turn/end') openTurns = Math.max(0, openTurns - 1);
    else if (ev.type === 'tool/call') {
      const id = String(ev.payload.toolCallId ?? '');
      if (id) openTools.add(id);
    } else if (ev.type === 'tool/result') {
      const id = String(ev.payload.toolCallId ?? '');
      if (id) openTools.delete(id);
    }
  }
  if (openTurns === 0 && openTools.size > 0) {
    return {
      ok: false,
      message: `Unpaired tool/call(s) after turn/end: ${Array.from(openTools).join(', ')}`,
      unclosedToolCalls: Array.from(openTools),
      unclosedTurns: openTurns,
    };
  }
  return { ok: true, unclosedToolCalls: [], unclosedTurns: openTurns };
}
