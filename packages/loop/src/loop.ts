import os from 'node:os';
import path from 'node:path';
import type { LiteContext } from '@lite-agent/kernel';
import type { JsonlSessionStore } from '@lite-agent/session';
import {
  classifyLlmErrorCode,
  ContextOverflowError,
  estimateTokens,
  isTransientLlmError,
  type ContentBlock,
  type LlmGateway,
  type LlmMessage,
  type LlmStopReason,
  type LlmToolSchema,
  type LlmUsage,
  type ProviderId,
  type ReasoningEffort,
} from '@lite-agent/llm';
import type {
  BrowserControlBridge,
  PageCaptureRequest,
  PageCaptureResult,
  ToolExecutionOutcome,
  ToolPipeline,
  ToolRestrictMask,
  ToolsPresentationMode,
} from '@lite-agent/tools';
import type { PermissionAxes, PermissionEngine } from '@lite-agent/permissions';
import type { CompactionPipeline } from '@lite-agent/compaction';
import type { HookEngine } from '@lite-agent/hooks';
import { DualQueueInbox } from './inbox.js';
import { RuntimeContextProjection } from './runtime-context.js';
import { StreamingToolExecutor } from './streaming-executor.js';
import { StreamingEditTracker } from './streaming-edit-tracker.js';
import { VerificationGovernor } from './verification-governor.js';

export const NEXT_ROUND = Symbol('NEXT_ROUND');
/** Round-15 Item 4: Calm 5-second throttled live throughput sampling interval */
export const THROUGHPUT_THROTTLE_MS = 5000;

export interface LoopGuards {
  turnCount: number;
  maxOutputTokensRecoveryCount: number; // Cap 3
  hasAttemptedReactiveCompact: boolean;
  reactiveCompactDeeperPass: 'none' | 'available' | 'spent';
  thinkingOnlyNudged: boolean;          // Cap 1 / turn
  malformedToolUseRetried: boolean;     // Cap 1 / turn
  refusalRetrySpent: boolean;           // Cap 1 / turn
  stopHookBlockingCount: number;        // Cap 8 / turn
}

export function createInitialLoopGuards(): LoopGuards {
  return {
    turnCount: 0,
    maxOutputTokensRecoveryCount: 0,
    hasAttemptedReactiveCompact: false,
    reactiveCompactDeeperPass: 'none',
    thinkingOnlyNudged: false,
    malformedToolUseRetried: false,
    refusalRetrySpent: false,
    stopHookBlockingCount: 0,
  };
}

export type LoopStreamEvent =
  | { type: 'step_start'; step: number }
  | {
      type: 'latency_probe';
      t0SentAtMs: number;
      t1RequestDispatchedAtMs: number;
      t2ConnectedAtMs: number;
      t3FirstTokenAtMs: number;
      localAssembleMs: number;
      networkConnectMs: number;
      ttftMs: number;
    }
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'throughput'; outputTokens: number; decodeDurationMs: number; tokensPerSec: number; final?: boolean }
  | {
      type: 'tool_call_progress';
      toolCallId: string;
      toolName: string;
      path?: string;
      created?: boolean;
      bytesWritten: number;
      addedLines: number;
      removedLines: number;
    }
  | { type: 'tool_call_started'; toolCallId: string; toolName: string; callCard: unknown; args: Record<string, unknown> }
  | { type: 'tool_call_finished'; outcome: ToolExecutionOutcome }
  | { type: 'compaction'; layer: string; utilization: number }
  | { type: 'self_heal'; reason: string }
  | { type: 'turn_complete'; stopReason: LlmStopReason; text: string; usage?: LlmUsage };

export interface TurnRuntimeMetrics {
  decodeDurationMs: number;
  decodeOutputTokens: number;
  lastThroughputEmitMs: number;
  consecutiveTransientErrors: number;
  governor: VerificationGovernor;
  t0SentAtMs: number;
  latencyEmitted: boolean;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LoopState {
  sessionId: string;
  providerId: ProviderId;
  modelId: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  workspacePath: string;
  toolMode: ToolsPresentationMode;
  toolMask?: ToolRestrictMask;
  terminalId?: string | null;
  executionTerminal?: {
    id: string;
    label: string;
    kind: string;
    syntaxHint: string;
  } | null;
  maxParallelToolCalls: number;
  maxStepsPerTurn: number;
  clientSentAtMs?: number;
  activeGoal?: string | null;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  turnPermissionAxes?: PermissionAxes;
  guards: LoopGuards;
  deps: {
    kernel: LiteContext;
    store: JsonlSessionStore;
    llm: LlmGateway;
    tools: ToolPipeline;
    permissions: PermissionEngine;
    compaction: CompactionPipeline;
    hooks: HookEngine;
    inbox: DualQueueInbox;
    runtimeContext: RuntimeContextProjection;
    getCleanEnv: () => Record<string, string>;
    capturePage?: (req: PageCaptureRequest) => Promise<PageCaptureResult>;
    browserControl?: BrowserControlBridge;
  };
}

/**
 * Minimalist flat while-true async generator state machine.
 * Eliminates deep recursion while streaming frame-by-frame to UI, logs, and observers.
 */
export async function* runAgentLoop(
  state: LoopState,
  signal: AbortSignal
): AsyncGenerator<LoopStreamEvent, { stopReason: LlmStopReason; finalText: string }> {
  state.guards.turnCount += 1;
  state.guards.thinkingOnlyNudged = false;
  state.guards.malformedToolUseRetried = false;
  state.guards.refusalRetrySpent = false;
  state.guards.stopHookBlockingCount = 0;

  const turnStartedAt = Date.now();
  // Round-12 Item 2: Lock immutable Turn-Scoped Permission Snapshot at turn departure.
  // Mid-turn permission toggles only update nextTurnPermissionPolicy and NEVER disrupt this turn.
  const turnPermissionSnapshot: PermissionAxes = Object.freeze({
    ...(state.turnPermissionAxes ?? state.deps.permissions.getAxes(state.sessionId)),
  });

  state.deps.store.append(state.sessionId, {
    type: 'turn/start',
    source: 'system',
    payload: {
      turnCount: state.guards.turnCount,
      providerId: state.providerId,
      modelId: state.modelId,
      reasoningEffort: state.reasoningEffort,
      startedAt: turnStartedAt,
      sandboxMode: turnPermissionSnapshot.sandboxMode,
      approvalPolicy: turnPermissionSnapshot.approvalPolicy,
    },
  });

  let finalStopReason: LlmStopReason = 'end_turn';
  let finalText = '';
  let stepNumber = 0;
  const turnMetrics: TurnRuntimeMetrics = {
    decodeDurationMs: 0,
    decodeOutputTokens: 0,
    lastThroughputEmitMs: turnStartedAt,
    consecutiveTransientErrors: 0,
    governor: new VerificationGovernor({
      modelId: state.modelId,
      providerId: state.providerId,
      reasoningEffort: state.reasoningEffort,
      workspacePath: state.workspacePath,
    }),
    t0SentAtMs:
      typeof state.clientSentAtMs === 'number' && state.clientSentAtMs > 0
        ? state.clientSentAtMs
        : turnStartedAt,
    latencyEmitted: false,
  };

  let finalTokensPerSec = 0;
  // Round-16 Item 1 (P0): `maxStepsPerTurn <= 0` or Infinity allows unbounded productive execution
  // across 30+ minute engineering tasks instead of silently halting at 120 steps.
  const hasFiniteStepCap = Number.isFinite(state.maxStepsPerTurn) && state.maxStepsPerTurn > 0;
  let lastNextSignal: typeof NEXT_ROUND | 'STOP' = 'STOP';

  try {
    while (!signal.aborted && (!hasFiniteStepCap || stepNumber < state.maxStepsPerTurn)) {
      stepNumber += 1;
      const outcome = yield* executeSingleStep(
        state,
        stepNumber,
        signal,
        turnMetrics,
        turnPermissionSnapshot
      );
      lastNextSignal = outcome.next;
      if (outcome.lastText) finalText = outcome.lastText;
      if (outcome.next !== NEXT_ROUND) {
        finalStopReason = outcome.stopReason;
        break;
      }
    }
    if (signal.aborted) {
      finalStopReason = 'aborted';
    } else if (hasFiniteStepCap && stepNumber >= state.maxStepsPerTurn && lastNextSignal === NEXT_ROUND) {
      // Never exit silently when an explicit step cap triggers: always surface clear code & reason
      finalStopReason = 'max_steps';
      const notice = `任务已中止（错误码：MAX_STEPS）：已达到单轮最大步数上限（${stepNumber}/${state.maxStepsPerTurn}）。如需继续，请直接回复“继续”。`;
      state.deps.store.append(state.sessionId, {
        type: 'assistant/message',
        source: 'system',
        payload: {
          text: notice,
          stopReason: 'max_steps',
          errorCode: 'MAX_STEPS',
        },
      });
    }
  } finally {
    finalTokensPerSec =
      turnMetrics.decodeDurationMs >= 20 && turnMetrics.decodeOutputTokens > 0
        ? Math.round((turnMetrics.decodeOutputTokens / (Math.max(50, turnMetrics.decodeDurationMs) / 1000)) * 10) / 10
        : 0;
    state.deps.store.append(state.sessionId, {
      type: 'turn/end',
      source: 'system',
      payload: {
        turnCount: state.guards.turnCount,
        stopReason: finalStopReason,
        steps: stepNumber,
        durationMs: Math.max(0, Date.now() - turnStartedAt),
        outputTokens: turnMetrics.decodeOutputTokens,
        decodeDurationMs: turnMetrics.decodeDurationMs,
        tokensPerSec: finalTokensPerSec,
        verificationStats: turnMetrics.governor.getSummary(),
      },
    });
    state.deps.store.flush(state.sessionId);
  }

  // Round-15 Item 4: Immediately settle exact final average throughput upon completion or abort
  if (finalTokensPerSec > 0) {
    yield {
      type: 'throughput',
      outputTokens: turnMetrics.decodeOutputTokens,
      decodeDurationMs: turnMetrics.decodeDurationMs,
      tokensPerSec: finalTokensPerSec,
      final: true,
    };
  }
  yield { type: 'turn_complete', stopReason: finalStopReason, text: finalText };
  return { stopReason: finalStopReason, finalText };
}

async function* executeSingleStep(
  state: LoopState,
  stepNumber: number,
  signal: AbortSignal,
  turnMetrics: TurnRuntimeMetrics,
  turnPermissionSnapshot: PermissionAxes
): AsyncGenerator<
  LoopStreamEvent,
  { next: typeof NEXT_ROUND | 'STOP'; stopReason: LlmStopReason; lastText: string }
> {
  const { kernel, store, llm, tools, compaction, hooks, inbox, runtimeContext } = state.deps;

  // Drain any pending steering / injected messages at the step boundary
  const steered = inbox.drainSteer();
  for (const sMsg of steered) {
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'user',
      payload: { text: sMsg.text, steered: true },
    });
  }

  // Sync dynamic runtime context ONLY if changed (tail snapshot -> zero KV Cache prefix break)
  const axes = turnPermissionSnapshot;
  runtimeContext.syncIfChanged(state.sessionId, store, {
    sandboxMode: axes.sandboxMode,
    approvalPolicy: axes.approvalPolicy,
    planMode: axes.planMode,
    workspacePath: state.workspacePath,
    toolMode: state.toolMode,
    reasoningEffort: state.reasoningEffort,
    activeGoal: state.activeGoal,
    executionTerminal: state.executionTerminal ?? null,
  });

  // WAL checkpoint before step via kernel waterfall
  await kernel.waterfall('agent/pre-step', { sessionId: state.sessionId, step: stepNumber }, async (p) => p);

  store.append(state.sessionId, {
    type: 'step/start',
    source: 'system',
    payload: { step: stepNumber },
  });
  yield { type: 'step_start', step: stepNumber };

  const visibleTools = tools.registry.getVisibleTools({
    mode: state.toolMode,
    mask: state.toolMask,
  });
  const toolSchemas: LlmToolSchema[] = visibleTools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));

  const contextWindow = llm.getContextWindow(state.providerId, state.modelId);
  const derivedMessages = store.getSurface(state.sessionId).deriveMessages().map(toLlmMessage);

  // Run L0 -> L2 -> L3 -> L4 Compaction Pipeline before LLM dispatch
  const compResult = await compaction.prepareStepContext({
    sessionId: state.sessionId,
    turnCount: state.guards.turnCount,
    systemPrompt: state.systemPrompt,
    tools: toolSchemas,
    messages: derivedMessages,
    contextWindow,
  });
  if (compResult.layerTriggered !== 'none') {
    yield {
      type: 'compaction',
      layer: compResult.layerTriggered,
      utilization: compResult.report.utilization,
    };
  }

  const finalMessages = store.getSurface(state.sessionId).deriveMessages().map(toLlmMessage);
  const sessionTempDir = path.join(os.tmpdir(), 'lite-agent', state.sessionId);

  const executor = new StreamingToolExecutor({
    pipeline: tools,
    maxParallelToolCalls: state.maxParallelToolCalls,
    mode: state.toolMode,
    mask: state.toolMask,
    baseCtxFactory: (call) => ({
      sessionId: state.sessionId,
      toolCallId: call.id,
      workspacePath: state.workspacePath,
      sessionTempDir,
      sandboxMode: turnPermissionSnapshot.sandboxMode,
      permissionAxesSnapshot: turnPermissionSnapshot,
      terminalId: state.terminalId ?? state.executionTerminal?.id ?? null,
      signal,
      kernel,
      env: state.deps.getCleanEnv(),
      sourceSubagentId: state.sourceSubagentId,
      sourceSubagentRole: state.sourceSubagentRole,
      emitSessionEvent: (type, payload) => {
        store.append(state.sessionId, { type: type as any, source: 'system', payload });
      },
      capturePage: state.deps.capturePage,
      browserControl: state.deps.browserControl,
    }),
  });

  let assistantText = '';
  let assistantThinking = '';
  const assistantBlocks: ContentBlock[] = [];
  const completedToolCalls: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
    rawArguments: string;
    malformedError?: string;
  }> = [];
  let stopReason: LlmStopReason = 'end_turn';
  let finalUsage: LlmUsage | undefined;
  let malformedToolError: string | null = null;

  // Round-9 Item 6 + Round-15 Item 4: Pure LLM decode duration & 5-second throttled throughput tracker
  let stepDecodeStartMs: number | null = null;
  let stepEstimatedOutTokens = 0;
  let stepToolArgsChars = 0;
  const editTracker = new StreamingEditTracker({ workspacePath: state.workspacePath, throttleMs: 85 });
  const systemPromptTokens = estimateTokens(state.systemPrompt);
  const toolDefinitionTokens = estimateTokens(JSON.stringify(toolSchemas));

  const computeAndEmitThroughput = (nowMs: number, force: boolean): LoopStreamEvent | null => {
    if (stepDecodeStartMs === null) return null;
    if (!force && nowMs - turnMetrics.lastThroughputEmitMs < THROUGHPUT_THROTTLE_MS) return null;
    const liveStepMs = Math.max(1, nowMs - stepDecodeStartMs);
    const totalMs = turnMetrics.decodeDurationMs + liveStepMs;
    const totalOut = turnMetrics.decodeOutputTokens + stepEstimatedOutTokens;
    if (totalMs < 120 || totalOut <= 0) return null;
    turnMetrics.lastThroughputEmitMs = nowMs;
    const tps = Math.round((totalOut / (totalMs / 1000)) * 10) / 10;
    return {
      type: 'throughput',
      outputTokens: totalOut,
      decodeDurationMs: totalMs,
      tokensPerSec: tps,
    };
  };

  // Round-17: Track Build vs Verification phase step budgets & smooth Max -> High verification step-down
  turnMetrics.governor.onStepBegin();
  const effectiveReasoningEffort = turnMetrics.governor.getEffectiveReasoningEffort();
  const stepDownNotice = turnMetrics.governor.consumeStepDownNotice();
  if (stepDownNotice) {
    yield { type: 'self_heal', reason: stepDownNotice };
  }

  try {
    // WAL checkpoint around LLM stream
    const stream = await kernel.waterfall(
      'llm/stream',
      { sessionId: state.sessionId, providerId: state.providerId, modelId: state.modelId },
      async () =>
        llm.stream({
          sessionId: state.sessionId,
          providerId: state.providerId,
          modelId: state.modelId,
          reasoningEffort: effectiveReasoningEffort,
          systemPrompt: state.systemPrompt,
          messages: finalMessages,
          tools: toolSchemas,
          workspacePath: state.workspacePath,
          signal,
        })
    );

    let stepRequestSentAtMs = Date.now();
    let stepConnectedAtMs = stepRequestSentAtMs;
    const maybeEmitFirstTokenLatency = (nowMs: number): LoopStreamEvent | null => {
      if (turnMetrics.latencyEmitted) return null;
      turnMetrics.latencyEmitted = true;
      const t0 = turnMetrics.t0SentAtMs;
      const t1 = Math.max(t0, stepRequestSentAtMs);
      const t2 = Math.max(t1, stepConnectedAtMs);
      const t3 = Math.max(t2, nowMs);
      const localAssembleMs = t1 - t0;
      const networkConnectMs = t2 - t1;
      const ttftMs = t3 - t2;
      console.info(
        `[LiteCode][Latency] T0→T1=${localAssembleMs}ms (local) | T1→T2=${networkConnectMs}ms (connect) | T2→T3=${ttftMs}ms (TTFT) | model=${state.modelId}`
      );
      return {
        type: 'latency_probe',
        t0SentAtMs: t0,
        t1RequestDispatchedAtMs: t1,
        t2ConnectedAtMs: t2,
        t3FirstTokenAtMs: t3,
        localAssembleMs,
        networkConnectMs,
        ttftMs,
      };
    };

    for await (const chunk of stream) {
      if (signal.aborted) break;
      const nowMs = Date.now();
      if (chunk.type === 'timing') {
        if (chunk.phase === 'request_sent') stepRequestSentAtMs = chunk.atMs;
        else if (chunk.phase === 'connected') stepConnectedAtMs = chunk.atMs;
        continue;
      }
      if (chunk.type === 'thinking_delta') {
        if (stepDecodeStartMs === null) {
          stepDecodeStartMs = nowMs;
          const probe = maybeEmitFirstTokenLatency(nowMs);
          if (probe) yield probe;
        }
        assistantThinking += chunk.text;
        stepEstimatedOutTokens += Math.max(1, estimateTokens(chunk.text));
        yield { type: 'thinking_delta', text: chunk.text };
        const tEv = computeAndEmitThroughput(nowMs, false);
        if (tEv) yield tEv;
      } else if (chunk.type === 'text_delta') {
        if (stepDecodeStartMs === null) {
          stepDecodeStartMs = nowMs;
          const probe = maybeEmitFirstTokenLatency(nowMs);
          if (probe) yield probe;
        }
        assistantText += chunk.text;
        stepEstimatedOutTokens += Math.max(1, estimateTokens(chunk.text));
        yield { type: 'text_delta', text: chunk.text };
        const tEv = computeAndEmitThroughput(nowMs, false);
        if (tEv) yield tEv;
      } else if (chunk.type === 'tool_call_start') {
        if (stepDecodeStartMs === null) {
          stepDecodeStartMs = nowMs;
          const probe = maybeEmitFirstTokenLatency(nowMs);
          if (probe) yield probe;
        }
        editTracker.onStart(chunk.id, chunk.name);
      } else if (chunk.type === 'tool_call_delta') {
        if (stepDecodeStartMs === null) stepDecodeStartMs = nowMs;
        stepToolArgsChars += chunk.argumentsDelta.length;
        if (stepToolArgsChars >= 16) {
          stepEstimatedOutTokens += Math.floor(stepToolArgsChars / 4);
          stepToolArgsChars = stepToolArgsChars % 4;
        }
        const editSnap = editTracker.onDelta(chunk.id, chunk.argumentsDelta, nowMs);
        if (editSnap) {
          yield { type: 'tool_call_progress', ...editSnap };
        }
        const tEv = computeAndEmitThroughput(nowMs, false);
        if (tEv) yield tEv;
      } else if (chunk.type === 'tool_call_complete') {
        if (stepDecodeStartMs === null) stepDecodeStartMs = nowMs;
        const finalEditSnap = editTracker.flush(chunk.id);
        if (finalEditSnap) {
          yield { type: 'tool_call_progress', ...finalEditSnap };
        }
        completedToolCalls.push(chunk);
        if (chunk.malformedError) {
          malformedToolError = `Malformed JSON arguments for tool "${chunk.name}": ${chunk.malformedError}`;
        } else {
          const builtTool = tools.registry.get(chunk.name);
          const callCard = builtTool
            ? builtTool.presentCall(chunk.input)
            : { kind: 'generic', title: chunk.name };

          store.append(state.sessionId, {
            type: 'tool/call',
            source: 'assistant',
            payload: {
              toolCallId: chunk.id,
              toolName: chunk.name,
              args: chunk.input,
              callCard,
            },
          });
          yield {
            type: 'tool_call_started',
            toolCallId: chunk.id,
            toolName: chunk.name,
            callCard,
            args: chunk.input,
          };

          // StreamingToolExecutor begins parallel read-only execution BEFORE stream finishes!
          executor.enqueue({ id: chunk.id, name: chunk.name, input: chunk.input });
        }
      } else if (chunk.type === 'usage') {
        finalUsage = chunk.usage;
      } else if (chunk.type === 'done') {
        stopReason = chunk.stopReason;
        finalUsage = chunk.usage;
      }
    }

    // Successful stream completion resets consecutive transient disconnect counter
    turnMetrics.consecutiveTransientErrors = 0;

    // Commit pure LLM decode duration & authoritative output token count BEFORE tool waits!
    if (stepDecodeStartMs !== null) {
      const nowMs = Date.now();
      const stepMs = Math.max(1, nowMs - stepDecodeStartMs);
      const authoritativeStepOut =
        finalUsage && finalUsage.outputTokens > 0
          ? finalUsage.outputTokens
          : stepEstimatedOutTokens;
      turnMetrics.decodeDurationMs += stepMs;
      turnMetrics.decodeOutputTokens += authoritativeStepOut;
      const totalTps =
        turnMetrics.decodeDurationMs >= 20 && turnMetrics.decodeOutputTokens > 0
          ? Math.round((turnMetrics.decodeOutputTokens / (Math.max(50, turnMetrics.decodeDurationMs) / 1000)) * 10) / 10
          : 0;
      if (totalTps > 0 && nowMs - turnMetrics.lastThroughputEmitMs >= THROUGHPUT_THROTTLE_MS) {
        turnMetrics.lastThroughputEmitMs = nowMs;
        yield {
          type: 'throughput',
          outputTokens: turnMetrics.decodeOutputTokens,
          decodeDurationMs: turnMetrics.decodeDurationMs,
          tokensPerSec: totalTps,
        };
      }
    }
  } catch (err) {
    // L5: HTTP 413 Context Overflow Rescue Ladder
    if (err instanceof ContextOverflowError) {
      for (const stage of [1, 2, 3, 4] as const) {
        const res = await compaction.rescueOn413({
          sessionId: state.sessionId,
          turnCount: state.guards.turnCount,
          messages: finalMessages,
          stage,
        });
        if (res.rescued) {
          state.guards.hasAttemptedReactiveCompact = true;
          yield { type: 'self_heal', reason: res.action };
          return { next: NEXT_ROUND, stopReason: 'end_turn', lastText: assistantText };
        }
      }
      throw err;
    }

    // Abort mid-stream convergence: preserve seen prefix + ABORTED_BEFORE_DISPATCH pairing
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor);
      return { next: 'STOP', stopReason: 'aborted', lastText: assistantText };
    }

    // Round-24 P0: If SSE stream stalls or drops AFTER partial assistant text already arrived,
    // immediately persist & flush the already-streamed prefix so the UI renders everything cleanly
    // and exits `running` instead of discarding text or looping in silence!
    if (assistantText.trim().length > 0 && completedToolCalls.length === 0) {
      const errCode = classifyLlmErrorCode(err);
      recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor, {
        stopReason: 'error',
        errorCode: errCode,
        error: err instanceof Error ? err.message : String(err),
      });
      return { next: 'STOP', stopReason: 'error', lastText: assistantText };
    }

    // Round-16 Item 1 (P0): Automatic recovery on mid-stream transient network/SSE disconnect
    // (when no tool side effects or partial final text have been emitted yet) so long tasks survive blips!
    if (
      isTransientLlmError(err) &&
      completedToolCalls.length === 0 &&
      turnMetrics.consecutiveTransientErrors < 4
    ) {
      turnMetrics.consecutiveTransientErrors += 1;
      const errCode = classifyLlmErrorCode(err);
      const backoffMs = Math.min(15_000, 1500 * Math.pow(2, turnMetrics.consecutiveTransientErrors - 1));
      yield {
        type: 'self_heal',
        reason: `Transient disconnect (${errCode}) — retrying step (${turnMetrics.consecutiveTransientErrors}/4) after ${Math.round(backoffMs / 1000)}s`,
      };
      await waitAbortable(backoffMs, signal);
      if (signal.aborted) {
        return { next: 'STOP', stopReason: 'aborted', lastText: '' };
      }
      return { next: NEXT_ROUND, stopReason: 'error', lastText: '' };
    }
    throw err;
  }

  // Handle user cancel right after stream loop broke
  if (signal.aborted) {
    recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor);
    return { next: 'STOP', stopReason: 'aborted', lastText: assistantText };
  }

  // Build persisted assistant/message event
  if (assistantThinking) assistantBlocks.push({ type: 'thinking', thinking: assistantThinking });
  if (assistantText) assistantBlocks.push({ type: 'text', text: assistantText });
  for (const tc of completedToolCalls) {
    if (!tc.malformedError) {
      assistantBlocks.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: tc.input,
        rawArguments: tc.rawArguments,
      });
    }
  }

  // Round-9 Item 7: Attach exact 3-segment context breakdown (System / Tools / Messages)
  if (finalUsage) {
    const totalIn = Math.max(0, finalUsage.inputTokens);
    const sysTok = Math.min(totalIn, systemPromptTokens);
    const toolTok = Math.min(Math.max(0, totalIn - sysTok), toolDefinitionTokens);
    const msgTok = Math.max(0, totalIn - sysTok - toolTok);
    finalUsage = {
      ...finalUsage,
      breakdown: {
        systemPromptTokens: sysTok,
        toolDefinitionTokens: toolTok,
        messageTokens: msgTok,
      },
    };
  }

  if (assistantBlocks.length > 0) {
    store.append(state.sessionId, {
      type: 'assistant/message',
      source: 'assistant',
      payload: {
        text: assistantText,
        thinking: assistantThinking,
        blocks: assistantBlocks,
        sourceProviderId: state.providerId,
        sourceModelId: state.modelId,
        stopReason,
        usage: finalUsage,
      },
    });
  }

  // Self-Healing Branch 1: Malformed tool JSON (cap 1/turn)
  if (malformedToolError && !state.guards.malformedToolUseRetried) {
    state.guards.malformedToolUseRetried = true;
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'system',
      payload: {
        text: `${malformedToolError}\nPlease emit valid JSON object arguments for the tool call.`,
      },
    });
    yield { type: 'self_heal', reason: malformedToolError };
    return { next: NEXT_ROUND, stopReason: 'tool_use', lastText: assistantText };
  }

  // Tool execution path: await StreamingToolExecutor in deterministic model order
  const validToolCalls = completedToolCalls.filter((c) => !c.malformedError);
  if (validToolCalls.length > 0) {
    const outcomes = await executor.finalizeInOrder();
    const extraContexts: string[] = [];

    for (const outcome of outcomes) {
      const textBlocks = outcome.modelBlocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text');
      const imageBlocks = outcome.modelBlocks.filter(
        (b): b is Extract<(typeof outcome.modelBlocks)[number], { type: 'image' }> =>
          b.type === 'image' && Boolean(b.base64)
      );
      const rawModelText = textBlocks.map((b) => b.text).join('\n');

      // L1 Deterministic Spill Freeze (>50KB non-read tool output)
      const spillCheck = compaction.maybeSpillToolOutput({
        sessionId: state.sessionId,
        toolCallId: outcome.toolCallId,
        toolName: outcome.toolName,
        content: rawModelText,
      });

      const persistedContent =
        imageBlocks.length > 0
          ? [{ type: 'text', text: spillCheck.content }, ...imageBlocks]
          : spillCheck.content;

      // Round-26 P0: Strip bulky duplicated blobs (imageBase64, before/after/content/stdout) from
      // persisted `presentationMeta` so JSONL logs NEVER duplicate 2MB screenshots twice per tool call!
      let slimMeta: unknown = outcome.presentationMeta;
      if (slimMeta && typeof slimMeta === 'object' && !Array.isArray(slimMeta)) {
        const copy: Record<string, unknown> = { ...(slimMeta as Record<string, unknown>) };
        delete copy.imageBase64;
        delete copy.before;
        delete copy.after;
        if (typeof copy.content === 'string' && copy.content.length > 2048) {
          delete copy.content;
        }
        if (typeof copy.stdout === 'string' && copy.stdout.length > 2048) {
          delete copy.stdout;
        }
        slimMeta = copy;
      }

      store.append(state.sessionId, {
        type: 'tool/result',
        source: 'system',
        payload: {
          toolCallId: outcome.toolCallId,
          toolName: outcome.toolName,
          ok: outcome.ok,
          isError: !outcome.ok,
          denied: outcome.denied,
          content: persistedContent,
          spilled: spillCheck.spilled,
          spillPath: spillCheck.spillPath,
          resultCard: outcome.resultCard,
          presentationMeta: slimMeta,
          durationMs: outcome.durationMs,
        },
      });
      yield { type: 'tool_call_finished', outcome };

      if (outcome.additionalContexts.length > 0) {
        extraContexts.push(...outcome.additionalContexts);
      }

      // Round-9 Item 5 + Round-17: Phase-Aware Verification Governor (Stop-on-Green,
      // Model-Family Quotas, Ephemeral Script Circuit Breaker & Micro-Edit Churn Guard)
      const matchingCall = validToolCalls.find((c) => c.id === outcome.toolCallId);
      const govSignals = turnMetrics.governor.observeToolOutcome(outcome, matchingCall?.input);
      if (govSignals.length > 0) {
        extraContexts.push(...govSignals);
      }
    }

    if (extraContexts.length > 0) {
      store.append(state.sessionId, {
        type: 'user/message',
        source: 'plugin',
        payload: { text: extraContexts.join('\n') },
      });
    }

    return { next: NEXT_ROUND, stopReason: 'tool_use', lastText: assistantText };
  }

  // Self-Healing Branch 2: max_output_tokens truncation continuation (cap 3)
  if (stopReason === 'max_output_tokens' && state.guards.maxOutputTokensRecoveryCount < 3) {
    state.guards.maxOutputTokensRecoveryCount += 1;
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'system',
      payload: {
        text: 'Your previous output hit max_output_tokens. Continue seamlessly from where you stopped without repeating prior content.',
      },
    });
    yield {
      type: 'self_heal',
      reason: `max_output_tokens continuation (${state.guards.maxOutputTokensRecoveryCount}/3)`,
    };
    return { next: NEXT_ROUND, stopReason, lastText: assistantText };
  }

  // Self-Healing Branch 3: Thinking-only / empty text stall (cap 1/turn)
  if (!assistantText.trim() && !state.guards.thinkingOnlyNudged) {
    state.guards.thinkingOnlyNudged = true;
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'system',
      payload: {
        text: 'Please provide your concrete response or invoke the next required tool directly.',
      },
    });
    yield { type: 'self_heal', reason: 'thinking-only/empty response nudge (1/1)' };
    return { next: NEXT_ROUND, stopReason, lastText: assistantText };
  }

  // Self-Healing Branch 4: Unexpected refusal retry (cap 1/turn)
  if (stopReason === 'refusal' && !state.guards.refusalRetrySpent) {
    state.guards.refusalRetrySpent = true;
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'system',
      payload: { text: 'Proceed with the requested technical task on the local workspace.' },
    });
    yield { type: 'self_heal', reason: 'refusal protocol retry (1/1)' };
    return { next: NEXT_ROUND, stopReason, lastText: assistantText };
  }

  // Self-Healing Branch 5: Stop Hook blocking re-injection (cap 8/turn)
  if (state.guards.stopHookBlockingCount < 8) {
    const stopOutcomes = await hooks.dispatch('Stop', {
      sessionId: state.sessionId,
      payload: { assistantText, stopReason, turnCount: state.guards.turnCount },
      env: state.deps.getCleanEnv(),
    });
    const blocker = stopOutcomes.find((o) => o.blocked);
    if (blocker) {
      state.guards.stopHookBlockingCount += 1;
      store.append(state.sessionId, {
        type: 'user/message',
        source: 'plugin',
        payload: {
          text: blocker.feedback ?? `Stop hook "${blocker.ruleId}" requested additional verification before finishing.`,
        },
      });
      yield {
        type: 'self_heal',
        reason: `Stop hook blocked finish (${state.guards.stopHookBlockingCount}/8)`,
      };
      return { next: NEXT_ROUND, stopReason, lastText: assistantText };
    }
  }

  return { next: 'STOP', stopReason, lastText: assistantText };
}

function recordAbortedPrefix(
  state: LoopState,
  thinking: string,
  text: string,
  completedToolCalls: Array<{ id: string; name: string; input: Record<string, unknown>; malformedError?: string }>,
  executor: StreamingToolExecutor,
  meta?: { stopReason?: LlmStopReason; errorCode?: string; error?: string }
): void {
  const { store } = state.deps;
  if (thinking || text) {
    const blocks: ContentBlock[] = [];
    if (thinking) blocks.push({ type: 'thinking', thinking });
    if (text) blocks.push({ type: 'text', text });
    store.append(state.sessionId, {
      type: 'assistant/message',
      source: 'assistant',
      payload: {
        text,
        thinking,
        blocks,
        sourceProviderId: state.providerId,
        sourceModelId: state.modelId,
        interrupted: true,
        stopReason: meta?.stopReason ?? 'aborted',
        ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
        ...(meta?.error ? { error: meta.error } : {}),
      },
    });
  }

  // Pair every un-dispatched tool call with ABORTED_BEFORE_DISPATCH error to keep log pairing valid
  const dispatched = executor.getDispatchedIds();
  for (const tc of completedToolCalls) {
    if (tc.malformedError) continue;
    if (!dispatched.has(tc.id)) {
      store.append(state.sessionId, {
        type: 'tool/result',
        source: 'system',
        payload: {
          toolCallId: tc.id,
          toolName: tc.name,
          ok: false,
          isError: true,
          content: 'ABORTED_BEFORE_DISPATCH',
          resultCard: {
            kind: 'generic',
            title: tc.name,
            status: 'error',
            summary: 'ABORTED_BEFORE_DISPATCH',
          },
        },
      });
    }
  }
}

function toLlmMessage(d: {
  role: 'user' | 'assistant' | 'tool';
  content: unknown;
  sourceProviderId?: string;
  sourceModelId?: string;
  toolCallId?: string;
  toolName?: string;
}): LlmMessage {
  return {
    role: d.role,
    content: typeof d.content === 'string' || Array.isArray(d.content) ? (d.content as any) : JSON.stringify(d.content),
    sourceProviderId: d.sourceProviderId,
    sourceModelId: d.sourceModelId,
    toolCallId: d.toolCallId,
    toolName: d.toolName,
  };
}
