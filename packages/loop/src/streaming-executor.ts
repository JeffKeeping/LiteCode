import type {
  ToolExecutionOutcome,
  ToolPipeline,
  ToolRestrictMask,
  ToolRunContext,
  ToolsPresentationMode,
} from '@lite-agent/tools';

export interface QueuedToolInvocation {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface SlotRecord {
  index: number;
  call: QueuedToolInvocation;
  concurrencySafe: boolean;
  started: boolean;
  tombstoned: boolean;
  promise?: Promise<ToolExecutionOutcome>;
  outcome?: ToolExecutionOutcome;
}

/**
 * High-concurrency StreamingToolExecutor:
 * - Pre-validates tool JSON Schema immediately upon arrival during SSE streaming.
 * - Dispatches concurrency-safe read-only tools (`isConcurrencySafe(input) === true`)
 *   into a bounded parallel pool immediately without waiting for the full LLM response.
 * - Enforces an exclusive serial barrier whenever a mutating/stateful tool arrives:
 *   drains all in-flight parallel reads before running exclusively, eliminating write races.
 * - Supports mid-stream tombstone rollback (`tombstoneUndispatched` / `discardAll`) so
 *   aborted or failed streams never leak orphaned outcomes into session logs or UI.
 * - Commits tool outcomes in exact original model emission order with zero unhandled rejections.
 */
export class StreamingToolExecutor {
  private maxParallelToolCalls: number;
  private readonly pipeline: ToolPipeline;
  private readonly mode: ToolsPresentationMode;
  private readonly mask?: ToolRestrictMask;
  private readonly baseCtxFactory: (call: QueuedToolInvocation) => ToolRunContext;
  private readonly slots: SlotRecord[] = [];
  private activeCount = 0;
  private serialBarrierActive = false;
  private discarded = false;
  private readonly onOutcomeReady?: (outcome: ToolExecutionOutcome) => void;

  constructor(options: {
    pipeline: ToolPipeline;
    maxParallelToolCalls?: number;
    mode?: ToolsPresentationMode;
    mask?: ToolRestrictMask;
    baseCtxFactory: (call: QueuedToolInvocation) => ToolRunContext;
    onOutcomeReady?: (outcome: ToolExecutionOutcome) => void;
  }) {
    this.pipeline = options.pipeline;
    this.maxParallelToolCalls = Math.max(1, options.maxParallelToolCalls ?? 10);
    this.mode = options.mode ?? 'native';
    this.mask = options.mask;
    this.baseCtxFactory = options.baseCtxFactory;
    this.onOutcomeReady = options.onOutcomeReady;
  }

  setMaxParallelToolCalls(n: number): void {
    this.maxParallelToolCalls = Math.max(1, Math.min(32, Math.floor(n)));
    this.pump();
  }

  enqueue(call: QueuedToolInvocation): void {
    if (this.discarded) return;
    const tool = this.pipeline.registry.get(call.name);

    // Pre-dispatch schema validation: fail fast without entering the concurrency barrier
    if (tool) {
      const check = tool.validateArgs(call.input);
      if (!check.ok) {
        const outcome: ToolExecutionOutcome = {
          toolCallId: call.id,
          toolName: call.name,
          ok: false,
          denied: false,
          output: { error: check.error },
          modelBlocks: [{ type: 'text', text: check.error }],
          presentationMeta: { error: check.error },
          callCard: { kind: 'generic', title: call.name },
          resultCard: {
            kind: 'generic',
            title: call.name,
            status: 'error',
            summary: check.error,
          },
          additionalContexts: [],
          durationMs: 0,
          error: check.error,
        };
        this.slots.push({
          index: this.slots.length,
          call,
          concurrencySafe: true,
          started: true,
          tombstoned: false,
          outcome,
        });
        this.onOutcomeReady?.(outcome);
        return;
      }
    }

    const safe = tool ? tool.isConcurrencySafe(call.input) : false;
    this.slots.push({
      index: this.slots.length,
      call,
      concurrencySafe: safe,
      started: false,
      tombstoned: false,
    });
    this.pump();
  }

  getDispatchedIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.slots) {
      if (s.started && !s.tombstoned) ids.add(s.call.id);
    }
    return ids;
  }

  getUndispatchedCalls(): QueuedToolInvocation[] {
    return this.slots.filter((s) => !s.started || s.tombstoned).map((s) => s.call);
  }

  /**
   * Marks all queued-but-unstarted tool slots as tombstoned so they will never dispatch
   * after an abort or mid-stream fallback, returning the tombstoned calls for log pairing.
   */
  tombstoneUndispatched(): QueuedToolInvocation[] {
    this.discarded = true;
    const tombstoned: QueuedToolInvocation[] = [];
    for (const s of this.slots) {
      if (!s.started) {
        s.tombstoned = true;
        tombstoned.push(s.call);
      }
    }
    return tombstoned;
  }

  /**
   * Suppresses any future scheduling and late outcome callbacks for a discarded/rolled-back stream.
   */
  discardAll(): void {
    this.discarded = true;
    for (const s of this.slots) {
      if (!s.started) s.tombstoned = true;
    }
  }

  private pump(): void {
    if (this.discarded || this.serialBarrierActive) return;

    for (const slot of this.slots) {
      if (slot.started || slot.tombstoned) continue;

      if (!slot.concurrencySafe) {
        // Exclusive serial barrier: wait for all in-flight parallel read-only tools to drain
        if (this.activeCount === 0) {
          this.serialBarrierActive = true;
          this.launchSlot(slot, true);
        }
        return;
      }

      if (this.activeCount >= this.maxParallelToolCalls) {
        return;
      }
      this.launchSlot(slot, false);
    }
  }

  private launchSlot(slot: SlotRecord, isSerial: boolean): void {
    slot.started = true;
    this.activeCount += 1;
    const ctx = this.baseCtxFactory(slot.call);
    const startedAt = Date.now();

    slot.promise = this.pipeline
      .execute({
        toolName: slot.call.name,
        rawArgs: slot.call.input,
        ctx,
        mode: this.mode,
        mask: this.mask,
      })
      .catch((err): ToolExecutionOutcome => {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          toolCallId: slot.call.id,
          toolName: slot.call.name,
          ok: false,
          denied: false,
          output: { error: msg },
          modelBlocks: [{ type: 'text', text: `Tool execution error: ${msg}` }],
          presentationMeta: { error: msg },
          callCard: { kind: 'generic', title: slot.call.name },
          resultCard: {
            kind: 'generic',
            title: slot.call.name,
            status: 'error',
            summary: msg,
          },
          additionalContexts: [],
          durationMs: Math.max(0, Date.now() - startedAt),
          error: msg,
        };
      })
      .then((outcome) => {
        slot.outcome = outcome;
        if (!this.discarded) {
          this.onOutcomeReady?.(outcome);
        }
        return outcome;
      })
      .finally(() => {
        this.activeCount -= 1;
        if (isSerial) this.serialBarrierActive = false;
        this.pump();
      });
  }

  /**
   * Waits for all non-tombstoned queued tool calls to finish and returns outcomes
   * in exact original model emission order.
   */
  async finalizeInOrder(): Promise<ToolExecutionOutcome[]> {
    while (this.slots.some((s) => !s.tombstoned && !s.outcome)) {
      this.pump();
      const pending = this.slots
        .filter((s) => !s.tombstoned && s.promise && !s.outcome)
        .map((s) => s.promise!);
      if (pending.length === 0) break;
      await Promise.race(pending);
    }
    return this.slots
      .filter((s) => !s.tombstoned && Boolean(s.outcome))
      .sort((a, b) => a.index - b.index)
      .map((s) => s.outcome!);
  }
}
