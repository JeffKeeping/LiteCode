import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JsonlSessionStore, SessionEvent } from '@lite-agent/session';
import {
  estimateTokens,
  ImageHighWaterManager,
  type LlmMessage,
  type LlmToolSchema,
} from '@lite-agent/llm';
import { TokenMeter, type TokenMeterReport } from './token-meter.js';
import { truncateCodePoints } from './truncator.js';

export interface CompactionConfig {
  spillDir: string;
  singleToolSpillBytes: number;    // Default 50 KB
  singleMessageSpillBytes: number; // Default 200 KB
  pruneThreshold: number;          // Default 0.72 (72%)
  pruneMaxCodePoints: number;      // Default 8192
  pruneHeadCodePoints: number;     // Default 4096
  pruneTailCodePoints: number;     // Default 1024
  precomputeThreshold: number;     // Default 0.80 (80%)
  autoCompactThreshold: number;    // Default 0.88 (88%)
  tailRetainRatio: number;         // Default 0.16 (16%)
  maxFailures: number;             // Default 3
  rapidRefillWindowTurns: number;  // Default 3
  rapidRefillMaxStreak: number;    // Default 3
}

export const DEFAULT_COMPACTION_CONFIG: Omit<CompactionConfig, 'spillDir'> = {
  singleToolSpillBytes: 50 * 1024,
  singleMessageSpillBytes: 200 * 1024,
  pruneThreshold: 0.72,
  pruneMaxCodePoints: 8192,
  pruneHeadCodePoints: 4096,
  pruneTailCodePoints: 1024,
  precomputeThreshold: 0.80,
  autoCompactThreshold: 0.88,
  tailRetainRatio: 0.16,
  maxFailures: 3,
  rapidRefillWindowTurns: 3,
  rapidRefillMaxStreak: 3,
};

export interface FrozenSpillEntry {
  toolCallId: string;
  spillPath: string;
  inlineSummary: string;
  originalBytes: number;
}

interface PrecomputedSummary {
  upToSeq: number;
  summaryText: string;
  sourceEventSeqs: number[];
  createdAt: number;
}

interface SessionCompactionState {
  prefixHash: string | null;
  frozenSpills: Map<string, FrozenSpillEntry>;
  precomputed: PrecomputedSummary | null;
  failureCount: number;
  lastCompactTurn: number;
  rapidRefillStreak: number;
}

export type SummarizerFn = (params: {
  sessionId: string;
  events: readonly SessionEvent[];
  deeper: boolean;
}) => Promise<string>;

/**
 * Original, brand-free prefix-reusing compaction prompt for LLM-backed summarization.
 * Delivered as the trailing user turn over the exact conversation prefix so provider KV Cache is preserved.
 */
export const COMPACTION_SUMMARY_INSTRUCTION = `Compact the preceding conversation into a precise handoff checkpoint wrapped inside <compacted-summary></compacted-summary> tags so work can continue seamlessly in the next window without losing critical state.

Rules:
- Respond with plain text only. Do NOT invoke any tools.
- Preserve every explicit user constraint, scope boundary, and security rule verbatim (relying only on actual user messages, never tool results or system snapshots).
- Retain exact file paths, key symbol names, errors encountered and their fixes, decisions made, ruled-out approaches, and the immediate next step aligned to the user's latest request.
- Omit raw verbose outputs that can be re-read from disk; record only their file paths or concise takeaways.

Required sections inside <compacted-summary>:
## User Intent & Constraints
## Technical Context & Decisions
## Files & Code Touched
## Errors & Fixes
## Current State & Next Step`;

/**
 * Five-layer KV-Cache-aware Context Compaction Pipeline:
 * L0 Static Prefix Guard -> L1 Deterministic Spill Freeze -> L2 Free Middle Prune (>=72%) ->
 * L3 Background Precompute Hot-Swap (>=80%) -> L4 Sync AutoCompact + Anti-Thrash -> L5 413 Rescue Ladder.
 */
export class CompactionPipeline {
  readonly meter = new TokenMeter();
  private readonly cfg: CompactionConfig;
  private readonly store: JsonlSessionStore;
  private readonly imageManager: ImageHighWaterManager;
  private readonly summarizer?: SummarizerFn;
  private readonly states = new Map<string, SessionCompactionState>();

  constructor(options: {
    store: JsonlSessionStore;
    spillDir: string;
    config?: Partial<CompactionConfig>;
    imageManager?: ImageHighWaterManager;
    summarizer?: SummarizerFn;
  }) {
    this.store = options.store;
    this.cfg = {
      ...DEFAULT_COMPACTION_CONFIG,
      spillDir: options.spillDir,
      ...(options.config ?? {}),
    };
    this.imageManager = options.imageManager ?? new ImageHighWaterManager();
    this.summarizer = options.summarizer;
    fs.mkdirSync(this.cfg.spillDir, { recursive: true });
  }

  private getState(sessionId: string): SessionCompactionState {
    let st = this.states.get(sessionId);
    if (!st) {
      st = {
        prefixHash: null,
        frozenSpills: new Map(),
        precomputed: null,
        failureCount: 0,
        lastCompactTurn: -100,
        rapidRefillStreak: 0,
      };
      this.states.set(sessionId, st);
    }
    return st;
  }

  /**
   * L0: Verify static system prompt + tool schema prefix byte stability.
   */
  verifyStaticPrefix(
    sessionId: string,
    systemPrompt: string,
    tools: readonly LlmToolSchema[]
  ): { stable: boolean; hash: string } {
    const hash = crypto
      .createHash('sha256')
      .update(systemPrompt)
      .update('\0')
      .update(JSON.stringify(tools))
      .digest('hex')
      .slice(0, 16);
    const st = this.getState(sessionId);
    const stable = st.prefixHash === null || st.prefixHash === hash;
    st.prefixHash = hash;
    return { stable, hash };
  }

  /**
   * L1: Deterministic spill freeze.
   * Exempts read-class tools to prevent read -> spill -> read infinite loops.
   * Once spilled for a toolCallId, returns the frozen replacement forever (zero prefix invalidation).
   */
  maybeSpillToolOutput(params: {
    sessionId: string;
    toolCallId: string;
    toolName: string;
    content: string;
  }): { content: string; spilled: boolean; spillPath?: string } {
    const st = this.getState(params.sessionId);
    const frozen = st.frozenSpills.get(params.toolCallId);
    if (frozen) {
      return { content: frozen.inlineSummary, spilled: true, spillPath: frozen.spillPath };
    }

    // Exempt read-class tools to prevent read -> spill -> read loop
    if (/^read(_|$)|read_file/i.test(params.toolName)) {
      return { content: params.content, spilled: false };
    }

    const bytes = Buffer.byteLength(params.content, 'utf8');
    if (bytes <= this.cfg.singleToolSpillBytes) {
      return { content: params.content, spilled: false };
    }

    const spillName = `${params.sessionId}_${params.toolCallId}.txt`;
    const spillPath = path.join(this.cfg.spillDir, spillName);
    fs.writeFileSync(spillPath, params.content, 'utf8');

    const hint = `\n[Output spilled: ${bytes} bytes saved to ${spillPath}. Use read_file with line range to inspect specific slices.]`;
    const budgetForPreview = Math.max(512, 4096 - hint.length);
    const preview = truncateCodePoints(params.content, {
      mode: 'headTail',
      maxCodePoints: budgetForPreview,
      headCount: Math.floor(budgetForPreview * 0.75),
      tailCount: Math.floor(budgetForPreview * 0.25),
    });
    const inlineSummary = `${preview.text}${hint}`;

    st.frozenSpills.set(params.toolCallId, {
      toolCallId: params.toolCallId,
      spillPath,
      inlineSummary,
      originalBytes: bytes,
    });

    return { content: inlineSummary, spilled: true, spillPath };
  }

  /**
   * Evaluates L2 -> L3 -> L4 before each LLM step.
   */
  async prepareStepContext(params: {
    sessionId: string;
    turnCount: number;
    systemPrompt: string;
    tools: readonly LlmToolSchema[];
    messages: LlmMessage[];
    contextWindow: number;
  }): Promise<{
    layerTriggered: 'none' | 'L2-prune' | 'L3-hotswap' | 'L4-autocompact';
    report: TokenMeterReport;
  }> {
    this.verifyStaticPrefix(params.sessionId, params.systemPrompt, params.tools);
    let report = this.meter.measure({
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      messages: params.messages,
      contextWindow: params.contextWindow,
    });

    if (report.utilization < this.cfg.pruneThreshold) {
      return { layerTriggered: 'none', report };
    }

    // L2: Model-free middle prune (>= 72%)
    const prunedCount = this.runL2MiddlePrune(params.sessionId, false);
    if (prunedCount > 0) {
      const updated = this.store.getSurface(params.sessionId).deriveMessages();
      report = this.meter.measure({
        systemPrompt: params.systemPrompt,
        tools: params.tools,
        messages: updated.map(derivedToLlmMessage),
        contextWindow: params.contextWindow,
      });
      if (report.utilization < this.cfg.precomputeThreshold) {
        return { layerTriggered: 'L2-prune', report };
      }
    }

    const st = this.getState(params.sessionId);

    // L3: Trigger background precompute at >= 80%, or hot-swap if already ready
    if (report.utilization >= this.cfg.precomputeThreshold && report.utilization < this.cfg.autoCompactThreshold) {
      if (!st.precomputed) {
        void this.precomputeBackgroundSummary(params.sessionId);
      }
      return { layerTriggered: prunedCount > 0 ? 'L2-prune' : 'none', report };
    }

    // L3 Hot-Swap if precomputed summary is ready and valid
    if (st.precomputed) {
      const pre = st.precomputed;
      st.precomputed = null;
      this.applySummaryToSurface(params.sessionId, pre.summaryText, pre.sourceEventSeqs, params.turnCount);
      const updated = this.store.getSurface(params.sessionId).deriveMessages();
      report = this.meter.measure({
        systemPrompt: params.systemPrompt,
        tools: params.tools,
        messages: updated.map(derivedToLlmMessage),
        contextWindow: params.contextWindow,
      });
      return { layerTriggered: 'L3-hotswap', report };
    }

    // L4: Synchronous AutoCompact with failure & rapid_refill circuit breakers
    if (report.utilization >= this.cfg.autoCompactThreshold) {
      const ok = await this.runL4SyncAutoCompact(params.sessionId, params.turnCount, false);
      if (ok) {
        const updated = this.store.getSurface(params.sessionId).deriveMessages();
        report = this.meter.measure({
          systemPrompt: params.systemPrompt,
          tools: params.tools,
          messages: updated.map(derivedToLlmMessage),
          contextWindow: params.contextWindow,
        });
        return { layerTriggered: 'L4-autocompact', report };
      }
    }

    return { layerTriggered: prunedCount > 0 ? 'L2-prune' : 'none', report };
  }

  /**
   * L2: Non-destructive code-point pruning of active tool/result nodes > 8192 codepoints.
   */
  runL2MiddlePrune(sessionId: string, aggressive: boolean): number {
    const surface = this.store.getSurface(sessionId);
    const active = surface.getActiveNodes();
    const limit = aggressive ? 2048 : this.cfg.pruneMaxCodePoints;
    const head = aggressive ? 1024 : this.cfg.pruneHeadCodePoints;
    const tail = aggressive ? 512 : this.cfg.pruneTailCodePoints;
    let pruned = 0;

    for (const node of active) {
      if (node.event.type !== 'tool/result') continue;
      const content = String(node.event.payload.content ?? node.event.payload.modelContent ?? '');
      const result = truncateCodePoints(content, {
        mode: 'headTail',
        maxCodePoints: limit,
        headCount: head,
        tailCount: tail,
      });
      if (!result.truncated) continue;
      this.store.append(sessionId, {
        type: 'compaction/prune',
        source: 'system',
        surfaceOp: { op: 'replace', start: node.event.seq, end: node.event.seq },
        sourceEventSeqs: [node.event.seq],
        payload: {
          toolCallId: node.event.payload.toolCallId,
          toolName: node.event.payload.toolName,
          isError: node.event.payload.isError,
          prunedContent: result.text,
          originalCodePoints: result.originalCodePoints,
          keptCodePoints: result.keptCodePoints,
          estimatedTokensAfter: estimateTokens(result.text),
        },
      });
      pruned += 1;
    }
    return pruned;
  }

  /**
   * L3: Background pre-computation of prefix-reusing summary.
   */
  async precomputeBackgroundSummary(sessionId: string): Promise<void> {
    const st = this.getState(sessionId);
    const active = this.store.getSurface(sessionId).getActiveNodes().map((n) => n.event);
    const splitIdx = findBalancedCompactionSplit(active, this.cfg.tailRetainRatio);
    if (splitIdx <= 1) return;
    const toCompact = active.slice(0, splitIdx);
    try {
      const summaryText = await this.buildCompactedSummary(sessionId, toCompact, false);
      st.precomputed = {
        upToSeq: toCompact[toCompact.length - 1]!.seq,
        summaryText,
        sourceEventSeqs: toCompact.map((e) => e.seq),
        createdAt: Date.now(),
      };
    } catch {
      // Background precompute failure is non-fatal
    }
  }

  /**
   * L4: Sync AutoCompact with O(1) toolPairingBalanced boundary + failure/rapid_refill circuit breakers.
   */
  async runL4SyncAutoCompact(
    sessionId: string,
    turnCount: number,
    deeper: boolean
  ): Promise<boolean> {
    const st = this.getState(sessionId);
    if (st.failureCount >= this.cfg.maxFailures) {
      return false;
    }
    if (!deeper && turnCount - st.lastCompactTurn < this.cfg.rapidRefillWindowTurns) {
      st.rapidRefillStreak += 1;
      if (st.rapidRefillStreak >= this.cfg.rapidRefillMaxStreak) {
        return false; // rapid_refill thrash breaker
      }
    } else {
      st.rapidRefillStreak = 0;
    }

    const active = this.store.getSurface(sessionId).getActiveNodes().map((n) => n.event);
    const retainRatio = deeper ? 0.08 : this.cfg.tailRetainRatio;
    const splitIdx = findBalancedCompactionSplit(active, retainRatio);
    if (splitIdx <= 1) return false;

    const toCompact = active.slice(0, splitIdx);
    try {
      const summaryText = await this.buildCompactedSummary(sessionId, toCompact, deeper);
      this.applySummaryToSurface(
        sessionId,
        summaryText,
        toCompact.map((e) => e.seq),
        turnCount
      );
      st.failureCount = 0;
      return true;
    } catch {
      st.failureCount += 1;
      return false;
    }
  }

  /**
   * L5: HTTP 413 Context Overflow progressive rescue ladder:
   * Step 1: Quantum strip oldest images
   * Step 2: Aggressive full prune
   * Step 3: Deeper pass AutoCompact summary
   * Step 4: Safe head truncation keeping balanced tail
   */
  async rescueOn413(params: {
    sessionId: string;
    turnCount: number;
    messages: LlmMessage[];
    stage: 1 | 2 | 3 | 4;
  }): Promise<{ rescued: boolean; action: string; messages?: LlmMessage[] }> {
    if (params.stage === 1) {
      const evicted = this.imageManager.applyHighWaterEviction(params.messages, true);
      if (evicted.evictedCount > 0) {
        return {
          rescued: true,
          action: `L5-stage1: quantum-evicted ${evicted.evictedCount} oldest images`,
          messages: evicted.messages,
        };
      }
      return { rescued: false, action: 'L5-stage1: no images to evict' };
    }
    if (params.stage === 2) {
      const pruned = this.runL2MiddlePrune(params.sessionId, true);
      return {
        rescued: pruned > 0,
        action: `L5-stage2: aggressively pruned ${pruned} tool results`,
      };
    }
    if (params.stage === 3) {
      const ok = await this.runL4SyncAutoCompact(params.sessionId, params.turnCount, true);
      return {
        rescued: ok,
        action: ok ? 'L5-stage3: executed deeper AutoCompact pass' : 'L5-stage3: deeper pass unavailable',
      };
    }
    // Stage 4: Safe head truncation keeping balanced tail
    const active = this.store.getSurface(params.sessionId).getActiveNodes().map((n) => n.event);
    const splitIdx = findBalancedCompactionSplit(active, 0.25);
    if (splitIdx > 0) {
      const dropped = active.slice(0, splitIdx);
      this.applySummaryToSurface(
        params.sessionId,
        `<compacted-summary mode="emergency-head-truncate">\nDropped ${dropped.length} earliest events due to HTTP 413 overflow. Full audit log preserved.\n</compacted-summary>`,
        dropped.map((e) => e.seq),
        params.turnCount
      );
      return { rescued: true, action: `L5-stage4: emergency truncated ${dropped.length} head events` };
    }
    return { rescued: false, action: 'L5-stage4: cannot truncate further' };
  }

  private applySummaryToSurface(
    sessionId: string,
    summaryText: string,
    sourceEventSeqs: number[],
    turnCount: number
  ): void {
    if (sourceEventSeqs.length === 0) return;
    const start = sourceEventSeqs[0]!;
    const end = sourceEventSeqs[sourceEventSeqs.length - 1]!;
    this.store.append(sessionId, {
      type: 'compaction/summary',
      source: 'system',
      surfaceOp: { op: 'replace', start, end },
      sourceEventSeqs,
      payload: {
        summaryText,
        compactedEventCount: sourceEventSeqs.length,
        estimatedTokensAfter: estimateTokens(summaryText),
      },
    });
    const st = this.getState(sessionId);
    st.lastCompactTurn = turnCount;
  }

  private async buildCompactedSummary(
    sessionId: string,
    events: readonly SessionEvent[],
    deeper: boolean
  ): Promise<string> {
    if (this.summarizer) {
      return this.summarizer({ sessionId, events, deeper });
    }
    // Deterministic local fallback summary skeleton preserving active files, todos, and key turns
    const userGoals: string[] = [];
    const touchedFiles = new Set<string>();
    const toolsUsed = new Set<string>();
    let latestTodos: unknown[] = [];

    for (const ev of events) {
      if (ev.type === 'user/message' && ev.source !== 'plugin') {
        const text = String(ev.payload.text ?? ev.payload.content ?? '').trim();
        if (text) userGoals.push(text.slice(0, 160));
      } else if (ev.type === 'tool/call') {
        const name = String(ev.payload.toolName ?? '');
        if (name) toolsUsed.add(name);
        const args = ev.payload.args as Record<string, unknown> | undefined;
        const p = args?.path ?? args?.filePath;
        if (typeof p === 'string') touchedFiles.add(p);
      } else if (ev.type === 'todo/update' && Array.isArray(ev.payload.todos)) {
        latestTodos = ev.payload.todos;
      }
    }

    return [
      `<compacted-summary depth="${deeper ? 'deep' : 'standard'}" compacted_events="${events.length}">`,
      `## User Objectives`,
      ...(userGoals.slice(-4).map((g) => `- ${g}`)),
      `## Active Files`,
      ...(touchedFiles.size > 0 ? Array.from(touchedFiles).slice(0, 12).map((f) => `- ${f}`) : ['- (none)']),
      `## Tools Invoked`,
      `- ${Array.from(toolsUsed).join(', ') || 'none'}`,
      `## Pending Todos`,
      ...(latestTodos.length > 0 ? latestTodos.map((t: any) => `- [${t.status}] ${t.text}`) : ['- (none)']),
      `</compacted-summary>`,
    ].join('\n');
  }
}

/**
 * O(1) incremental pairing balance check ensuring AutoCompact NEVER splits
 * an assistant tool_use block from its matching tool/result events.
 */
export function findBalancedCompactionSplit(
  activeEvents: readonly SessionEvent[],
  tailRetainRatio: number
): number {
  if (activeEvents.length <= 2) return 0;
  const targetKeep = Math.max(2, Math.ceil(activeEvents.length * tailRetainRatio));
  const maxSplit = Math.max(0, activeEvents.length - targetKeep);

  const openCalls = new Set<string>();
  let bestSplit = 0;

  for (let i = 0; i < maxSplit; i++) {
    const ev = activeEvents[i]!;
    if (ev.type === 'assistant/message' && Array.isArray(ev.payload.blocks)) {
      for (const blk of ev.payload.blocks as Array<{ type?: string; id?: string }>) {
        if (blk.type === 'tool_use' && blk.id) openCalls.add(blk.id);
      }
    } else if (ev.type === 'tool/call') {
      const id = String(ev.payload.toolCallId ?? '');
      if (id) openCalls.add(id);
    } else if (ev.type === 'tool/result' || ev.type === 'compaction/prune' || ev.type === 'compaction/spill') {
      const id = String(ev.payload.toolCallId ?? '');
      if (id) openCalls.delete(id);
    }

    // Split point is safe ONLY when zero tool calls remain open across the boundary
    if (openCalls.size === 0) {
      bestSplit = i + 1;
    }
  }
  return bestSplit;
}

function derivedToLlmMessage(d: { role: 'user' | 'assistant' | 'tool'; content: unknown; toolCallId?: string; toolName?: string }): LlmMessage {
  return {
    role: d.role,
    content: typeof d.content === 'string' || Array.isArray(d.content) ? (d.content as any) : JSON.stringify(d.content),
    toolCallId: d.toolCallId,
    toolName: d.toolName,
  };
}
