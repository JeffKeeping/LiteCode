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

export const NEXT_ROUND = Symbol('NEXT_ROUND');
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
  | { type: 'retry_wait'; attempt: number; maxAttempts: number; delayMs: number; reason: string; statusCode?: number }
  | { type: 'stream_tombstone'; step: number; reason: string }
  | { type: 'self_heal'; reason: string }
  | { type: 'turn_complete'; stopReason: LlmStopReason; text: string; usage?: LlmUsage };

export interface TurnRuntimeMetrics {
  decodeDurationMs: number;
  decodeOutputTokens: number;
  lastThroughputEmitMs: number;
  consecutiveTransientErrors: number;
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
  projectRules?: string | null;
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
  };
}

/**
 * High-concurrency flat async-generator Agent Loop:
 * - Streams LLM tokens and dispatches concurrency-safe read-only tools immediately while receiving.
 * - Serializes mutating tools via exclusive StreamingToolExecutor barrier.
 * - Applies 3-tier progressive compaction + post-compaction disk fact re-hydration.
 * - Uses tombstones on stream fallback/abort and auto-continues max_output_tokens up to 3 times.
 */
export async function* runAgentLoop(
  state: LoopState,
  signal: AbortSignal
): AsyncGenerator<LoopStreamEvent, { stopReason: LlmStopReason; finalText: string }> {
  state.guards.turnCount += 1;
  state.guards.maxOutputTokensRecoveryCount = 0;
  state.guards.thinkingOnlyNudged = false;
  state.guards.malformedToolUseRetried = false;
  state.guards.refusalRetrySpent = false;
  state.guards.stopHookBlockingCount = 0;

  const turnStartedAt = Date.now();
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
    t0SentAtMs:
      typeof state.clientSentAtMs === 'number' && state.clientSentAtMs > 0
        ? state.clientSentAtMs
        : turnStartedAt,
    latencyEmitted: false,
  };

  let finalTokensPerSec = 0;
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
      },
    });
    state.deps.store.flush(state.sessionId);
  }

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

  // Drain any queued steering messages at step boundary
  const steered = inbox.drainSteer();
  for (const sMsg of steered) {
    store.append(state.sessionId, {
      type: 'user/message',
      source: 'user',
      payload: { text: sMsg.text, steered: true },
    });
  }

  // Sync dynamic runtime context only when changed (preserves Prompt KV Cache prefix)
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

  // Progressive 3-tier Compaction (L1 Keep-Recent Microcompact -> L2 Structured Auto-Summary + Disk Re-Hydration)
  const compResult = await compaction.prepareStepContext({
    sessionId: state.sessionId,
    turnCount: state.guards.turnCount,
    systemPrompt: state.systemPrompt,
    tools: toolSchemas,
    messages: derivedMessages,
    contextWindow,
    workspacePath: state.workspacePath,
    projectRules: state.projectRules ?? undefined,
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

  try {
    const stream = await kernel.waterfall(
      'llm/stream',
      { sessionId: state.sessionId, providerId: state.providerId, modelId: state.modelId },
      async () =>
        llm.stream({
          sessionId: state.sessionId,
          providerId: state.providerId,
          modelId: state.modelId,
          reasoningEffort: state.reasoningEffort,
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
      if (chunk.type === 'retry_wait') {
        yield chunk;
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

          // StreamingToolExecutor dispatches concurrency-safe tools immediately while stream continues
          executor.enqueue({ id: chunk.id, name: chunk.name, input: chunk.input });
        }
      } else if (chunk.type === 'usage') {
        finalUsage = chunk.usage;
      } else if (chunk.type === 'done') {
        stopReason = chunk.stopReason;
        finalUsage = chunk.usage;
      }
    }

    turnMetrics.consecutiveTransientErrors = 0;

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
    // L3: Context Overflow / HTTP 413 Rescue Ladder + Post-Compaction Disk Fact Re-Hydration
    if (err instanceof ContextOverflowError) {
      executor.discardAll();
      for (const stage of [1, 2, 3, 4] as const) {
        const res = await compaction.rescueOn413({
          sessionId: state.sessionId,
          turnCount: state.guards.turnCount,
          messages: finalMessages,
          stage,
          workspacePath: state.workspacePath,
          projectRules: state.projectRules ?? undefined,
        });
        if (res.rescued) {
          state.guards.hasAttemptedReactiveCompact = true;
          yield { type: 'stream_tombstone', step: stepNumber, reason: res.action };
          yield { type: 'self_heal', reason: res.action };
          return { next: NEXT_ROUND, stopReason: 'end_turn', lastText: assistantText };
        }
      }
      throw err;
    }

    // Abort mid-stream: tombstone undispatched calls & preserve partial text cleanly
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor);
      return { next: 'STOP', stopReason: 'aborted', lastText: assistantText };
    }

    // Stream drop after partial final text arrived (no tool calls) -> persist cleanly and stop
    if (assistantText.trim().length > 0 && completedToolCalls.length === 0) {
      const errCode = classifyLlmErrorCode(err);
      recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor, {
        stopReason: 'error',
        errorCode: errCode,
        error: err instanceof Error ? err.message : String(err),
      });
      return { next: 'STOP', stopReason: 'error', lastText: assistantText };
    }

    // Mid-stream transient network disconnect before any tool side effects -> tombstone & retry
    if (
      isTransientLlmError(err) &&
      completedToolCalls.length === 0 &&
      turnMetrics.consecutiveTransientErrors < 4
    ) {
      executor.discardAll();
      turnMetrics.consecutiveTransientErrors += 1;
      const errCode = classifyLlmErrorCode(err);
      const backoffMs = Math.min(15_000, 1500 * Math.pow(2, turnMetrics.consecutiveTransientErrors - 1));
      yield {
        type: 'stream_tombstone',
        step: stepNumber,
        reason: `Transient disconnect (${errCode})`,
      };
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

    executor.discardAll();
    throw err;
  }

  // Handle user cancel right after stream loop broke
  if (signal.aborted) {
    recordAbortedPrefix(state, assistantThinking, assistantText, completedToolCalls, executor);
    return { next: 'STOP', stopReason: 'aborted', lastText: assistantText };
  }

  // Persist assistant/message event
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

  // Tool execution path: await StreamingToolExecutor in deterministic model emission order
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

      // Strip duplicated heavy blobs from presentationMeta to keep JSONL logs compact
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

  // Self-Healing Branch 2: max_output_tokens truncation auto-continuation (cap 3)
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
  executor.tombstoneUndispatched();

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

  // Pair every un-dispatched / tombstoned tool call with ABORTED_BEFORE_DISPATCH to keep pairing valid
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
