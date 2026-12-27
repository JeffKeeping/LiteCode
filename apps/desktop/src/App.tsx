import React, { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, Copy, Pencil, Play, Undo2 } from 'lucide-react';
import { LiteAgentRpcClient } from './rpc-client';
import { I18nProvider, useI18n, useRotatingHeroHeadline } from './i18n';
import type {
  AttachmentMeta,
  BootstrapPayload,
  DetectedTerminal,
  FilePreviewData,
  InboxQueueState,
  LiteAgentSettings,
  LiveSessionStream,
  MemoryRecord,
  ProjectionSnapshot,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
  SearchHit,
  SessionDeleteImpact,
  SessionEvent,
  SessionMetadata,
  SkillDefinition,
  WorkspaceSessionGroup,
} from './types';
import {
  BrandCodeFileIcon,
  BrandDocFileIcon,
  BrandMarkdownFileIcon,
  BrandTimerIcon,
} from './components/BrandIcons';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import {
  isMediaAttachment,
  PromptComposer,
  type ComposerDraftOverride,
} from './components/PromptComposer';
import { MediaLightbox, type LightboxMediaItem } from './components/MediaLightbox';
import { ApprovalCard } from './components/ToolCards';
import { ExecutionTimeline, type TimelineStepItem } from './components/ExecutionTimeline';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { InspectorPane } from './components/InspectorPane';
import { DiffInspectorDrawer, type DiffDrawerTarget } from './components/DiffInspectorDrawer';
import { MemorySkillsView } from './components/MemorySkillsView';
import { SettingsModal, type SettingsSectionId } from './components/SettingsModal';
import { ErrorBoundary } from './components/ErrorBoundary';

const DEFAULT_SETTINGS: LiteAgentSettings = {
  account: {
    signedIn: false,
    displayName: '',
    callUserAs: '',
    email: '',
    avatarInitials: '',
    avatarColor: '#1f2126',
    language: 'zh-CN',
    desktopNotifications: true,
    usageAnalytics: false,
  },
  appearance: {
    theme: 'light',
    fontSize: 'default',
    showThinkingProcess: true,
    autoOpenInspector: false,
  },
  model: {
    activeProviderId: null,
    activeModelId: null,
    reasoningEffort: 'high',
    multiAgentEnabled: true,
    toolMode: 'native',
    configuredProviders: [],
    providerOverrides: {},
  },
  permissions: {
    defaultPreset: 'review',
    autoFastPath: true,
    strictInvariants: false,
  },
  tools: {
    defaultTerminal: 'auto',
  },
  compaction: {
    pruneThreshold: 0.72,
    precomputeThreshold: 0.8,
    autoCompactThreshold: 0.88,
    maxParallelToolCalls: 12,
  },
  memory: {
    autoExtractMemories: true,
    autoDreamEnabled: true,
    fastModelPrefetch: false,
  },
  hooks: { rules: [], mcpServers: [] },
  developer: { showRawEvents: false, rpcPort: 17321, workspaceDefault: '' },
};

interface SessionClientBuffer {
  events: SessionEvent[];
  projection: ProjectionSnapshot | null;
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
  thinking: string;
  text: string;
}

const EMPTY_BUFFER: SessionClientBuffer = {
  events: [],
  projection: null,
  running: false,
  startedAt: null,
  lastDurationMs: null,
  tokensPerSec: null,
  thinking: '',
  text: '',
};

/**
 * Surrogate-pair safe adaptive slice for 60fps rAF Token Smoothing.
 * Scales release speed dynamically to queue depth: silky typewriter feel on small bursts,
 * rapid catch-up on large bursts with zero visual lag.
 */
function takeAdaptiveSmoothChunk(raw: string): { chunk: string; rest: string } {
  const len = raw.length;
  if (len <= 0) return { chunk: '', rest: '' };
  let count: number;
  if (len <= 10) count = Math.min(len, 3);
  else if (len <= 48) count = Math.ceil(len / 5);
  else if (len <= 200) count = Math.ceil(len / 3.5);
  else count = Math.ceil(len / 2);

  // Never split a UTF-16 surrogate pair
  if (count < len) {
    const code = raw.charCodeAt(count - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      count += 1;
    }
  }
  return {
    chunk: raw.slice(0, count),
    rest: raw.slice(count),
  };
}

function formatElapsedTabular(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

/* Bug #3 & Round-9 Item 6: Pinned Borderless Execution Timer + Real-Time Throughput (xxx token/s) */
const PinnedExecutionTimer: React.FC<{
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
}> = React.memo(({ running, startedAt, lastDurationMs, tokensPerSec }) => {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [running, startedAt]);

  const tpsText =
    typeof tokensPerSec === 'number' && Number.isFinite(tokensPerSec) && tokensPerSec > 0
      ? `${tokensPerSec.toFixed(1)} token/s`
      : null;

  if (running && startedAt) {
    const elapsed = Math.max(0, now - startedAt);
    return (
      <div className="conversation-timer-row active" aria-live="off">
        <span className="timeline-live-dot" />
        <BrandTimerIcon size={12.5} strokeWidth={1.65} />
        <span>{t('timerElapsed')}</span>
        <span className="timer-digits">{formatElapsedTabular(elapsed)}</span>
        {tpsText && (
          <>
            <span className="timer-sep">·</span>
            <span className="timer-tps">{tpsText}</span>
          </>
        )}
      </div>
    );
  }

  if (lastDurationMs !== null && lastDurationMs > 0) {
    return (
      <div className="conversation-timer-row">
        <BrandTimerIcon size={12.5} strokeWidth={1.65} />
        <span>{t('timerFinished')}</span>
        <span className="timer-digits">{formatElapsedTabular(lastDurationMs)}</span>
        {tpsText && (
          <>
            <span className="timer-sep">·</span>
            <span className="timer-tps">{tpsText}</span>
          </>
        )}
      </div>
    );
  }

  return null;
});

const DeleteSessionDialog: React.FC<{
  impact: SessionDeleteImpact | null;
  onCancel: () => void;
  onConfirm: (sessionId: string) => void;
}> = ({ impact, onCancel, onConfirm }) => {
  const { t } = useI18n();
  if (!impact) return null;

  const formatKind = (kind: SessionDeleteImpact['files'][number]['kind']) => {
    if (kind === 'session_log') return t('fileKindSessionLog');
    if (kind === 'spill') return t('fileKindSpill');
    return t('fileKindAttachment');
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  };

  return (
    <div
      className="modal-scrim"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="delete-dialog-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="alert-dialog">
        <h3 id="delete-dialog-title" className="alert-dialog-title">
          {t('deleteDialogTitle')}
        </h3>
        <p className="alert-dialog-desc">{t('deleteDialogWarning')}</p>

        <div className="muted-note" style={{ fontWeight: 500 }}>
          {t('deleteDialogFilesTitle')}
        </div>
        <div className="affected-files-box">
          {impact.files.length === 0 ? (
            <div className="muted-note">{t('deleteDialogNoFiles')}</div>
          ) : (
            impact.files.map((f) => (
              <div className="affected-file-row" key={f.path}>
                <span className="tonal-meta-chip">{formatKind(f.kind)}</span>
                <span className="affected-file-path" title={f.path}>
                  {f.path.split(/[\\/]/).slice(-2).join('/')}
                </span>
                <span className="muted-note" style={{ flexShrink: 0 }}>
                  {formatSize(f.sizeBytes)}
                </span>
              </div>
            ))
          )}
        </div>

        <div className="alert-dialog-footer">
          <button type="button" className="btn-outline" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            type="button"
            className="btn-destructive"
            onClick={() => onConfirm(impact.sessionId)}
          >
            {t('confirm')}
          </button>
        </div>
      </div>
    </div>
  );
};

function renderDocMicroIcon(filename: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return <BrandMarkdownFileIcon size={13.5} strokeWidth={1.7} />;
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|hpp|cs|html|htm|css|scss|json|sql|sh|ps1)$/i.test(lower)) {
    return <BrandCodeFileIcon size={13.5} strokeWidth={1.7} />;
  }
  return <BrandDocFileIcon size={13.5} strokeWidth={1.7} />;
}

/* Item 6 & Round-10 Item 2: User message bubble with inline Electric Purple doc tokens, media thumbs & action bar */
const UserMessageRow: React.FC<{
  eventId: string;
  text: string;
  attachments?: AttachmentMeta[];
  disabled?: boolean;
  onEdit: (eventId: string, text: string, attachments?: AttachmentMeta[]) => void;
  onRecall: (eventId: string) => void;
  onOpenFilePreview: (filePath: string) => void;
  onOpenMediaLightbox: (item: LightboxMediaItem) => void;
}> = React.memo(({ eventId, text, attachments, disabled, onEdit, onRecall, onOpenFilePreview, onOpenMediaLightbox }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const mediaAtts = useMemo(
    () => (attachments ?? []).filter((a) => isMediaAttachment(a)),
    [attachments]
  );
  const docAtts = useMemo(
    () => (attachments ?? []).filter((a) => !isMediaAttachment(a)),
    [attachments]
  );

  // Render inline Electric Purple doc tokens wherever an attached doc name appears inside user text
  const { renderedNodes, unreferencedDocs } = useMemo(() => {
    if (docAtts.length === 0) {
      return { renderedNodes: text, unreferencedDocs: [] as AttachmentMeta[] };
    }
    if (!text) {
      return { renderedNodes: null, unreferencedDocs: docAtts };
    }
    const sorted = [...docAtts].sort((a, b) => b.name.length - a.name.length);
    const byName = new Map(sorted.map((d) => [d.name, d]));
    const escaped = sorted.map((d) => d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(${escaped.join('|')})`, 'g');
    const parts = text.split(re);
    const usedIds = new Set<string>();

    const nodes = parts.map((part, idx) => {
      const matched = byName.get(part);
      if (matched) {
        usedIds.add(matched.id);
        return (
          <button
            key={`${matched.id}_${idx}`}
            type="button"
            className="inline-doc-token clickable"
            title={matched.localPath || matched.name}
            onClick={() => onOpenFilePreview(matched.localPath || matched.name)}
          >
            <span className="inline-doc-token-icon">{renderDocMicroIcon(matched.name)}</span>
            <span className="inline-doc-token-name">{matched.name}</span>
          </button>
        );
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });

    return {
      renderedNodes: nodes,
      unreferencedDocs: docAtts.filter((d) => !usedIds.has(d.id)),
    };
  }, [docAtts, onOpenFilePreview, text]);

  const handleCopy = () => {
    const copyVal = text || docAtts.map((d) => d.localPath || d.name).join('\n');
    if (!copyVal) return;
    void navigator.clipboard?.writeText(copyVal).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="msg-row user">
      <div className="user-msg-group">
        {mediaAtts.length > 0 && (
          <div className="user-msg-media-strip">
            {mediaAtts.map((att) => {
              const kind =
                att.kind === 'video' || att.mimeType?.startsWith('video/') ? 'video' : 'image';
              const src = att.previewDataUrl || att.mediaUrl || '';
              return (
                <button
                  key={att.id}
                  type="button"
                  className="user-msg-media-thumb"
                  title={att.name}
                  onClick={() => {
                    if (!src) return;
                    onOpenMediaLightbox({
                      id: att.id,
                      name: att.name,
                      kind,
                      src,
                      mimeType: att.mimeType,
                      localPath: att.localPath,
                      dataUrl: att.previewDataUrl,
                      mediaUrl: att.mediaUrl,
                    });
                  }}
                >
                  {kind === 'image' ? (
                    <img src={src} alt={att.name} className="media-thumb-img" />
                  ) : (
                    <>
                      <video
                        src={src}
                        muted
                        playsInline
                        preload="metadata"
                        className="media-thumb-video"
                      />
                      <span className="media-thumb-play-badge" aria-hidden="true">
                        <Play size={12} fill="currentColor" strokeWidth={0} />
                      </span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {(text || unreferencedDocs.length > 0) && (
          <div className="msg-user-bubble">
            {unreferencedDocs.length > 0 && (
              <div className="user-msg-doc-chips">
                {unreferencedDocs.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    className="inline-doc-token clickable"
                    title={doc.localPath || doc.name}
                    onClick={() => onOpenFilePreview(doc.localPath || doc.name)}
                  >
                    <span className="inline-doc-token-icon">{renderDocMicroIcon(doc.name)}</span>
                    <span className="inline-doc-token-name">{doc.name}</span>
                  </button>
                ))}
              </div>
            )}
            {renderedNodes}
          </div>
        )}

        <div className="user-msg-actions" role="toolbar" aria-label={t('tasks')}>
          <button
            type="button"
            className={`user-msg-action-btn ${copied ? 'copied' : ''}`}
            title={copied ? t('actionCopied') : t('actionCopy')}
            aria-label={copied ? t('actionCopied') : t('actionCopy')}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.65} />}
          </button>
          <button
            type="button"
            className="user-msg-action-btn"
            disabled={disabled}
            title={t('actionEdit')}
            aria-label={t('actionEdit')}
            onClick={() => onEdit(eventId, text, attachments)}
          >
            <Pencil size={13} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            className="user-msg-action-btn danger"
            disabled={disabled}
            title={t('actionRecall')}
            aria-label={t('actionRecall')}
            onClick={() => onRecall(eventId)}
          >
            <Undo2 size={13} strokeWidth={1.65} />
          </button>
        </div>
      </div>
    </div>
  );
});

/* Round-9 Item 3: Render-isolated assistant Markdown block so 60fps streaming never re-renders history */
const AssistantMessageRow: React.FC<{
  text: string;
  interrupted?: boolean;
  onOpenFilePreview: (filePath: string) => void;
}> = React.memo(({ text, interrupted, onOpenFilePreview }) => {
  const { t } = useI18n();
  return (
    <div className="msg-row">
      <div className="msg-assistant">
        <ErrorBoundary compact>
          <MarkdownRenderer text={text} onOpenFilePreview={onOpenFilePreview} />
        </ErrorBoundary>
      </div>
      {interrupted && <span className="muted-note">[{t('interruptedNote')}]</span>}
    </div>
  );
});

type ConversationSegment =
  | { kind: 'user'; id: string; text: string; attachments?: AttachmentMeta[] }
  | { kind: 'timeline'; id: string; items: TimelineStepItem[]; isActiveTurnTail?: boolean }
  | { kind: 'assistant_text'; id: string; text: string; interrupted?: boolean };

/**
 * Groups persisted events + active session live stream into clean chronological segments
 * with 100% STABLE turn-anchored keys (Round-9 Item 1) so outer ExecutionTimeline containers
 * NEVER unmount/remount or flash-collapse when new steps arrive mid-turn.
 */
function buildConversationSegments(
  events: readonly SessionEvent[],
  liveThinking: string,
  liveText: string,
  showThinking: boolean,
  sessionRunning: boolean
): ConversationSegment[] {
  const safeEvents = Array.isArray(events) ? events : [];
  const toolResultsByCallId = new Map<string, SessionEvent>();
  for (const ev of safeEvents) {
    if (ev && ev.type === 'tool/result' && ev.payload?.toolCallId) {
      toolResultsByCallId.set(String(ev.payload.toolCallId), ev);
    }
  }

  const segments: ConversationSegment[] = [];
  let pendingTimeline: TimelineStepItem[] = [];
  let currentTurnAnchor = 'init';
  let turnTimelineOrdinal = 0;

  const flushTimeline = () => {
    if (pendingTimeline.length > 0) {
      const stableKey = `tl_${currentTurnAnchor}_${turnTimelineOrdinal++}`;
      segments.push({ kind: 'timeline', id: stableKey, items: pendingTimeline });
      pendingTimeline = [];
    }
  };

  for (const ev of safeEvents) {
    if (!ev || !ev.payload) continue;
    if (ev.type === 'user/message' && ev.source !== 'plugin' && ev.source !== 'system') {
      flushTimeline();
      currentTurnAnchor = ev.id;
      turnTimelineOrdinal = 0;
      segments.push({
        kind: 'user',
        id: ev.id,
        text: typeof ev.payload.text === 'string' ? ev.payload.text : String(ev.payload.content ?? ''),
        attachments: Array.isArray(ev.payload.attachments)
          ? (ev.payload.attachments as AttachmentMeta[])
          : undefined,
      });
    } else if (ev.type === 'tool/call') {
      const callId = String(ev.payload.toolCallId ?? '');
      const resEv = toolResultsByCallId.get(callId);
      pendingTimeline.push({
        id: `tool_${ev.id}`,
        kind: 'tool',
        toolName: String(ev.payload.toolName ?? ''),
        args: ev.payload.args,
        callCard: ev.payload.callCard,
        resultCard: resEv?.payload?.resultCard,
        pending: !resEv,
        timestamp: ev.timestamp,
      });
    } else if (ev.type === 'assistant/message') {
      const thinking = String(ev.payload.thinking ?? '');
      const text = String(ev.payload.text ?? '');
      if (showThinking && thinking.trim()) {
        pendingTimeline.push({
          id: `think_${ev.id}`,
          kind: 'thinking',
          text: thinking,
          timestamp: ev.timestamp,
        });
      }
      if (text.trim()) {
        flushTimeline();
        segments.push({
          kind: 'assistant_text',
          id: ev.id,
          text,
          interrupted: Boolean(ev.payload.interrupted),
        });
      }
    }
  }

  // Append active live stream seamlessly at the tail of the current session
  if (showThinking && typeof liveThinking === 'string' && liveThinking.trim()) {
    pendingTimeline.push({
      id: 'live_thinking',
      kind: 'thinking',
      text: liveThinking,
      streaming: true,
    });
  }
  flushTimeline();

  if (typeof liveText === 'string' && liveText.trim()) {
    segments.push({
      kind: 'assistant_text',
      id: `live_text_${currentTurnAnchor}`,
      text: liveText,
    });
  }

  // Mark the active turn's tail timeline so it stays smoothly open across inter-step pauses
  if (sessionRunning) {
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i]!;
      if (seg.kind === 'user') break;
      if (seg.kind === 'timeline') {
        seg.isActiveTurnTail = true;
        break;
      }
    }
  }

  return segments;
}

interface ShellProps {
  settings: LiteAgentSettings;
  credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  providers: ProviderRouteConfig[];
  providerTemplates: ProviderRouteConfig[];
  availableTerminals: DetectedTerminal[];
  sessionGroups: WorkspaceSessionGroup[];
  memories: MemoryRecord[];
  skills: SkillDefinition[];
  clientRef: React.RefObject<LiteAgentRpcClient | null>;
  onPatchSettings: (patch: Partial<LiteAgentSettings>) => void;
  onSyncProviders: (res: {
    revision: number;
    settings: LiteAgentSettings;
    providers: ProviderRouteConfig[];
    credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  }) => void;
  onRefreshMemories: (list: MemoryRecord[]) => void;
  onRefreshSkills: (list: SkillDefinition[]) => void;
  onRefreshProviders: (list: ProviderRouteConfig[]) => void;
  onRefreshTerminals: () => void;
  activeSessionId: string | null;
  loadingSessionId: string | null;
  activeMeta: SessionMetadata | null;
  activeBuffer: SessionClientBuffer;
  onLoadSession: (id: string) => Promise<void>;
  onResetSessionState: () => void;
  onUpdateActiveMeta: (meta: SessionMetadata) => void;
  onSetSessionDirect: (
    meta: SessionMetadata,
    evs: SessionEvent[],
    proj: ProjectionSnapshot | null,
    live: LiveSessionStream | null,
    isRunning: boolean
  ) => void;
}

const LiteAgentShell: React.FC<ShellProps> = ({
  settings,
  credentialsStatus,
  providers,
  providerTemplates,
  availableTerminals,
  sessionGroups,
  memories,
  skills,
  clientRef,
  onPatchSettings,
  onSyncProviders,
  onRefreshMemories,
  onRefreshSkills,
  onRefreshProviders,
  onRefreshTerminals,
  activeSessionId,
  loadingSessionId,
  activeMeta,
  activeBuffer,
  onLoadSession,
  onResetSessionState,
  onUpdateActiveMeta,
  onSetSessionDirect,
}) => {
  const { t } = useI18n();
  const heroHeadline = useRotatingHeroHeadline(settings.account.language);

  // Round-9 Item 2: Unified Directional Smart Scroll Detach refs & state (zero scroll fighting!)
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const upwardLockUntilRef = useRef(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const [activeView, setActiveView] = useState<'tasks' | 'memory'>('tasks');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId>('appearance');
  const [deleteImpact, setDeleteImpact] = useState<SessionDeleteImpact | null>(null);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffDrawerTarget | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<LightboxMediaItem | null>(null);
  const [draftOverride, setDraftOverride] = useState<ComposerDraftOverride | null>(null);
  const [recalling, setRecalling] = useState(false);
  const [visibleSegmentLimit, setVisibleSegmentLimit] = useState(18);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const permNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleOpenDiffDrawer = useCallback((target: DiffDrawerTarget) => {
    setPreviewFile(null);
    setPreviewLoading(false);
    setDiffTarget(target);
  }, []);

  const handleOpenFilePreview = useCallback(
    async (filePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      setDiffTarget(null);
      setPreviewLoading(true);
      try {
        const res = (await client.call('file.preview', {
          filePath,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? null,
        })) as FilePreviewData;
        setPreviewFile(res);
      } catch (err) {
        setPreviewFile({
          exists: false,
          path: filePath,
          name: filePath.split(/[\\/]/).pop() ?? filePath,
          kind: 'unsupported',
          sizeBytes: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setPreviewLoading(false);
      }
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef]
  );

  const handleRevealInExplorer = useCallback(
    (filePath: string) => {
      if (window.liteAgentElectron?.showItemInFolder) {
        void window.liteAgentElectron.showItemInFolder(filePath);
        return;
      }
      void clientRef.current?.call('file.revealInExplorer', {
        filePath,
        sessionId: activeSessionId,
        workspacePath: activeMeta?.workspacePath ?? null,
      });
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef]
  );

  const handleRecallMessage = useCallback(
    async (eventId: string, refillText?: string, refillAttachments?: AttachmentMeta[]) => {
      const client = clientRef.current;
      if (!client || !activeSessionId || recalling) return;
      setRecalling(true);
      try {
        const res = await client.call('session.recallMessage', {
          sessionId: activeSessionId,
          eventId,
        });
        if (res?.detail?.metadata) {
          onSetSessionDirect(
            res.detail.metadata,
            res.detail.events ?? [],
            res.detail.projection ?? null,
            null,
            false
          );
        }
        if (typeof refillText === 'string') {
          setDraftOverride({ seq: Date.now(), text: refillText, attachments: refillAttachments });
        }
      } catch (err) {
        setGuardError(err instanceof Error ? err.message : String(err));
      } finally {
        setRecalling(false);
      }
    },
    [activeSessionId, clientRef, onSetSessionDirect, recalling]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsInitialSection('appearance');
        setSettingsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Refresh detected local terminals whenever Settings is opened so newly installed shells appear immediately
  useEffect(() => {
    if (settingsOpen) {
      onRefreshTerminals();
    }
  }, [settingsOpen, onRefreshTerminals]);

  // Re-engage auto-scroll, progressively expand history window, and dismiss stale right drawers on session switch
  useEffect(() => {
    isPinnedToBottomRef.current = true;
    upwardLockUntilRef.current = 0;
    setShowJumpToBottom(false);
    setDiffTarget(null);
    setPreviewFile(null);
    setVisibleSegmentLimit(18);
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }

    // Round-12 Item 3: Defer mounting deeper historical rows until after the instant bottom-viewport paint
    let cancelled = false;
    const expandToDefault = () => {
      if (cancelled) return;
      startTransition(() => {
        setVisibleSegmentLimit((prev) => (prev < 48 ? 48 : prev));
      });
    };
    const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void });
    if (typeof ric.requestIdleCallback === 'function') {
      const idleId = ric.requestIdleCallback(expandToDefault, { timeout: 120 });
      return () => {
        cancelled = true;
        ric.cancelIdleCallback?.(idleId);
      };
    }
    const timer = setTimeout(expandToDefault, 36);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeSessionId]);

  useEffect(() => {
    return () => {
      if (permNoticeTimerRef.current) clearTimeout(permNoticeTimerRef.current);
    };
  }, []);

  // Round-9 Item 2: Smart Auto-Scroll — ONLY follows when pinned AND not under upward wheel lock
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (isPinnedToBottomRef.current && Date.now() >= upwardLockUntilRef.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [activeBuffer.events.length, activeBuffer.text, activeBuffer.thinking]);

  const handleScrollViewport = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    const distanceFromBottom = el.scrollHeight - curTop - el.clientHeight;

    // Any upward movement (wheel, trackpad swipe, or scrollbar drag) detaches immediately
    if (curTop < prevTop - 1) {
      if (isPinnedToBottomRef.current) {
        isPinnedToBottomRef.current = false;
        setShowJumpToBottom(true);
      }
      return;
    }

    // Never re-pin during the brief window right after an upward wheel gesture
    if (Date.now() < upwardLockUntilRef.current) {
      return;
    }

    if (curTop > prevTop && distanceFromBottom <= 24) {
      if (!isPinnedToBottomRef.current) {
        isPinnedToBottomRef.current = true;
        setShowJumpToBottom(false);
      }
    } else if (distanceFromBottom > 48) {
      if (isPinnedToBottomRef.current) {
        isPinnedToBottomRef.current = false;
        setShowJumpToBottom(true);
      }
    }
  };

  const handleWheelViewport = (e: React.WheelEvent<HTMLDivElement>) => {
    // Immediate zero-interference detach on ANY upward user wheel gesture
    if (e.deltaY < 0) {
      const el = scrollContainerRef.current;
      if (el && el.scrollHeight > el.clientHeight + 12) {
        isPinnedToBottomRef.current = false;
        upwardLockUntilRef.current = Date.now() + 450;
        setShowJumpToBottom(true);
      }
    }
  };

  const jumpToBottom = () => {
    const el = scrollContainerRef.current;
    upwardLockUntilRef.current = 0;
    isPinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      lastScrollTopRef.current = el.scrollHeight;
    }
  };

  const ensureActiveSession = useCallback(async (): Promise<string> => {
    if (activeSessionId) return activeSessionId;
    const client = clientRef.current;
    if (!client) throw new Error('Host RPC unavailable');
    const created = (await client.call('session.create', {
      workspacePath: activeMeta?.workspacePath ?? null,
      reuseBlank: true,
    })) as SessionMetadata;
    const detail = await client.call('session.get', { sessionId: created.id });
    onSetSessionDirect(
      created,
      detail.events ?? [],
      detail.projection ?? null,
      detail.liveStream ?? null,
      Boolean(detail.running)
    );
    return created.id;
  }, [activeSessionId, activeMeta, clientRef, onSetSessionDirect]);

  const handleNewTask = useCallback(
    async (targetWorkspacePath?: string | null) => {
      setActiveView('tasks');
      setGuardError(null);
      const client = clientRef.current;
      if (!client) {
        onResetSessionState();
        return;
      }
      const created = (await client.call('session.create', {
        workspacePath: targetWorkspacePath ?? null,
        reuseBlank: true,
      })) as SessionMetadata;
      await onLoadSession(created.id);
    },
    [clientRef, onLoadSession, onResetSessionState]
  );

  const handleMountWorkspace = useCallback(
    async (workspacePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      await client.call('workspace.mount', { workspacePath });
    },
    [clientRef]
  );

  const handleCreateWorkspaceFolder = useCallback(
    async (name: string) => {
      const client = clientRef.current;
      if (!client) return;
      await client.call('workspace.createFolder', { name });
    },
    [clientRef]
  );

  const handleUnmountWorkspace = useCallback(
    async (workspacePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      await client.call('workspace.unmount', { workspacePath });
    },
    [clientRef]
  );

  const handleRequestDeleteSession = useCallback(
    async (sessionId: string) => {
      const client = clientRef.current;
      if (!client) return;
      const impact = (await client.call('session.deleteImpact', {
        sessionId,
      })) as SessionDeleteImpact;
      setDeleteImpact(impact);
    },
    [clientRef]
  );

  const handleConfirmDeleteSession = useCallback(
    async (sessionId: string) => {
      setDeleteImpact(null);
      await clientRef.current?.call('session.delete', { sessionId });
      if (sessionId === activeSessionId) {
        onResetSessionState();
      }
    },
    [activeSessionId, clientRef, onResetSessionState]
  );

  const handleRenameSession = useCallback(
    async (sessionId: string, title: string) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = (await client.call('session.rename', {
          sessionId,
          title,
        })) as SessionMetadata;
        if (sessionId === activeSessionId) {
          onUpdateActiveMeta(updated);
        }
      } catch {
        // ignore invalid rename
      }
    },
    [activeSessionId, clientRef, onUpdateActiveMeta]
  );

  const handleSendMessage = useCallback(
    async (text: string, attachments: AttachmentMeta[], mode: 'auto' | 'followup' | 'steer') => {
      const activeProv = settings.model.activeProviderId;
      const activeMod = settings.model.activeModelId;
      const valid = Boolean(
        activeProv &&
          activeMod &&
          providers.some((p) => p.id === activeProv && p.models.some((m) => m.id === activeMod))
      );
      if (!valid) {
        setGuardError(t('noModelError'));
        return;
      }

      setGuardError(null);
      isPinnedToBottomRef.current = true;
      setShowJumpToBottom(false);

      const client = clientRef.current;
      if (!client) return;
      try {
        const sid = await ensureActiveSession();
        await client.call('session.sendMessage', {
          sessionId: sid,
          text,
          attachments,
          mode,
          providerId: activeProv,
          modelId: activeMod,
          reasoningEffort: settings.model.reasoningEffort,
          toolMode: settings.model.toolMode,
        });
      } catch (err) {
        setGuardError(err instanceof Error ? err.message : String(err));
      }
    },
    [clientRef, ensureActiveSession, providers, settings.model, t]
  );

  const handleImportLocalFiles = useCallback(
    async (filePaths: string[]): Promise<AttachmentMeta[]> => {
      const client = clientRef.current;
      if (!client || filePaths.length === 0) return [];
      const res = await client.call('attachment.importLocal', { filePaths });
      return Array.isArray(res) ? (res as AttachmentMeta[]) : [];
    },
    [clientRef]
  );

  const handleUploadAttachment = useCallback(
    async (file: File): Promise<AttachmentMeta> => {
      const electronPath = (file as File & { path?: string }).path;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
      const base64 = btoa(binary);
      return clientRef.current!.call('session.uploadAttachment', {
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64,
        localPath: electronPath || undefined,
      });
    },
    [clientRef]
  );

  const handleSelectPermissionPreset = useCallback(
    async (preset: 'review' | 'full') => {
      const client = clientRef.current;
      if (!client) return;
      const sid = await ensureActiveSession();
      const res = await client.call('permissions.setPreset', { sessionId: sid, preset });
      if (res?.deferredToNextTurn) {
        if (permNoticeTimerRef.current) clearTimeout(permNoticeTimerRef.current);
        setPermissionNotice(t('permissionNextTurnNotice'));
        permNoticeTimerRef.current = setTimeout(() => {
          setPermissionNotice(null);
          permNoticeTimerRef.current = null;
        }, 2800);
      } else {
        if (permNoticeTimerRef.current) clearTimeout(permNoticeTimerRef.current);
        setPermissionNotice(null);
      }
    },
    [clientRef, ensureActiveSession, t]
  );

  const handleResolveApproval = useCallback(
    async (
      requestId: string,
      resolution: { approved: boolean; rememberForSession?: boolean; reason?: string }
    ) => {
      await clientRef.current?.call('permissions.resolveApproval', { requestId, resolution });
    },
    [clientRef]
  );

  const segments = useMemo(
    () =>
      buildConversationSegments(
        activeBuffer.events,
        activeBuffer.thinking,
        activeBuffer.text,
        settings.appearance.showThinkingProcess,
        activeBuffer.running
      ),
    [
      activeBuffer.events,
      activeBuffer.thinking,
      activeBuffer.text,
      settings.appearance.showThinkingProcess,
      activeBuffer.running,
    ]
  );

  const hiddenSegmentCount = Math.max(0, segments.length - visibleSegmentLimit);
  const visibleSegments = useMemo(
    () => (hiddenSegmentCount > 0 ? segments.slice(hiddenSegmentCount) : segments),
    [hiddenSegmentCount, segments]
  );

  // Round-12 Item 3: NEVER flash empty zero-state hero while switching/loading a historical session
  const isEmptyConversation =
    !loadingSessionId &&
    segments.length === 0 &&
    !activeBuffer.running &&
    (!activeMeta || activeMeta.blank);
  const pendingApprovals = activeBuffer.projection?.values.pendingApprovals ?? [];
  const activeSubagents = activeBuffer.projection?.values.subagents ?? [];
  const activeRunningSubagents = activeSubagents.filter((s) => s.status === 'running').length;
  const inbox: InboxQueueState = activeBuffer.projection?.values.inbox ?? {
    followup: [],
    steer: [],
  };
  const permView = activeBuffer.projection?.values.permissions;

  const openModelSettings = () => {
    setSettingsInitialSection('models');
    setSettingsOpen(true);
  };

  const composerElement = (
    <PromptComposer
      centered={isEmptyConversation}
      running={activeBuffer.running}
      permissionPreset={permView?.preset ?? settings.permissions.defaultPreset}
      permissionNotice={permissionNotice}
      tokenMeter={activeBuffer.projection?.values.tokenMeter ?? null}
      todos={activeBuffer.projection?.values.todos ?? []}
      draftOverride={draftOverride}
      onConsumeDraftOverride={() => setDraftOverride(null)}
      providers={providers}
      activeProviderId={settings.model.activeProviderId}
      activeModelId={settings.model.activeModelId}
      reasoningEffort={settings.model.reasoningEffort}
      multiAgentEnabled={settings.model.multiAgentEnabled}
      activeSubagentCount={activeRunningSubagents}
      inbox={inbox}
      guardError={guardError}
      onDismissGuardError={() => setGuardError(null)}
      onSubmit={(txt, atts, mode) => void handleSendMessage(txt, atts, mode)}
      onCancel={() => {
        if (activeSessionId) {
          void clientRef.current?.call('session.cancel', { sessionId: activeSessionId });
        }
      }}
      onCancelQueued={(messageId) => {
        if (activeSessionId) {
          void clientRef.current?.call('session.cancelQueued', {
            sessionId: activeSessionId,
            messageId,
          });
        }
      }}
      onImportLocalFiles={handleImportLocalFiles}
      onUploadAttachment={handleUploadAttachment}
      onOpenMediaLightbox={(item) => setLightboxMedia(item)}
      onSelectPermissionPreset={(preset) => void handleSelectPermissionPreset(preset)}
      onSelectModel={(providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => {
        setGuardError(null);
        onPatchSettings({
          model: {
            ...settings.model,
            activeProviderId: providerId,
            activeModelId: modelId,
            reasoningEffort: nextEffort,
          },
        });
      }}
      onSelectEffort={(effort: ReasoningEffort) =>
        onPatchSettings({
          model: { ...settings.model, reasoningEffort: effort },
        })
      }
      onToggleMultiAgent={(enabled) =>
        onPatchSettings({
          model: { ...settings.model, multiAgentEnabled: enabled },
        })
      }
      onScanProvider={async (providerId) => {
        if (!clientRef.current) return;
        await clientRef.current.call('providers.scan', { providerId });
        const fresh = await clientRef.current.call('providers.list');
        onRefreshProviders(fresh);
      }}
      onOpenModelSettings={openModelSettings}
    />
  );

  return (
    <div className="app-shell">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed(true)}
        activeView={activeView}
        onChangeView={setActiveView}
        sessionGroups={sessionGroups}
        activeSessionId={loadingSessionId ?? activeSessionId}
        onNewTask={(wsPath) => void handleNewTask(wsPath)}
        onSelectSession={(id) => void onLoadSession(id)}
        onRenameSession={(id, title) => void handleRenameSession(id, title)}
        onRequestDeleteSession={(id) => void handleRequestDeleteSession(id)}
        onMountWorkspace={handleMountWorkspace}
        onCreateWorkspaceFolder={handleCreateWorkspaceFolder}
        onUnmountWorkspace={handleUnmountWorkspace}
        onSearchSessions={async (query): Promise<SearchHit[]> => {
          if (!clientRef.current) return [];
          return clientRef.current.call('session.search', {
            query,
            activeSessionId: activeSessionId ?? undefined,
          });
        }}
        onOpenSettings={() => {
          setSettingsInitialSection('appearance');
          setSettingsOpen(true);
        }}
      />

      <main className="main-column">
        <TitleBar
          title={
            activeView === 'memory'
              ? t('memoryAndSkills')
              : activeMeta && !activeMeta.blank
                ? activeMeta.title
                : t('tasks')
          }
          sidebarCollapsed={sidebarCollapsed}
          subagents={activeSubagents}
          onExpandSidebar={() => setSidebarCollapsed(false)}
        />

        <div className="workspace-body">
          <section className="canvas-area">
            {loadingSessionId && <div className="session-loading-bar" aria-hidden="true" />}
            {activeView === 'memory' ? (
              <MemorySkillsView
                memories={memories}
                skills={skills}
                onSaveMemory={async (input) => {
                  await clientRef.current?.call('memory.save', input);
                  const list = await clientRef.current?.call('memory.list');
                  if (list) onRefreshMemories(list);
                }}
                onDeleteMemory={async (id) => {
                  await clientRef.current?.call('memory.delete', { id });
                  const list = await clientRef.current?.call('memory.list');
                  if (list) onRefreshMemories(list);
                }}
                onRunAutoDream={async () => {
                  await clientRef.current?.call('memory.autoDream', {
                    workspacePath: activeMeta?.workspacePath ?? null,
                  });
                  const list = await clientRef.current?.call('memory.list');
                  if (list) onRefreshMemories(list);
                }}
                onToggleSkill={async (id, enabled) => {
                  const list = await clientRef.current?.call('skills.toggle', { id, enabled });
                  if (list) onRefreshSkills(list);
                }}
              />
            ) : isEmptyConversation ? (
              <div className="canvas-empty">
                <h1 className="hero-headline">{heroHeadline}</h1>
                {composerElement}
              </div>
            ) : (
              <>
                <div
                  ref={scrollContainerRef}
                  className="conversation-scroll"
                  onScroll={handleScrollViewport}
                  onWheel={handleWheelViewport}
                >
                  <div className="conversation-inner">
                    {hiddenSegmentCount > 0 && (
                      <button
                        type="button"
                        className="load-earlier-btn"
                        onClick={() => setVisibleSegmentLimit((n) => n + 40)}
                      >
                        {t('loadEarlierMessages').replace('{count}', String(hiddenSegmentCount))}
                      </button>
                    )}
                    <ErrorBoundary compact>
                      {visibleSegments.map((seg) => {
                        if (seg.kind === 'user') {
                          return (
                            <UserMessageRow
                              key={seg.id}
                              eventId={seg.id}
                              text={seg.text}
                              attachments={seg.attachments}
                              disabled={recalling}
                              onEdit={(id, txt, atts) => void handleRecallMessage(id, txt, atts)}
                              onRecall={(id) => void handleRecallMessage(id)}
                              onOpenFilePreview={handleOpenFilePreview}
                              onOpenMediaLightbox={(item) => setLightboxMedia(item)}
                            />
                          );
                        }

                        if (seg.kind === 'timeline') {
                          return (
                            <div className="msg-row" key={seg.id}>
                              <ExecutionTimeline
                                items={seg.items}
                                turnRunning={Boolean(seg.isActiveTurnTail)}
                                onOpenFilePreview={handleOpenFilePreview}
                                onOpenDiffDrawer={handleOpenDiffDrawer}
                              />
                            </div>
                          );
                        }

                        return (
                          <AssistantMessageRow
                            key={seg.id}
                            text={seg.text}
                            interrupted={seg.interrupted}
                            onOpenFilePreview={handleOpenFilePreview}
                          />
                        );
                      })}
                    </ErrorBoundary>

                    {pendingApprovals.map((apr) => (
                      <ApprovalCard
                        key={apr.requestId}
                        item={apr}
                        onResolve={(id, res) => void handleResolveApproval(id, res)}
                      />
                    ))}

                    {/* Bug #3 & Round-9 Item 6: Borderless Timer + Real-Time Throughput (token/s) */}
                    <PinnedExecutionTimer
                      running={activeBuffer.running}
                      startedAt={activeBuffer.startedAt}
                      lastDurationMs={activeBuffer.lastDurationMs}
                      tokensPerSec={activeBuffer.tokensPerSec}
                    />
                  </div>
                </div>

                {/* Item 3: Floating Jump-to-Bottom Pill when user scrolled up */}
                {showJumpToBottom && (
                  <button
                    type="button"
                    className="jump-to-bottom-pill"
                    onClick={jumpToBottom}
                  >
                    <ArrowDown size={13} strokeWidth={1.8} />
                    <span>{t('jumpToBottom')}</span>
                  </button>
                )}

                {composerElement}
              </>
            )}
          </section>

          {/* Round-5 Items 1 & 4: Persistent sidebar removed; on-demand Slide-out Diff Drawer or File Preview */}
          <DiffInspectorDrawer
            target={diffTarget}
            onClose={() => setDiffTarget(null)}
            onRevealInExplorer={handleRevealInExplorer}
          />

          <InspectorPane
            previewFile={previewFile}
            previewLoading={previewLoading}
            onClosePreview={() => setPreviewFile(null)}
            onOpenFilePreview={(p) => void handleOpenFilePreview(p)}
            onRevealInExplorer={handleRevealInExplorer}
          />
        </div>
      </main>

      <SettingsModal
        open={settingsOpen}
        initialSection={settingsInitialSection}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        providers={providers}
        providerTemplates={providerTemplates}
        availableTerminals={availableTerminals}
        credentialsStatus={credentialsStatus}
        onPatchSettings={onPatchSettings}
        onAddProvider={async (params) => {
          const res = await clientRef.current!.call('providers.add', params);
          onSyncProviders(res);
          setGuardError(null);
        }}
        onUpdateProvider={async (params) => {
          const res = await clientRef.current!.call('providers.update', params);
          onSyncProviders(res);
        }}
        onRemoveProvider={async (providerId) => {
          const res = await clientRef.current!.call('providers.remove', { providerId });
          onSyncProviders(res);
        }}
        onProbeEndpoint={async (params) => {
          return clientRef.current!.call('providers.probe', params);
        }}
      />

      <DeleteSessionDialog
        impact={deleteImpact}
        onCancel={() => setDeleteImpact(null)}
        onConfirm={(id) => void handleConfirmDeleteSession(id)}
      />

      <MediaLightbox item={lightboxMedia} onClose={() => setLightboxMedia(null)} />
    </div>
  );
};

export const App: React.FC = () => {
  const clientRef = useRef<LiteAgentRpcClient | null>(null);

  const [connected, setConnected] = useState(false);
  const [settings, setSettings] = useState<LiteAgentSettings>(DEFAULT_SETTINGS);
  const [settingsRevision, setSettingsRevision] = useState(1);
  const [credentialsStatus, setCredentialsStatus] = useState<
    Record<string, { configured: boolean; preview: string }>
  >({});
  const [providers, setProviders] = useState<ProviderRouteConfig[]>([]);
  const [providerTemplates, setProviderTemplates] = useState<ProviderRouteConfig[]>([]);
  const [availableTerminals, setAvailableTerminals] = useState<DetectedTerminal[]>([]);
  const [sessionGroups, setSessionGroups] = useState<WorkspaceSessionGroup[]>([]);
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [skills, setSkills] = useState<SkillDefinition[]>([]);

  // Round-12 Item 3: Bounded 8-Session In-Memory LRU Cache + Zero-Flash Async Switcher
  const MAX_CACHED_SESSIONS = 8;
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const [activeMeta, setActiveMeta] = useState<SessionMetadata | null>(null);
  const [buffersBySession, setBuffersBySession] = useState<Record<string, SessionClientBuffer>>({});
  const buffersBySessionRef = useRef<Record<string, SessionClientBuffer>>({});
  useEffect(() => {
    buffersBySessionRef.current = buffersBySession;
  }, [buffersBySession]);
  const sessionLruRef = useRef<string[]>([]);
  const metaCacheRef = useRef<Map<string, SessionMetadata>>(new Map());
  const loadSeqRef = useRef(0);
  const wsNeedsResyncRef = useRef(false);

  // Round-9 Item 3: 60fps rAF Token Smoother + background-safe drain so streaming is silky smooth and OOM-safe
  const pendingDeltasRef = useRef<Map<string, { thinking: string; text: string }>>(new Map());
  const rafIdRef = useRef<number | null>(null);
  const bgDrainTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastVisibilitySyncRef = useRef<number>(0);

  const stopSmoothSchedulers = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (bgDrainTimerRef.current !== null) {
      clearTimeout(bgDrainTimerRef.current);
      bgDrainTimerRef.current = null;
    }
  }, []);

  const flushPendingDeltas = useCallback(
    (onlySessionId?: string) => {
      if (!onlySessionId) {
        stopSmoothSchedulers();
      }
      if (pendingDeltasRef.current.size === 0) return;

      const batch: Array<[string, { thinking: string; text: string }]> = [];
      if (onlySessionId) {
        const slot = pendingDeltasRef.current.get(onlySessionId);
        if (slot) {
          batch.push([onlySessionId, slot]);
          pendingDeltasRef.current.delete(onlySessionId);
        }
      } else {
        for (const entry of pendingDeltasRef.current.entries()) {
          batch.push(entry);
        }
        pendingDeltasRef.current.clear();
      }
      if (batch.length === 0) return;

      setBuffersBySession((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [sid, delta] of batch) {
          if (!delta.thinking && !delta.text) continue;
          const cur = next[sid] ?? EMPTY_BUFFER;
          next[sid] = {
            ...cur,
            running: true,
            thinking: delta.thinking ? cur.thinking + delta.thinking : cur.thinking,
            text: delta.text ? cur.text + delta.text : cur.text,
          };
          changed = true;
        }
        return changed ? next : prev;
      });
    },
    [stopSmoothSchedulers]
  );

  const scheduleSmoothDrain = useCallback(() => {
    if (pendingDeltasRef.current.size === 0) return;

    // Background tab/minimized window: rAF pauses, so flush in bulk every 120ms to avoid backlog buildup
    if (document.visibilityState === 'hidden') {
      if (bgDrainTimerRef.current === null) {
        bgDrainTimerRef.current = setTimeout(() => {
          bgDrainTimerRef.current = null;
          flushPendingDeltas();
        }, 120);
      }
      return;
    }

    if (rafIdRef.current !== null) return;

    const stepFrame = () => {
      rafIdRef.current = null;
      if (pendingDeltasRef.current.size === 0) return;

      const frameCommits: Array<[string, string, string]> = [];
      for (const [sid, slot] of Array.from(pendingDeltasRef.current.entries())) {
        let tChunk = '';
        let xChunk = '';
        if (slot.thinking.length > 0) {
          const res = takeAdaptiveSmoothChunk(slot.thinking);
          tChunk = res.chunk;
          slot.thinking = res.rest;
        }
        if (slot.text.length > 0) {
          const res = takeAdaptiveSmoothChunk(slot.text);
          xChunk = res.chunk;
          slot.text = res.rest;
        }
        if (tChunk || xChunk) {
          frameCommits.push([sid, tChunk, xChunk]);
        }
        if (!slot.thinking && !slot.text) {
          pendingDeltasRef.current.delete(sid);
        }
      }

      if (frameCommits.length > 0) {
        setBuffersBySession((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [sid, tChunk, xChunk] of frameCommits) {
            const cur = next[sid] ?? EMPTY_BUFFER;
            next[sid] = {
              ...cur,
              running: true,
              thinking: tChunk ? cur.thinking + tChunk : cur.thinking,
              text: xChunk ? cur.text + xChunk : cur.text,
            };
            changed = true;
          }
          return changed ? next : prev;
        });
      }

      if (pendingDeltasRef.current.size > 0) {
        rafIdRef.current = requestAnimationFrame(stepFrame);
      }
    };

    rafIdRef.current = requestAnimationFrame(stepFrame);
  }, [flushPendingDeltas]);

  useEffect(() => {
    const resolvedTheme =
      settings.appearance.theme === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : settings.appearance.theme;
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    document.documentElement.setAttribute('data-font-size', settings.appearance.fontSize);
    // Round-12 Item 4: Sync native BrowserWindow backgroundColor with active theme (zero white flash)
    void window.liteAgentElectron?.setWindowThemeBg?.(resolvedTheme);
  }, [settings.appearance.theme, settings.appearance.fontSize]);

  const hydrateSessionBuffer = useCallback(
    (
      sessionId: string,
      evs: SessionEvent[],
      proj: ProjectionSnapshot | null,
      live: LiveSessionStream | null,
      isRunning: boolean
    ) => {
      // Touch session in bounded LRU cache (last 8 visited sessions stay instant < 16ms)
      sessionLruRef.current = [
        sessionId,
        ...sessionLruRef.current.filter((id) => id !== sessionId),
      ].slice(0, MAX_CACHED_SESSIONS);
      const keepSet = new Set(sessionLruRef.current);

      setBuffersBySession((prev) => {
        const existing = prev[sessionId];
        // Skip state churn when re-hydrating an identical idle snapshot (eliminates focus/restore jank)
        const existingLastId = existing?.events[existing.events.length - 1]?.id;
        const incomingLastId = evs[evs.length - 1]?.id;
        if (
          existing &&
          !isRunning &&
          !existing.running &&
          existing.events.length === evs.length &&
          existingLastId === incomingLastId &&
          (existing.projection?.asOfSeq ?? -1) === (proj?.asOfSeq ?? -1) &&
          existing.projection?.values?.permissions?.preset === proj?.values?.permissions?.preset
        ) {
          return prev;
        }

        const pruned: Record<string, SessionClientBuffer> = {};
        for (const [sid, buf] of Object.entries(prev)) {
          if (sid === sessionId || buf.running || keepSet.has(sid)) {
            pruned[sid] = buf;
          }
        }
        const mergedThinking =
          live?.thinking && live.thinking.length >= (existing?.thinking.length ?? 0)
            ? live.thinking
            : isRunning
              ? (existing?.thinking ?? live?.thinking ?? '')
              : '';
        const mergedText =
          live?.text && live.text.length >= (existing?.text.length ?? 0)
            ? live.text
            : isRunning
              ? (existing?.text ?? live?.text ?? '')
              : '';
        const lastTurnEnd = [...evs].reverse().find((e) => e.type === 'turn/end');
        const persistedDuration =
          typeof lastTurnEnd?.payload?.durationMs === 'number'
            ? lastTurnEnd.payload.durationMs
            : null;
        const persistedTps =
          typeof live?.tokensPerSec === 'number' && live.tokensPerSec > 0
            ? live.tokensPerSec
            : typeof lastTurnEnd?.payload?.tokensPerSec === 'number' && lastTurnEnd.payload.tokensPerSec > 0
              ? lastTurnEnd.payload.tokensPerSec
              : (existing?.tokensPerSec ?? null);
        return {
          ...pruned,
          [sessionId]: {
            events: evs,
            projection: proj,
            running: isRunning,
            startedAt: isRunning ? (live?.startedAt ?? existing?.startedAt ?? Date.now()) : null,
            lastDurationMs: persistedDuration,
            tokensPerSec: persistedTps,
            thinking: mergedThinking,
            text: mergedText,
          },
        };
      });
    },
    []
  );

  const loadSession = useCallback(
    async (sessionId: string) => {
      const client = clientRef.current;
      if (!client) return;
      const reqSeq = ++loadSeqRef.current;

      const cachedBuf = buffersBySessionRef.current[sessionId];
      const cachedMeta = metaCacheRef.current.get(sessionId);

      // Fast Path (LRU Cache Hit): Instant < 16ms switch with zero empty-state flash!
      if (cachedBuf && cachedMeta) {
        sessionLruRef.current = [
          sessionId,
          ...sessionLruRef.current.filter((id) => id !== sessionId),
        ].slice(0, MAX_CACHED_SESSIONS);
        setLoadingSessionId(null);
        startTransition(() => {
          setActiveMeta(cachedMeta);
          setActiveSessionId(sessionId);
        });
        // Silent background freshness check only if session was idle
        if (!cachedBuf.running) {
          void client
            .call('session.get', { sessionId })
            .then((detail) => {
              if (!detail?.metadata) return;
              metaCacheRef.current.set(sessionId, detail.metadata);
              if (activeSessionIdRef.current === sessionId) {
                setActiveMeta(detail.metadata);
              }
              hydrateSessionBuffer(
                sessionId,
                detail.events ?? [],
                detail.projection ?? null,
                detail.liveStream ?? null,
                Boolean(detail.running)
              );
            })
            .catch(() => {});
        }
        return;
      }

      // Cold Path (LRU Miss): Keep current view intact while fetching asynchronously -> atomic commit
      setLoadingSessionId(sessionId);
      try {
        const detail = await client.call('session.get', { sessionId });
        if (loadSeqRef.current !== reqSeq) return;
        if (detail?.metadata) {
          metaCacheRef.current.set(sessionId, detail.metadata);
        }
        startTransition(() => {
          hydrateSessionBuffer(
            sessionId,
            detail.events ?? [],
            detail.projection ?? null,
            detail.liveStream ?? null,
            Boolean(detail.running)
          );
          setActiveMeta(detail.metadata);
          setActiveSessionId(sessionId);
          setLoadingSessionId(null);
        });
      } catch {
        if (loadSeqRef.current === reqSeq) {
          setLoadingSessionId(null);
        }
      }
    },
    [hydrateSessionBuffer]
  );

  const bootstrap = useCallback(async (client: LiteAgentRpcClient) => {
    const boot = (await client.call('app.bootstrap')) as BootstrapPayload;
    setSettings(boot.settings);
    setSettingsRevision(boot.settingsRevision);
    setCredentialsStatus(boot.credentialsStatus);
    setProviders(boot.providers ?? []);
    setProviderTemplates(boot.providerTemplates ?? []);
    setAvailableTerminals(boot.availableTerminals ?? []);
    setSessionGroups(boot.sessionGroups);
    setMemories(boot.memories);
    setSkills(boot.skills);
  }, []);

  useEffect(() => {
    const client = new LiteAgentRpcClient();
    clientRef.current = client;

    const unsubStatus = client.onStatus((isConn) => {
      setConnected(isConn);
      if (!isConn) {
        wsNeedsResyncRef.current = true;
      } else {
        void bootstrap(client).catch(() => {});
      }
    });

    // Always route push events into their session-scoped buffer even when viewing another session!
    const unsubPush = client.onPush((msg: any) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'sessions/changed' && Array.isArray(msg.groups)) {
        setSessionGroups(msg.groups);
      } else if (msg.type === 'session/metadata' && msg.metadata?.id) {
        metaCacheRef.current.set(msg.metadata.id, msg.metadata);
        if (activeSessionIdRef.current === msg.metadata.id) {
          setActiveMeta(msg.metadata);
        }
      } else if (msg.type === 'settings/updated' && msg.settings) {
        setSettings(msg.settings);
        setSettingsRevision(msg.revision);
        if (Array.isArray(msg.providers)) setProviders(msg.providers);
        if (msg.credentialsStatus) setCredentialsStatus(msg.credentialsStatus);
      } else if (msg.type === 'session/event' && msg.sessionId && msg.event?.id) {
        const sid = String(msg.sessionId);
        const clearStepStream = msg.event.type === 'assistant/message';
        if (clearStepStream) {
          // Drop queued live deltas for this step before committing the authoritative assistant/message
          pendingDeltasRef.current.delete(sid);
        } else if (pendingDeltasRef.current.has(sid)) {
          flushPendingDeltas(sid);
        }
        setBuffersBySession((prev) => {
          const cur = prev[sid] ?? EMPTY_BUFFER;
          const dup = cur.events.some((e) => e.id === msg.event.id);
          const nextEvents = dup ? cur.events : [...cur.events, msg.event];
          const isTurnStart = msg.event.type === 'turn/start';
          const isTurnEnd = msg.event.type === 'turn/end';
          const durationFromEnd =
            isTurnEnd && typeof msg.event.payload?.durationMs === 'number'
              ? msg.event.payload.durationMs
              : cur.lastDurationMs;
          const tpsFromEvent =
            isTurnStart
              ? null
              : isTurnEnd && typeof msg.event.payload?.tokensPerSec === 'number' && msg.event.payload.tokensPerSec > 0
                ? msg.event.payload.tokensPerSec
                : cur.tokensPerSec;
          const startedFromStart =
            isTurnStart && typeof msg.event.payload?.startedAt === 'number'
              ? msg.event.payload.startedAt
              : cur.startedAt;

          // Round-8 Item 4: Mirror todo/update immediately into session projection to eliminate lag
          let nextProjection = cur.projection;
          if (msg.event.type === 'todo/update' && Array.isArray(msg.event.payload?.todos)) {
            const incoming = msg.event.payload.todos as Array<{
              id?: string;
              text?: string;
              status?: string;
            }>;
            const prevTodos = cur.projection?.values.todos ?? [];
            const isMerge =
              msg.event.payload.merge === true ||
              (prevTodos.length > 0 &&
                incoming.length > 0 &&
                incoming.every(
                  (it) =>
                    it &&
                    typeof it.id === 'string' &&
                    prevTodos.some((p) => p.id === it.id) &&
                    (!it.text || !it.text.trim())
                ));
            const normalizeTodo = (raw: string | undefined): 'pending' | 'in_progress' | 'done' => {
              const s = String(raw ?? '').toLowerCase();
              if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') return 'done';
              if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') {
                return 'in_progress';
              }
              return 'pending';
            };
            const mergedTodos = isMerge
              ? prevTodos.map((p) => {
                  const hit = incoming.find((it) => it.id === p.id);
                  if (!hit) return p;
                  return {
                    id: p.id,
                    text: hit.text?.trim() || p.text,
                    status: hit.status !== undefined ? normalizeTodo(hit.status) : p.status,
                  };
                })
              : incoming
                  .filter((it) => it && typeof it === 'object')
                  .map((it, i) => ({
                    id: String(it.id ?? `todo_${i + 1}`),
                    text: String(it.text ?? `Step ${i + 1}`).trim(),
                    status: normalizeTodo(it.status),
                  }))
                  .filter((it) => it.text.length > 0);
            nextProjection = {
              sessionId: sid,
              asOfSeq: msg.event.seq ?? cur.projection?.asOfSeq ?? 0,
              values: {
                ...(cur.projection?.values ?? {}),
                todos: mergedTodos,
              },
            };
          }

          return {
            ...prev,
            [sid]: {
              ...cur,
              events: nextEvents,
              projection: nextProjection,
              startedAt: isTurnEnd ? null : startedFromStart,
              lastDurationMs: durationFromEnd,
              tokensPerSec: tpsFromEvent,
              thinking: clearStepStream || isTurnEnd ? '' : cur.thinking,
              text: clearStepStream || isTurnEnd ? '' : cur.text,
            },
          };
        });
      } else if (msg.type === 'session/stream' && msg.sessionId && msg.event) {
        const sid = String(msg.sessionId);
        const ev = msg.event;
        if (ev.type === 'thinking_delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          const slot = pendingDeltasRef.current.get(sid) ?? { thinking: '', text: '' };
          slot.thinking += ev.text;
          pendingDeltasRef.current.set(sid, slot);
          scheduleSmoothDrain();
        } else if (ev.type === 'text_delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          const slot = pendingDeltasRef.current.get(sid) ?? { thinking: '', text: '' };
          slot.text += ev.text;
          pendingDeltasRef.current.set(sid, slot);
          scheduleSmoothDrain();
        } else if (ev.type === 'throughput' && typeof ev.tokensPerSec === 'number') {
          setBuffersBySession((prev) => {
            const cur = prev[sid] ?? EMPTY_BUFFER;
            return { ...prev, [sid]: { ...cur, tokensPerSec: ev.tokensPerSec } };
          });
        } else if (ev.type === 'step_start') {
          pendingDeltasRef.current.delete(sid);
          setBuffersBySession((prev) => {
            const cur = prev[sid] ?? EMPTY_BUFFER;
            return { ...prev, [sid]: { ...cur, running: true, thinking: '', text: '' } };
          });
        }
      } else if (msg.type === 'session/status' && msg.sessionId) {
        const sid = String(msg.sessionId);
        const isRunning = Boolean(msg.running);
        if (!isRunning) {
          pendingDeltasRef.current.delete(sid);
          if (pendingDeltasRef.current.size === 0) {
            stopSmoothSchedulers();
          }
        } else {
          flushPendingDeltas();
        }
        setBuffersBySession((prev) => {
          const cur = prev[sid] ?? EMPTY_BUFFER;
          const computedDuration =
            !isRunning && cur.startedAt
              ? Math.max(0, Date.now() - cur.startedAt)
              : cur.lastDurationMs;
          return {
            ...prev,
            [sid]: {
              ...cur,
              running: isRunning,
              startedAt: isRunning ? (cur.startedAt ?? Date.now()) : null,
              lastDurationMs: computedDuration,
              thinking: isRunning ? cur.thinking : '',
              text: isRunning ? cur.text : '',
            },
          };
        });
      } else if (msg.type === 'projection/snapshot' && msg.snapshot?.sessionId) {
        const sid = String(msg.snapshot.sessionId);
        setBuffersBySession((prev) => {
          const cur = prev[sid] ?? EMPTY_BUFFER;
          return { ...prev, [sid]: { ...cur, projection: msg.snapshot } };
        });
      }
    });

    // Round-12 Item 4: Zero-stutter taskbar wake-up — only resync on focus/visibility
    // when the active session is actively running OR the socket reconnected while hidden.
    // Idle connected windows require ZERO RPC and ZERO full-tree React re-render on restore!
    const syncActiveOnResume = () => {
      if (pendingDeltasRef.current.size > 0) {
        flushPendingDeltas();
      }
      if (document.visibilityState === 'hidden') return;
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      const buf = buffersBySessionRef.current[sid];
      const shouldSync = Boolean(buf?.running) || wsNeedsResyncRef.current;
      if (!shouldSync) return;

      const now = Date.now();
      if (now - lastVisibilitySyncRef.current < 1500) return;
      lastVisibilitySyncRef.current = now;
      wsNeedsResyncRef.current = false;
      void client
        .call('session.get', { sessionId: sid })
        .then((detail) => {
          if (activeSessionIdRef.current !== sid || !detail?.metadata) return;
          metaCacheRef.current.set(sid, detail.metadata);
          setActiveMeta(detail.metadata);
          hydrateSessionBuffer(
            sid,
            detail.events ?? [],
            detail.projection ?? null,
            detail.liveStream ?? null,
            Boolean(detail.running)
          );
        })
        .catch(() => {
          // silently ignore transient disconnect while resuming
        });
    };

    document.addEventListener('visibilitychange', syncActiveOnResume);
    window.addEventListener('focus', syncActiveOnResume);

    const connectNow = async () => {
      const rpcUrl = (await window.liteAgentElectron?.getRpcUrl()) ?? 'ws://127.0.0.1:17321';
      try {
        await client.connect(rpcUrl);
      } catch {
        // auto-reconnect handles retries
      }
    };
    void connectNow();

    return () => {
      document.removeEventListener('visibilitychange', syncActiveOnResume);
      window.removeEventListener('focus', syncActiveOnResume);
      stopSmoothSchedulers();
      pendingDeltasRef.current.clear();
      unsubStatus();
      unsubPush();
      client.close();
    };
  }, [bootstrap, flushPendingDeltas, hydrateSessionBuffer, scheduleSmoothDrain, stopSmoothSchedulers]);

  const handlePatchSettings = useCallback(
    (patch: Partial<LiteAgentSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
      }));
      const client = clientRef.current;
      if (!client || !connected) return;
      void client
        .call('settings.patch', { expectedRevision: settingsRevision, patch })
        .then((res) => {
          setSettings(res.settings);
          setSettingsRevision(res.revision);
          setCredentialsStatus(res.credentialsStatus);
        })
        .catch(async () => {
          await bootstrap(client);
        });
    },
    [connected, settingsRevision, bootstrap]
  );

  const refreshTerminals = useCallback(() => {
    const client = clientRef.current;
    if (!client || !connected) return;
    void client
      .call('terminals.list', { refresh: true })
      .then((res) => {
        if (Array.isArray(res?.terminals)) {
          setAvailableTerminals(res.terminals);
        }
      })
      .catch(() => {
        // ignore transient refresh failure
      });
  }, [connected]);

  const activeBuffer = activeSessionId
    ? (buffersBySession[activeSessionId] ?? EMPTY_BUFFER)
    : EMPTY_BUFFER;

  return (
    <ErrorBoundary>
      <I18nProvider locale={settings.account.language}>
        <LiteAgentShell
        settings={settings}
        credentialsStatus={credentialsStatus}
        providers={providers}
        providerTemplates={providerTemplates}
        availableTerminals={availableTerminals}
        sessionGroups={sessionGroups}
        memories={memories}
        skills={skills}
        clientRef={clientRef}
        onPatchSettings={handlePatchSettings}
        onSyncProviders={(res) => {
          setSettings(res.settings);
          setSettingsRevision(res.revision);
          setProviders(res.providers);
          setCredentialsStatus(res.credentialsStatus);
        }}
        onRefreshMemories={setMemories}
        onRefreshSkills={setSkills}
        onRefreshProviders={setProviders}
        onRefreshTerminals={refreshTerminals}
        activeSessionId={activeSessionId}
        loadingSessionId={loadingSessionId}
        activeMeta={activeMeta}
        activeBuffer={activeBuffer}
        onLoadSession={loadSession}
        onResetSessionState={() => {
          setLoadingSessionId(null);
          setActiveSessionId(null);
          setActiveMeta(null);
        }}
        onUpdateActiveMeta={(meta) => {
          metaCacheRef.current.set(meta.id, meta);
          setActiveMeta(meta);
        }}
        onSetSessionDirect={(meta, evs, proj, live, isRunning) => {
          metaCacheRef.current.set(meta.id, meta);
          setLoadingSessionId(null);
          setActiveSessionId(meta.id);
          setActiveMeta(meta);
          hydrateSessionBuffer(meta.id, evs, proj, live, isRunning);
        }}
      />
      </I18nProvider>
    </ErrorBoundary>
  );
};
