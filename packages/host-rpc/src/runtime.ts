import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKernel, type LiteContext } from '@lite-agent/kernel';
import {
  checkpointPolicyPlugin,
  ContentAddressedAttachmentStore,
  JsonlSessionStore,
  ProjectionRegistry,
  registerDefaultProjections,
  type AttachmentMeta,
  type ProjectionSnapshot,
  type SessionEvent,
  type SessionMetadata,
  type WorkspaceSessionGroup,
} from '@lite-agent/session';
import {
  BUILTIN_PROVIDERS,
  CredentialsVault,
  inferMaxModelCapabilities,
  LlmGateway,
  ProviderCatalog,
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
  createBuiltinTools,
  FsObservationGuard,
  fsObservationPolicyPlugin,
  ToolPipeline,
  ToolRegistry,
  type ToolsPresentationMode,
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
  PermissionEngine,
  type ApprovalRequestPayload,
  type ApprovalResolution,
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

export type HostPushMessage =
  | { type: 'session/event'; sessionId: string; event: SessionEvent }
  | { type: 'session/stream'; sessionId: string; event: LoopStreamEvent }
  | { type: 'session/status'; sessionId: string; running: boolean }
  | { type: 'projection/snapshot'; snapshot: ProjectionSnapshot; changedKeys: string[] }
  | { type: 'settings/updated'; revision: number; settings: LiteAgentSettings; providers: ProviderRouteConfig[]; credentialsStatus: Record<string, { configured: boolean; preview: string }> }
  | { type: 'approval/request'; request: ApprovalRequestPayload }
  | { type: 'sessions/changed'; groups: WorkspaceSessionGroup[] };

export interface LiteAgentRuntimeOptions {
  homeDir?: string;
}

export interface LiveSessionStream {
  stepNumber: number;
  startedAt: number;
  thinking: string;
  text: string;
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
  private cachedTerminals: DetectedTerminal[] | null = null;

  constructor(options: LiteAgentRuntimeOptions = {}) {
    this.homeDir =
      options.homeDir ??
      process.env.LITE_AGENT_HOME ??
      path.join(os.homedir(), '.lite-agent');
    fs.mkdirSync(this.homeDir, { recursive: true });

    this.settingsScope = new SettingsScope(this.homeDir);
    const snap = this.settingsScope.getSnapshot();

    this.kernel = createKernel({
      scopeId: 'lite-agent-root',
      strictInvariants: snap.value.permissions.strictInvariants,
    });

    this.credentials = new CredentialsVault(this.homeDir);
    this.catalog = new ProviderCatalog([]);
    this.syncConfiguredProvidersFromSettings(snap.value);

    this.llm = new LlmGateway({
      catalog: this.catalog,
      credentials: this.credentials,
    });

    this.projections = new ProjectionRegistry();
    registerDefaultProjections(this.projections);

    this.store = new JsonlSessionStore(this.homeDir, this.projections);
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
      }
      this.broadcast({ type: 'session/event', sessionId: event.sessionId, event });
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

  resolveActiveTerminal(settings?: LiteAgentSettings): DetectedTerminal {
    const snap = settings ?? this.settingsScope.getSnapshot().value;
    const preferred = snap.tools?.defaultTerminal ?? 'auto';
    return resolveTerminalSelection(preferred, this.getDetectedTerminals());
  }

  getBootstrapState() {
    const settingsSnap = this.settingsScope.getSnapshot();
    const groups = this.store.listSessionsGrouped();
    const providers = this.catalog.listConfigurableProviders();
    const availableTerminals = this.getDetectedTerminals(true);
    return {
      appName: 'Lite Agent',
      version: '0.2.2',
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

  createSession(params: { workspacePath?: string | null; reuseBlank?: boolean } = {}): SessionMetadata {
    const settings = this.settingsScope.getSnapshot().value;
    const meta = this.store.createSession({
      workspacePath: params.workspacePath ?? null,
      reuseBlank: params.reuseBlank,
      providerId: settings.model.activeProviderId ?? undefined,
      modelId: settings.model.activeModelId ?? undefined,
      reasoningEffort: settings.model.reasoningEffort,
    });
    this.permissions.applyPreset(meta.id, settings.permissions.defaultPreset);
    this.permissions.setAxes(meta.id, { autoFastPath: settings.permissions.autoFastPath });
    this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });
    return meta;
  }

  getSessionDetail(sessionId: string) {
    const meta = this.store.getMetadata(sessionId);
    if (!meta) throw new Error(`Session "${sessionId}" not found`);
    const events = this.store.getEvents(sessionId);
    const snapshot = this.projections.getSnapshot(sessionId);
    const live = this.activeStreams.get(sessionId);
    return {
      metadata: meta,
      events,
      projection: snapshot,
      running: this.activeControllers.has(sessionId),
      liveStream: live ? { ...live } : null,
      inbox: this.getOrCreateInbox(sessionId).snapshot(),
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
    this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });
    return { deleted: base.deleted, deletedFiles };
  }

  setSessionWorkspace(sessionId: string, workspacePath: string | null): SessionMetadata {
    const meta = this.store.updateMetadata(sessionId, { workspacePath });
    this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });
    return meta;
  }

  setPermissionPreset(sessionId: string, preset: Exclude<PermissionPreset, 'custom'>) {
    const axes = this.permissions.applyPreset(sessionId, preset);
    this.store.append(sessionId, {
      type: 'sandbox/mode',
      source: 'user',
      payload: { mode: axes.sandboxMode },
    });
    this.store.append(sessionId, {
      type: 'approval/policy',
      source: 'user',
      payload: { policy: axes.approvalPolicy },
    });
    this.store.updateMetadata(sessionId, { permissionPreset: preset });
    return axes;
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

  uploadAttachment(params: { name: string; mimeType: string; base64: string }): AttachmentMeta {
    const buf = Buffer.from(params.base64, 'base64');
    return this.attachments.put(buf, { name: params.name, mimeType: params.mimeType });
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
    return true;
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
      const isPackagedExe = /lite\s*agent\.exe$/i.test(path.basename(process.execPath));
      if (isPackagedExe && (norm === normExec || norm.startsWith(normExec + path.sep))) {
        return true;
      }
      if (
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
      }, 40);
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
    this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });
    const detail = this.getSessionDetail(sessionId);
    this.broadcast({
      type: 'projection/snapshot',
      snapshot: detail.projection,
      changedKeys: ['todos', 'tokenMeter', 'subagents', 'permissions', 'pendingApprovals', 'diffs', 'inbox'],
    });
    return { ...res, detail };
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

  revealInFileExplorer(params: { filePath: string; sessionId?: string | null; workspacePath?: string | null }): { ok: boolean; path: string } {
    const raw = params.filePath.trim();
    const baseDir = params.sessionId
      ? this.resolveSessionWorkspace(params.sessionId, params.workspacePath)
      : params.workspacePath || path.join(this.homeDir, 'workspaces');
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseDir, raw);
    const exists = fs.existsSync(resolved);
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

  async probeEndpoint(params: { baseUrl: string; protocol: 'openai' | 'anthropic'; apiKey?: string }) {
    return this.catalog.probeEndpointModels(params);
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
      maxOutputTokens?: number;
      supportsVision?: boolean;
      inputModalities?: Array<'text' | 'image'>;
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
        const modalities: Array<'text' | 'image'> =
          m.inputModalities && m.inputModalities.length > 0
            ? m.inputModalities
            : (m.supportsVision ?? tmplModel?.supportsVision ?? inferred.supportsVision)
              ? ['text', 'image']
              : ['text'];
        return {
          id: cleanId,
          name: m.name?.trim() || tmplModel?.name || cleanId,
          providerId: id,
          badge: '',
          contextWindow: m.contextWindow ?? Math.max(tmplModel?.contextWindow ?? 0, inferred.contextWindow),
          maxOutputTokens: m.maxOutputTokens ?? Math.max(tmplModel?.maxOutputTokens ?? 0, inferred.maxOutputTokens),
          supportsVision: modalities.includes('image'),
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
      maxOutputTokens?: number;
      supportsVision?: boolean;
      inputModalities?: Array<'text' | 'image'>;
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
          const modalities: Array<'text' | 'image'> =
            m.inputModalities && m.inputModalities.length > 0
              ? m.inputModalities
              : (m.supportsVision ?? prevModel?.supportsVision ?? tmplModel?.supportsVision ?? inferred.supportsVision)
                ? ['text', 'image']
                : ['text'];
          return {
            id: cleanId,
            name: m.name?.trim() || prevModel?.name || tmplModel?.name || cleanId,
            providerId: existing.id,
            badge: '',
            contextWindow: m.contextWindow ?? prevModel?.contextWindow ?? Math.max(tmplModel?.contextWindow ?? 0, inferred.contextWindow),
            maxOutputTokens: m.maxOutputTokens ?? prevModel?.maxOutputTokens ?? Math.max(tmplModel?.maxOutputTokens ?? 0, inferred.maxOutputTokens),
            supportsVision: modalities.includes('image'),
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
      parentSystemPrompt: this.buildSystemPrompt(meta?.toolMode ?? settings.model.toolMode, settings),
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

  buildSystemPrompt(toolMode: ToolsPresentationMode, settings: LiteAgentSettings): string {
    const terminal = this.resolveActiveTerminal(settings);
    const codeModeSdk =
      toolMode === 'code' || toolMode === 'both'
        ? generateTypeScriptSdk(this.toolRegistry.listAll())
        : undefined;
    return buildLiteAgentSystemPrompt({
      settings,
      toolMode,
      terminal,
      codeModeSdk,
      multiAgentEnabled: settings.model.multiAgentEnabled,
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
    }
  ): Promise<void> {
    const inbox = this.getOrCreateInbox(sessionId);
    let currentText: string | undefined = initialText;
    let currentAttachments = params.attachments;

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

      this.store.updateMetadata(sessionId, { providerId, modelId, reasoningEffort, toolMode });

      // Dual-track async memory prefetch (capped 2000ms, never blocks first token on miss)
      const recalled = await this.memory.prefetchRecall({ sessionId, query: currentText });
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
      if (contextPrefix.length > 0) {
        this.store.append(sessionId, {
          type: 'user/message',
          source: 'plugin',
          payload: { text: contextPrefix.join('\n\n') },
        });
      }

      // Append the user message
      this.store.append(sessionId, {
        type: 'user/message',
        source: 'user',
        payload: {
          text: currentText,
          attachments: currentAttachments,
        },
      });
      this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });

      let guards = this.sessionGuards.get(sessionId);
      if (!guards) {
        guards = createInitialLoopGuards();
        this.sessionGuards.set(sessionId, guards);
      }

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

      let lastAssistantText = '';
      try {
        await this.hooks.dispatch('UserPromptSubmit', {
          sessionId,
          payload: { text: currentText },
          env: this.credentials.sanitizeChildEnv(process.env),
        });

        const activeTerminal = this.resolveActiveTerminal(settings);
        const loopGen = runAgentLoop(
          {
            sessionId,
            providerId,
            modelId,
            reasoningEffort,
            systemPrompt: this.buildSystemPrompt(toolMode, settings),
            workspacePath,
            toolMode,
            terminalId: activeTerminal.id,
            executionTerminal: {
              id: activeTerminal.id,
              label: activeTerminal.label,
              kind: activeTerminal.kind,
              syntaxHint: activeTerminal.syntaxHint,
            },
            maxParallelToolCalls: settings.compaction.maxParallelToolCalls,
            maxStepsPerTurn: 120,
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
          if (ev.type === 'step_start') {
            this.flushCoalescedDeltas(sessionId);
            this.activeStreams.set(sessionId, {
              stepNumber: ev.step,
              startedAt: cur.startedAt,
              thinking: '',
              text: '',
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
          } else {
            this.flushCoalescedDeltas(sessionId);
            if (ev.type === 'turn_complete') {
              lastAssistantText = ev.text;
            }
            this.broadcast({ type: 'session/stream', sessionId, event: ev });
          }
        }
        this.flushCoalescedDeltas(sessionId);

        if (settings.memory.autoExtractMemories && lastAssistantText) {
          this.memory.extractMemoriesFromTurn(currentText, lastAssistantText);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.append(sessionId, {
          type: 'assistant/message',
          source: 'system',
          payload: { text: `执行出错：${message}`, error: message },
        });
      } finally {
        this.flushCoalescedDeltas(sessionId);
        this.streamDeltaBuffers.delete(sessionId);
        this.activeControllers.delete(sessionId);
        this.activeStreams.delete(sessionId);
        this.broadcast({ type: 'session/status', sessionId, running: false });
        this.broadcast({ type: 'sessions/changed', groups: this.store.listSessionsGrouped() });
      }

      // Check followup queue & wakeRequested latch for seamless next-turn continuation
      inbox.consumeWakeLatch();
      const nextQueued = inbox.shiftFollowup();
      if (nextQueued) {
        currentText = nextQueued.text;
        currentAttachments = undefined;
      } else {
        currentText = undefined;
      }
    }
  }

  async dispose(): Promise<void> {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    await this.kernel.dispose();
  }
}
