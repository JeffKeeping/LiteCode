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
  promise?: Promise<ToolExecutionOutcome>;
  outcome?: ToolExecutionOutcome;
}

/**
 * StreamingToolExecutor:
 * - Dispatches concurrency-safe read-only tools into a bounded parallel pool
 *   (default maxParallelToolCalls = 10, hot-adjustable) IMMEDIATELY as complete
 *   tool_use blocks stream in — without waiting for the entire model message to end.
 * - Inserts a strict serial barrier whenever a non-concurrency-safe/mutating tool arrives.
 * - Commits tool/result outcomes and additionalContexts in EXACT original model emission order.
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
    const tool = this.pipeline.registry.get(call.name);
    const safe = tool ? tool.isConcurrencySafe(call.input) : false;
    this.slots.push({
      index: this.slots.length,
      call,
      concurrencySafe: safe,
      started: false,
    });
    this.pump();
  }

  getDispatchedIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.slots) {
      if (s.started) ids.add(s.call.id);
    }
    return ids;
  }

  getUndispatchedCalls(): QueuedToolInvocation[] {
    return this.slots.filter((s) => !s.started).map((s) => s.call);
  }

  private pump(): void {
    if (this.serialBarrierActive) return;

    for (const slot of this.slots) {
      if (slot.started) continue;

      if (!slot.concurrencySafe) {
        // Non-concurrency-safe tool requires a strict serial barrier: wait for pool to drain first
        if (this.activeCount === 0) {
          this.serialBarrierActive = true;
          this.launchSlot(slot, true);
        }
        return; // Do not start anything queued after a serial barrier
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

    slot.promise = this.pipeline
      .execute({
        toolName: slot.call.name,
        rawArgs: slot.call.input,
        ctx,
        mode: this.mode,
        mask: this.mask,
      })
      .then((outcome) => {
        slot.outcome = outcome;
        this.onOutcomeReady?.(outcome);
        return outcome;
      })
      .finally(() => {
        this.activeCount -= 1;
        if (isSerial) this.serialBarrierActive = false;
        this.pump();
      });
  }

  /**
   * Waits for all queued tool calls to finish and returns outcomes in EXACT original model order.
   */
  async finalizeInOrder(): Promise<ToolExecutionOutcome[]> {
    // Keep pumping until every slot has been started & resolved
    while (this.slots.some((s) => !s.outcome)) {
      this.pump();
      const pending = this.slots.filter((s) => s.promise && !s.outcome).map((s) => s.promise!);
      if (pending.length === 0) break;
      await Promise.race(pending);
    }
    return this.slots
      .sort((a, b) => a.index - b.index)
      .map((s) => s.outcome!)
      .filter(Boolean);
  }
}
