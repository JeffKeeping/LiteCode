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
  pruneThreshold: number;          // Default 0.50 (50% of active contextWindow, with >=120K floor)
  microCompactMinTokens: number;   // Default 120_000 (minimum absolute tokens before L1 microcompact engages)
  pruneMaxCodePoints: number;      // Default 8192
  pruneHeadCodePoints: number;     // Default 4096
  pruneTailCodePoints: number;     // Default 1024
  keepRecentToolResults: number;   // Default 5 (L1 Keep-Recent Microcompact)
  rehydrateMaxFiles: number;       // Default 5 (Post-compaction disk fact re-hydration)
  precomputeThreshold: number;     // Default 0.72 (background precompute warm-up ratio)
  autoCompactThreshold: number;    // Default 0.80 (80% of active contextWindow)
  autoCompactReserveTokens: number;// Default 32_000 (headroom reserve: min(cw * 0.80, cw - 32_000))
  tailRetainRatio: number;         // Default 0.16 (16%)
  maxFailures: number;             // Default 3
  rapidRefillWindowTurns: number;  // Default 3
  rapidRefillMaxStreak: number;    // Default 3
}

export const DEFAULT_COMPACTION_CONFIG: Omit<CompactionConfig, 'spillDir'> = {
  singleToolSpillBytes: 50 * 1024,
  singleMessageSpillBytes: 200 * 1024,
  pruneThreshold: 0.50,
  microCompactMinTokens: 120_000,
  pruneMaxCodePoints: 8192,
  pruneHeadCodePoints: 4096,
  pruneTailCodePoints: 1024,
  keepRecentToolResults: 5,
  rehydrateMaxFiles: 5,
  precomputeThreshold: 0.72,
  autoCompactThreshold: 0.80,
  autoCompactReserveTokens: 32_000,
  tailRetainRatio: 0.16,
  maxFailures: 3,
  rapidRefillWindowTurns: 3,
  rapidRefillMaxStreak: 3,
};

/**
 * Dynamic L2 AutoCompact trigger threshold bound to active model's effective contextWindow:
 *   min(contextWindow * 0.80, contextWindow - 32_000)
 * Examples: 1M -> 800K, 600K -> 480K, 300K -> 240K, 200K -> 160K, 128K -> 96K.
 */
export function computeAutoCompactTokenThreshold(
  contextWindow: number,
  ratio = DEFAULT_COMPACTION_CONFIG.autoCompactThreshold,
  reserveTokens = DEFAULT_COMPACTION_CONFIG.autoCompactReserveTokens
): number {
  const cw = Math.max(8_192, Math.floor(contextWindow));
  const byRatio = Math.floor(cw * ratio);
  const byReserve = Math.max(Math.floor(cw * 0.50), cw - reserveTokens);
  return Math.min(byRatio, byReserve);
}

/**
 * Dynamic L1 Keep-Recent Microcompact trigger threshold:
 * Only engages when active context exceeds BOTH 50% of active contextWindow AND 120K tokens,
 * maximizing Prompt Cache stability on ordinary tasks.
 */
export function computeMicroCompactTokenThreshold(
  contextWindow: number,
  ratio = DEFAULT_COMPACTION_CONFIG.pruneThreshold,
  minTokens = DEFAULT_COMPACTION_CONFIG.microCompactMinTokens
): number {
  const cw = Math.max(8_192, Math.floor(contextWindow));
  return Math.max(Math.floor(cw * ratio), minTokens);
}

/**
 * Dynamic background precompute warm-up threshold (~90% of L2 trigger line).
 */
export function computePrecomputeTokenThreshold(
  contextWindow: number,
  autoRatio = DEFAULT_COMPACTION_CONFIG.autoCompactThreshold,
  reserveTokens = DEFAULT_COMPACTION_CONFIG.autoCompactReserveTokens
): number {
  const autoTokens = computeAutoCompactTokenThreshold(contextWindow, autoRatio, reserveTokens);
  return Math.floor(autoTokens * 0.90);
}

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
export const COMPACTION_SUMMARY_INSTRUCTION = `Compact the preceding conversation into a structured handoff wrapped inside <summary></summary> tags so work continues seamlessly without losing critical facts or user constraints.

Rules:
- Respond with plain text only. Do NOT invoke any tools.
- Preserve ALL explicit user constraints, requirements, and scope rules VERBATIM (from actual user messages only, never from tool outputs).
- Retain exact file paths, load-bearing code snippets/symbols, resolved errors, current progress, and the concrete next step.
- Omit verbose raw outputs that can be re-read from disk.

Required sections inside <summary>:
## Core Goals
## Key Files & Code
## Resolved Errors
## Verbatim User Constraints
## Current Progress & Next Step`;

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
   * Evaluates dynamic L1 Keep-Recent Microcompact -> L2 Background Precompute / AutoCompact before each LLM step.
   * All trigger lines scale dynamically with the active model's effective `contextWindow`.
   */
  async prepareStepContext(params: {
    sessionId: string;
    turnCount: number;
    systemPrompt: string;
    tools: readonly LlmToolSchema[];
    messages: LlmMessage[];
    contextWindow: number;
    workspacePath?: string;
    projectRules?: string;
  }): Promise<{
    layerTriggered: 'none' | 'L1-microcompact' | 'L2-prune' | 'L3-hotswap' | 'L4-autocompact';
    report: TokenMeterReport;
  }> {
    this.verifyStaticPrefix(params.sessionId, params.systemPrompt, params.tools);
    let report = this.meter.measure({
      systemPrompt: params.systemPrompt,
      tools: params.tools,
      messages: params.messages,
      contextWindow: params.contextWindow,
    });

    const autoCompactTokens = computeAutoCompactTokenThreshold(
      params.contextWindow,
      this.cfg.autoCompactThreshold,
      this.cfg.autoCompactReserveTokens
    );
    const precomputeTokens = computePrecomputeTokenThreshold(
      params.contextWindow,
      this.cfg.autoCompactThreshold,
      this.cfg.autoCompactReserveTokens
    );
    const microCompactTokens = computeMicroCompactTokenThreshold(
      params.contextWindow,
      this.cfg.pruneThreshold,
      this.cfg.microCompactMinTokens
    );

    const st = this.getState(params.sessionId);

    // Clear stale precomputed summary if user switched to a larger context window well below warm-up line
    if (report.totalTokens < precomputeTokens && st.precomputed) {
      st.precomputed = null;
    }

    // Fast path: well below L1 microcompact, precompute, and L2 AutoCompact thresholds
    if (
      report.totalTokens < microCompactTokens &&
      report.totalTokens < precomputeTokens &&
      report.totalTokens < autoCompactTokens
    ) {
      return { layerTriggered: 'none', report };
    }

    // L1: Keep-Recent Microcompact (zero model cost, preserves 5 most recent tool results verbatim)
    // Only triggers when active tokens >= max(contextWindow * 0.50, 120_000).
    let prunedCount = 0;
    if (report.totalTokens >= microCompactTokens) {
      prunedCount = this.runL2MiddlePrune(params.sessionId, false);
      if (prunedCount > 0) {
        const updated = this.store.getSurface(params.sessionId).deriveMessages();
        report = this.meter.measure({
          systemPrompt: params.systemPrompt,
          tools: params.tools,
          messages: updated.map(derivedToLlmMessage),
          contextWindow: params.contextWindow,
        });
        if (report.totalTokens < precomputeTokens && report.totalTokens < autoCompactTokens) {
          return { layerTriggered: 'L1-microcompact', report };
        }
      }
    }

    // Background precompute warm-up between precomputeTokens and autoCompactTokens
    if (report.totalTokens >= precomputeTokens && report.totalTokens < autoCompactTokens) {
      if (!st.precomputed) {
        void this.precomputeBackgroundSummary(params.sessionId);
      }
      return { layerTriggered: prunedCount > 0 ? 'L1-microcompact' : 'none', report };
    }

    // L2 Hot-Swap if precomputed summary is ready AND active tokens reached autoCompactTokens
    if (report.totalTokens >= autoCompactTokens && st.precomputed) {
      const pre = st.precomputed;
      st.precomputed = null;
      this.applySummaryToSurface(params.sessionId, pre.summaryText, pre.sourceEventSeqs, params.turnCount);
      this.rehydratePostCompactionFacts({
        sessionId: params.sessionId,
        workspacePath: params.workspacePath,
        projectRules: params.projectRules,
      });
      const updated = this.store.getSurface(params.sessionId).deriveMessages();
      report = this.meter.measure({
        systemPrompt: params.systemPrompt,
        tools: params.tools,
        messages: updated.map(derivedToLlmMessage),
        contextWindow: params.contextWindow,
      });
      return { layerTriggered: 'L3-hotswap', report };
    }

    // L2 Synchronous AutoCompact + Post-Compaction Disk Fact Re-Hydration
    if (report.totalTokens >= autoCompactTokens) {
      const ok = await this.runL4SyncAutoCompact(params.sessionId, params.turnCount, false);
      if (ok) {
        this.rehydratePostCompactionFacts({
          sessionId: params.sessionId,
          workspacePath: params.workspacePath,
          projectRules: params.projectRules,
        });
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

    return { layerTriggered: prunedCount > 0 ? 'L1-microcompact' : 'none', report };
  }

  /**
   * L1 Keep-Recent Microcompact (zero model cost):
   * Preserves the most recent `keepRecentToolResults` (default 5) tool results verbatim
   * while spilling bulky earlier tool outputs to disk and replacing them with concise file pointers.
   */
  runL2MiddlePrune(sessionId: string, aggressive: boolean): number {
    const surface = this.store.getSurface(sessionId);
    const active = surface.getActiveNodes();
    const limit = aggressive ? 2048 : this.cfg.pruneMaxCodePoints;
    const head = aggressive ? 1024 : this.cfg.pruneHeadCodePoints;
    const tail = aggressive ? 512 : this.cfg.pruneTailCodePoints;
    const keepRecent = aggressive ? 2 : Math.max(0, this.cfg.keepRecentToolResults);

    const toolResultNodes = active.filter((n) => n.event.type === 'tool/result');
    const protectedSeqs = new Set(
      keepRecent > 0 ? toolResultNodes.slice(-keepRecent).map((n) => n.event.seq) : []
    );

    let pruned = 0;
    for (const node of toolResultNodes) {
      if (protectedSeqs.has(node.event.seq)) continue;
      const content = String(node.event.payload.content ?? node.event.payload.modelContent ?? '');
      const result = truncateCodePoints(content, {
        mode: 'headTail',
        maxCodePoints: limit,
        headCount: head,
        tailCount: tail,
      });
      if (!result.truncated) continue;

      // Persist full evicted tool output to disk pointer before replacing in active surface
      let pointerNote = '';
      try {
        const callId = String(node.event.payload.toolCallId ?? `seq_${node.event.seq}`).replace(/[^a-zA-Z0-9_-]/g, '_');
        const spillPath = path.join(this.cfg.spillDir, `${sessionId}_mc_${callId}.txt`);
        if (!fs.existsSync(spillPath)) {
          fs.writeFileSync(spillPath, content, 'utf8');
        }
        pointerNote = `\n[Full tool output archived to disk: ${spillPath}. Re-read via read_file if needed.]`;
      } catch {
        // non-fatal
      }

      const prunedContent = `${result.text}${pointerNote}`;
      this.store.append(sessionId, {
        type: 'compaction/prune',
        source: 'system',
        surfaceOp: { op: 'replace', start: node.event.seq, end: node.event.seq },
        sourceEventSeqs: [node.event.seq],
        payload: {
          toolCallId: node.event.payload.toolCallId,
          toolName: node.event.payload.toolName,
          isError: node.event.payload.isError,
          prunedContent,
          originalCodePoints: result.originalCodePoints,
          keptCodePoints: result.keptCodePoints,
          estimatedTokensAfter: estimateTokens(prunedContent),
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
    workspacePath?: string;
    projectRules?: string;
  }): Promise<{ rescued: boolean; action: string; messages?: LlmMessage[] }> {
    if (params.stage === 1) {
      const evicted = this.imageManager.applyHighWaterEviction(params.messages, true);
      if (evicted.evictedCount > 0) {
        return {
          rescued: true,
          action: `L3-stage1: quantum-evicted ${evicted.evictedCount} oldest images`,
          messages: evicted.messages,
        };
      }
      return { rescued: false, action: 'L3-stage1: no images to evict' };
    }
    if (params.stage === 2) {
      const pruned = this.runL2MiddlePrune(params.sessionId, true);
      return {
        rescued: pruned > 0,
        action: `L3-stage2: aggressively pruned ${pruned} tool results`,
      };
    }
    if (params.stage === 3) {
      const ok = await this.runL4SyncAutoCompact(params.sessionId, params.turnCount, true);
      if (ok) {
        this.rehydratePostCompactionFacts({
          sessionId: params.sessionId,
          workspacePath: params.workspacePath,
          projectRules: params.projectRules,
        });
      }
      return {
        rescued: ok,
        action: ok ? 'L3-stage3: executed deeper AutoCompact + disk re-hydration' : 'L3-stage3: deeper pass unavailable',
      };
    }
    // Stage 4: Safe head truncation keeping balanced tail + Disk Fact Re-Hydration
    const active = this.store.getSurface(params.sessionId).getActiveNodes().map((n) => n.event);
    const splitIdx = findBalancedCompactionSplit(active, 0.25);
    if (splitIdx > 0) {
      const dropped = active.slice(0, splitIdx);
      this.applySummaryToSurface(
        params.sessionId,
        `<summary mode="emergency-head-truncate">\nDropped ${dropped.length} earliest events due to context overflow. Full audit log preserved.\n</summary>`,
        dropped.map((e) => e.seq),
        params.turnCount
      );
      this.rehydratePostCompactionFacts({
        sessionId: params.sessionId,
        workspacePath: params.workspacePath,
        projectRules: params.projectRules,
      });
      return { rescued: true, action: `L3-stage4: emergency truncated ${dropped.length} head events + disk re-hydration` };
    }
    return { rescued: false, action: 'L3-stage4: cannot truncate further' };
  }

  /**
   * Post-Compaction Disk Fact Re-Hydration:
   * Automatically re-reads up to 5 most recently accessed workspace files directly from disk
   * and re-mounts project rules so post-compaction reasoning is grounded in live file state.
   */
  rehydratePostCompactionFacts(params: {
    sessionId: string;
    workspacePath?: string;
    projectRules?: string;
    maxFiles?: number;
  }): { rehydratedFiles: string[]; rulesMounted: boolean } {
    const maxFiles = Math.max(1, params.maxFiles ?? this.cfg.rehydrateMaxFiles ?? 5);
    const wsRoot = params.workspacePath?.trim() ? path.resolve(params.workspacePath.trim()) : null;
    const allEvents = this.store.getEvents(params.sessionId);

    const recentPaths: string[] = [];
    const seen = new Set<string>();
    for (let i = allEvents.length - 1; i >= 0 && recentPaths.length < maxFiles; i--) {
      const ev = allEvents[i]!;
      if (ev.type !== 'tool/call' && ev.type !== 'tool/result') continue;
      const toolName = String(ev.payload?.toolName ?? '');
      if (!/^(?:read_file|edit_file|write_file|create_file)$/i.test(toolName)) continue;
      const rawPath =
        (ev.payload?.args as Record<string, unknown> | undefined)?.path ??
        (ev.payload?.resultCard as Record<string, unknown> | undefined)?.path;
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const abs = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : wsRoot
          ? path.resolve(wsRoot, rawPath)
          : path.resolve(rawPath);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seen.has(key)) continue;
      seen.add(key);
      recentPaths.push(abs);
    }

    const fileSections: string[] = [];
    const rehydratedFiles: string[] = [];
    const MAX_PER_FILE_CHARS = 3_200;
    const MAX_TOTAL_CHARS = 14_000;
    let totalChars = 0;

    for (const abs of recentPaths) {
      if (totalChars >= MAX_TOTAL_CHARS) break;
      try {
        if (!fs.existsSync(abs)) continue;
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) continue;
        const buf = fs.readFileSync(abs);
        // Skip binary files containing null bytes
        if (buf.subarray(0, 512).includes(0)) continue;
        const text = buf.toString('utf8').replace(/\r\n/g, '\n');
        const budget = Math.min(MAX_PER_FILE_CHARS, MAX_TOTAL_CHARS - totalChars);
        const excerpt = text.length > budget ? `${text.slice(0, budget)}\n... [truncated; use read_file for full file]` : text;
        totalChars += excerpt.length;
        const rel = wsRoot ? path.relative(wsRoot, abs) || path.basename(abs) : abs;
        rehydratedFiles.push(rel);
        fileSections.push(`### ${rel}\n\`\`\`\n${excerpt}\n\`\`\``);
      } catch {
        // skip unreadable file
      }
    }

    const rulesBlock = params.projectRules?.trim() ?? '';
    if (fileSections.length === 0 && !rulesBlock) {
      return { rehydratedFiles: [], rulesMounted: false };
    }

    const blocks: string[] = ['<post-compaction-rehydration>'];
    if (fileSections.length > 0) {
      blocks.push(
        `Re-read ${fileSections.length} recently accessed workspace file(s) directly from disk after compaction:`,
        ...fileSections
      );
    }
    if (rulesBlock) {
      blocks.push(rulesBlock);
    }
    blocks.push('</post-compaction-rehydration>');

    this.store.append(params.sessionId, {
      type: 'user/message',
      source: 'system',
      payload: {
        text: blocks.join('\n\n'),
        rehydratedFiles,
      },
    });

    return { rehydratedFiles, rulesMounted: Boolean(rulesBlock) };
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
    // Deterministic local fallback summary skeleton preserving verbatim user constraints, files, errors & todos
    const userConstraints: string[] = [];
    const touchedFiles = new Set<string>();
    const resolvedErrors: string[] = [];
    const toolsUsed = new Set<string>();
    let latestTodos: unknown[] = [];

    for (const ev of events) {
      if (ev.type === 'user/message' && ev.source === 'user') {
        const text = String(ev.payload.text ?? ev.payload.content ?? '').trim();
        if (text) userConstraints.push(text.slice(0, 400));
      } else if (ev.type === 'tool/call') {
        const name = String(ev.payload.toolName ?? '');
        if (name) toolsUsed.add(name);
        const args = ev.payload.args as Record<string, unknown> | undefined;
        const p = args?.path ?? args?.filePath;
        if (typeof p === 'string') touchedFiles.add(p);
      } else if (ev.type === 'tool/result' && ev.payload.isError) {
        const summary = String(
          (ev.payload.resultCard as Record<string, unknown> | undefined)?.summary ??
            ev.payload.content ??
            ''
        )
          .trim()
          .slice(0, 140);
        if (summary) resolvedErrors.push(`${String(ev.payload.toolName ?? 'tool')}: ${summary}`);
      } else if (ev.type === 'todo/update' && Array.isArray(ev.payload.todos)) {
        latestTodos = ev.payload.todos;
      }
    }

    return [
      `<summary depth="${deeper ? 'deep' : 'standard'}" compacted_events="${events.length}">`,
      `## Core Goals`,
      ...(userConstraints.slice(0, 2).map((g) => `- ${g}`)),
      `## Key Files & Code`,
      ...(touchedFiles.size > 0 ? Array.from(touchedFiles).slice(0, 12).map((f) => `- ${f}`) : ['- (none)']),
      `## Resolved Errors`,
      ...(resolvedErrors.length > 0 ? resolvedErrors.slice(-5).map((e) => `- ${e}`) : ['- (none)']),
      `## Verbatim User Constraints`,
      ...(userConstraints.length > 0 ? userConstraints.map((c) => `- ${c}`) : ['- (none)']),
      `## Current Progress & Next Step`,
      `- Tools invoked: ${Array.from(toolsUsed).join(', ') || 'none'}`,
      ...(latestTodos.length > 0 ? latestTodos.map((t: any) => `- [${t.status}] ${t.text}`) : ['- Continue active task']),
      `</summary>`,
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
