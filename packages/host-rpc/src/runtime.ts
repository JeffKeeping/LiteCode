import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createKernel, type LiteContext } from '@lite-agent/kernel';
import {
  checkpointPolicyPlugin,
  ContentAddressedAttachmentStore,
  ensureFileWithExtension,
  extractTurnOutlineFromEvents,
  isBlobRef,
  JsonlSessionStore,
  ProjectionRegistry,
  registerDefaultProjections,
  WorkspaceSnapshotStore,
  type AttachmentMeta,
  type ProjectionSnapshot,
  type SessionEvent,
  type SessionMetadata,
  type WorkspaceSessionGroup,
} from '@lite-agent/session';
import {
  BUILTIN_PROVIDERS,
  classifyLlmErrorCode,
  CredentialsVault,
  inferMaxModelCapabilities,
  LlmGateway,
  ProviderCatalog,
  STALE_LEGACY_CONTEXT_WINDOWS,
  type ContentBlock,
  type InputModality,
  type ModelCatalogEntry,
  type ProviderId,
  type ProviderRouteConfig,
  type ReasoningEffort,
} from '@lite-agent/llm';
import {
  createInitialLoopGuards,
  DualQueueInbox,
  runAgentLoop,
  RuntimeContextProjection,
  type LoopGuards,
  type LoopStreamEvent,
} from '@lite-agent/loop';
import {
  classifyFileExtension,
  createBuiltinTools,
  FsObservationGuard,
  fsObservationPolicyPlugin,
  ingestVideoSilently,
  parseAnyDocumentOrMedia,
  ToolPipeline,
  ToolRegistry,
  type OffscreenVideoDecoder,
  type PageCaptureRequest,
  type PageCaptureResult,
  type ToolsPresentationMode,
  type VideoAsrEndpointConfig,
} from '@lite-agent/tools';
import { createRunCodeTool, generateTypeScriptSdk } from '@lite-agent/code-mode';
import {
  detectAvailableTerminals,
  probeSandboxCapabilities,
  resolveTerminalSelection,
  type DetectedTerminal,
  type SandboxCapabilities,
} from '@lite-agent/sandbox';
import {
  axesToPreset,
  PermissionEngine,
  type ApprovalRequestPayload,
  type ApprovalResolution,
  type PermissionAxes,
  type PermissionPreset,
} from '@lite-agent/permissions';
import { CompactionPipeline } from '@lite-agent/compaction';
import {
  GoalOrchestrator,
  runCacheAlignedForks,
  SubagentManager,
  type ForkBranchSpec,
} from '@lite-agent/subagents';
import {
  HybridMemoryStore,
  LazyFts5SearchIndex,
  SkillRegistry,
  type MemoryCategory,
  type MemoryRecord,
  type SearchHit,
  type SkillDefinition,
} from '@lite-agent/memory';
import { HookEngine, McpClientBridge, type DeclarativeHookRule, type McpServerConfig } from '@lite-agent/hooks';
import { SettingsScope, type ConfiguredProviderEntry, type LiteAgentSettings } from './settings.js';
import { buildLiteAgentSystemPrompt } from './system-prompt.js';
import { discoverWorkspaceInstructions } from './instructions.js';

export type HostPushMessage =
  | { type: 'session/event'; sessionId: string; event: SessionEvent }
  | { type: 'session/event-updated'; sessionId: string; event: SessionEvent }
  | { type: 'session/stream'; sessionId: string; event: LoopStreamEvent }
  | { type: 'session/status'; sessionId: string; running: boolean }
  | { type: 'session/metadata'; metadata: SessionMetadata }
  | { type: 'projection/snapshot'; snapshot: ProjectionSnapshot; changedKeys: string[] }
  | { type: 'settings/updated'; revision: number; settings: LiteAgentSettings; providers: ProviderRouteConfig[]; credentialsStatus: Record<string, { configured: boolean; preview: string }> }
  | { type: 'approval/request'; request: ApprovalRequestPayload }
  | { type: 'sessions/changed'; groups: WorkspaceSessionGroup[] };

export const STREAM_DELTA_BATCH_MS = 36;
const CLIENT_DIFF_INLINE_MAX_BYTES = 1024;

export interface LiteAgentRuntimeOptions {
  homeDir?: string;
  pageCaptureHandler?: (req: PageCaptureRequest) => Promise<PageCaptureResult>;
  videoDecoder?: OffscreenVideoDecoder;
}

/**
 * Round-11 Item 4 (Memory Hygiene): Strips heavyweight base64 image/video payloads
 * from SessionEvents before pushing to the Electron renderer over WebSocket.
 * Disk JSONL & LLM SessionSurface retain 100% full-fidelity multimodal blocks.
 */
export function sanitizeEventForClient(event: SessionEvent): SessionEvent {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return event;

  let changed = false;
  const nextPayload: Record<string, unknown> = { ...payload };

  if (Array.isArray(payload.content)) {
    let contentChanged = false;
    const stripped = payload.content.map((block: any) => {
      if (block && typeof block === 'object' && (block.type === 'image' || block.type === 'video') && typeof block.base64 === 'string' && block.base64.length > 0) {
        contentChanged = true;
        const { base64: _drop, ...rest } = block;
        return { ...rest, omittedForUi: true };
      }
      if (
        event.type === 'tool/result' &&
        block &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.length > 16_384
      ) {
        contentChanged = true;
        return { ...block, text: `${block.text.slice(0, 16_384)}\n… (truncated for viewport)` };
      }
      return block;
    });
    if (contentChanged) {
      nextPayload.content = stripped;
      changed = true;
    }
  } else if (event.type === 'tool/result' && isBlobRef(payload.content)) {
    nextPayload.content = `${payload.content.preview}\n… (${payload.content.bytes} bytes externalized)`;
    changed = true;
  } else if (
    event.type === 'tool/result' &&
    typeof payload.content === 'string' &&
    payload.content.length > 16_384
  ) {
    nextPayload.content = `${payload.content.slice(0, 16_384)}\n… (truncated for viewport)`;
    changed = true;
  }

  if (event.type === 'tool/result' && Array.isArray(payload.modelBlocks) && payload.modelBlocks.length > 0) {
    nextPayload.modelBlocks = undefined;
    changed = true;
  }

  // Round-26 P0 (82MB WS Payload Root Cause): UI renders strictly from `resultCard`, NEVER from
  // raw `presentationMeta` (which held 1.94MB `imageBase64` & duplicated file diffs) or `assistant/message.blocks`.
  if (event.type === 'tool/result' && 'presentationMeta' in payload && payload.presentationMeta !== undefined) {
    nextPayload.presentationMeta = undefined;
    changed = true;
  }

  if (event.type === 'assistant/message' && Array.isArray(payload.blocks)) {
    nextPayload.blocks = undefined;
    changed = true;
  }

  if (
    event.type === 'tool/call' &&
    payload.args &&
    typeof payload.args === 'object' &&
    !Array.isArray(payload.args)
  ) {
    const rawArgs = payload.args as Record<string, unknown>;
    let argsChanged = false;
    const slimArgs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (isBlobRef(v)) {
        slimArgs[k] = `${v.preview}… (${v.bytes} bytes externalized)`;
        argsChanged = true;
      } else if (typeof v === 'string' && v.length > 2048) {
        slimArgs[k] = `${v.slice(0, 512)}… (${v.length} chars)`;
        argsChanged = true;
      } else {
        slimArgs[k] = v;
      }
    }
    if (argsChanged) {
      nextPayload.args = slimArgs;
      changed = true;
    }
  }

  if (Array.isArray(payload.attachments)) {
    let attsChanged = false;
    const nextAtts = payload.attachments.map((att: any) => {
      if (
        att &&
        typeof att === 'object' &&
        typeof att.previewDataUrl === 'string' &&
        att.previewDataUrl.length > 262_144 &&
        typeof att.mediaUrl === 'string' &&
        att.mediaUrl.length > 0
      ) {
        attsChanged = true;
        const { previewDataUrl: _drop, ...rest } = att;
        return rest;
      }
      return att;
    });
    if (attsChanged) {
      nextPayload.attachments = nextAtts;
      changed = true;
    }
  }

  if (
    payload.resultCard &&
    typeof payload.resultCard === 'object' &&
    !Array.isArray(payload.resultCard)
  ) {
    const rc = payload.resultCard as Record<string, any>;
    const beforeLen = typeof rc.before === 'string' ? rc.before.length : 0;
    const afterLen = typeof rc.after === 'string' ? rc.after.length : 0;
    const contentLen = typeof rc.content === 'string' ? rc.content.length : 0;
    const stdoutLen = typeof rc.stdout === 'string' ? rc.stdout.length : 0;
    const stderrLen = typeof rc.stderr === 'string' ? rc.stderr.length : 0;

    // Round-13 + Round-25 P0 (IPC Payload Stripping): Defer >1KB full-file diff snapshots off live WS
    // pushes & session switches (retaining exact precomputed addedLines/removedLines) so large edits
    // NEVER serialize tens of KB on the main thread or cause mouse freeze!
    if (
      beforeLen > CLIENT_DIFF_INLINE_MAX_BYTES ||
      afterLen > CLIENT_DIFF_INLINE_MAX_BYTES ||
      isBlobRef(rc.before) ||
      isBlobRef(rc.after) ||
      isBlobRef(rc.content) ||
      isBlobRef(rc.stdout) ||
      isBlobRef(rc.stderr) ||
      contentLen > 16_384 ||
      stdoutLen > 16_384 ||
      stderrLen > 16_384
    ) {
      const nextRc: Record<string, any> = { ...rc };
      if (
        beforeLen > CLIENT_DIFF_INLINE_MAX_BYTES ||
        afterLen > CLIENT_DIFF_INLINE_MAX_BYTES ||
        isBlobRef(rc.before) ||
        isBlobRef(rc.after)
      ) {
        nextRc.before = '';
        nextRc.after = '';
        nextRc.meta = {
          ...(rc.meta && typeof rc.meta === 'object' ? rc.meta : {}),
          deferredDiffEventId: event.id,
        };
      }
      if (isBlobRef(rc.content)) {
        nextRc.content = `${rc.content.preview}\n… (${rc.content.bytes} bytes externalized)`;
      } else if (contentLen > 16_384) {
        nextRc.content = `${(rc.content as string).slice(0, 16_384)}\n… (truncated for viewport)`;
      }
      if (isBlobRef(rc.stdout)) {
        nextRc.stdout = `${rc.stdout.preview}\n… (${rc.stdout.bytes} bytes externalized)`;
      } else if (stdoutLen > 16_384) {
        nextRc.stdout = `${(rc.stdout as string).slice(0, 16_384)}\n… (truncated for viewport)`;
      }
      if (isBlobRef(rc.stderr)) {
        nextRc.stderr = `${rc.stderr.preview}\n… (${rc.stderr.bytes} bytes externalized)`;
      } else if (stderrLen > 16_384) {
        nextRc.stderr = `${(rc.stderr as string).slice(0, 16_384)}\n… (truncated for viewport)`;
      }
      nextPayload.resultCard = nextRc;
      changed = true;
    }
  }

  return changed ? { ...event, payload: nextPayload } : event;
}

function stripUnbalancedQuotes(input: string): string {
  let out = input.trim();
  const pairs: Array<[string, string]> = [
    ['“', '”'],
    ['‘', '’'],
    ['「', '」'],
    ['『', '』'],
    ['《', '》'],
  ];
  for (const [open, close] of pairs) {
    let opens = 0;
    let closes = 0;
    for (const ch of out) {
      if (ch === open) opens += 1;
      else if (ch === close) closes += 1;
    }
    if (opens !== closes) {
      out = out.split(open).join('').split(close).join('');
    }
  }
  for (const quote of ['"', "'", '`']) {
    let count = 0;
    for (const ch of out) {
      if (ch === quote) count += 1;
    }
    if (count % 2 !== 0) {
      out = out.split(quote).join('');
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function truncateAtNaturalBoundary(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return stripUnbalancedQuotes(normalized);

  // Tokenize into indivisible ASCII/Latin words, whitespace runs, or single CJK/other glyphs
  const tokens = normalized.match(/[A-Za-z0-9]+(?:[._+-][A-Za-z0-9]+)*|\s+|./gu) ?? [];
  let acc = '';
  for (const tok of tokens) {
    const isSpace = /^\s+$/.test(tok);
    if (isSpace && !acc) continue;
    const next = acc + (isSpace ? ' ' : tok);
    if (next.length > maxChars) {
      if (!acc) {
        // First single token itself exceeds maxChars (e.g. long identifier) -> keep intact up to 24 chars
        acc = tok.length <= 24 ? tok : tok.slice(0, maxChars);
      }
      break;
    }
    acc = next;
  }

  let result = acc
    .replace(/[\s\-–—·,，。；;：:、！？!?（(\[{「『《“"']+$/g, '')
    .trim();
  // Trim dangling English stop-word at tail when truncated
  if (!/[\u4e00-\u9fff]/.test(result)) {
    result = result.replace(/\s+(?:for|of|with|to|in|on|at|by|from|and|or|a|an|the)$/i, '').trim();
  }
  return stripUnbalancedQuotes(result);
}

/**
 * Deterministic fast heuristic extractor that distills a long user prompt into a crisp,
 * complete, natural-boundary title (never chops mid-English-word or leaves unbalanced quotes).
 */
export function summarizeSessionTitleHeuristic(rawPrompt: string): string {
  const flat = String(rawPrompt ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '新任务';

  // Prefer explicit quoted subject (supports 「...」, 『...』, 《...》, “...”, and "...")
  const quotedPatterns = [
    /[「『《]([^」』》]{2,22})[」』》]/,
    /“([^”]{2,24})”/,
    /"([^"]{2,24})"/,
  ];
  for (const re of quotedPatterns) {
    const match = flat.match(re);
    if (match && match[1]) {
      const core = stripUnbalancedQuotes(match[1].replace(/\s+/g, ' ').trim());
      if (core.length >= 2 && core.length <= 22) {
        return core;
      }
    }
  }

  let cleaned = flat
    .replace(
      /^(?:请|麻烦|帮忙|能否|可以)?(?:帮我|给我|替我|请你)?(?:用(?:单个|一个|纯)?\s*(?:HTML|CSS|JS|TypeScript|Python|React|SVG|Three\.?js)\s*(?:文件|页面|脚本|代码)?\s*)?(?:做一个|写一个|创建一个|生成一个|实现一个|开发一个|构建一个|设计一个|编写一个|做个|写个|画一个|画个|制作一个|修复一下|排查一下|帮我看一下|分析一下|总结一下|构建|开发|实现|创建|生成|编写|设计|制作|修复|排查|优化|重构|分析|总结)\s*/i,
      ''
    )
    .replace(
      /^(?:please\s+)?(?:help\s+me\s+)?(?:create|build|make|write|implement|generate|design|fix|debug|analyze)\s+(?:a|an|the)?\s*(?:single[\s-]file\s+)?/i,
      ''
    )
    .replace(/^[「『《“"'\s]+/, '')
    .trim();

  // Split on em-dash / sentence punctuation before extracting core clause
  const firstClause = cleaned.split(/——|—|[。！？!?\n；;，,：:（(]/)[0]?.trim() || cleaned;
  cleaned = stripUnbalancedQuotes(
    firstClause.replace(/[」』》”"'`]+$/g, '').replace(/\s+/g, ' ').trim()
  );

  if (!cleaned) {
    return truncateAtNaturalBoundary(flat, 14) || '新任务';
  }

  const hasCjk = /[\u4e00-\u9fff]/.test(cleaned);
  if (hasCjk) {
    const hasLatinWords = /[A-Za-z0-9]{2,}/.test(cleaned);
    // Keep English words spaced cleanly while honoring compact <= 12 CJK budget
    const maxLen = hasLatinWords && /^[A-Za-z0-9]/.test(cleaned) ? 18 : 12;
    const out = truncateAtNaturalBoundary(cleaned, maxLen);
    return out || truncateAtNaturalBoundary(flat, 12) || '新任务';
  }

  const out = truncateAtNaturalBoundary(cleaned, 28);
  return out || truncateAtNaturalBoundary(flat, 28) || 'New Task';
}

export interface StreamingEditState {
  toolCallId: string;
  toolName: string;
  path?: string;
  created?: boolean;
  bytesWritten: number;
  addedLines: number;
  removedLines: number;
  updatedAt: number;
}

export interface LiveSessionStream {
  stepNumber: number;
  startedAt: number;
  thinking: string;
  text: string;
  outputTokens?: number;
  decodeDurationMs?: number;
  tokensPerSec?: number;
  streamingEdits?: Record<string, StreamingEditState>;
  updatedAt: number;
}

export class LiteAgentRuntime {
  readonly homeDir: string;
  readonly kernel: LiteContext;
  readonly settingsScope: SettingsScope;
  readonly credentials: CredentialsVault;
  readonly catalog: ProviderCatalog;
  readonly llm: LlmGateway;
  readonly projections: ProjectionRegistry;
  readonly store: JsonlSessionStore;
  readonly snapshots: WorkspaceSnapshotStore;
  readonly attachments: ContentAddressedAttachmentStore;
  readonly permissions: PermissionEngine;
  readonly toolRegistry: ToolRegistry;
  readonly toolPipeline: ToolPipeline;
  readonly fsGuard: FsObservationGuard;
  readonly compaction: CompactionPipeline;
  readonly memory: HybridMemoryStore;
  readonly skills: SkillRegistry;
  readonly fts5: LazyFts5SearchIndex;
  readonly hooks: HookEngine;
  readonly mcp: McpClientBridge;
  readonly subagents: SubagentManager;
  readonly goals: GoalOrchestrator;
  readonly runtimeContext: RuntimeContextProjection;

  private readonly pushListeners = new Set<(msg: HostPushMessage) => void>();
  private readonly sessionInboxes = new Map<string, DualQueueInbox>();
  private readonly sessionGuards = new Map<string, LoopGuards>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeStreams = new Map<string, LiveSessionStream>();
  private readonly pendingApprovals = new Map<string, { sessionId: string; resolve: (res: ApprovalResolution) => void }>();
  private readonly streamDeltaBuffers = new Map<string, { thinking: string; text: string; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly pageCaptureHandler?: (req: PageCaptureRequest) => Promise<PageCaptureResult>;
  private readonly videoDecoder?: OffscreenVideoDecoder;
  private readonly mediaRegistry = new Map<string, { filePath: string; mimeType: string; name: string }>();
  private readonly mediaIndexPath: string;
  private readonly sessionInstructionHashes = new Map<string, string>();
  private httpBaseUrl = 'http://127.0.0.1:17321';
  private cachedTerminals: DetectedTerminal[] | null = null;

  constructor(options: LiteAgentRuntimeOptions = {}) {
    this.pageCaptureHandler = options.pageCaptureHandler;
    this.videoDecoder = options.videoDecoder;
    this.homeDir =
      options.homeDir ??
      process.env.LITE_AGENT_HOME ??
      path.join(os.homedir(), '.lite-agent');
    fs.mkdirSync(this.homeDir, { recursive: true });
    this.mediaIndexPath = path.join(this.homeDir, 'attachments', 'media-index.json');
    this.loadMediaRegistry();

    this.settingsScope = new SettingsScope(this.homeDir);
    const snap = this.settingsScope.getSnapshot();

    this.kernel = createKernel({
      scopeId: 'lite-agent-root',
      strictInvariants: snap.value.permissions.strictInvariants,
    });

    this.credentials = new CredentialsVault(this.homeDir);
    this.catalog = new ProviderCatalog([]);
    this.syncConfiguredProvidersFromSettings(snap.value);
    this.refreshStaleModelContextWindowsOnStartup();

    this.llm = new LlmGateway({
      catalog: this.catalog,
      credentials: this.credentials,
    });

    this.projections = new ProjectionRegistry();
    registerDefaultProjections(this.projections);

    this.store = new JsonlSessionStore(this.homeDir, this.projections);
    this.snapshots = new WorkspaceSnapshotStore(this.homeDir);
    this.attachments = new ContentAddressedAttachmentStore(this.homeDir);

    this.permissions = new PermissionEngine();
    this.fsGuard = new FsObservationGuard();
    this.toolRegistry = new ToolRegistry();
    this.toolPipeline = new ToolPipeline({
      kernel: this.kernel,
      registry: this.toolRegistry,
      permissions: this.permissions,
    });

    for (const builtin of createBuiltinTools()) {
      this.toolRegistry.register(builtin);
    }
    this.toolRegistry.register(createRunCodeTool(this.toolPipeline));

    this.compaction = new CompactionPipeline({
      store: this.store,
      spillDir: path.join(this.homeDir, 'spills'),
      config: {
        pruneThreshold: snap.value.compaction.pruneThreshold,
        precomputeThreshold: snap.value.compaction.precomputeThreshold,
        autoCompactThreshold: snap.value.compaction.autoCompactThreshold,
      },
    });

    this.memory = new HybridMemoryStore(this.homeDir);
    this.skills = new SkillRegistry();
    this.registerStarterSkills();
    this.fts5 = new LazyFts5SearchIndex(this.homeDir, this.store);

    this.hooks = new HookEngine(snap.value.hooks.rules);
    this.mcp = new McpClientBridge(this.toolRegistry, () =>
      this.credentials.sanitizeChildEnv(process.env)
    );
    this.subagents = new SubagentManager({
      kernel: this.kernel,
      store: this.store,
      llm: this.llm,
    });
    this.goals = new GoalOrchestrator();
    this.runtimeContext = new RuntimeContextProjection();

    // Register core microkernel plugins & bidirectional bridges
    void this.kernel.use(checkpointPolicyPlugin, { store: this.store });
    void this.kernel.use(fsObservationPolicyPlugin, { guard: this.fsGuard });
    this.hooks.attachToKernel(this.kernel, () => this.credentials.sanitizeChildEnv(process.env));

    this.permissions.setApprovalResponder(async (req) => this.handleApprovalRequest(req));

    // Stream SessionEvents & ProjectionSnapshots to connected frontends
    this.store.onEvent((event) => {
      if (event.type === 'assistant/message') {
        this.flushCoalescedDeltas(event.sessionId);
        const live = this.activeStreams.get(event.sessionId);
        if (live) {
          live.thinking = '';
          live.text = '';
          live.updatedAt = Date.now();
        }
      } else if (event.type === 'tool/result' && typeof event.payload?.toolCallId === 'string') {
        const live = this.activeStreams.get(event.sessionId);
        if (live?.streamingEdits && event.payload.toolCallId in live.streamingEdits) {
          delete live.streamingEdits[event.payload.toolCallId];
          live.updatedAt = Date.now();
        }
      }
      this.broadcast({
        type: 'session/event',
        sessionId: event.sessionId,
        event: sanitizeEventForClient(event),
      });
    });

    this.projections.subscribe((snapshot, changedKeys) => {
      this.broadcast({ type: 'projection/snapshot', snapshot, changedKeys });
    });

    this.settingsScope.subscribe((updatedSnap) => {
      this.syncConfiguredProvidersFromSettings(updatedSnap.value);
      this.hooks.setRules(updatedSnap.value.hooks.rules);
      this.broadcast({
        type: 'settings/updated',
        revision: updatedSnap.revision,
        settings: updatedSnap.value,
        providers: this.catalog.listConfigurableProviders(),
        credentialsStatus: this.getCredentialsStatus(),
      });
    });

    const stopWatch = this.settingsScope.startWatching();
    this.kernel.onDispose(stopWatch);
    this.kernel.onDispose(async () => {
      this.fts5.close();
      await this.mcp.disconnectAll();
      this.store.flushAll();
    });
  }

  private registerStarterSkills(): void {
    this.skills.register({
      id: 'global:code-review',
      name: 'Code Review',
      description: 'Structured review for security, performance, and API regressions',
      scope: 'global',
      instructions:
        'Review diffs systematically: check correctness, edge cases, concurrency, error handling, and security boundaries before summarizing.',
      enabled: true,
    });
    this.skills.register({
      id: 'global:refactor-plan',
      name: 'Safe Refactoring',
      description: 'Incremental AST/reference-verified refactoring workflow',
      scope: 'global',
      instructions:
        'Read all affected files first, list every call site, apply atomic edits, and verify with tests.',
      enabled: true,
    });
    this.skills.loadDirectory(path.join(this.homeDir, 'skills'), 'global');
  }

  /**
   * Round-36 Item 2: On upgrade/startup, automatically refresh cached models that were never
   * manually edited (`isContextManuallyEdited !== true`) and are stuck on stale legacy fallback
   * context windows (`128K`/`131K`/`200K`/`256K`/`262K`) when newer 1M family maps know better.
   */
  private refreshStaleModelContextWindowsOnStartup(): void {
    const snap = this.settingsScope.getSnapshot();
    const list = Array.isArray(snap.value.model.configuredProviders)
      ? snap.value.model.configuredProviders
      : [];
    if (list.length === 0) return;

    let changed = false;
    const upgradedProviders = list.map((entry) => {
      let providerChanged = false;
      const upgradedModels = entry.models.map((m) => {
        const inferred = inferMaxModelCapabilities(m.id);
        const curCtx = Number(m.contextWindow ?? 0);
        const isStaleDefault = !Number.isFinite(curCtx) || curCtx <= 0 || STALE_LEGACY_CONTEXT_WINDOWS.has(curCtx);
        const existingMax = Number(m.maxContextWindow ?? 0);
        const computedMax =
          Number.isFinite(existingMax) && existingMax > 0
            ? Math.max(existingMax, curCtx)
            : isStaleDefault
              ? Math.max(curCtx, inferred.contextWindow)
              : curCtx;

        if (m.isContextManuallyEdited === true) {
          if (!m.maxContextWindow && computedMax > 0) {
            providerChanged = true;
            changed = true;
            return { ...m, maxContextWindow: Math.max(computedMax, inferred.contextWindow) };
          }
          return m;
        }
        if (isStaleDefault && inferred.contextWindow > curCtx) {
          providerChanged = true;
          changed = true;
          return {
            ...m,
            contextWindow: inferred.contextWindow,
            maxContextWindow: Math.max(computedMax, inferred.contextWindow),
            maxOutputTokens: Math.max(m.maxOutputTokens ?? 0, inferred.maxOutputTokens),
            isContextManuallyEdited: false,
          };
        }
        if (!m.maxContextWindow && computedMax > 0) {
          providerChanged = true;
          changed = true;
          return {
            ...m,
            maxContextWindow: computedMax,
          };
        }
        return m;
      });
      return providerChanged ? { ...entry, models: upgradedModels } : entry;
    });

    if (changed) {
      const updatedSnap = this.settingsScope.patch(snap.revision, {
        model: {
          ...snap.value.model,
          configuredProviders: upgradedProviders,
        },
      });
      this.syncConfiguredProvidersFromSettings(updatedSnap.value);
    }
  }

  private syncConfiguredProvidersFromSettings(settings: LiteAgentSettings): void {
    const list = Array.isArray(settings.model.configuredProviders)
      ? settings.model.configuredProviders
      : [];
    const routes: ProviderRouteConfig[] = list.map((entry) => {
      const tmpl = entry.presetKey
        ? BUILTIN_PROVIDERS.find((p) => p.id === entry.presetKey)
        : undefined;
      return {
        id: entry.id,
        label: entry.label,
        baseUrl: entry.baseUrl,
        protocol: entry.protocol,
        apiKeyEnv: entry.apiKeyEnv,
        enabled: entry.enabled,
        compat: tmpl?.compat,
        models: entry.models.map((m) => ({ ...m, providerId: entry.id })),
      };
    });
    this.catalog.replaceAllProviders(routes);
  }

  subscribe(listener: (msg: HostPushMessage) => void): () => void {
    this.pushListeners.add(listener);
    return () => {
      this.pushListeners.delete(listener);
    };
  }

  private broadcast(msg: HostPushMessage): void {
    for (const fn of this.pushListeners) {
      fn(msg);
    }
  }

  getCredentialsStatus(): Record<string, { configured: boolean; preview: string }> {
    const keys = this.catalog.listConfigurableProviders().map((p) => p.apiKeyEnv);
    return this.credentials.getMaskedStatus(keys);
  }

  getDetectedTerminals(forceRefresh = false): DetectedTerminal[] {
    if (!forceRefresh && this.cachedTerminals) {
      return this.cachedTerminals;
    }
    this.cachedTerminals = detectAvailableTerminals();
    return this.cachedTerminals;
  }

  /**
   * Round-26 P0 (Zero Cold-Start Sync Process Spawns): Returns cached terminals immediately (0ms)
   * without running synchronous `where.exe` / `reg.exe` scans on the Electron main thread during
   * initial app.bootstrap; kicks off background detection asynchronously right after first paint.
   */
  getFastBootstrapTerminals(): DetectedTerminal[] {
    if (this.cachedTerminals) {
      return this.cachedTerminals;
    }
    setTimeout(() => {
      try {
        this.cachedTerminals = detectAvailableTerminals();
      } catch {
        // non-fatal
      }
    }, 80);
    if (process.platform === 'win32') {
      const list: DetectedTerminal[] = [];
      const pf = process.env.ProgramFiles || 'C:\\Program Files';
      const localApp = process.env.LOCALAPPDATA || '';
      const fastPwshCandidates = [
        path.join(pf, 'PowerShell', '7', 'pwsh.exe'),
        ...(localApp ? [path.join(localApp, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
      ];
      const pwshExe = fastPwshCandidates.find((p) => {
        try {
          fs.lstatSync(p);
          return true;
        } catch {
          return false;
        }
      });
      if (pwshExe) {
        list.push({
          id: 'pwsh',
          label: 'PowerShell 7 (pwsh)',
          kind: 'pwsh',
          executable: pwshExe,
          syntaxHint: 'PowerShell 7 (pwsh) syntax',
          recommended: true,
        });
      }
      list.push(
        {
          id: 'powershell',
          label: 'Windows PowerShell 5.1',
          kind: 'powershell',
          executable: 'powershell.exe',
          syntaxHint: 'Windows PowerShell syntax',
          recommended: !pwshExe,
        },
        {
          id: 'cmd',
          label: 'Command Prompt (cmd)',
          kind: 'cmd',
          executable: process.env.ComSpec || 'cmd.exe',
          syntaxHint: 'Windows cmd.exe syntax',
          recommended: false,
        }
      );
      return list;
    }
    return [
      {
        id: 'bash',
        label: 'Bash',
        kind: 'bash',
        executable: '/bin/bash',
        syntaxHint: 'POSIX bash syntax',
        recommended: true,
      },
    ];
  }

  resolveActiveTerminal(settings?: LiteAgentSettings): DetectedTerminal {
    const snap = settings ?? this.settingsScope.getSnapshot().value;
    const preferred = snap.tools?.defaultTerminal ?? 'auto';
    return resolveTerminalSelection(preferred, this.getDetectedTerminals());
  }

  getGroupedSessions(): WorkspaceSessionGroup[] {
    const mounted = this.settingsScope.getSnapshot().value.developer.mountedWorkspaces ?? [];
    return this.store.listSessionsGrouped(mounted);
  }

  mountWorkspace(rawPath: string): { workspacePath: string; groups: WorkspaceSessionGroup[] } {
    const clean = String(rawPath ?? '').trim();
    if (!clean) throw new Error('Workspace path cannot be empty');
    const resolved = path.resolve(clean);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    } else if (!fs.statSync(resolved).isDirectory()) {
      throw new Error('Selected path is not a folder');
    }
    const snap = this.settingsScope.getSnapshot();
    const existing = Array.isArray(snap.value.developer.mountedWorkspaces)
      ? snap.value.developer.mountedWorkspaces
      : [];
    const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const already = existing.some(
      (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)) === normKey
    );
    if (!already) {
      this.settingsScope.patch(snap.revision, {
        developer: {
          ...snap.value.developer,
          mountedWorkspaces: [...existing, resolved],
        },
      });
    }
    const groups = this.getGroupedSessions();
    this.broadcast({ type: 'sessions/changed', groups });
    return { workspacePath: resolved, groups };
  }

  createWorkspaceFolder(params: {
    name: string;
    parentPath?: string | null;
  }): { workspacePath: string; groups: WorkspaceSessionGroup[] } {
    const rawName = String(params.name ?? '').trim();
    const safeName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    if (!safeName || safeName === '.' || safeName === '..') {
      throw new Error('请输入有效的文件夹名称');
    }
    const baseParent =
      params.parentPath && params.parentPath.trim()
        ? path.resolve(params.parentPath.trim())
        : path.join(os.homedir(), 'Documents', 'LiteAgent', 'workspaces');
    const targetDir = path.join(baseParent, safeName);
    fs.mkdirSync(targetDir, { recursive: true });
    return this.mountWorkspace(targetDir);
  }

  unmountWorkspace(rawPath: string): { groups: WorkspaceSessionGroup[] } {
    const resolved = path.resolve(String(rawPath ?? '').trim());
    const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const snap = this.settingsScope.getSnapshot();
    const existing = Array.isArray(snap.value.developer.mountedWorkspaces)
      ? snap.value.developer.mountedWorkspaces
      : [];
    const next = existing.filter(
      (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)) !== normKey
    );
    if (next.length !== existing.length) {
      this.settingsScope.patch(snap.revision, {
        developer: {
          ...snap.value.developer,
          mountedWorkspaces: next,
        },
      });
    }
    const groups = this.getGroupedSessions();
    this.broadcast({ type: 'sessions/changed', groups });
    return { groups };
  }

  getBootstrapState() {
    const settingsSnap = this.settingsScope.getSnapshot();
    const groups = this.getGroupedSessions();
    const providers = this.catalog.listConfigurableProviders();
    // Round-26 P0: Zero synchronous execFileSync during cold bootstrap (deferred async scan)
    const availableTerminals = this.getFastBootstrapTerminals();
    return {
      appName: 'Lite Code',
      version: '0.5.1',
      homeDir: this.homeDir,
      sandbox: probeSandboxCapabilities(),
      availableTerminals,
      activeTerminal: resolveTerminalSelection(
        settingsSnap.value.tools?.defaultTerminal,
        availableTerminals
      ),
      settingsRevision: settingsSnap.revision,
      settings: settingsSnap.value,
      credentialsStatus: this.getCredentialsStatus(),
      providers,
      providerTemplates: structuredClone(BUILTIN_PROVIDERS),
      sessionGroups: groups,
      memories: this.memory.listAll(),
      skills: this.skills.list(),
      mcpConnected: this.mcp.listConnected(),
      ftsEngine: this.fts5.engineName,
    };
  }

  /**
   * Round-12 Item 1 (Single Source of Truth): Hydrates PermissionEngine for a session from
   * persisted JSONL events -> session metadata -> settings.yaml defaultPreset on cold start.
   * Guarantees UI display and runtime interceptor are 100% aligned after restart/update.
   */
  syncSessionPermissionsFromStore(sessionId: string): PermissionAxes {
    const settings = this.settingsScope.getSnapshot().value;
    if (this.permissions.hasSessionAxes(sessionId)) {
      return this.permissions.getAxes(sessionId);
    }

    const events = this.store.getEvents(sessionId);
    const hasPersistedPermEvent = events.some(
      (ev) => ev.type === 'sandbox/mode' || ev.type === 'approval/policy' || ev.type === 'plan/mode'
    );

    if (hasPersistedPermEvent) {
      const snapPerms = this.projections.getSnapshot(sessionId).values.permissions as
        | {
            sandboxMode: PermissionAxes['sandboxMode'];
            approvalPolicy: PermissionAxes['approvalPolicy'];
            planMode: boolean;
            autoFastPath?: boolean;
          }
        | undefined;
      if (snapPerms) {
        return this.permissions.setAxes(sessionId, {
          sandboxMode: snapPerms.sandboxMode,
          approvalPolicy: snapPerms.approvalPolicy,
          planMode: Boolean(snapPerms.planMode),
          autoFastPath:
            typeof snapPerms.autoFastPath === 'boolean'
              ? snapPerms.autoFastPath
              : settings.permissions.autoFastPath,
        });
      }
    }

    const meta = this.store.getMetadata(sessionId);
    const preset: Exclude<PermissionPreset, 'custom'> =
      meta?.permissionPreset === 'full' ||
      meta?.permissionPreset === 'review' ||
      meta?.permissionPreset === 'strict'
        ? meta.permissionPreset
        : settings.permissions.defaultPreset;
    const axes = this.permissions.applyPreset(sessionId, preset);
    return this.permissions.setAxes(sessionId, {
      ...axes,
      autoFastPath: preset === 'strict' ? false : preset === 'full' ? true : settings.permissions.autoFastPath,
    });
  }

  hasActiveTasks(): boolean {
    return this.activeControllers.size > 0;
  }

  cancelAllSessions(): void {
    for (const sid of Array.from(this.activeControllers.keys())) {
      this.cancelSession(sid);
    }
  }

  createSession(params: { workspacePath?: string | null; reuseBlank?: boolean } = {}): SessionMetadata {
    const settings = this.settingsScope.getSnapshot().value;
    const meta = this.store.createSession({
      workspacePath: params.workspacePath ?? null,
      reuseBlank: params.reuseBlank,
      providerId: settings.model.activeProviderId ?? undefined,
      modelId: settings.model.activeModelId ?? undefined,
      reasoningEffort: settings.model.reasoningEffort,
    });
    const defaultPreset = settings.permissions.defaultPreset;
    const axes = this.permissions.applyPreset(meta.id, defaultPreset);
    const resolvedFastPath = defaultPreset === 'strict' ? false : defaultPreset === 'full' ? true : settings.permissions.autoFastPath;
    this.permissions.setAxes(meta.id, { autoFastPath: resolvedFastPath });
    if (meta.permissionPreset !== defaultPreset) {
      this.store.append(meta.id, {
        type: 'sandbox/mode',
        source: 'system',
        payload: { mode: axes.sandboxMode },
      });
      this.store.append(meta.id, {
        type: 'approval/policy',
        source: 'system',
        payload: { policy: axes.approvalPolicy, autoFastPath: resolvedFastPath },
      });
      this.store.updateMetadata(meta.id, { permissionPreset: defaultPreset });
      this.store.flush(meta.id);
    }
    const latestMeta = this.store.getMetadata(meta.id) ?? meta;
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    return latestMeta;
  }

  getSessionDetail(sessionId: string) {
    const meta = this.store.getMetadata(sessionId);
    if (!meta) throw new Error(`Session "${sessionId}" not found`);
    const rawEvents = this.store.getEvents(sessionId);
    const events = rawEvents.map(sanitizeEventForClient);
    const turnOutline = extractTurnOutlineFromEvents(rawEvents);
    const axes = this.syncSessionPermissionsFromStore(sessionId);
    const rawSnapshot = this.projections.getSnapshot(sessionId);
    const snapshot: ProjectionSnapshot = {
      ...rawSnapshot,
      values: {
        ...rawSnapshot.values,
        permissions: {
          sandboxMode: axes.sandboxMode,
          approvalPolicy: axes.approvalPolicy,
          planMode: axes.planMode,
          preset: axesToPreset(axes),
        },
      },
    };
    const live = this.activeStreams.get(sessionId);
    return {
      metadata: meta,
      events,
      hasMoreBefore: false,
      oldestSeq: events[0]?.seq ?? 0,
      turnOutline,
      turnOutlineComplete: true,
      projection: snapshot,
      running: this.activeControllers.has(sessionId),
      liveStream: live ? { ...live } : null,
      inbox: this.getOrCreateInbox(sessionId).snapshot(),
    };
  }

  async getSessionDetailAsync(
    sessionId: string,
    options: { tailEvents?: number; tailTurns?: number } = {}
  ) {
    const meta = this.store.getMetadata(sessionId);
    if (!meta) throw new Error(`Session "${sessionId}" not found`);

    const tail = await this.store.readTailWindowAsync(sessionId, {
      tailEvents: options.tailEvents,
      tailTurns: options.tailTurns,
    });
    const settings = this.settingsScope.getSnapshot().value;
    let axes: PermissionAxes;
    if (this.permissions.hasSessionAxes(sessionId)) {
      axes = this.permissions.getAxes(sessionId);
    } else if (!tail.fromTailScan) {
      axes = this.syncSessionPermissionsFromStore(sessionId);
    } else {
      // Cold tail-scan fast path: hydrate directly from tail events or persisted metadata/settings
      const hasTailPerm = tail.events.some(
        (ev) => ev.type === 'sandbox/mode' || ev.type === 'approval/policy' || ev.type === 'plan/mode'
      );
      if (hasTailPerm && tail.projection.values.permissions) {
        const tp = tail.projection.values.permissions as {
          sandboxMode: PermissionAxes['sandboxMode'];
          approvalPolicy: PermissionAxes['approvalPolicy'];
          planMode: boolean;
        };
        axes = this.permissions.setAxes(sessionId, {
          sandboxMode: tp.sandboxMode,
          approvalPolicy: tp.approvalPolicy,
          planMode: Boolean(tp.planMode),
          autoFastPath: settings.permissions.autoFastPath,
        });
      } else {
        const preset: Exclude<PermissionPreset, 'custom'> =
          meta.permissionPreset === 'full' ||
          meta.permissionPreset === 'review' ||
          meta.permissionPreset === 'strict'
            ? meta.permissionPreset
            : settings.permissions.defaultPreset;
        const applied = this.permissions.applyPreset(sessionId, preset);
        axes = this.permissions.setAxes(sessionId, {
          ...applied,
          autoFastPath: preset === 'strict' ? false : preset === 'full' ? true : settings.permissions.autoFastPath,
        });
      }
    }

    const snapshot: ProjectionSnapshot = {
      ...tail.projection,
      values: {
        ...tail.projection.values,
        permissions: {
          sandboxMode: axes.sandboxMode,
          approvalPolicy: axes.approvalPolicy,
          planMode: axes.planMode,
          preset: axesToPreset(axes),
        },
      },
    };
    const live = this.activeStreams.get(sessionId);
    return {
      metadata: meta,
      events: tail.events.map(sanitizeEventForClient),
      hasMoreBefore: tail.hasMoreBefore,
      oldestSeq: tail.oldestSeq,
      turnOutline: tail.turnOutline,
      turnOutlineComplete: tail.turnOutlineComplete,
      projection: snapshot,
      running: this.activeControllers.has(sessionId),
      liveStream: live ? { ...live } : null,
      inbox: this.getOrCreateInbox(sessionId).snapshot(),
    };
  }

  async getSessionHistoryPageAsync(
    sessionId: string,
    beforeSeq: number,
    optionsOrLimit: number | { limit?: number; turns?: number; targetSeq?: number } = 80
  ) {
    const page = await this.store.readHistoryPageBeforeAsync(sessionId, beforeSeq, optionsOrLimit);
    return {
      events: page.events.map(sanitizeEventForClient),
      hasMoreBefore: page.hasMoreBefore,
      oldestSeq: page.oldestSeq,
      loadedTurns: page.loadedTurns,
      turnOutline: page.turnOutline,
    };
  }

  async getSessionTurnOutlineAsync(sessionId: string) {
    const turns = await this.store.readTurnOutlineAsync(sessionId);
    return { turns };
  }

  async getToolDiffAsync(sessionId: string, eventId: string, beforeEventId?: string) {
    const ev = await this.store.getEventByIdAsync(sessionId, eventId);
    const rc = ev?.payload?.resultCard as Record<string, any> | undefined;
    if (!rc) {
      return { found: false, before: '', after: '' };
    }
    let before = typeof rc.before === 'string' ? rc.before : '';
    if (beforeEventId && beforeEventId !== eventId) {
      const beforeEv = await this.store.getEventByIdAsync(sessionId, beforeEventId);
      const beforeRc = beforeEv?.payload?.resultCard as Record<string, any> | undefined;
      if (beforeRc && typeof beforeRc.before === 'string') {
        before = beforeRc.before;
      }
    }
    const after = typeof rc.after === 'string' ? rc.after : '';
    return {
      found: true,
      path: String(rc.path ?? ''),
      before,
      after,
      addedLines: typeof rc.addedLines === 'number' ? rc.addedLines : undefined,
      removedLines: typeof rc.removedLines === 'number' ? rc.removedLines : undefined,
    };
  }

  getSessionDeleteImpact(sessionId: string) {
    const meta = this.store.getMetadata(sessionId);
    const impact = this.store.getDeleteImpact(sessionId);
    const files = [...impact.files];

    // Check attachments referenced exclusively by this session
    const events = this.store.getEvents(sessionId);
    const myAttachmentIds = new Set<string>();
    for (const ev of events) {
      const atts = ev.payload.attachments as Array<{ id?: string }> | undefined;
      if (Array.isArray(atts)) {
        for (const a of atts) {
          if (a?.id) myAttachmentIds.add(a.id);
        }
      }
    }
    if (myAttachmentIds.size > 0) {
      const sharedIds = new Set<string>();
      for (const other of this.store.listSessions()) {
        if (other.id === sessionId) continue;
        for (const ev of this.store.getEvents(other.id)) {
          const atts = ev.payload.attachments as Array<{ id?: string }> | undefined;
          if (Array.isArray(atts)) {
            for (const a of atts) {
              if (a?.id && myAttachmentIds.has(a.id)) sharedIds.add(a.id);
            }
          }
        }
      }
      for (const attId of myAttachmentIds) {
        if (sharedIds.has(attId)) continue;
        const attMeta = this.attachments.getMeta(attId);
        if (attMeta) {
          const full = path.join(this.homeDir, 'attachments', attMeta.relativePath);
          if (fs.existsSync(full)) {
            files.push({ path: full, kind: 'attachment', sizeBytes: attMeta.sizeBytes });
          }
        }
      }
    }

    return {
      sessionId,
      title: meta?.title ?? sessionId,
      files,
    };
  }

  deleteSession(sessionId: string): { deleted: boolean; deletedFiles: string[] } {
    this.cancelSession(sessionId);
    const impact = this.getSessionDeleteImpact(sessionId);
    const base = this.store.deleteSession(sessionId);
    const deletedFiles = [...base.deletedFiles];
    for (const f of impact.files) {
      if (f.kind === 'attachment' && fs.existsSync(f.path)) {
        try {
          fs.unlinkSync(f.path);
          deletedFiles.push(f.path);
        } catch {
          // ignore
        }
      }
    }
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    return { deleted: base.deleted, deletedFiles };
  }

  setSessionWorkspace(sessionId: string, workspacePath: string | null): SessionMetadata {
    const meta = this.store.updateMetadata(sessionId, { workspacePath });
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    this.broadcast({ type: 'session/metadata', metadata: meta });
    return meta;
  }

  renameSession(sessionId: string, rawTitle: string): SessionMetadata {
    const clean = String(rawTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
    if (!clean) throw new Error('Session title cannot be empty');
    const meta = this.store.updateMetadata(sessionId, { title: clean, userRenamed: true });
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    this.broadcast({ type: 'session/metadata', metadata: meta });
    return meta;
  }

  private async refineSessionTitleAsync(
    sessionId: string,
    userPrompt: string,
    providerId: ProviderId,
    modelId: string
  ): Promise<void> {
    try {
      const currentMeta = this.store.getMetadata(sessionId);
      if (!currentMeta || currentMeta.userRenamed) return;

      const isCjk = /[\u4e00-\u9fff]/.test(userPrompt);
      const llmTitle = await this.llm.completeShortText({
        sessionId,
        providerId,
        modelId,
        maxTokens: 30,
        temperature: 0.2,
        timeoutMs: 10_000,
        systemPrompt: isCjk
          ? '你是一个标题提炼助手。请根据用户首条消息的核心意图，生成一个简短、完整、无标点截断的会话标题（中文 4 到 12 字，可保留关键英文专有名词，如“Atoll Jelly 泻湖场景”）。仅输出标题本身，不要引号、书名号、句号或任何前缀解释。'
          : 'Generate a crisp, complete 3-5 word session title summarizing the core intent of the user prompt. Output ONLY the title with no quotes, markdown, or trailing punctuation.',
        userPrompt: userPrompt.slice(0, 600),
      });

      if (!llmTitle) return;
      const latestMeta = this.store.getMetadata(sessionId);
      if (!latestMeta || latestMeta.userRenamed) return;

      const stripped = llmTitle
        .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
        .replace(/^\s*(?:标题|会话标题|title)\s*[:：]\s*/i, '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? '';

      const rawClean = stripUnbalancedQuotes(
        stripped
          .replace(/^[「『《“"'`#*\-\s]+|[」』》”"'`。！？!?.:：\s]+$/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      );
      const cleaned = truncateAtNaturalBoundary(rawClean, 28);
      if (cleaned.length < 2) return;

      const updated = this.store.updateMetadata(sessionId, { title: cleaned });
      this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
      this.broadcast({ type: 'session/metadata', metadata: updated });
    } catch {
      // keep transitional natural-boundary heuristic title cleanly
    }
  }

  setPermissionPreset(sessionId: string, preset: Exclude<PermissionPreset, 'custom'>) {
    this.syncSessionPermissionsFromStore(sessionId);
    const axes = this.permissions.applyPreset(sessionId, preset);
    this.store.append(sessionId, {
      type: 'sandbox/mode',
      source: 'user',
      payload: { mode: axes.sandboxMode },
    });
    this.store.append(sessionId, {
      type: 'approval/policy',
      source: 'user',
      payload: { policy: axes.approvalPolicy, autoFastPath: axes.autoFastPath },
    });
    this.store.updateMetadata(sessionId, { permissionPreset: preset });
    this.store.flush(sessionId);

    // Persist as single source of truth in settings.yaml so restarts & new sessions match UI
    const snap = this.settingsScope.getSnapshot();
    if (
      snap.value.permissions.defaultPreset !== preset ||
      snap.value.permissions.autoFastPath !== axes.autoFastPath
    ) {
      this.settingsScope.patch(snap.revision, {
        permissions: {
          ...snap.value.permissions,
          defaultPreset: preset,
          autoFastPath: axes.autoFastPath,
        },
      });
    }

    return {
      ...axes,
      preset,
      deferredToNextTurn: this.activeControllers.has(sessionId),
    };
  }

  setPlanMode(sessionId: string, enabled: boolean) {
    const axes = this.permissions.setAxes(sessionId, { planMode: enabled });
    this.store.append(sessionId, {
      type: 'plan/mode',
      source: 'user',
      payload: { enabled },
    });
    return axes;
  }

  setToolMode(sessionId: string, mode: ToolsPresentationMode) {
    this.store.updateMetadata(sessionId, { toolMode: mode });
    return { mode };
  }

  setHttpBaseUrl(url: string): void {
    this.httpBaseUrl = url.replace(/\/+$/, '');
  }

  private loadMediaRegistry(): void {
    try {
      if (!fs.existsSync(this.mediaIndexPath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.mediaIndexPath, 'utf8')) as Record<
        string,
        { filePath: string; mimeType: string; name: string }
      >;
      for (const [id, entry] of Object.entries(parsed ?? {})) {
        if (entry && typeof entry.filePath === 'string' && typeof entry.mimeType === 'string') {
          this.mediaRegistry.set(id, entry);
        }
      }
    } catch {
      // ignore corrupted media index
    }
  }

  private saveMediaRegistry(): void {
    try {
      fs.mkdirSync(path.dirname(this.mediaIndexPath), { recursive: true });
      const obj = Object.fromEntries(this.mediaRegistry.entries());
      fs.writeFileSync(this.mediaIndexPath, JSON.stringify(obj, null, 2), 'utf8');
    } catch {
      // non-fatal
    }
  }

  resolveMediaAsset(id: string): { filePath: string; mimeType: string; name: string } | null {
    const registered = this.mediaRegistry.get(id);
    if (registered && fs.existsSync(registered.filePath)) {
      return registered;
    }
    const meta = this.attachments.getMeta(id);
    if (meta) {
      const fullPath = this.attachments.getFullPath(id);
      if (fullPath && fs.existsSync(fullPath)) {
        return { filePath: fullPath, mimeType: meta.mimeType, name: meta.name };
      }
      if (meta.localPath && fs.existsSync(meta.localPath)) {
        return { filePath: meta.localPath, mimeType: meta.mimeType, name: meta.name };
      }
    }
    return null;
  }

  importLocalFiles(filePaths: string[]): AttachmentMeta[] {
    const imported: AttachmentMeta[] = [];
    const seen = new Set<string>();
    let registryDirty = false;

    for (const raw of filePaths) {
      if (!raw || !raw.trim()) continue;
      const absPath = path.resolve(raw.trim());
      const normKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
      if (seen.has(normKey)) continue;
      seen.add(normKey);

      if (!fs.existsSync(absPath)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const name = path.basename(absPath);
      const classified = classifyFileExtension(absPath);

      if (classified.category === 'image') {
        const buf = fs.readFileSync(absPath);
        const stored = this.attachments.put(buf, {
          name,
          mimeType: classified.mimeType,
          kind: 'image',
          localPath: absPath,
        });
        const mediaUrl = `${this.httpBaseUrl}/media/${encodeURIComponent(stored.id)}`;
        const previewDataUrl =
          buf.length <= 256_000
            ? `data:${classified.mimeType};base64,${buf.toString('base64')}`
            : undefined;
        imported.push({
          ...stored,
          kind: 'image',
          localPath: absPath,
          mediaUrl,
          previewDataUrl,
        });
      } else if (classified.category === 'video') {
        const hash = crypto
          .createHash('sha256')
          .update(`${absPath}:${stat.size}:${stat.mtimeMs}`)
          .digest('hex');
        const id = `vid_${hash.slice(0, 16)}`;
        this.mediaRegistry.set(id, { filePath: absPath, mimeType: classified.mimeType, name });
        registryDirty = true;
        imported.push({
          id,
          sha256: hash,
          name,
          mimeType: classified.mimeType,
          sizeBytes: stat.size,
          relativePath: '',
          kind: 'video',
          localPath: absPath,
          mediaUrl: `${this.httpBaseUrl}/media/${encodeURIComponent(id)}`,
        });
      } else {
        // Word / PPT / PDF / Markdown / Code / Text: bind true local absolute path
        const hash = crypto
          .createHash('sha256')
          .update(`${absPath}:${stat.size}:${stat.mtimeMs}`)
          .digest('hex');
        const id = `doc_${hash.slice(0, 16)}`;
        imported.push({
          id,
          sha256: hash,
          name,
          mimeType: classified.mimeType,
          sizeBytes: stat.size,
          relativePath: '',
          kind: 'document',
          localPath: absPath,
        });
      }
    }

    if (registryDirty) {
      this.saveMediaRegistry();
    }
    return imported;
  }

  uploadAttachment(params: {
    name: string;
    mimeType: string;
    base64: string;
    localPath?: string;
  }): AttachmentMeta {
    if (params.localPath && fs.existsSync(params.localPath)) {
      const localRes = this.importLocalFiles([params.localPath]);
      if (localRes.length > 0) return localRes[0]!;
    }
    const buf = Buffer.from(params.base64, 'base64');
    const classified = classifyFileExtension(params.name);
    const resolvedMime =
      params.mimeType && params.mimeType !== 'application/octet-stream'
        ? params.mimeType
        : classified.mimeType;
    const kind: 'image' | 'video' | 'document' =
      classified.category === 'image' || resolvedMime.startsWith('image/')
        ? 'image'
        : classified.category === 'video' || resolvedMime.startsWith('video/')
          ? 'video'
          : 'document';
    const stored = this.attachments.put(buf, {
      name: params.name,
      mimeType: resolvedMime,
      kind,
    });
    const fullPath = this.attachments.getFullPath(stored.id);
    const mediaUrl =
      kind === 'image' || kind === 'video'
        ? `${this.httpBaseUrl}/media/${encodeURIComponent(stored.id)}`
        : undefined;
    const previewDataUrl =
      kind === 'image' && buf.length <= 256_000
        ? `data:${resolvedMime};base64,${buf.toString('base64')}`
        : undefined;
    return {
      ...stored,
      kind,
      localPath: fullPath ?? stored.localPath,
      mediaUrl,
      previewDataUrl,
    };
  }

  async sendMessage(params: {
    sessionId: string;
    text: string;
    mode?: 'auto' | 'followup' | 'steer';
    attachments?: AttachmentMeta[];
    providerId?: ProviderId;
    modelId?: string;
    reasoningEffort?: ReasoningEffort;
    toolMode?: ToolsPresentationMode;
    clientSentAtMs?: number;
  }): Promise<{ queued: boolean; queueMode?: 'followup' | 'steer'; messageId?: string }> {
    const { sessionId, text } = params;
    const settings = this.settingsScope.getSnapshot().value;
    const meta = this.store.getMetadata(sessionId);
    const resolvedProviderId = params.providerId ?? (meta?.providerId as ProviderId | undefined) ?? settings.model.activeProviderId;
    const resolvedModelId = params.modelId ?? meta?.modelId ?? settings.model.activeModelId;

    if (!resolvedProviderId || !resolvedModelId || !this.catalog.getProvider(resolvedProviderId)) {
      throw new Error('NO_MODEL_CONFIGURED: 未配置或未选择模型，请先在「设置 → 模型」中添加模型提供商并选择模型。');
    }

    const inbox = this.getOrCreateInbox(sessionId);

    // If a turn is currently running, route automatically to dual-queue Inbox!
    if (this.activeControllers.has(sessionId)) {
      const route = params.mode === 'steer' ? 'steer' : 'followup';
      const queuedMsg = route === 'steer' ? inbox.steer(text) : inbox.followup(text);
      return { queued: true, queueMode: route, messageId: queuedMsg.id };
    }

    void this.runTurnDriver(sessionId, text, {
      ...params,
      providerId: resolvedProviderId,
      modelId: resolvedModelId,
    });
    return { queued: false };
  }

  editQueuedMessage(sessionId: string, messageId: string, newText: string): boolean {
    return this.getOrCreateInbox(sessionId).edit(messageId, newText);
  }

  cancelQueuedMessage(sessionId: string, messageId: string): boolean {
    return this.getOrCreateInbox(sessionId).cancel(messageId);
  }

  cancelSession(sessionId: string): boolean {
    // Reject any pending approvals belonging to this session immediately so turn never hangs
    for (const [reqId, slot] of Array.from(this.pendingApprovals.entries())) {
      if (slot.sessionId === sessionId) {
        this.pendingApprovals.delete(reqId);
        slot.resolve({ approved: false, reason: 'Session cancelled by user' });
      }
    }
    const ctrl = this.activeControllers.get(sessionId);
    if (!ctrl) return false;
    ctrl.abort();
    // Round-31 P1: Immediately emit running=false on user cancel so UI unlocks in <30ms
    this.broadcast({ type: 'session/status', sessionId, running: false });
    return true;
  }

  /**
   * Round-31 P1 (Model Switch Divider):
   * Records or merges in-place a non-payload `model/switch` event for non-blank sessions.
   */
  recordSessionModelSwitch(
    sessionId: string,
    params: {
      providerId: ProviderId;
      modelId: string;
      reasoningEffort?: ReasoningEffort;
    }
  ): { recorded: boolean; updated: boolean; event?: SessionEvent } {
    if (!sessionId || !params.providerId || !params.modelId) {
      return { recorded: false, updated: false };
    }
    const modelEntry = this.catalog.getModel(params.providerId, params.modelId);
    const modelName = modelEntry?.name?.trim() || params.modelId;
    const supportsReasoning = Boolean(
      !modelEntry ||
        (modelEntry.reasoningEfforts &&
          modelEntry.reasoningEfforts.some((e) => e !== 'off'))
    );
    const res = this.store.recordOrMergeModelSwitch(sessionId, {
      providerId: params.providerId,
      modelId: params.modelId,
      modelName,
      reasoningEffort: params.reasoningEffort ?? 'off',
      supportsReasoning,
    });
    if (!res) {
      return { recorded: false, updated: false };
    }
    // `append()` already broadcasts `session/event`; only in-place merged updates need an explicit push
    if (res.updated) {
      this.broadcast({
        type: 'session/event-updated',
        sessionId,
        event: sanitizeEventForClient(res.event),
      });
    }
    return { recorded: true, updated: res.updated, event: res.event };
  }

  resolveApproval(requestId: string, resolution: ApprovalResolution): boolean {
    const slot = this.pendingApprovals.get(requestId);
    if (!slot) return false;
    this.pendingApprovals.delete(requestId);
    slot.resolve(resolution);
    return true;
  }

  /**
   * Enforces strict default workspace sandboxing (P0 Bug #2):
   * NEVER allows the application installation/binary directory (e.g. win-unpacked/ containing Lite Agent.exe)
   * to be used as an Agent workspace. Unassigned sessions get an isolated folder under Documents/LiteAgent/workspaces/<sessionId>.
   */
  resolveSessionWorkspace(sessionId: string, explicitWorkspace?: string | null): string {
    const isForbiddenAppDir = (candidate: string): boolean => {
      const resolved = path.resolve(candidate);
      const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      // Check if candidate is the app executable directory or contains Lite Agent.exe / resources/app.asar
      const execDir = path.resolve(path.dirname(process.execPath));
      const normExec = process.platform === 'win32' ? execDir.toLowerCase() : execDir;
      const isPackagedExe = /lite\s*(?:code|agent)\.exe$/i.test(path.basename(process.execPath));
      if (isPackagedExe && (norm === normExec || norm.startsWith(normExec + path.sep))) {
        return true;
      }
      if (
        fs.existsSync(path.join(resolved, 'Lite Code.exe')) ||
        fs.existsSync(path.join(resolved, 'Lite Agent.exe')) ||
        fs.existsSync(path.join(resolved, 'resources', 'app.asar'))
      ) {
        return true;
      }
      return false;
    };

    if (explicitWorkspace && explicitWorkspace.trim() && !isForbiddenAppDir(explicitWorkspace)) {
      const abs = path.resolve(explicitWorkspace.trim());
      fs.mkdirSync(abs, { recursive: true });
      return abs;
    }

    const docsRoot = path.join(os.homedir(), 'Documents', 'LiteAgent', 'workspaces', sessionId);
    try {
      fs.mkdirSync(docsRoot, { recursive: true });
      return docsRoot;
    } catch {
      const fallback = path.join(this.homeDir, 'workspaces', sessionId);
      fs.mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }

  private enqueueCoalescedDelta(sessionId: string, kind: 'thinking_delta' | 'text_delta', chunk: string): void {
    let slot = this.streamDeltaBuffers.get(sessionId);
    if (!slot) {
      slot = { thinking: '', text: '', timer: null };
      this.streamDeltaBuffers.set(sessionId, slot);
    }
    if (kind === 'thinking_delta') slot.thinking += chunk;
    else slot.text += chunk;

    if (!slot.timer) {
      slot.timer = setTimeout(() => {
        this.flushCoalescedDeltas(sessionId);
      }, STREAM_DELTA_BATCH_MS);
    }
  }

  private flushCoalescedDeltas(sessionId: string): void {
    const slot = this.streamDeltaBuffers.get(sessionId);
    if (!slot) return;
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    const thinking = slot.thinking;
    const text = slot.text;
    slot.thinking = '';
    slot.text = '';
    if (thinking) {
      this.broadcast({ type: 'session/stream', sessionId, event: { type: 'thinking_delta', text: thinking } });
    }
    if (text) {
      this.broadcast({ type: 'session/stream', sessionId, event: { type: 'text_delta', text } });
    }
  }

  recallSessionMessage(sessionId: string, eventId: string) {
    this.cancelSession(sessionId);
    const res = this.store.recallFromEvent(sessionId, eventId);
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    const detail = this.getSessionDetail(sessionId);
    this.broadcast({
      type: 'projection/snapshot',
      snapshot: detail.projection,
      changedKeys: ['todos', 'tokenMeter', 'subagents', 'permissions', 'pendingApprovals', 'diffs', 'inbox'],
    });
    return { ...res, detail };
  }

  /**
   * Snapshot Rollback: Recalls a message and optionally restores
   * workspace files back to the exact Git-tree snapshot captured right before that turn started!
   */
  async recallSessionMessageAsync(
    sessionId: string,
    eventId: string,
    options?: { restoreFiles?: boolean }
  ) {
    const metaBefore = this.store.getMetadata(sessionId);
    const base = this.recallSessionMessage(sessionId, eventId);
    let filesRestored = false;
    let restoredFiles: string[] = [];
    let removedFiles: string[] = [];

    if (options?.restoreFiles && base.recalled && base.snapshotTreeBefore) {
      const ws = this.resolveSessionWorkspace(sessionId, metaBefore?.workspacePath);
      const restoreRes = await this.snapshots.restoreTree(ws, base.snapshotTreeBefore);
      filesRestored = restoreRes.restored;
      restoredFiles = restoreRes.restoredFiles;
      removedFiles = restoreRes.removedFiles;
    }

    return {
      ...base,
      filesRestored,
      restoredFiles,
      removedFiles,
    };
  }

  /**
   * Session Fork: Branches a new independent session up through `upToEventId`.
   */
  forkSessionFromEvent(sessionId: string, upToEventId?: string) {
    const forkedMeta = this.store.forkFromEvent(sessionId, upToEventId);
    this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
    const detail = this.getSessionDetail(forkedMeta.id);
    return { metadata: forkedMeta, detail };
  }

  previewFile(params: { filePath: string; sessionId?: string | null; workspacePath?: string | null }) {
    const raw = params.filePath.trim();
    const baseDir = params.sessionId
      ? this.resolveSessionWorkspace(params.sessionId, params.workspacePath)
      : params.workspacePath || path.join(this.homeDir, 'workspaces');
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);

    if (!fs.existsSync(resolved)) {
      return {
        exists: false,
        path: resolved,
        name: path.basename(resolved),
        kind: 'unsupported' as const,
        sizeBytes: 0,
        error: '文件不存在或已被移动',
      };
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return {
        exists: true,
        path: resolved,
        name: path.basename(resolved),
        kind: 'unsupported' as const,
        sizeBytes: 0,
        error: '目标为目录，请在文件资源管理器中打开',
      };
    }

    const ext = path.extname(resolved).toLowerCase();
    const name = path.basename(resolved);
    const maxPreviewBytes = 2 * 1024 * 1024;
    if (stat.size > maxPreviewBytes) {
      return {
        exists: true,
        path: resolved,
        name,
        kind: 'unsupported' as const,
        sizeBytes: stat.size,
        error: '文件体积超过 2 MB，请在文件资源管理器中打开',
      };
    }

    if (ext === '.html' || ext === '.htm') {
      return {
        exists: true,
        path: resolved,
        name,
        kind: 'html' as const,
        sizeBytes: stat.size,
        content: fs.readFileSync(resolved, 'utf8'),
      };
    }
    if (ext === '.md' || ext === '.markdown') {
      return {
        exists: true,
        path: resolved,
        name,
        kind: 'markdown' as const,
        sizeBytes: stat.size,
        content: fs.readFileSync(resolved, 'utf8'),
      };
    }
    if (
      ext === '.docx' ||
      ext === '.doc' ||
      ext === '.pptx' ||
      ext === '.ppt' ||
      ext === '.pdf'
    ) {
      try {
        const parsed = parseAnyDocumentOrMedia(resolved);
        return {
          exists: true,
          path: resolved,
          name,
          kind: 'markdown' as const,
          sizeBytes: stat.size,
          content: parsed.text.slice(0, 120_000),
        };
      } catch {
        // fall through to unsupported
      }
    }
    const imageMime: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
    };
    if (imageMime[ext]) {
      const b64 = fs.readFileSync(resolved).toString('base64');
      return {
        exists: true,
        path: resolved,
        name,
        kind: 'image' as const,
        sizeBytes: stat.size,
        mimeType: imageMime[ext],
        dataUrl: `data:${imageMime[ext]};base64,${b64}`,
      };
    }

    const textExts = new Set([
      '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css', '.scss', '.less',
      '.py', '.rs', '.go', '.java', '.kt', '.c', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php',
      '.sh', '.ps1', '.bat', '.cmd', '.yaml', '.yml', '.toml', '.ini', '.conf', '.xml',
      '.sql', '.csv', '.txt', '.log', '.env', '.gitignore', '.dockerfile',
    ]);
    if (textExts.has(ext) || !ext) {
      const buf = fs.readFileSync(resolved);
      // Simple binary check (null byte in first 4KB)
      const headLen = Math.min(buf.length, 4096);
      let hasNull = false;
      for (let i = 0; i < headLen; i++) {
        if (buf[i] === 0) {
          hasNull = true;
          break;
        }
      }
      if (!hasNull) {
        return {
          exists: true,
          path: resolved,
          name,
          kind: 'code' as const,
          language: ext ? ext.slice(1) : 'text',
          sizeBytes: stat.size,
          content: buf.toString('utf8').slice(0, 200_000),
        };
      }
    }

    return {
      exists: true,
      path: resolved,
      name,
      kind: 'unsupported' as const,
      sizeBytes: stat.size,
    };
  }

  /**
   * Round-38 Item 3: Fast file stat & absolute path resolution for the File/Image right-click context menu.
   * Ensures extensionless legacy attachments resolve to a Windows-recognizable `.png`/`.jpg` sibling when present.
   */
  statFile(params: { filePath: string; sessionId?: string | null; workspacePath?: string | null }) {
    const raw = String(params.filePath ?? '').trim();
    const baseDir = params.sessionId
      ? this.resolveSessionWorkspace(params.sessionId, params.workspacePath)
      : params.workspacePath || path.join(this.homeDir, 'workspaces');
    const resolvedRaw = raw
      ? path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(baseDir, raw)
      : '';
    if (!resolvedRaw || !fs.existsSync(resolvedRaw)) {
      return {
        exists: false,
        resolvedPath: resolvedRaw,
        name: resolvedRaw ? path.basename(resolvedRaw) : raw,
        ext: resolvedRaw ? path.extname(resolvedRaw).toLowerCase() : '',
        isImage: /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)$/i.test(resolvedRaw || raw),
        isDirectory: false,
        sizeBytes: 0,
      };
    }
    const stat = fs.statSync(resolvedRaw);
    const fixedPath = stat.isFile() ? ensureFileWithExtension(resolvedRaw) : resolvedRaw;
    const ext = path.extname(fixedPath).toLowerCase();
    return {
      exists: true,
      resolvedPath: fixedPath,
      name: path.basename(fixedPath),
      ext,
      isImage: /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)$/i.test(ext),
      isDirectory: stat.isDirectory(),
      sizeBytes: stat.size,
    };
  }

  openFileExternal(params: { filePath: string; sessionId?: string | null; workspacePath?: string | null }): { ok: boolean; path: string } {
    const raw = params.filePath.trim();
    const baseDir = params.sessionId
      ? this.resolveSessionWorkspace(params.sessionId, params.workspacePath)
      : params.workspacePath || path.join(this.homeDir, 'workspaces');
    const resolvedRaw = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
    if (!fs.existsSync(resolvedRaw)) {
      return { ok: false, path: resolvedRaw };
    }
    const resolved = ensureFileWithExtension(resolvedRaw);
    try {
      if (process.platform === 'win32') {
        const child = spawn('cmd.exe', ['/c', 'start', '', resolved], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
      } else if (process.platform === 'darwin') {
        const child = spawn('open', [resolved], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const child = spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      return { ok: true, path: resolved };
    } catch {
      return { ok: false, path: resolved };
    }
  }

  revealInFileExplorer(params: { filePath: string; sessionId?: string | null; workspacePath?: string | null }): { ok: boolean; path: string } {
    const raw = params.filePath.trim();
    const baseDir = params.sessionId
      ? this.resolveSessionWorkspace(params.sessionId, params.workspacePath)
      : params.workspacePath || path.join(this.homeDir, 'workspaces');
    const resolvedRaw = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
    const exists = fs.existsSync(resolvedRaw);
    const resolved = exists ? ensureFileWithExtension(resolvedRaw) : resolvedRaw;
    const target = exists ? resolved : path.dirname(resolved);
    try {
      if (process.platform === 'win32') {
        const args = exists ? [`/select,${resolved}`] : [target];
        const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore' });
        child.unref();
      } else if (process.platform === 'darwin') {
        const args = exists ? ['-R', resolved] : [target];
        const child = spawn('open', args, { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const dir = exists && fs.statSync(resolved).isFile() ? path.dirname(resolved) : target;
        const child = spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      return { ok: true, path: resolved };
    } catch {
      return { ok: false, path: resolved };
    }
  }

  async searchSessions(query: string, activeSessionId?: string): Promise<SearchHit[]> {
    return this.fts5.search({ query, activeSessionId, limit: 25 });
  }

  /**
   * Round-17 Item 14: Aggregates local usage analytics across all persisted JSONL sessions
   * (KPIs, 180-day daily activity heatmap series, and per-model call/token breakdown).
   */
  async getUsageAnalyticsAsync(): Promise<{
    totalTokens: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
    totalTurns: number;
    peakDailyTokens: number;
    peakTurnTokens: number;
    longestSessionDurationMs: number;
    currentStreakDays: number;
    longestStreakDays: number;
    dailySeries: Array<{
      date: string;
      tokens: number;
      inputTokens: number;
      outputTokens: number;
      turns: number;
      durationMs: number;
    }>;
    modelBreakdown: Array<{
      modelId: string;
      providerId: string;
      calls: number;
      tokens: number;
      inputTokens: number;
      outputTokens: number;
      sharePct: number;
    }>;
  }> {
    this.store.flushAll();
    const sessionsDir = path.join(this.homeDir, 'sessions');
    const dailyMap = new Map<
      string,
      { tokens: number; inputTokens: number; outputTokens: number; turns: number; durationMs: number }
    >();
    const modelMap = new Map<
      string,
      { modelId: string; providerId: string; calls: number; tokens: number; inputTokens: number; outputTokens: number }
    >();

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let totalTurns = 0;
    let peakTurnTokens = 0;
    let longestSessionDurationMs = 0;

    const toDateKey = (ts: number): string => {
      const d = new Date(ts);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const sessions = this.store.listSessions();
    for (const meta of sessions) {
      const logPath = path.join(sessionsDir, `${meta.id}.jsonl`);
      if (!fs.existsSync(logPath)) continue;

      let activeModel = meta.modelId || 'unknown';
      let activeProvider = meta.providerId || '';
      let sessionDurationMs = 0;
      let currentTurnTokens = 0;

      const stream = fs.createReadStream(logPath, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          if (
            !line ||
            (!line.includes('"turn/start"') &&
              !line.includes('"turn/end"') &&
              !line.includes('"assistant/message"'))
          ) {
            continue;
          }
          let ev: any;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          const ts = typeof ev.timestamp === 'number' && ev.timestamp > 0 ? ev.timestamp : meta.updatedAt;
          const dateKey = toDateKey(ts);

          if (ev.type === 'turn/start') {
            if (typeof ev.payload?.modelId === 'string' && ev.payload.modelId) {
              activeModel = ev.payload.modelId;
            }
            if (typeof ev.payload?.providerId === 'string' && ev.payload.providerId) {
              activeProvider = ev.payload.providerId;
            }
            currentTurnTokens = 0;
          } else if (ev.type === 'assistant/message' && ev.payload?.usage) {
            const u = ev.payload.usage as {
              inputTokens?: number;
              outputTokens?: number;
              cachedTokens?: number;
            };
            const inTok = Math.max(0, Number(u.inputTokens ?? 0));
            const outTok = Math.max(0, Number(u.outputTokens ?? 0));
            const cacheTok = Math.max(0, Number(u.cachedTokens ?? 0));
            const sumTok = inTok + outTok;
            if (sumTok > 0) {
              totalInputTokens += inTok;
              totalOutputTokens += outTok;
              totalCachedTokens += cacheTok;
              currentTurnTokens += sumTok;
              if (currentTurnTokens > peakTurnTokens) peakTurnTokens = currentTurnTokens;

              const dSlot = dailyMap.get(dateKey) ?? {
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                turns: 0,
                durationMs: 0,
              };
              dSlot.tokens += sumTok;
              dSlot.inputTokens += inTok;
              dSlot.outputTokens += outTok;
              dailyMap.set(dateKey, dSlot);

              const mKey = `${activeProvider}:${activeModel}`;
              const mSlot = modelMap.get(mKey) ?? {
                modelId: activeModel,
                providerId: activeProvider,
                calls: 0,
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
              };
              mSlot.calls += 1;
              mSlot.tokens += sumTok;
              mSlot.inputTokens += inTok;
              mSlot.outputTokens += outTok;
              modelMap.set(mKey, mSlot);
            }
          } else if (ev.type === 'turn/end') {
            totalTurns += 1;
            const dur = Math.max(0, Number(ev.payload?.durationMs ?? 0));
            sessionDurationMs += dur;
            const dSlot = dailyMap.get(dateKey) ?? {
              tokens: 0,
              inputTokens: 0,
              outputTokens: 0,
              turns: 0,
              durationMs: 0,
            };
            dSlot.turns += 1;
            dSlot.durationMs += dur;
            dailyMap.set(dateKey, dSlot);
          }
        }
      } finally {
        rl.close();
        stream.destroy();
      }

      if (sessionDurationMs > longestSessionDurationMs) {
        longestSessionDurationMs = sessionDurationMs;
      }
    }

    // Build contiguous 180-day series ending today
    const now = new Date();
    const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dailySeries: Array<{
      date: string;
      tokens: number;
      inputTokens: number;
      outputTokens: number;
      turns: number;
      durationMs: number;
    }> = [];
    let peakDailyTokens = 0;

    for (let offset = 179; offset >= 0; offset--) {
      const d = new Date(todayMidnight.getTime() - offset * 86_400_000);
      const key = toDateKey(d.getTime());
      const slot = dailyMap.get(key) ?? {
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        turns: 0,
        durationMs: 0,
      };
      if (slot.tokens > peakDailyTokens) peakDailyTokens = slot.tokens;
      dailySeries.push({ date: key, ...slot });
    }

    // Compute current & longest active streak days across all active dates
    const activeDates = Array.from(dailyMap.entries())
      .filter(([, v]) => v.tokens > 0 || v.turns > 0)
      .map(([k]) => k)
      .sort();

    let longestStreakDays = 0;
    let run = 0;
    let prevDayMs: number | null = null;
    for (const dateStr of activeDates) {
      const [y, m, day] = dateStr.split('-').map(Number);
      const ms = new Date(y!, (m! || 1) - 1, day!).getTime();
      if (prevDayMs !== null && Math.round((ms - prevDayMs) / 86_400_000) === 1) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > longestStreakDays) longestStreakDays = run;
      prevDayMs = ms;
    }

    let currentStreakDays = 0;
    const activeSet = new Set(activeDates);
    const todayKey = toDateKey(todayMidnight.getTime());
    const yesterdayKey = toDateKey(todayMidnight.getTime() - 86_400_000);
    let cursorMs = activeSet.has(todayKey)
      ? todayMidnight.getTime()
      : activeSet.has(yesterdayKey)
        ? todayMidnight.getTime() - 86_400_000
        : -1;
    while (cursorMs >= 0 && activeSet.has(toDateKey(cursorMs))) {
      currentStreakDays += 1;
      cursorMs -= 86_400_000;
    }

    const totalTokens = totalInputTokens + totalOutputTokens;
    const modelBreakdown = Array.from(modelMap.values())
      .sort((a, b) => b.tokens - a.tokens)
      .map((m) => ({
        ...m,
        sharePct: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 1000) / 10 : 0,
      }));

    return {
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCachedTokens,
      totalTurns,
      peakDailyTokens,
      peakTurnTokens,
      longestSessionDurationMs,
      currentStreakDays,
      longestStreakDays,
      dailySeries,
      modelBreakdown,
    };
  }

  async scanProvider(providerId: ProviderId): Promise<{ scannedCount: number; models: ProviderRouteConfig['models']; error?: string }> {
    const provider = this.catalog.getProvider(providerId);
    const key = provider ? this.credentials.resolve(provider.apiKeyEnv) : undefined;
    const result = await this.catalog.scanProviderCapabilities(providerId, key);
    if (!result.error && result.models.length > 0) {
      const snap = this.settingsScope.getSnapshot();
      const updatedList = (snap.value.model.configuredProviders ?? []).map((p) =>
        p.id === providerId ? { ...p, models: result.models } : p
      );
      this.settingsScope.patch(snap.revision, {
        model: { ...snap.value.model, configuredProviders: updatedList },
      });
    }
    return result;
  }

  async probeEndpoint(params: {
    baseUrl: string;
    protocol: 'openai' | 'anthropic';
    apiKey?: string;
    providerId?: string;
  }) {
    let resolvedKey = params.apiKey?.trim() || undefined;
    if (!resolvedKey && params.providerId) {
      const provider = this.catalog.getProvider(params.providerId);
      if (provider) {
        resolvedKey = this.credentials.resolve(provider.apiKeyEnv);
      }
    }
    return this.catalog.probeEndpointModels({
      ...params,
      apiKey: resolvedKey,
    });
  }

  addProvider(params: {
    mode: 'third-party' | 'custom';
    presetKey?: string;
    label: string;
    baseUrl: string;
    protocol: 'openai' | 'anthropic';
    apiKey?: string;
    models: Array<{
      id: string;
      name?: string;
      reasoningEfforts?: ReasoningEffort[];
      contextWindow?: number;
      maxContextWindow?: number;
      isContextManuallyEdited?: boolean;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsVideo?: boolean;
      inputModalities?: InputModality[];
    }>;
  }) {
    const snap = this.settingsScope.getSnapshot();
    const id = `prov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const apiKeyEnv = `LITE_AGENT_KEY_${id.toUpperCase()}`;

    if (params.apiKey?.trim()) {
      this.credentials.setSecret(apiKeyEnv, params.apiKey.trim());
    }

    const template = params.presetKey
      ? BUILTIN_PROVIDERS.find((p) => p.id === params.presetKey)
      : undefined;

    const normalizedModels: ModelCatalogEntry[] = params.models
      .filter((m) => m.id?.trim())
      .map((m) => {
        const cleanId = m.id.trim();
        const tmplModel = template?.models.find((tm) => tm.id === cleanId);
        const inferred = inferMaxModelCapabilities(cleanId);
        const efforts: ReasoningEffort[] =
          m.reasoningEfforts && m.reasoningEfforts.length > 0
            ? m.reasoningEfforts
            : tmplModel?.reasoningEfforts ?? ['off', 'low', 'medium', 'high', 'max'];
        const inferredModalities: InputModality[] = ['text'];
        if (m.supportsVision ?? tmplModel?.supportsVision ?? inferred.supportsVision) {
          inferredModalities.push('image');
        }
        if (m.supportsVideo ?? tmplModel?.supportsVideo ?? inferred.supportsVideo) {
          inferredModalities.push('video');
        }
        const modalities: InputModality[] =
          m.inputModalities && m.inputModalities.length > 0
            ? m.inputModalities
            : inferredModalities;
        const resolvedCtx = m.contextWindow ?? Math.max(tmplModel?.contextWindow ?? 0, inferred.contextWindow);
        const resolvedMaxCtx = m.maxContextWindow ?? resolvedCtx;
        return {
          id: cleanId,
          name: m.name?.trim() || tmplModel?.name || cleanId,
          providerId: id,
          badge: '',
          contextWindow: resolvedCtx,
          maxContextWindow: Math.max(resolvedMaxCtx, resolvedCtx),
          isContextManuallyEdited: Boolean(m.isContextManuallyEdited),
          maxOutputTokens: m.maxOutputTokens ?? Math.max(tmplModel?.maxOutputTokens ?? 0, inferred.maxOutputTokens),
          supportsVision: modalities.includes('image'),
          supportsVideo: modalities.includes('video'),
          supportsTools: true,
          inputModalities: modalities,
          reasoningEfforts: efforts,
          defaultEffort: efforts.includes('high') ? 'high' : (efforts[0] ?? 'low'),
          effortWireMap:
            tmplModel?.effortWireMap ??
            Object.fromEntries(
              efforts.map((e) => [e, e === 'off' ? { enabled: false } : { field: 'reasoning_effort', value: e }])
            ),
        };
      });

    if (normalizedModels.length === 0) {
      throw new Error('请至少添加一个模型 ID');
    }

    const entry: ConfiguredProviderEntry = {
      id,
      mode: params.mode,
      presetKey: params.presetKey,
      label: params.label.trim() || template?.label || '自定义提供商',
      baseUrl: params.baseUrl.trim(),
      protocol: params.protocol,
      apiKeyEnv,
      enabled: true,
      models: normalizedModels,
    };

    const nextList = [...(snap.value.model.configuredProviders ?? []), entry];
    const shouldActivate = !snap.value.model.activeProviderId || !snap.value.model.activeModelId;
    const firstModel = normalizedModels[0]!;

    const updatedSnap = this.settingsScope.patch(snap.revision, {
      model: {
        ...snap.value.model,
        configuredProviders: nextList,
        activeProviderId: shouldActivate ? entry.id : snap.value.model.activeProviderId,
        activeModelId: shouldActivate ? firstModel.id : snap.value.model.activeModelId,
        reasoningEffort: shouldActivate ? firstModel.defaultEffort : snap.value.model.reasoningEffort,
      },
    });

    return {
      provider: entry,
      revision: updatedSnap.revision,
      settings: updatedSnap.value,
      providers: this.catalog.listConfigurableProviders(),
      credentialsStatus: this.getCredentialsStatus(),
    };
  }

  updateProvider(params: {
    providerId: string;
    label?: string;
    baseUrl?: string;
    protocol?: 'openai' | 'anthropic';
    apiKey?: string;
    models?: Array<{
      id: string;
      name?: string;
      reasoningEfforts?: ReasoningEffort[];
      contextWindow?: number;
      maxContextWindow?: number;
      isContextManuallyEdited?: boolean;
      maxOutputTokens?: number;
      supportsVision?: boolean;
      supportsVideo?: boolean;
      inputModalities?: InputModality[];
    }>;
  }) {
    const snap = this.settingsScope.getSnapshot();
    const existing = (snap.value.model.configuredProviders ?? []).find(
      (p) => p.id === params.providerId
    );
    if (!existing) {
      throw new Error(`Provider "${params.providerId}" not found`);
    }

    if (typeof params.apiKey === 'string' && params.apiKey.trim()) {
      this.credentials.setSecret(existing.apiKeyEnv, params.apiKey.trim());
    }

    const template = existing.presetKey
      ? BUILTIN_PROVIDERS.find((p) => p.id === existing.presetKey)
      : undefined;

    let nextModels = existing.models;
    if (Array.isArray(params.models)) {
      nextModels = params.models
        .filter((m) => m.id?.trim())
        .map((m) => {
          const cleanId = m.id.trim();
          const prevModel = existing.models.find((pm) => pm.id === cleanId);
          const tmplModel = template?.models.find((tm) => tm.id === cleanId);
          const inferred = inferMaxModelCapabilities(cleanId);
          const efforts: ReasoningEffort[] =
            m.reasoningEfforts && m.reasoningEfforts.length > 0
              ? m.reasoningEfforts
              : prevModel?.reasoningEfforts ?? tmplModel?.reasoningEfforts ?? ['off', 'low', 'medium', 'high', 'max'];
          const inferredModalities: InputModality[] = ['text'];
          if (m.supportsVision ?? prevModel?.supportsVision ?? tmplModel?.supportsVision ?? inferred.supportsVision) {
            inferredModalities.push('image');
          }
          if (m.supportsVideo ?? prevModel?.supportsVideo ?? tmplModel?.supportsVideo ?? inferred.supportsVideo) {
            inferredModalities.push('video');
          }
          const modalities: InputModality[] =
            m.inputModalities && m.inputModalities.length > 0
              ? m.inputModalities
              : inferredModalities;
          const resolvedCtx =
            m.contextWindow ?? prevModel?.contextWindow ?? Math.max(tmplModel?.contextWindow ?? 0, inferred.contextWindow);
          const resolvedMaxCtx =
            m.maxContextWindow ??
            prevModel?.maxContextWindow ??
            Math.max(resolvedCtx, tmplModel?.contextWindow ?? 0, inferred.contextWindow);
          return {
            id: cleanId,
            name: m.name?.trim() || prevModel?.name || tmplModel?.name || cleanId,
            providerId: existing.id,
            badge: '',
            contextWindow: resolvedCtx,
            maxContextWindow: Math.max(resolvedMaxCtx, resolvedCtx),
            isContextManuallyEdited:
              typeof m.isContextManuallyEdited === 'boolean'
                ? m.isContextManuallyEdited
                : Boolean(prevModel?.isContextManuallyEdited),
            maxOutputTokens: m.maxOutputTokens ?? prevModel?.maxOutputTokens ?? Math.max(tmplModel?.maxOutputTokens ?? 0, inferred.maxOutputTokens),
            supportsVision: modalities.includes('image'),
            supportsVideo: modalities.includes('video'),
            supportsTools: true,
            inputModalities: modalities,
            reasoningEfforts: efforts,
            defaultEffort: efforts.includes('high') ? 'high' : (efforts[0] ?? 'low'),
            effortWireMap:
              prevModel?.effortWireMap ??
              tmplModel?.effortWireMap ??
              Object.fromEntries(
                efforts.map((e) => [e, e === 'off' ? { enabled: false } : { field: 'reasoning_effort', value: e }])
              ),
          };
        });
      if (nextModels.length === 0) {
        throw new Error('请至少保留一个模型');
      }
    }

    const updatedEntry: ConfiguredProviderEntry = {
      ...existing,
      label: params.label?.trim() || existing.label,
      baseUrl: params.baseUrl?.trim() || existing.baseUrl,
      protocol: params.protocol ?? existing.protocol,
      models: nextModels,
    };

    const nextList = (snap.value.model.configuredProviders ?? []).map((p) =>
      p.id === existing.id ? updatedEntry : p
    );

    const activeWasRemoved =
      snap.value.model.activeProviderId === existing.id &&
      snap.value.model.activeModelId &&
      !nextModels.some((m) => m.id === snap.value.model.activeModelId);

    const updatedSnap = this.settingsScope.patch(snap.revision, {
      model: {
        ...snap.value.model,
        configuredProviders: nextList,
        activeModelId: activeWasRemoved ? (nextModels[0]?.id ?? null) : snap.value.model.activeModelId,
      },
    });

    return {
      provider: updatedEntry,
      revision: updatedSnap.revision,
      settings: updatedSnap.value,
      providers: this.catalog.listConfigurableProviders(),
      credentialsStatus: this.getCredentialsStatus(),
    };
  }

  /**
   * Round-37 Item 3: Quick-switch a model's active context window tier from the Model Selector flyout.
   * - Clamps strictly within the model's real hardware/upstream ceiling (`maxContextWindow`)
   * - Persists `contextWindow` + `maxContextWindow` + `isContextManuallyEdited: true`
   * - Synchronizes live `tokenMeter` projection & compaction trigger context window immediately
   */
  setModelContextWindow(params: {
    providerId: string;
    modelId: string;
    contextWindow: number;
    sessionId?: string | null;
  }) {
    const snap = this.settingsScope.getSnapshot();
    const list = snap.value.model.configuredProviders ?? [];
    const provider = list.find((p) => p.id === params.providerId);
    if (!provider) {
      throw new Error(`Provider "${params.providerId}" not found`);
    }
    const targetModel = provider.models.find((m) => m.id === params.modelId);
    if (!targetModel) {
      throw new Error(`Model "${params.modelId}" not found in provider "${params.providerId}"`);
    }

    const inferred = inferMaxModelCapabilities(targetModel.id);
    const ceiling =
      typeof targetModel.maxContextWindow === 'number' && targetModel.maxContextWindow > 0
        ? Math.max(targetModel.maxContextWindow, targetModel.contextWindow ?? 0)
        : Math.max(targetModel.contextWindow ?? 0, inferred.contextWindow);
    const requested = Math.round(Number(params.contextWindow));
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new Error('Invalid contextWindow');
    }
    const clamped = Math.max(16_384, Math.min(ceiling, requested));

    const nextProviders = list.map((p) => {
      if (p.id !== params.providerId) return p;
      return {
        ...p,
        models: p.models.map((m) =>
          m.id === params.modelId
            ? {
                ...m,
                contextWindow: clamped,
                maxContextWindow: ceiling,
                isContextManuallyEdited: true,
              }
            : m
        ),
      };
    });

    const updatedSnap = this.settingsScope.patch(snap.revision, {
      model: {
        ...snap.value.model,
        configuredProviders: nextProviders,
      },
    });
    this.syncConfiguredProvidersFromSettings(updatedSnap.value);

    // Sync active session's tokenMeter projection immediately so progress ring & compaction ratio align
    const isActiveModel =
      updatedSnap.value.model.activeProviderId === params.providerId &&
      updatedSnap.value.model.activeModelId === params.modelId;
    if (params.sessionId && isActiveModel) {
      this.projections.updateTokenMeterContextWindow(params.sessionId, clamped);
    }

    return {
      providerId: params.providerId,
      modelId: params.modelId,
      contextWindow: clamped,
      maxContextWindow: ceiling,
      isContextManuallyEdited: true,
      revision: updatedSnap.revision,
      settings: updatedSnap.value,
      providers: this.catalog.listConfigurableProviders(),
      credentialsStatus: this.getCredentialsStatus(),
    };
  }

  removeProvider(providerId: string) {
    const snap = this.settingsScope.getSnapshot();
    const existing = (snap.value.model.configuredProviders ?? []).find((p) => p.id === providerId);
    if (existing) {
      this.credentials.deleteSecret(existing.apiKeyEnv);
    }
    const remaining = (snap.value.model.configuredProviders ?? []).filter((p) => p.id !== providerId);
    const wasActive = snap.value.model.activeProviderId === providerId;
    const fallbackProv = remaining[0];
    const fallbackModel = fallbackProv?.models[0];

    const updatedSnap = this.settingsScope.patch(snap.revision, {
      model: {
        ...snap.value.model,
        configuredProviders: remaining,
        activeProviderId: wasActive ? (fallbackProv?.id ?? null) : snap.value.model.activeProviderId,
        activeModelId: wasActive ? (fallbackModel?.id ?? null) : snap.value.model.activeModelId,
      },
    });

    return {
      revision: updatedSnap.revision,
      settings: updatedSnap.value,
      providers: this.catalog.listConfigurableProviders(),
      credentialsStatus: this.getCredentialsStatus(),
    };
  }

  patchSettings(expectedRevision: number, patch: Partial<LiteAgentSettings>) {
    const snap = this.settingsScope.patch(expectedRevision, patch);
    return {
      revision: snap.revision,
      settings: snap.value,
      credentialsStatus: this.getCredentialsStatus(),
    };
  }

  setCredential(keyRef: string, value: string) {
    this.credentials.setSecret(keyRef, value);
    const snap = this.settingsScope.getSnapshot();
    const status = this.getCredentialsStatus();
    this.broadcast({
      type: 'settings/updated',
      revision: snap.revision,
      settings: snap.value,
      providers: this.catalog.listConfigurableProviders(),
      credentialsStatus: status,
    });
    return status;
  }

  saveMemory(input: { category: MemoryCategory; title: string; description: string; body: string; tags?: string[] }): MemoryRecord {
    return this.memory.saveMemory(input);
  }

  deleteMemory(id: string): boolean {
    return this.memory.deleteMemory(id);
  }

  runAutoDream(workspacePath?: string | null) {
    return this.memory.runAutoDream(workspacePath);
  }

  toggleSkill(id: string, enabled: boolean): SkillDefinition[] {
    this.skills.setEnabled(id, enabled);
    return this.skills.list();
  }

  async runParallelForks(sessionId: string, branches: ForkBranchSpec[]) {
    const settings = this.settingsScope.getSnapshot().value;
    const meta = this.store.getMetadata(sessionId);
    const ws = this.resolveSessionWorkspace(sessionId, meta?.workspacePath);
    const surfaceMsgs = this.store.getSurface(sessionId).deriveMessages().map((d) => ({
      role: d.role,
      content: typeof d.content === 'string' || Array.isArray(d.content) ? (d.content as any) : JSON.stringify(d.content),
      toolCallId: d.toolCallId,
      toolName: d.toolName,
    }));
    const visibleTools = this.toolRegistry.getVisibleTools({ mode: meta?.toolMode ?? settings.model.toolMode });
    const providerId = (meta?.providerId as ProviderId | undefined) ?? settings.model.activeProviderId;
    const modelId = meta?.modelId ?? settings.model.activeModelId;
    if (!providerId || !modelId) {
      throw new Error('NO_MODEL_CONFIGURED: 请先配置模型后再运行并行分支');
    }
    return runCacheAlignedForks({
      parentSessionId: sessionId,
      providerId,
      modelId,
      reasoningEffort: (meta?.reasoningEffort as ReasoningEffort) ?? settings.model.reasoningEffort,
      parentSystemPrompt: this.buildSystemPrompt(
        meta?.toolMode ?? settings.model.toolMode,
        settings,
        (meta?.reasoningEffort as ReasoningEffort) ?? settings.model.reasoningEffort,
        { providerId, modelId }
      ),
      parentMessages: surfaceMsgs,
      parentTools: visibleTools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      pendingSiblingToolCallIds: branches.map((_, i) => `fork_call_${i}`),
      workspacePath: ws,
      branches,
      llm: this.llm,
      onBranchUpdate: (upd) => {
        this.store.append(sessionId, { type: 'subagent/update', source: 'system', payload: upd });
      },
    });
  }

  async connectMcpServer(config: McpServerConfig) {
    return this.mcp.connect(config);
  }

  getSandboxCapabilities(): SandboxCapabilities {
    return probeSandboxCapabilities();
  }

  private getOrCreateInbox(sessionId: string): DualQueueInbox {
    let inbox = this.sessionInboxes.get(sessionId);
    if (!inbox) {
      inbox = new DualQueueInbox(sessionId, this.store);
      this.sessionInboxes.set(sessionId, inbox);
    }
    return inbox;
  }

  private async handleApprovalRequest(req: ApprovalRequestPayload): Promise<ApprovalResolution> {
    this.store.append(req.sessionId, {
      type: 'approval/request',
      source: 'system',
      payload: req as unknown as Record<string, unknown>,
    });
    this.broadcast({ type: 'approval/request', request: req });

    return new Promise<ApprovalResolution>((resolve) => {
      this.pendingApprovals.set(req.requestId, {
        sessionId: req.sessionId,
        resolve: (resolution) => {
          this.store.append(req.sessionId, {
            type: 'approval/decision',
            source: 'user',
            payload: {
              requestId: req.requestId,
              approved: resolution.approved,
              rememberForSession: Boolean(resolution.rememberForSession),
              reason: resolution.reason,
            },
          });
          resolve(resolution);
        },
      });
    });
  }

  buildSystemPrompt(
    toolMode: ToolsPresentationMode,
    settings: LiteAgentSettings,
    reasoningEffort?: ReasoningEffort,
    activeModel?: { providerId?: ProviderId; modelId?: string },
    workspacePath?: string,
    projectRules?: string | null
  ): string {
    const terminal = this.resolveActiveTerminal(settings);
    const codeModeSdk =
      toolMode === 'code' || toolMode === 'both'
        ? generateTypeScriptSdk(this.toolRegistry.listAll())
        : undefined;
    const resolvedProviderId = activeModel?.providerId ?? settings.model.activeProviderId ?? undefined;
    const resolvedModelId = activeModel?.modelId ?? settings.model.activeModelId ?? undefined;
    const providerCfg = resolvedProviderId ? this.catalog.getProvider(resolvedProviderId) : undefined;
    const modelCfg =
      resolvedProviderId && resolvedModelId
        ? this.catalog.getModel(resolvedProviderId, resolvedModelId)
        : undefined;
    const resolvedContextWindow =
      resolvedProviderId && resolvedModelId
        ? this.llm.getContextWindow(resolvedProviderId, resolvedModelId)
        : modelCfg?.contextWindow;
    return buildLiteAgentSystemPrompt({
      settings,
      toolMode,
      terminal,
      workspacePath,
      contextWindow: resolvedContextWindow,
      projectRules,
      codeModeSdk,
      multiAgentEnabled: settings.model.multiAgentEnabled,
      reasoningEffort: reasoningEffort ?? settings.model.reasoningEffort,
      activeModelId: resolvedModelId,
      activeModelName: modelCfg?.name,
      activeProviderLabel: providerCfg?.label,
    }).fullPrompt;
  }

  private async runTurnDriver(
    sessionId: string,
    initialText: string,
    params: {
      attachments?: AttachmentMeta[];
      providerId?: ProviderId;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      toolMode?: ToolsPresentationMode;
      clientSentAtMs?: number;
    }
  ): Promise<void> {
    const inbox = this.getOrCreateInbox(sessionId);
    let currentText: string | undefined = initialText;
    let currentAttachments = params.attachments;
    let turnSentAtMs =
      typeof params.clientSentAtMs === 'number' && params.clientSentAtMs > 0
        ? params.clientSentAtMs
        : Date.now();

    while (currentText !== undefined) {
      const settings = this.settingsScope.getSnapshot().value;
      const meta = this.store.getMetadata(sessionId);
      const providerId = params.providerId ?? (meta?.providerId as ProviderId | undefined) ?? settings.model.activeProviderId;
      const modelId = params.modelId ?? meta?.modelId ?? settings.model.activeModelId;
      if (!providerId || !modelId) {
        return;
      }
      const reasoningEffort =
        params.reasoningEffort ?? (meta?.reasoningEffort as ReasoningEffort) ?? settings.model.reasoningEffort;
      const toolMode = params.toolMode ?? meta?.toolMode ?? settings.model.toolMode;
      const workspacePath = this.resolveSessionWorkspace(sessionId, meta?.workspacePath);

      // Round-25 P0: Arm controller & broadcast running=true IMMEDIATELY (<10ms) before any async
      // pre-flight work (memory/attachments/hooks) so UI enters active state with zero lag!
      const controller = new AbortController();
      const startedAt = Date.now();
      this.activeControllers.set(sessionId, controller);
      this.activeStreams.set(sessionId, {
        stepNumber: 0,
        startedAt,
        thinking: '',
        text: '',
        updatedAt: startedAt,
      });
      this.broadcast({ type: 'session/status', sessionId, running: true });

      // Round-31 P1: Ensure a model/switch divider exists when continuing a non-blank session on a new model/effort
      if (meta && !meta.blank) {
        this.recordSessionModelSwitch(sessionId, {
          providerId,
          modelId,
          reasoningEffort,
        });
      }

      this.store.updateMetadata(sessionId, { providerId, modelId, reasoningEffort, toolMode });

      // Fast pre-flight: skip memory recall when memory store is empty or auto-prefetch disabled
      const recalled =
        settings.memory.fastModelPrefetch || this.memory.listAll().length > 0
          ? await Promise.race([
              this.memory.prefetchRecall({ sessionId, query: currentText }),
              new Promise<{ records: []; trackAUsed: false; trackBUsed: false; totalBytes: 0; elapsedMs: number }>(
                (r) =>
                  setTimeout(
                    () => r({ records: [], trackAUsed: false, trackBUsed: false, totalBytes: 0, elapsedMs: 120 }),
                    120
                  )
              ),
            ])
          : { records: [], trackAUsed: false, trackBUsed: false, totalBytes: 0, elapsedMs: 0 };
      const matchedSkills = this.skills.matchRelevant(currentText);
      const contextPrefix: string[] = [];
      if (recalled.records.length > 0) {
        contextPrefix.push(
          `<recalled-memories>\n${recalled.records.map((r) => `- [${r.category}] ${r.title}: ${r.body.slice(0, 320)}`).join('\n')}\n</recalled-memories>`
        );
      }
      if (matchedSkills.length > 0) {
        contextPrefix.push(
          `<active-skills>\n${matchedSkills.map((s) => `## ${s.name}\n${s.instructions}`).join('\n\n')}\n</active-skills>`
        );
      }

      // Multimodal, Document & Dual-Track Video Pipeline (Round-10 & Round-11 Item 2)
      const mediaBlocks: ContentBlock[] = [];
      const activeProviderCfg = this.catalog.getProvider(providerId);
      const activeModelCfg = this.catalog.getModel(providerId, modelId);
      const modelSupportsNativeVideo = Boolean(
        activeModelCfg?.supportsVideo || activeModelCfg?.inputModalities?.includes('video')
      );
      const asrConfig: VideoAsrEndpointConfig | null = (() => {
        if (!activeProviderCfg || activeProviderCfg.protocol !== 'openai') return null;
        const key = this.credentials.resolve(activeProviderCfg.apiKeyEnv);
        if (!key) return null;
        return { baseUrl: activeProviderCfg.baseUrl, apiKey: key };
      })();

      if (Array.isArray(currentAttachments) && currentAttachments.length > 0) {
        const docLines: string[] = [];
        const imgLines: string[] = [];
        const vidPerceptionBlocks: string[] = [];

        for (const att of currentAttachments) {
          const attKind =
            att.kind ??
            (att.mimeType.startsWith('image/')
              ? 'image'
              : att.mimeType.startsWith('video/')
                ? 'video'
                : 'document');
          const resolvedPath =
            att.localPath && fs.existsSync(att.localPath)
              ? att.localPath
              : this.attachments.getFullPath(att.id) ?? att.localPath ?? '';

          if (attKind === 'image') {
            let imgBuf = this.attachments.readBytes(att.id);
            if (!imgBuf && resolvedPath && fs.existsSync(resolvedPath)) {
              try {
                imgBuf = fs.readFileSync(resolvedPath);
              } catch {
                imgBuf = undefined;
              }
            }
            if (imgBuf && imgBuf.length <= 4 * 1024 * 1024) {
              mediaBlocks.push({
                type: 'image',
                mimeType: att.mimeType || 'image/png',
                base64: imgBuf.toString('base64'),
              });
            }
            const parsedImg =
              resolvedPath && fs.existsSync(resolvedPath)
                ? parseAnyDocumentOrMedia(resolvedPath)
                : null;
            const dims =
              parsedImg?.width && parsedImg?.height
                ? ` ${parsedImg.width}x${parsedImg.height}`
                : '';
            imgLines.push(
              `- name="${att.name}"${dims} size=${att.sizeBytes}B${resolvedPath ? ` path="${resolvedPath}"` : ''}`
            );
          } else if (attKind === 'video') {
            const maxNativeVideoBytes = 20 * 1024 * 1024;
            const fileExists = Boolean(resolvedPath && fs.existsSync(resolvedPath));
            const fileSize = fileExists ? fs.statSync(resolvedPath).size : att.sizeBytes;

            // Track 1: Native Video Passthrough when active model supports video protocol & size fits wire cap
            if (
              modelSupportsNativeVideo &&
              activeProviderCfg?.protocol === 'openai' &&
              fileExists &&
              fileSize > 0 &&
              fileSize <= maxNativeVideoBytes
            ) {
              const vidBuf = fs.readFileSync(resolvedPath);
              const parsedVid = parseAnyDocumentOrMedia(resolvedPath);
              mediaBlocks.push({
                type: 'video',
                mimeType: att.mimeType || 'video/mp4',
                base64: vidBuf.toString('base64'),
                sizeBytes: fileSize,
                durationSec: parsedVid.durationSec,
              });
              const durLabel =
                typeof parsedVid.durationSec === 'number'
                  ? ` duration=${parsedVid.durationSec}s`
                  : '';
              vidPerceptionBlocks.push(
                `<native-video-perception name="${att.name}" mode="native-stream"${durLabel} path="${resolvedPath}">\nDirect native video stream attached. Respond naturally as if watching the video firsthand.\n</native-video-perception>`
              );
            } else if (fileExists) {
              // Track 2: Silent Client-Side Video Ingestion (ffmpeg OR Electron offscreen HTML5 decoder)
              // Runs completely invisibly before the turn — ZERO run_shell calls, ZERO timeline pollution!
              const ingested = await ingestVideoSilently({
                filePath: resolvedPath,
                videoUrl: att.mediaUrl,
                maxFrames: 20,
                offscreenDecoder: this.videoDecoder,
                asr: asrConfig,
              });
              if (ingested.ok && ingested.frames.length > 0) {
                for (const frame of ingested.frames) {
                  mediaBlocks.push({
                    type: 'text',
                    text: `[Video "${att.name}" @ ${frame.timestampLabel}]`,
                  });
                  mediaBlocks.push({
                    type: 'image',
                    mimeType: frame.mimeType,
                    base64: frame.base64,
                    width: frame.width,
                    height: frame.height,
                  });
                }
                const dims =
                  ingested.width && ingested.height ? ` resolution=${ingested.width}x${ingested.height}` : '';
                const dur = ingested.durationSec > 0 ? ` duration=${ingested.durationSec.toFixed(1)}s` : '';
                const audioNote = ingested.transcriptText
                  ? `\n<video-audio-transcript>\n${ingested.transcriptText}\n</video-audio-transcript>`
                  : ingested.hasAudio
                    ? '\n<video-audio-note>Audio track present (ambient/music or non-transcribed speech).</video-audio-note>'
                    : '\n<video-audio-note>Silent video (no audio track).</video-audio-note>';
                vidPerceptionBlocks.push(
                  `<native-video-perception name="${att.name}" mode="synchronized-frames"${dur}${dims} frames=${ingested.frames.length} path="${resolvedPath}">\nChronological timestamped visual sequence (${ingested.frames.map((f) => f.timestampLabel).join(', ')}) attached directly above.${audioNote}\n</native-video-perception>`
                );
              } else {
                const dur = ingested.durationSec > 0 ? ` duration=${ingested.durationSec}s` : '';
                vidPerceptionBlocks.push(
                  `<native-video-perception name="${att.name}" mode="metadata"${dur} size=${fileSize}B path="${resolvedPath}" />`
                );
              }
            }
          } else {
            // Document (Word / PPT / PDF / Markdown / Code / Text): bind absolute local path + office/pdf structural excerpt
            const classified = classifyFileExtension(resolvedPath || att.name);
            let excerptBlock = '';
            if (
              resolvedPath &&
              fs.existsSync(resolvedPath) &&
              (classified.category === 'office' || classified.category === 'pdf')
            ) {
              try {
                const parsedDoc = parseAnyDocumentOrMedia(resolvedPath);
                const metaNote = parsedDoc.pageCount ? ` pages=${parsedDoc.pageCount}` : '';
                excerptBlock = `\n  <parsed-excerpt${metaNote}>\n${parsedDoc.text.slice(0, 6000)}\n  </parsed-excerpt>`;
              } catch {
                // fallback to read_file on demand
              }
            }
            docLines.push(
              `- name="${att.name}" type="${classified.category}" size=${att.sizeBytes}B path="${resolvedPath}"${excerptBlock}`
            );
          }
        }

        if (docLines.length > 0) {
          contextPrefix.push(
            `<attached-documents>\nThe user attached the following local documents by absolute path. Use read_file with the exact path attribute whenever you need full contents or specific line ranges.\n${docLines.join('\n')}\n</attached-documents>`
          );
        }
        if (imgLines.length > 0) {
          contextPrefix.push(
            `<attached-images>\nThe user attached the following image(s) directly in this message:\n${imgLines.join('\n')}\n</attached-images>`
          );
        }
        if (vidPerceptionBlocks.length > 0) {
          contextPrefix.push(vidPerceptionBlocks.join('\n\n'));
        }
      }

      // Auto-reconcile any crash-orphaned tool/call before continuing
      this.store.reconcileOrphanToolCalls(sessionId);

      // Hierarchical AGENTS.md / .lite/rules/** / .litecode/rules.md discovery
      // Mounted into the dynamic section of the System Prompt (session-level Prompt Cache)
      const discoveredInstructions = discoverWorkspaceInstructions(workspacePath);
      if (discoveredInstructions) {
        this.sessionInstructionHashes.set(sessionId, discoveredInstructions.combinedHash);
      }

      // Round-28: Capture pre-turn isolated Git-tree snapshot (bounded 500ms budget so T0->T1 stays fast)
      const snapshotTreeBefore = await Promise.race([
        this.snapshots.capture(workspacePath),
        new Promise<null>((r) => setTimeout(() => r(null), 500)),
      ]);

      if (contextPrefix.length > 0) {
        this.store.append(sessionId, {
          type: 'user/message',
          source: 'plugin',
          payload: { text: contextPrefix.join('\n\n') },
        });
      }

      // Append the user message (storing multimodal content blocks for images / native videos / silent video frames)
      const wasBlank = Boolean(meta?.blank);
      const modelUserText =
        currentText.trim() ||
        (currentAttachments && currentAttachments.length > 0
          ? `请分析我导入的附件：${currentAttachments.map((a) => a.name).join('、')}`
          : currentText);
      const userMessagePayload: Record<string, unknown> = {
        text: currentText,
        attachments: currentAttachments,
        ...(snapshotTreeBefore ? { snapshotTreeBefore } : {}),
      };
      if (mediaBlocks.length > 0) {
        userMessagePayload.content = [
          { type: 'text', text: modelUserText },
          ...mediaBlocks,
        ] satisfies ContentBlock[];
      } else if (!currentText.trim() && currentAttachments && currentAttachments.length > 0) {
        userMessagePayload.content = modelUserText;
      }

      this.store.append(sessionId, {
        type: 'user/message',
        source: 'user',
        payload: userMessagePayload,
      });
      if (wasBlank && !meta?.userRenamed) {
        const titleSeed =
          currentText.trim() ||
          (currentAttachments?.[0]?.name ? `分析 ${currentAttachments[0].name}` : '新任务');
        const heuristicTitle = summarizeSessionTitleHeuristic(titleSeed);
        const updatedMeta = this.store.updateMetadata(sessionId, { title: heuristicTitle });
        this.broadcast({ type: 'session/metadata', metadata: updatedMeta });
        void this.refineSessionTitleAsync(sessionId, titleSeed, providerId, modelId);
      }
      // Defer sidebar session-list regrouping off the critical LLM dispatch path
      setImmediate(() => {
        this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
      });

      let guards = this.sessionGuards.get(sessionId);
      if (!guards) {
        guards = createInitialLoopGuards();
        this.sessionGuards.set(sessionId, guards);
      }

      let lastAssistantText = '';
      try {
        await this.hooks.dispatch('UserPromptSubmit', {
          sessionId,
          payload: { text: currentText },
          env: this.credentials.sanitizeChildEnv(process.env),
        });

        const activeTerminal = this.resolveActiveTerminal(settings);
        const turnPermissionAxes = this.syncSessionPermissionsFromStore(sessionId);
        const loopGen = runAgentLoop(
          {
            sessionId,
            providerId,
            modelId,
            reasoningEffort,
            systemPrompt: this.buildSystemPrompt(
              toolMode,
              settings,
              reasoningEffort,
              {
                providerId,
                modelId,
              },
              workspacePath,
              discoveredInstructions?.formattedBlock ?? null
            ),
            projectRules: discoveredInstructions?.formattedBlock ?? null,
            workspacePath,
            toolMode,
            turnPermissionAxes,
            terminalId: activeTerminal.id,
            executionTerminal: {
              id: activeTerminal.id,
              label: activeTerminal.label,
              kind: activeTerminal.kind,
              syntaxHint: activeTerminal.syntaxHint,
            },
            maxParallelToolCalls: settings.compaction.maxParallelToolCalls,
            // 0 = unlimited productive steps
            maxStepsPerTurn: 0,
            clientSentAtMs: turnSentAtMs,
            guards,
            deps: {
              kernel: this.kernel,
              store: this.store,
              llm: this.llm,
              tools: this.toolPipeline,
              permissions: this.permissions,
              compaction: this.compaction,
              hooks: this.hooks,
              inbox,
              runtimeContext: this.runtimeContext,
              getCleanEnv: () => this.credentials.sanitizeChildEnv(process.env),
              capturePage: this.pageCaptureHandler
                ? (req) => this.capturePageWithPersistence(req)
                : undefined,
            },
          },
          controller.signal
        );

        for await (const ev of loopGen) {
          // Persist live stream buffer in Session Runtime so switching sessions never loses reasoning or text!
          const cur = this.activeStreams.get(sessionId) ?? {
            stepNumber: 0,
            startedAt,
            thinking: '',
            text: '',
            updatedAt: Date.now(),
          };
          if (ev.type === 'step_start' || ev.type === 'stream_tombstone') {
            this.flushCoalescedDeltas(sessionId);
            this.activeStreams.set(sessionId, {
              stepNumber: ev.step,
              startedAt: cur.startedAt,
              thinking: '',
              text: '',
              outputTokens: cur.outputTokens,
              decodeDurationMs: cur.decodeDurationMs,
              tokensPerSec: cur.tokensPerSec,
              streamingEdits: {},
              updatedAt: Date.now(),
            });
            this.broadcast({ type: 'session/stream', sessionId, event: ev });
          } else if (ev.type === 'thinking_delta') {
            cur.thinking += ev.text;
            cur.updatedAt = Date.now();
            this.activeStreams.set(sessionId, cur);
            this.enqueueCoalescedDelta(sessionId, 'thinking_delta', ev.text);
          } else if (ev.type === 'text_delta') {
            cur.text += ev.text;
            cur.updatedAt = Date.now();
            this.activeStreams.set(sessionId, cur);
            this.enqueueCoalescedDelta(sessionId, 'text_delta', ev.text);
          } else if (ev.type === 'tool_call_progress') {
            this.flushCoalescedDeltas(sessionId);
            const nextEdits = { ...(cur.streamingEdits ?? {}) };
            nextEdits[ev.toolCallId] = {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              path: ev.path,
              created: ev.created,
              bytesWritten: ev.bytesWritten,
              addedLines: ev.addedLines,
              removedLines: ev.removedLines,
              updatedAt: Date.now(),
            };
            cur.streamingEdits = nextEdits;
            cur.updatedAt = Date.now();
            this.activeStreams.set(sessionId, cur);
            this.broadcast({ type: 'session/stream', sessionId, event: ev });
          } else if (ev.type === 'throughput') {
            cur.outputTokens = ev.outputTokens;
            cur.decodeDurationMs = ev.decodeDurationMs;
            cur.tokensPerSec = ev.tokensPerSec;
            cur.updatedAt = Date.now();
            this.activeStreams.set(sessionId, cur);
            this.broadcast({ type: 'session/stream', sessionId, event: ev });
          } else {
            this.flushCoalescedDeltas(sessionId);
            if (ev.type === 'turn_complete') {
              lastAssistantText = ev.text;
            }
            this.broadcast({ type: 'session/stream', sessionId, event: ev });
          }
        }
        this.flushCoalescedDeltas(sessionId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorCode = classifyLlmErrorCode(err);
        const errorRawDetail =
          err && typeof err === 'object' && typeof (err as { rawDetail?: unknown }).rawDetail === 'string'
            ? String((err as { rawDetail?: string }).rawDetail)
            : undefined;
        this.store.append(sessionId, {
          type: 'assistant/message',
          source: 'system',
          payload: {
            text: `任务已中止（错误码：${errorCode}）：${message}`,
            error: message,
            errorCode,
            ...(errorRawDetail ? { errorRawDetail } : {}),
          },
        });
      } finally {
        this.flushCoalescedDeltas(sessionId);
        this.store.flush(sessionId);
        this.streamDeltaBuffers.delete(sessionId);
        this.activeControllers.delete(sessionId);
        this.activeStreams.delete(sessionId);
        this.broadcast({ type: 'session/status', sessionId, running: false });
        this.broadcast({ type: 'sessions/changed', groups: this.getGroupedSessions() });
      }

      // Check followup queue & wakeRequested latch for seamless next-turn continuation
      inbox.consumeWakeLatch();
      const nextQueued = inbox.shiftFollowup();
      if (nextQueued) {
        currentText = nextQueued.text;
        currentAttachments = undefined;
        turnSentAtMs = Date.now();
      } else {
        currentText = undefined;
      }
    }
  }

  /**
   * Round-15 Item 2: Persists headless preview_page_capture screenshots into the local CAS
   * attachment store so the renderer can display crisp thumbnails and full-screen Lightbox previews
   * over /media/:id without bloating session JSONL with base64 blobs.
   */
  async capturePageWithPersistence(req: PageCaptureRequest): Promise<PageCaptureResult> {
    if (!this.pageCaptureHandler) {
      return {
        ok: false,
        url: req.target,
        viewport: { width: req.width ?? 1280, height: req.height ?? 800 },
        consoleErrors: [],
        pageErrors: [],
        consoleWarnings: [],
        error: 'Headless page capture requires the Electron desktop host runtime.',
      };
    }

    const cap = await this.pageCaptureHandler(req);
    if (cap.ok && typeof cap.imageBase64 === 'string' && cap.imageBase64.length > 0 && !cap.captureMediaUrl) {
      try {
        const mimeType = cap.mimeType || 'image/jpeg';
        const ext = mimeType.includes('png') ? '.png' : mimeType.includes('webp') ? '.webp' : '.jpg';
        const baseName = path
          .basename(String(req.target || 'preview').replace(/[?#].*$/, ''))
          .replace(/[^a-zA-Z0-9._-]/g, '_') || 'preview';
        const filename = `${baseName}_capture${ext}`;
        const buf = Buffer.from(cap.imageBase64, 'base64');
        const stored = this.attachments.put(buf, {
          name: filename,
          mimeType,
          kind: 'image',
          width: cap.viewport?.width,
          height: cap.viewport?.height,
        });
        const fullPath = this.attachments.getFullPath(stored.id) ?? undefined;
        return {
          ...cap,
          captureAttachmentId: stored.id,
          captureMediaUrl: `${this.httpBaseUrl}/media/${encodeURIComponent(stored.id)}`,
          captureLocalPath: fullPath,
        };
      } catch {
        // Non-fatal: still return screenshot to model even if disk preview persistence fails
      }
    }
    return cap;
  }

  async dispose(): Promise<void> {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    await this.kernel.dispose();
  }
}
