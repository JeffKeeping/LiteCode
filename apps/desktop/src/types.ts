export type ProviderId = string;
export type ReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ToolsPresentationMode = 'native' | 'code' | 'both';
export type PermissionPreset = 'strict' | 'review' | 'full' | 'custom';
export type TerminalKind = 'cmd' | 'powershell' | 'pwsh' | 'git-bash' | 'zsh' | 'bash' | 'sh';

export interface DetectedTerminal {
  id: string;
  kind: TerminalKind;
  label: string;
  executable: string;
  recommended?: boolean;
  syntaxHint: string;
}

export type InputModality = 'text' | 'image' | 'video';

export interface ModelCatalogEntry {
  id: string;
  name: string;
  providerId: ProviderId;
  badge: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsVideo?: boolean;
  supportsTools: boolean;
  inputModalities?: InputModality[];
  reasoningEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
}

export interface ProviderRouteConfig {
  id: ProviderId;
  label: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  apiKeyEnv: string;
  enabled: boolean;
  models: ModelCatalogEntry[];
}

export interface ConfiguredProviderEntry {
  id: string;
  mode: 'third-party' | 'custom';
  presetKey?: string;
  label: string;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  apiKeyEnv: string;
  enabled: boolean;
  models: ModelCatalogEntry[];
}

export interface SessionMetadata {
  id: string;
  title: string;
  workspacePath: string | null;
  folderName: string | null;
  createdAt: number;
  updatedAt: number;
  blank: boolean;
  userRenamed?: boolean;
  messageCount: number;
  lastPreview: string;
  providerId?: ProviderId;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  permissionPreset?: PermissionPreset;
  toolMode?: ToolsPresentationMode;
}

export interface SessionDeleteImpact {
  sessionId: string;
  title: string;
  files: Array<{
    path: string;
    kind: 'session_log' | 'spill' | 'attachment';
    sizeBytes: number;
  }>;
}

export interface WorkspaceSessionGroup {
  groupKey: string;
  label: string;
  workspacePath: string | null;
  sessions: SessionMetadata[];
}

export interface AttachmentMeta {
  id: string;
  sha256?: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind?: 'image' | 'video' | 'document';
  localPath?: string;
  mediaUrl?: string;
  previewDataUrl?: string;
}

export interface ToolCallCardView {
  kind: 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web';
  title: string;
  subtitle?: string;
  command?: string;
  path?: string;
  query?: string;
  url?: string;
  meta?: Record<string, unknown>;
}

export interface ToolResultCardView {
  kind: 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web';
  title: string;
  status: 'ok' | 'error' | 'denied';
  summary?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  path?: string;
  before?: string;
  after?: string;
  addedLines?: number;
  removedLines?: number;
  matches?: Array<{ path: string; line?: number; preview: string }>;
  content?: string;
  url?: string;
  meta?: Record<string, unknown>;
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

export interface FilePreviewData {
  exists: boolean;
  path: string;
  name: string;
  kind: 'html' | 'markdown' | 'image' | 'code' | 'unsupported';
  sizeBytes: number;
  content?: string;
  language?: string;
  mimeType?: string;
  dataUrl?: string;
  error?: string;
}

export interface SessionEvent {
  seq: number;
  id: string;
  sessionId: string;
  timestamp: number;
  type: string;
  source?: string;
  payload: Record<string, any>;
}

export interface TurnOutlineItem {
  id: string;
  seq: number;
  index: number;
  summary: string;
  timestamp: number;
}

export interface TodoItem {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ContextBreakdownState {
  systemPromptTokens: number;
  toolDefinitionTokens: number;
  messageTokens: number;
}

export interface TokenMeterState {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  contextWindow: number;
  utilization: number;
  compactionCount: number;
  breakdown?: ContextBreakdownState;
}

export interface SubagentSummary {
  id: string;
  kind: string;
  role: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  worktreePath?: string;
  lastReport?: string;
  updatedAt: number;
}

export interface PendingApprovalItem {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  summary: string;
  argsPreview: Record<string, unknown>;
  requestedMode?: string;
  justification?: string;
  riskScore?: number;
  sourceSubagentId?: string;
  sourceSubagentRole?: string;
  createdAt: number;
}

export interface RecordedDiffItem {
  path: string;
  before: string;
  after: string;
  timestamp: number;
}

export interface InboxQueueState {
  followup: Array<{ id: string; text: string; createdAt: number }>;
  steer: Array<{ id: string; text: string; createdAt: number }>;
}

export interface PermissionViewState {
  sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'ask' | 'never';
  planMode: boolean;
  preset: PermissionPreset;
}

export interface ProjectionSnapshot {
  sessionId: string;
  asOfSeq: number;
  values: {
    todos?: TodoItem[];
    tokenMeter?: TokenMeterState;
    subagents?: SubagentSummary[];
    permissions?: PermissionViewState;
    pendingApprovals?: PendingApprovalItem[];
    diffs?: RecordedDiffItem[];
    inbox?: InboxQueueState;
  };
}

export interface LiteAgentSettings {
  account: {
    signedIn: boolean;
    displayName: string;
    callUserAs: string;
    email: string;
    avatarInitials: string;
    avatarColor: string;
    language: 'zh-CN' | 'en-US';
    desktopNotifications: boolean;
    usageAnalytics: boolean;
  };
  appearance: {
    theme: 'light' | 'dark' | 'system';
    fontSize: 'compact' | 'default' | 'comfortable';
    showThinkingProcess: boolean;
    autoOpenInspector: boolean;
    reduceMotion?: boolean;
  };
  model: {
    activeProviderId: ProviderId | null;
    activeModelId: string | null;
    reasoningEffort: ReasoningEffort;
    multiAgentEnabled: boolean;
    toolMode: ToolsPresentationMode;
    configuredProviders: ConfiguredProviderEntry[];
    providerOverrides: Record<string, { baseUrl?: string; enabled?: boolean }>;
  };
  permissions: {
    defaultPreset: 'strict' | 'review' | 'full';
    autoFastPath: boolean;
    strictInvariants: boolean;
  };
  tools?: {
    defaultTerminal: string;
    browserControl?: {
      enabled: boolean;
      port: number;
      authToken: string;
    };
  };
  compaction: {
    pruneThreshold: number;
    precomputeThreshold: number;
    autoCompactThreshold: number;
    maxParallelToolCalls: number;
  };
  memory: {
    autoExtractMemories: boolean;
    autoDreamEnabled: boolean;
    fastModelPrefetch: boolean;
  };
  hooks: {
    rules: Array<{
      id: string;
      event: string;
      type: string;
      enabled: boolean;
      matcher?: string;
      command?: string;
      url?: string;
    }>;
    mcpServers: Array<{
      id: string;
      name: string;
      transport: 'stdio' | 'http';
      command?: string;
      url?: string;
      enabled: boolean;
    }>;
  };
  developer: {
    showRawEvents: boolean;
    rpcPort: number;
    workspaceDefault: string;
    mountedWorkspaces?: string[];
  };
}

export interface MemoryRecord {
  id: string;
  category: 'user' | 'feedback' | 'project' | 'reference';
  title: string;
  description: string;
  body: string;
  tags: string[];
  updatedAt: number;
}

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  scope: 'global' | 'project' | 'agent';
  instructions: string;
  enabled: boolean;
}

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  seq: number;
  layer: 'current' | 'shadowed' | 'log-only';
  snippet: string;
  timestamp: number;
  matchCount?: number;
}

export interface UsageAnalyticsSummary {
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
}

export interface BrowserBridgeStatus {
  enabled: boolean;
  listening: boolean;
  connected: boolean;
  paused: boolean;
  port: number;
  wsUrl: string;
  authToken: string;
  extensionVersion?: string;
  browserName?: string;
  activeTab: { tabId: number; url: string; title: string } | null;
  lastHeartbeatAt?: number;
  extensionDir: string;
  error?: string;
}

export interface BootstrapPayload {
  appName: string;
  version: string;
  homeDir: string;
  sandbox: {
    platform: string;
    mechanism: string;
    kernelIsolationAvailable: boolean;
    details: string;
  };
  availableTerminals?: DetectedTerminal[];
  activeTerminal?: DetectedTerminal;
  settingsRevision: number;
  settings: LiteAgentSettings;
  credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  providers: ProviderRouteConfig[];
  providerTemplates: ProviderRouteConfig[];
  sessionGroups: WorkspaceSessionGroup[];
  memories: MemoryRecord[];
  skills: SkillDefinition[];
  mcpConnected: Array<{ id: string; name: string; transport: string; toolCount: number }>;
  browserBridgeStatus?: BrowserBridgeStatus;
  ftsEngine: string;
}

export type AppUpdateStatus = 'idle' | 'available' | 'downloading' | 'ready' | 'error';

export interface AppUpdateState {
  status: AppUpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string;
  assetSizeBytes?: number;
  downloadUrl?: string;
  downloadedBytes?: number;
  progressPercent?: number;
  downloadedFilePath?: string;
  error?: string;
  checkedAt?: number;
}

declare global {
  interface Window {
    liteAgentElectron?: {
      getPathForFile?: (file: File) => string;
      minimize: () => Promise<void>;
      toggleMaximize: () => Promise<boolean>;
      close: () => Promise<void>;
      isMaximized: () => Promise<boolean>;
      setWindowThemeBg?: (theme: 'light' | 'dark') => Promise<void>;
      getRpcUrl: () => Promise<string>;
      selectFolder: () => Promise<string | null>;
      selectFiles: () => Promise<string[]>;
      saveAttachmentCopy: (params: {
        sourcePath?: string;
        dataUrl?: string;
        mediaUrl?: string;
        defaultName: string;
      }) => Promise<{ saved: boolean; path?: string }>;
      showItemInFolder: (filePath: string) => Promise<boolean>;
      openPath?: (targetPath: string) => Promise<boolean>;
      getUpdateState?: () => Promise<AppUpdateState>;
      checkForUpdates?: () => Promise<AppUpdateState>;
      downloadUpdate?: () => Promise<AppUpdateState>;
      installUpdate?: () => Promise<boolean>;
      onUpdateStateChange?: (cb: (state: AppUpdateState) => void) => () => void;
      onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
    };
  }
}
