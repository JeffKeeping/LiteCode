import React, { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, GitBranch, Loader2, Pencil, Play, RotateCcw, Undo2 } from 'lucide-react';
import { LiteAgentRpcClient } from './rpc-client';
import { I18nProvider, useI18n, useRotatingHeroHeadline } from './i18n';
import type {
  AppUpdateState,
  AttachmentMeta,
  BootstrapPayload,
  DetectedTerminal,
  FilePreviewData,
  InboxQueueState,
  LiteAgentSettings,
  LiveSessionStream,
  ProjectionSnapshot,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
  SearchHit,
  SessionDeleteImpact,
  SessionEvent,
  SessionMetadata,
  TurnOutlineItem,
  UsageAnalyticsSummary,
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
  type ComposerInjectedContext,
} from './components/PromptComposer';
import type { LightboxMediaItem } from './components/MediaLightbox';
import {
  FileContextMenu,
  type FileContextMenuState,
  type FileContextTarget,
} from './components/FileContextMenu';
import { FilePreviewModal } from './components/FilePreviewModal';
import { ApprovalCard } from './components/ToolCards';
import {
  ExecutionTimeline,
  type ImagePreviewTarget,
  type TimelineStepItem,
} from './components/ExecutionTimeline';
import {
  ChangedFilesSummaryCard,
  type ChangedFileEntry,
} from './components/ChangedFilesSummaryCard';
import { VirtualizedFeed, type VirtualizedFeedHandle } from './components/VirtualizedFeed';
import { cancelSmoothScroll } from './utils/smoothScroll';
import {
  liveStreamStore,
  useSessionLiveStream,
  useSessionRunning,
  useSessionTimer,
} from './utils/liveStreamStore';
import { FloatingTurnMinimap } from './components/FloatingTurnMinimap';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { SessionFindBar } from './components/SessionFindBar';
import type { DiffDrawerTarget, DiffLineComment } from './components/DiffInspectorDrawer';
import {
  PINNED_STATE,
  canAutoPinScroll,
  transitionScrollLock,
  type ScrollLockEvent,
  type ScrollLockState,
} from './utils/scrollLockMachine';
import type { SettingsSectionId } from './components/SettingsModal';
import { ActivePopoverProvider, usePresence } from './components/Presence';
import { ToastHost, type ToastItem } from './components/ToastHost';
import { ErrorBoundary } from './components/ErrorBoundary';

// Round-26 P0 (Code Splitting): Lazy-load heavy secondary drawers/modals off the cold-start bundle
const LazyDiffInspectorDrawer = lazy(() =>
  import('./components/DiffInspectorDrawer').then((m) => ({ default: m.DiffInspectorDrawer }))
);
const LazyInspectorPane = lazy(() =>
  import('./components/InspectorPane').then((m) => ({ default: m.InspectorPane }))
);
const LazySettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const LazyMediaLightbox = lazy(() =>
  import('./components/MediaLightbox').then((m) => ({ default: m.MediaLightbox }))
);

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
    reduceMotion: false,
  },
  model: {
    activeProviderId: null,
    activeModelId: null,
    reasoningEffort: 'high',
    multiAgentEnabled: false,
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
    autoExtractMemories: false,
    autoDreamEnabled: false,
    fastModelPrefetch: false,
  },
  hooks: { rules: [], mcpServers: [] },
  developer: { showRawEvents: false, rpcPort: 17321, workspaceDefault: '' },
};

interface SessionClientBuffer {
  events: SessionEvent[];
  hasMoreBefore?: boolean;
  oldestSeq?: number;
  turnOutline?: TurnOutlineItem[];
  turnOutlineComplete?: boolean;
  projection: ProjectionSnapshot | null;
}

const EMPTY_BUFFER: SessionClientBuffer = {
  events: [],
  hasMoreBefore: false,
  oldestSeq: 0,
  turnOutline: [],
  turnOutlineComplete: true,
  projection: null,
};

function summarizeClientTurnPrompt(ev: SessionEvent): string {
  const raw =
    typeof ev.payload?.text === 'string'
      ? ev.payload.text
      : typeof ev.payload?.content === 'string'
        ? ev.payload.content
        : '';
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat) return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
  const atts = Array.isArray(ev.payload?.attachments)
    ? (ev.payload.attachments as Array<{ name?: string }>)
    : [];
  if (atts.length > 0) {
    const names = atts
      .map((a) => a?.name)
      .filter((n): n is string => Boolean(n))
      .slice(0, 2)
      .join(', ');
    return names ? `[附件] ${names}` : '[附件]';
  }
  return '…';
}

function extractTurnOutlineFromClientEvents(events: readonly SessionEvent[]): TurnOutlineItem[] {
  const out: TurnOutlineItem[] = [];
  for (const ev of events) {
    if (!ev || ev.type !== 'user/message' || ev.source === 'plugin' || ev.source === 'system') continue;
    out.push({
      id: ev.id,
      seq: ev.seq,
      index: out.length + 1,
      summary: summarizeClientTurnPrompt(ev),
      timestamp: ev.timestamp,
    });
  }
  return out;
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

/* Round-26 P0: Self-subscribed isolated leaf timer — NEVER re-renders App/Sidebar/History! */
const PinnedExecutionTimer: React.FC<{
  sessionId: string | null;
  hasPersistedTailMetrics?: boolean;
}> = React.memo(({ sessionId, hasPersistedTailMetrics = false }) => {
  const { running, startedAt, lastDurationMs, tokensPerSec } = useSessionTimer(sessionId);
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [displayedTps, setDisplayedTps] = useState<number | null>(tokensPerSec);
  const lastTpsDisplayAtRef = useRef<number>(0);

  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    // 1000ms cadence matches HH:MM:SS / MM:SS display precision (4x less timer churn than 250ms!)
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running, startedAt]);

  // Round-15 Item 4: Throttle live token/s refreshes to 5000ms while running; snap immediately on finish/abort!
  useEffect(() => {
    if (tokensPerSec === null || !Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
      if (!running) {
        setDisplayedTps(null);
      } else if (tokensPerSec === null) {
        setDisplayedTps(null);
        lastTpsDisplayAtRef.current = 0;
      }
      return;
    }

    if (!running) {
      setDisplayedTps(tokensPerSec);
      lastTpsDisplayAtRef.current = Date.now();
      return;
    }

    const curNow = Date.now();
    const elapsedSinceLast = curNow - lastTpsDisplayAtRef.current;
    if (lastTpsDisplayAtRef.current === 0 || elapsedSinceLast >= 5000) {
      setDisplayedTps(tokensPerSec);
      lastTpsDisplayAtRef.current = curNow;
      return;
    }

    const waitMs = Math.max(50, 5000 - elapsedSinceLast);
    const timer = setTimeout(() => {
      setDisplayedTps(tokensPerSec);
      lastTpsDisplayAtRef.current = Date.now();
    }, waitMs);
    return () => clearTimeout(timer);
  }, [running, tokensPerSec]);

  const tpsText =
    typeof displayedTps === 'number' && Number.isFinite(displayedTps) && displayedTps > 0
      ? `${Math.round(displayedTps)} token/s`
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

  if (!hasPersistedTailMetrics && lastDurationMs !== null && lastDurationMs > 0) {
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

/* Round-34 P1: Persisted per-turn elapsed/throughput footer strictly anchored right after each turn's ChangedFilesSummaryCard and before any next-turn model_switch divider */
const TurnMetricsRow: React.FC<{
  durationMs: number;
  tokensPerSec?: number | null;
}> = React.memo(({ durationMs, tokensPerSec }) => {
  const { t } = useI18n();
  const tpsText =
    typeof tokensPerSec === 'number' && Number.isFinite(tokensPerSec) && tokensPerSec > 0
      ? `${Math.round(tokensPerSec)} token/s`
      : null;
  return (
    <div className="msg-row">
      <div className="conversation-timer-row">
        <BrandTimerIcon size={12.5} strokeWidth={1.65} />
        <span>{t('timerFinished')}</span>
        <span className="timer-digits">{formatElapsedTabular(durationMs)}</span>
        {tpsText && (
          <>
            <span className="timer-sep">·</span>
            <span className="timer-tps">{tpsText}</span>
          </>
        )}
      </div>
    </div>
  );
});

const DeleteSessionDialog: React.FC<{
  impact: SessionDeleteImpact | null;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: (sessionId: string) => void;
}> = ({ impact, deleting, onCancel, onConfirm }) => {
  const { t } = useI18n();
  const lastImpactRef = useRef<SessionDeleteImpact | null>(impact);
  if (impact) lastImpactRef.current = impact;
  const presence = usePresence(Boolean(impact), 150);
  const shown = impact ?? lastImpactRef.current;

  if (!presence.present || !shown) return null;

  const formatKind = (kind: SessionDeleteImpact['files'][number]['kind']) => {
    if (kind === 'session_log') return t('fileKindSessionLog');
    if (kind === 'spill') return t('fileKindSpill');
    return t('fileKindAttachment');
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };

  return (
    <div
      className="modal-scrim"
      data-state={presence.state}
      onAnimationEnd={presence.onAnimationEnd}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="delete-dialog-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deleting) onCancel();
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
          {shown.files.length === 0 ? (
            <div className="muted-note">{t('deleteDialogNoFiles')}</div>
          ) : (
            shown.files.map((f) => (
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
          <button
            type="button"
            className="btn-outline"
            disabled={deleting}
            onClick={onCancel}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            className={`btn-destructive ${deleting ? 'loading' : ''}`}
            disabled={deleting}
            onClick={() => onConfirm(shown.sessionId)}
          >
            {deleting && <Loader2 size={13.5} strokeWidth={2.2} className="btn-spin" />}
            <span>{deleting ? t('deletingLabel') : t('confirm')}</span>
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

/* Item 6 & Round-10 Item 2 & Round-17 Item 5: User message bubble with Apple Spring Launch */
const UserMessageRow: React.FC<{
  eventId: string;
  text: string;
  attachments?: AttachmentMeta[];
  hasSnapshot?: boolean;
  findHighlighted?: boolean;
  disabled?: boolean;
  freshLaunch?: boolean;
  onEdit: (eventId: string, text: string, attachments?: AttachmentMeta[]) => void;
  onRecall: (eventId: string, restoreFiles?: boolean) => void;
  onFork: (eventId: string) => void;
  onCopied?: () => void;
  onOpenFilePreview: (filePath: string) => void;
  onOpenMediaLightbox: (item: LightboxMediaItem) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}> = React.memo(({ eventId, text, attachments, hasSnapshot, findHighlighted, disabled, freshLaunch, onEdit, onRecall, onFork, onCopied, onOpenFilePreview, onOpenMediaLightbox, onFileContextMenu }) => {
  const { t, locale } = useI18n();
  const isEn = locale === 'en-US';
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
        const targetPath = matched.localPath || matched.name;
        return (
          <button
            key={`${matched.id}_${idx}`}
            type="button"
            className="inline-doc-token clickable"
            onClick={() => onOpenFilePreview(targetPath)}
            onContextMenu={(e) => {
              if (!onFileContextMenu) return;
              e.preventDefault();
              e.stopPropagation();
              onFileContextMenu(e, { filePath: targetPath, displayName: matched.name, isImage: false });
            }}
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
  }, [docAtts, onFileContextMenu, onOpenFilePreview, text]);

  const handleCopy = () => {
    const copyVal = text || docAtts.map((d) => d.localPath || d.name).join('\n');
    if (!copyVal) return;
    void navigator.clipboard?.writeText(copyVal).then(() => {
      setCopied(true);
      onCopied?.();
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className={`msg-row user ${freshLaunch ? 'fresh-launch' : ''} ${findHighlighted ? 'find-match-pulse' : ''}`}
      data-turn-id={eventId}
    >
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
                {unreferencedDocs.map((doc) => {
                  const targetPath = doc.localPath || doc.name;
                  return (
                    <button
                      key={doc.id}
                      type="button"
                      className="inline-doc-token clickable"
                      onClick={() => onOpenFilePreview(targetPath)}
                      onContextMenu={(e) => {
                        if (!onFileContextMenu) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onFileContextMenu(e, { filePath: targetPath, displayName: doc.name, isImage: false });
                      }}
                    >
                      <span className="inline-doc-token-icon">{renderDocMicroIcon(doc.name)}</span>
                      <span className="inline-doc-token-name">{doc.name}</span>
                    </button>
                  );
                })}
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
            className="user-msg-action-btn"
            disabled={disabled}
            title={isEn ? 'Fork session from here' : '从此轮分叉为新会话'}
            aria-label={isEn ? 'Fork session from here' : '从此轮分叉为新会话'}
            onClick={() => onFork(eventId)}
          >
            <GitBranch size={13} strokeWidth={1.65} />
          </button>
          {hasSnapshot && (
            <button
              type="button"
              className="user-msg-action-btn danger"
              disabled={disabled}
              title={isEn ? 'Undo turn & restore workspace files' : '撤回此轮并恢复工作区文件快照'}
              aria-label={isEn ? 'Undo turn & restore workspace files' : '撤回此轮并恢复工作区文件快照'}
              onClick={() => onRecall(eventId, true)}
            >
              <RotateCcw size={13} strokeWidth={1.65} />
            </button>
          )}
          <button
            type="button"
            className="user-msg-action-btn danger"
            disabled={disabled}
            title={t('actionRecall')}
            aria-label={t('actionRecall')}
            onClick={() => onRecall(eventId, false)}
          >
            <Undo2 size={13} strokeWidth={1.65} />
          </button>
        </div>
      </div>
    </div>
  );
});

/* Round-9 Item 3 + Round-30 P1: Render-isolated assistant Markdown block + collapsible raw error details */
const AssistantMessageRow: React.FC<{
  text: string;
  interrupted?: boolean;
  streaming?: boolean;
  errorRawDetail?: string;
  findHighlighted?: boolean;
  onOpenFilePreview: (filePath: string) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}> = React.memo(({ text, interrupted, streaming, errorRawDetail, findHighlighted, onOpenFilePreview, onFileContextMenu }) => {
  const { t } = useI18n();
  return (
    <div className={`msg-row ${findHighlighted ? 'find-match-pulse' : ''}`}>
      <div className={`msg-assistant ${streaming ? 'streaming' : ''}`}>
        <ErrorBoundary compact>
          <MarkdownRenderer
            text={text}
            onOpenFilePreview={onOpenFilePreview}
            onFileContextMenu={onFileContextMenu}
          />
        </ErrorBoundary>
        {errorRawDetail && (
          <details className="error-raw-details">
            <summary className="error-raw-summary">{t('errorViewDetails')}</summary>
            <pre className="error-raw-pre">{errorRawDetail}</pre>
          </details>
        )}
      </div>
      {interrupted && <span className="muted-note">[{t('interruptedNote')}]</span>}
    </div>
  );
});

/* Round-31 P1: Minimalist centered Model Switch Divider (non-payload persisted UI separator) */
const ModelSwitchDividerRow: React.FC<{
  modelName: string;
  reasoningEffort?: ReasoningEffort;
  supportsReasoning?: boolean;
}> = React.memo(({ modelName, reasoningEffort, supportsReasoning }) => {
  const { t, effortLabel } = useI18n();
  const showEffort =
    supportsReasoning !== false &&
    Boolean(reasoningEffort) &&
    reasoningEffort !== 'off';
  const label = showEffort
    ? `${t('modelSwitchPrefix')}${modelName} · ${effortLabel(reasoningEffort!)}`
    : `${t('modelSwitchPrefix')}${modelName}`;
  return (
    <div className="model-switch-divider" role="separator" aria-label={label}>
      <span className="model-switch-divider-line" aria-hidden="true" />
      <span className="model-switch-divider-label">{label}</span>
      <span className="model-switch-divider-line" aria-hidden="true" />
    </div>
  );
});

type ConversationSegment =
  | { kind: 'user'; id: string; turnId: string; text: string; attachments?: AttachmentMeta[]; hasSnapshot?: boolean }
  | { kind: 'timeline'; id: string; turnId: string; items: TimelineStepItem[]; isActiveTurnTail?: boolean }
  | { kind: 'assistant_text'; id: string; turnId: string; text: string; interrupted?: boolean; streaming?: boolean; errorRawDetail?: string }
  | { kind: 'changed_files'; id: string; turnId: string; files: ChangedFileEntry[] }
  | { kind: 'turn_metrics'; id: string; turnId: string; durationMs: number; tokensPerSec?: number | null }
  | { kind: 'model_switch'; id: string; turnId: string; modelName: string; reasoningEffort?: ReasoningEffort; supportsReasoning?: boolean };

function splitDisplayPath(rawPath: string): { fileName: string; dirPath: string } {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { fileName: normalized, dirPath: '' };
  return {
    fileName: normalized.slice(idx + 1) || normalized,
    dirPath: normalized.slice(0, idx),
  };
}

interface PersistedConversationState {
  segments: ConversationSegment[];
  pendingTimeline: TimelineStepItem[];
  turnChangedFiles: ChangedFileEntry[];
  currentTurnAnchor: string;
  turnTimelineOrdinal: number;
  persistedCallIds: Set<string>;
}

/**
 * Round-25 P0 (Render Isolation & Zero Main-Thread LCS Diff):
 * Folds persisted SessionEvents ONLY when `events` changes — NEVER on streaming text/thinking deltas.
 * Uses backend-precomputed addedLines/removedLines instead of O(N*M) LCS diff on the UI thread!
 */
function buildPersistedConversationState(
  events: readonly SessionEvent[],
  showThinking: boolean
): PersistedConversationState {
  const safeEvents = Array.isArray(events) ? events : [];
  const toolResultsByCallId = new Map<string, SessionEvent>();
  const persistedCallIds = new Set<string>();
  for (const ev of safeEvents) {
    if (ev && ev.type === 'tool/result' && ev.payload?.toolCallId) {
      toolResultsByCallId.set(String(ev.payload.toolCallId), ev);
    } else if (ev && ev.type === 'tool/call' && ev.payload?.toolCallId) {
      persistedCallIds.add(String(ev.payload.toolCallId));
    }
  }

  const segments: ConversationSegment[] = [];
  let pendingTimeline: TimelineStepItem[] = [];
  let turnChangedFiles = new Map<
    string,
    ChangedFileEntry & { createdFirst: boolean; firstEventId?: string }
  >();
  let currentTurnAnchor = 'init';
  let turnTimelineOrdinal = 0;

  const flushTimeline = () => {
    if (pendingTimeline.length > 0) {
      const stableKey = `tl_${currentTurnAnchor}_${turnTimelineOrdinal++}`;
      segments.push({
        kind: 'timeline',
        id: stableKey,
        turnId: currentTurnAnchor,
        items: pendingTimeline,
      });
      pendingTimeline = [];
    }
  };

  const flushChangedFiles = () => {
    if (turnChangedFiles.size > 0) {
      segments.push({
        kind: 'changed_files',
        id: `cf_${currentTurnAnchor}`,
        turnId: currentTurnAnchor,
        files: Array.from(turnChangedFiles.values()),
      });
      turnChangedFiles = new Map();
    }
  };

  for (const ev of safeEvents) {
    if (!ev || !ev.payload) continue;
    if (ev.type === 'user/message' && ev.source !== 'plugin' && ev.source !== 'system') {
      flushTimeline();
      flushChangedFiles();
      currentTurnAnchor = ev.id;
      turnTimelineOrdinal = 0;
      segments.push({
        kind: 'user',
        id: ev.id,
        turnId: ev.id,
        text: typeof ev.payload.text === 'string' ? ev.payload.text : String(ev.payload.content ?? ''),
        attachments: Array.isArray(ev.payload.attachments)
          ? (ev.payload.attachments as AttachmentMeta[])
          : undefined,
        hasSnapshot:
          typeof ev.payload.snapshotTreeBefore === 'string' &&
          ev.payload.snapshotTreeBefore.length > 0,
      });
    } else if (ev.type === 'tool/call') {
      const callId = String(ev.payload.toolCallId ?? '');
      const toolName = String(ev.payload.toolName ?? '');
      const resEv = toolResultsByCallId.get(callId);
      pendingTimeline.push({
        id: callId ? `tool_call_${callId}` : `tool_${ev.id}`,
        kind: 'tool',
        toolName,
        args: ev.payload.args,
        callCard: ev.payload.callCard,
        resultCard: resEv?.payload?.resultCard,
        pending: !resEv,
        timestamp: ev.timestamp,
      });

      const rc = resEv?.payload?.resultCard;
      const isEditTool =
        toolName === 'edit_file' ||
        toolName === 'write_file' ||
        toolName === 'create_file' ||
        rc?.kind === 'diff';
      if (isEditTool && rc && rc.status === 'ok') {
        const rawPath = String(
          rc.path ?? ev.payload.callCard?.path ?? ev.payload.args?.path ?? ''
        ).trim();
        if (rawPath) {
          const beforeStr = typeof rc.before === 'string' ? rc.before : '';
          const afterStr = typeof rc.after === 'string' ? rc.after : '';
          const isDeferred =
            typeof rc.meta?.deferredDiffEventId === 'string' && rc.meta.deferredDiffEventId.length > 0;
          const resultEventId = isDeferred
            ? String(rc.meta.deferredDiffEventId)
            : resEv?.id
              ? String(resEv.id)
              : undefined;
          // Use backend-precomputed exact line counts (O(1) — zero main-thread LCS freeze!)
          const added =
            typeof rc.addedLines === 'number'
              ? rc.addedLines
              : afterStr
                ? afterStr.split(/\r?\n/).length
                : 0;
          const removed =
            typeof rc.removedLines === 'number'
              ? rc.removedLines
              : beforeStr
                ? beforeStr.split(/\r?\n/).length
                : 0;
          const isCreatedOp = Boolean(rc.meta?.created) || toolName === 'create_file';
          const prevEntry = turnChangedFiles.get(rawPath);
          if (prevEntry) {
            if (prevEntry.createdFirst) {
              prevEntry.before = beforeStr;
              prevEntry.after = afterStr;
              prevEntry.addedLines = added;
              prevEntry.removedLines = removed;
              prevEntry.deferredDiffEventId = resultEventId;
              prevEntry.beforeDiffEventId = resultEventId;
              prevEntry.needsHydration = isDeferred || (!beforeStr && !afterStr);
            } else {
              prevEntry.after = afterStr;
              prevEntry.deferredDiffEventId = resultEventId;
              prevEntry.beforeDiffEventId = prevEntry.firstEventId;
              prevEntry.needsHydration = true;
              prevEntry.addedLines += added;
              prevEntry.removedLines += removed;
            }
          } else {
            const { fileName, dirPath } = splitDisplayPath(rawPath);
            turnChangedFiles.set(rawPath, {
              path: rawPath,
              fileName,
              dirPath,
              addedLines: added,
              removedLines: removed,
              before: beforeStr,
              after: afterStr,
              deferredDiffEventId: resultEventId,
              beforeDiffEventId: resultEventId,
              needsHydration: isDeferred || (!beforeStr && !afterStr),
              createdFirst: isCreatedOp,
              firstEventId: resultEventId,
            });
          }
        }
      }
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
          turnId: currentTurnAnchor,
          text,
          interrupted: Boolean(ev.payload.interrupted),
          errorRawDetail:
            typeof ev.payload.errorRawDetail === 'string' && ev.payload.errorRawDetail.trim()
              ? ev.payload.errorRawDetail
              : undefined,
        });
      }
    } else if (ev.type === 'turn/end') {
      // Round-34 P1: Close out the completed turn atomically: [assistant_text] -> [changed_files] -> [turn_metrics]
      // so any subsequent on-send `model/switch` divider strictly renders BELOW the previous turn's timer!
      flushTimeline();
      flushChangedFiles();
      const durationMs =
        typeof ev.payload.durationMs === 'number' && Number.isFinite(ev.payload.durationMs)
          ? ev.payload.durationMs
          : 0;
      if (durationMs > 0) {
        const tps =
          typeof ev.payload.tokensPerSec === 'number' &&
          Number.isFinite(ev.payload.tokensPerSec) &&
          ev.payload.tokensPerSec > 0
            ? ev.payload.tokensPerSec
            : null;
        segments.push({
          kind: 'turn_metrics',
          id: `tm_${ev.id}`,
          turnId: currentTurnAnchor,
          durationMs,
          tokensPerSec: tps,
        });
      }
    } else if (ev.type === 'model/switch') {
      flushTimeline();
      flushChangedFiles();
      const modelName = String(ev.payload.modelName ?? ev.payload.modelId ?? '').trim();
      if (modelName) {
        segments.push({
          kind: 'model_switch',
          id: ev.id,
          turnId: currentTurnAnchor,
          modelName,
          reasoningEffort:
            typeof ev.payload.reasoningEffort === 'string'
              ? (ev.payload.reasoningEffort as ReasoningEffort)
              : undefined,
          supportsReasoning: ev.payload.supportsReasoning !== false,
        });
      }
    }
  }

  return {
    segments,
    pendingTimeline,
    turnChangedFiles: Array.from(turnChangedFiles.values()),
    currentTurnAnchor,
    turnTimelineOrdinal,
    persistedCallIds,
  };
}

/**
 * Round-26 P0 (Leaf-Isolated Live Stream Tail):
 * Subscribes directly to `liveStreamStore` via `useSyncExternalStore` so high-frequency 36ms
 * streaming deltas update ONLY this tiny tail component — ZERO re-renders of `App`, `Sidebar`,
 * `TitleBar`, `PromptComposer`, `VirtualizedFeed`, or any historical message above!
 */
const LiveTurnTail: React.FC<{
  sessionId: string | null;
  persisted: PersistedConversationState;
  showThinking: boolean;
  freshLaunchTurnId: string | null;
  onOpenFilePreview: (filePath: string) => void;
  onOpenImagePreview: (target: ImagePreviewTarget) => void;
  onOpenDiffDrawer: (target: DiffDrawerTarget) => void;
  onOpenMediaLightbox: (item: LightboxMediaItem) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
  onContentGrow: () => void;
}> = React.memo(
  ({
    sessionId,
    persisted,
    showThinking,
    freshLaunchTurnId,
    onOpenFilePreview,
    onOpenImagePreview,
    onOpenDiffDrawer,
    onOpenMediaLightbox,
    onFileContextMenu,
    onContentGrow,
  }) => {
    const { t } = useI18n();
    const live = useSessionLiveStream(sessionId);
    const hasLiveFinalText = live.text.trim().length > 0;
    const isAwaitingFirstToken =
      live.running &&
      !hasLiveFinalText &&
      !live.thinking.trim() &&
      persisted.pendingTimeline.length === 0 &&
      (!live.streamingEdits || Object.keys(live.streamingEdits).length === 0);
    const [waitingSlowFirstToken, setWaitingSlowFirstToken] = useState(false);
    const [retryRemainSec, setRetryRemainSec] = useState<number | null>(null);

    useEffect(() => {
      const rw = live.retryWait;
      if (!live.running || !rw) {
        setRetryRemainSec(null);
        return;
      }
      const updateRemain = () => {
        const rem = Math.max(1, Math.ceil((rw.retryAtMs - Date.now()) / 1000));
        setRetryRemainSec(rem);
      };
      updateRemain();
      const iv = setInterval(updateRemain, 500);
      return () => clearInterval(iv);
    }, [live.running, live.retryWait]);

    const retryNotice = useMemo(() => {
      const rw = live.retryWait;
      if (!live.running || !rw || retryRemainSec === null) return null;
      const tmpl = rw.reason === 'rate_limit' ? t('rateLimitRetryingHint') : t('transientRetryingHint');
      return tmpl
        .replace('{sec}', String(retryRemainSec))
        .replace('{attempt}', String(rw.attempt))
        .replace('{max}', String(rw.maxAttempts));
    }, [live.retryWait, live.running, retryRemainSec, t]);

    // Round-31 P1: After 15s waiting for first token, surface explicit "正在等待模型首包响应..." status
    useEffect(() => {
      if (!isAwaitingFirstToken || !live.startedAt) {
        setWaitingSlowFirstToken(false);
        return;
      }
      const elapsed = Date.now() - live.startedAt;
      if (elapsed >= 15_000) {
        setWaitingSlowFirstToken(true);
        return;
      }
      setWaitingSlowFirstToken(false);
      const timer = setTimeout(() => setWaitingSlowFirstToken(true), 15_000 - elapsed);
      return () => clearTimeout(timer);
    }, [isAwaitingFirstToken, live.startedAt]);

    // Trigger throttled auto-scroll when live text/thinking grows
    useEffect(() => {
      if (live.text || live.thinking || live.running) {
        onContentGrow();
      }
    }, [live.text, live.thinking, live.running, onContentGrow]);

    const tailTimeline = useMemo(() => {
      let items: TimelineStepItem[] = persisted.pendingTimeline;
      let cloned = false;
      const push = (it: TimelineStepItem) => {
        if (!cloned) {
          items = items.slice();
          cloned = true;
        }
        items.push(it);
      };

      if (live.running && live.streamingEdits && items.length > 0) {
        let patched = false;
        const mapped = items.map((item) => {
          if (item.kind !== 'tool' || !item.pending) return item;
          const callId = item.id.startsWith('tool_call_') ? item.id.slice('tool_call_'.length) : '';
          const liveEdit = callId ? live.streamingEdits?.[callId] : undefined;
          if (!liveEdit) return item;
          patched = true;
          return {
            ...item,
            liveBytesWritten: liveEdit.bytesWritten,
            liveAddedLines: liveEdit.addedLines,
            liveRemovedLines: liveEdit.removedLines,
            liveCreated: liveEdit.created,
          };
        });
        if (patched) {
          items = mapped;
          cloned = true;
        }
      }

      if (showThinking && live.thinking.trim()) {
        push({
          id: 'live_thinking',
          kind: 'thinking',
          text: live.thinking,
          streaming: !hasLiveFinalText,
        });
      }

      if (live.running && live.streamingEdits) {
        for (const edit of Object.values(live.streamingEdits)) {
          if (!edit.toolCallId || persisted.persistedCallIds.has(edit.toolCallId)) continue;
          if (!edit.path) continue;
          push({
            id: `tool_call_${edit.toolCallId}`,
            kind: 'tool',
            toolName: edit.toolName,
            args: { path: edit.path },
            callCard: {
              kind: 'diff',
              title: edit.created ? '创建文件' : '编辑文件',
              path: edit.path,
            },
            pending: true,
            liveBytesWritten: edit.bytesWritten,
            liveAddedLines: edit.addedLines,
            liveRemovedLines: edit.removedLines,
            liveCreated: edit.created,
            timestamp: edit.updatedAt,
          });
        }
      }

      // Optimistic <100ms pulse before first SSE token arrives
      if (live.running && !hasLiveFinalText && items.length === 0) {
        push({
          id: `live_connecting_${persisted.currentTurnAnchor}`,
          kind: 'thinking',
          text: '',
          streaming: true,
        });
      }

      return items;
    }, [
      hasLiveFinalText,
      live.running,
      live.streamingEdits,
      live.thinking,
      persisted.currentTurnAnchor,
      persisted.pendingTimeline,
      persisted.persistedCallIds,
      showThinking,
    ]);

    const showChangedFiles = !live.running && persisted.turnChangedFiles.length > 0;
    const isFreshReply = Boolean(
      freshLaunchTurnId && persisted.currentTurnAnchor === freshLaunchTurnId
    );

    if (tailTimeline.length === 0 && !hasLiveFinalText && !showChangedFiles) {
      return null;
    }

    return (
      <div className="live-turn-tail">
        {tailTimeline.length > 0 && (
          <div className="msg-row">
            <ExecutionTimeline
              key={`tl_${persisted.currentTurnAnchor}_${persisted.turnTimelineOrdinal}`}
              items={tailTimeline}
              turnRunning={live.running && !hasLiveFinalText}
              waitingFirstToken={waitingSlowFirstToken}
              retryNotice={retryNotice}
              freshReply={isFreshReply}
              onOpenFilePreview={onOpenFilePreview}
              onOpenImagePreview={onOpenImagePreview}
              onOpenDiffDrawer={onOpenDiffDrawer}
              onOpenMediaLightbox={onOpenMediaLightbox}
              onFileContextMenu={onFileContextMenu}
            />
          </div>
        )}
        {hasLiveFinalText && (
          <AssistantMessageRow
            text={live.text}
            streaming
            onOpenFilePreview={onOpenFilePreview}
            onFileContextMenu={onFileContextMenu}
          />
        )}
        {showChangedFiles && (
          <div className="msg-row">
            <ChangedFilesSummaryCard
              files={persisted.turnChangedFiles}
              onOpenDiffDrawer={onOpenDiffDrawer}
              onFileContextMenu={onFileContextMenu}
            />
          </div>
        )}
      </div>
    );
  }
);

interface ShellProps {
  settings: LiteAgentSettings;
  credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  providers: ProviderRouteConfig[];
  providerTemplates: ProviderRouteConfig[];
  availableTerminals: DetectedTerminal[];
  sessionGroups: WorkspaceSessionGroup[];
  clientRef: React.RefObject<LiteAgentRpcClient | null>;
  onPatchSettings: (patch: Partial<LiteAgentSettings>) => void;
  onSyncProviders: (res: {
    revision: number;
    settings: LiteAgentSettings;
    providers: ProviderRouteConfig[];
    credentialsStatus: Record<string, { configured: boolean; preview: string }>;
  }) => void;
  onRefreshProviders: (list: ProviderRouteConfig[]) => void;
  onRefreshTerminals: () => void;
  activeSessionId: string | null;
  loadingSessionId: string | null;
  draftWorkspacePath: string | null;
  selectedWorkspacePath: string | null;
  onSelectWorkspace: (workspacePath: string | null) => void;
  activeMeta: SessionMetadata | null;
  activeBuffer: SessionClientBuffer;
  loadingOlderHistory: boolean;
  updateState: AppUpdateState | null;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onLoadOlderHistory: (options?: { turns?: number; targetSeq?: number }) => Promise<number>;
  onLoadSession: (id: string) => Promise<void>;
  onEnterDraft: (workspacePath?: string | null) => void;
  onResetSessionState: () => void;
  onMarkOptimisticRunning: (sessionId: string, startedAt: number) => void;
  onUpdateActiveMeta: (meta: SessionMetadata) => void;
  onSetSessionDirect: (
    meta: SessionMetadata,
    evs: SessionEvent[],
    proj: ProjectionSnapshot | null,
    live: LiveSessionStream | null,
    isRunning: boolean,
    tailMeta?: {
      hasMoreBefore?: boolean;
      oldestSeq?: number;
      turnOutline?: TurnOutlineItem[];
      turnOutlineComplete?: boolean;
    }
  ) => void;
}

const LiteAgentShell: React.FC<ShellProps> = ({
  settings,
  credentialsStatus,
  providers,
  providerTemplates,
  availableTerminals,
  sessionGroups,
  clientRef,
  onPatchSettings,
  onSyncProviders,
  onRefreshProviders,
  onRefreshTerminals,
  activeSessionId,
  loadingSessionId,
  draftWorkspacePath,
  selectedWorkspacePath,
  onSelectWorkspace,
  activeMeta,
  activeBuffer,
  loadingOlderHistory,
  updateState,
  onDownloadUpdate,
  onInstallUpdate,
  onLoadOlderHistory,
  onLoadSession,
  onEnterDraft,
  onResetSessionState,
  onMarkOptimisticRunning,
  onUpdateActiveMeta,
  onSetSessionDirect,
}) => {
  const { t } = useI18n();
  const heroHeadline = useRotatingHeroHeadline(settings.account.language);

  // Round-9 Item 2 + Round-28 Pure Zero-Allocation ScrollLock FSM
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<VirtualizedFeedHandle>(null);
  const scrollLockStateRef = useRef<ScrollLockState>(PINNED_STATE);
  const isPinnedToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const upwardLockUntilRef = useRef(0);
  const isProgrammaticScrollingRef = useRef(false);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollEndCleanupRef = useRef<(() => void) | null>(null);
  const prependCooldownUntilRef = useRef(0);
  const pendingPrependAnchorRef = useRef<{
    anchorSegId: string | null;
    anchorTopBefore: number;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const pendingJumpTurnIdRef = useRef<string | null>(null);
  const [jumpingTurnId, setJumpingTurnId] = useState<string | null>(null);

  // Round-28: Diff inline review comments & floating Ctrl+F in-session find bar
  const [reviewComments, setReviewComments] = useState<DiffLineComment[]>([]);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findActiveIdx, setFindActiveIdx] = useState(0);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId>('appearance');
  const [deleteImpact, setDeleteImpact] = useState<SessionDeleteImpact | null>(null);
  const [deletingSession, setDeletingSession] = useState(false);
  const [exitingSessionIds, setExitingSessionIds] = useState<Record<string, boolean>>({});
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [guardError, setGuardError] = useState<string | null>(null);

  const pushToast = useCallback((tone: ToastItem['tone'], message: string) => {
    const id = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    setToasts((prev) => [...prev.slice(-2), { id, tone, message, closing: false }]);
    setTimeout(() => {
      setToasts((prev) => prev.map((it) => (it.id === id ? { ...it, closing: true } : it)));
      setTimeout(() => {
        setToasts((prev) => prev.filter((it) => it.id !== id));
      }, 170);
    }, 2200);
  }, []);
  const [previewFile, setPreviewFile] = useState<FilePreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffDrawerTarget | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<LightboxMediaItem | null>(null);
  const [modalPreviewFile, setModalPreviewFile] = useState<FilePreviewData | null>(null);
  const [modalPreviewLoading, setModalPreviewLoading] = useState(false);
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenuState | null>(null);
  const [draftOverride, setDraftOverride] = useState<ComposerDraftOverride | null>(null);
  const [injectedContext, setInjectedContext] = useState<ComposerInjectedContext | null>(null);
  const diffRequestSeqRef = useRef(0);
  const previewRequestSeqRef = useRef(0);
  const modalRequestSeqRef = useRef(0);
  const ctxStatSeqRef = useRef(0);
  const [recalling, setRecalling] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [heroLeaving, setHeroLeaving] = useState(false);
  const [freshLaunchTurnId, setFreshLaunchTurnId] = useState<string | null>(null);
  const pendingSendLaunchRef = useRef<number>(0);
  const conversationInnerRef = useRef<HTMLDivElement>(null);
  const permNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  // Round-25 P0: Cache ONLY persisted event folding (12 sessions) — streaming deltas never invalidate it!
  const persistedStateCacheRef = useRef<
    Map<
      string,
      {
        events: SessionEvent[];
        showThinking: boolean;
        state: PersistedConversationState;
      }
    >
  >(new Map());

  // Round-26 P0: Subscribe ONLY to primitive `running` boolean (flips twice per turn; 0 streaming renders!)
  const sessionRunning = useSessionRunning(activeSessionId);
  const lastAutoScrollAtRef = useRef(0);

  const scheduleScrollToBottom = useCallback(() => {
    if (isProgrammaticScrollingRef.current) return;
    const now = performance.now();
    if (now - lastAutoScrollAtRef.current < 64 && scrollRafRef.current !== null) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (isProgrammaticScrollingRef.current) return;
      const el = scrollContainerRef.current;
      if (!el) return;
      if (canAutoPinScroll(scrollLockStateRef.current, Date.now())) {
        lastAutoScrollAtRef.current = performance.now();
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    });
  }, []);

  const dispatchScrollLock = useCallback(
    (event: ScrollLockEvent) => {
      const prev = scrollLockStateRef.current;
      const { state: next, effects } = transitionScrollLock(prev, event);
      scrollLockStateRef.current = next;
      isPinnedToBottomRef.current = next.mode === 'pinned';
      isProgrammaticScrollingRef.current = next.mode === 'programmatic';
      upwardLockUntilRef.current = next.upwardLockUntil;
      for (const eff of effects) {
        if (eff === 'cancel-smooth-scroll') {
          const el = scrollContainerRef.current;
          if (el) cancelSmoothScroll(el);
        } else if (eff === 'schedule-scroll-bottom') {
          scheduleScrollToBottom();
        }
      }
    },
    [scheduleScrollToBottom]
  );

  // Round-20 Item 4 + Round-21 Item 2 + Round-28 FSM: Programmatic Scroll Lock synced with rAF easeInOutCubic
  const releaseProgrammaticScrollLock = useCallback(
    (pinnedAfter = false) => {
      if (programmaticScrollTimerRef.current) {
        clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = null;
      }
      programmaticScrollEndCleanupRef.current?.();
      programmaticScrollEndCleanupRef.current = null;
      dispatchScrollLock({ type: 'programmatic.end', pinnedAfter });
      const curEl = scrollContainerRef.current;
      if (curEl) {
        curEl.classList.remove('programmatic-scrolling');
        lastScrollTopRef.current = curEl.scrollTop;
      }
    },
    [dispatchScrollLock]
  );

  const beginProgrammaticScrollLock = useCallback(
    (fallbackMs = 680, showJump = true) => {
      const el = scrollContainerRef.current;
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (programmaticScrollTimerRef.current) {
        clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = null;
      }
      programmaticScrollEndCleanupRef.current?.();
      programmaticScrollEndCleanupRef.current = null;

      dispatchScrollLock({
        type: 'programmatic.start',
        now: Date.now(),
        lockMs: fallbackMs,
        showJump,
      });
      el?.classList.add('programmatic-scrolling');
      programmaticScrollTimerRef.current = setTimeout(
        () => releaseProgrammaticScrollLock(false),
        fallbackMs
      );
    },
    [dispatchScrollLock, releaseProgrammaticScrollLock]
  );

  // Round-38 Item 1 (P0): Race-safe Diff Drawer hydration with guaranteed full-source fallback (zero white screen!)
  const handleOpenDiffDrawer = useCallback(
    (target: DiffDrawerTarget) => {
      const reqId = ++diffRequestSeqRef.current;
      previewRequestSeqRef.current += 1;
      setPreviewFile(null);
      setPreviewLoading(false);

      const hasInlineDiff = Boolean(target.before || target.after);
      const shouldHydrate = Boolean(target.needsHydration || !hasInlineDiff);

      if (!shouldHydrate) {
        setDiffTarget({ ...target, loading: false, error: undefined });
        return;
      }

      setDiffTarget({ ...target, loading: true, fallbackContent: undefined, error: undefined });

      const client = clientRef.current;
      if (!client) {
        setDiffTarget({
          ...target,
          loading: false,
          error: t('previewFileUnavailable'),
        });
        return;
      }

      const fallbackToFullSource = async () => {
        try {
          const preview = (await client.call('file.preview', {
            filePath: target.filePath,
            sessionId: activeSessionId,
            workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
          })) as FilePreviewData;
          if (diffRequestSeqRef.current !== reqId) return;
          if (preview?.exists && typeof preview.content === 'string' && preview.content.length > 0) {
            setDiffTarget((prev) =>
              prev && diffRequestSeqRef.current === reqId
                ? {
                    ...prev,
                    loading: false,
                    needsHydration: false,
                    fallbackContent: preview.content,
                    error: undefined,
                  }
                : prev
            );
            return;
          }
          setDiffTarget((prev) =>
            prev && diffRequestSeqRef.current === reqId
              ? {
                  ...prev,
                  loading: false,
                  needsHydration: false,
                  error: preview?.error || t('previewFileUnavailable'),
                }
              : prev
          );
        } catch (err) {
          if (diffRequestSeqRef.current !== reqId) return;
          setDiffTarget((prev) =>
            prev && diffRequestSeqRef.current === reqId
              ? {
                  ...prev,
                  loading: false,
                  needsHydration: false,
                  error: err instanceof Error ? err.message : t('previewFileUnavailable'),
                }
              : prev
          );
        }
      };

      if (target.deferredDiffEventId && activeSessionId) {
        const eventId = target.deferredDiffEventId;
        const beforeEventId = target.beforeDiffEventId;
        void client
          .call('session.getToolDiff', {
            sessionId: activeSessionId,
            eventId,
            beforeEventId: beforeEventId && beforeEventId !== eventId ? beforeEventId : undefined,
          })
          .then((res) => {
            if (diffRequestSeqRef.current !== reqId) return;
            const beforeStr = typeof res?.before === 'string' ? res.before : '';
            const afterStr = typeof res?.after === 'string' ? res.after : '';
            if (res?.found && (beforeStr.length > 0 || afterStr.length > 0)) {
              setDiffTarget((prev) =>
                prev && diffRequestSeqRef.current === reqId
                  ? {
                      ...prev,
                      before: beforeStr,
                      after: afterStr,
                      addedLines: res.addedLines ?? prev.addedLines,
                      removedLines: res.removedLines ?? prev.removedLines,
                      needsHydration: false,
                      loading: false,
                      fallbackContent: undefined,
                      error: undefined,
                    }
                  : prev
              );
              return;
            }
            void fallbackToFullSource();
          })
          .catch(() => {
            if (diffRequestSeqRef.current !== reqId) return;
            void fallbackToFullSource();
          });
      } else {
        void fallbackToFullSource();
      }
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath, t]
  );

  const handleOpenImagePreview = useCallback((target: ImagePreviewTarget) => {
    diffRequestSeqRef.current += 1;
    previewRequestSeqRef.current += 1;
    setDiffTarget(null);
    setPreviewLoading(false);
    setPreviewFile({
      exists: true,
      path: target.path,
      name: target.name,
      kind: 'image',
      sizeBytes: 0,
      mimeType: target.mimeType || 'image/jpeg',
      dataUrl: target.dataUrl,
      width: target.width,
      height: target.height,
    });
  }, []);

  const handleOpenFilePreview = useCallback(
    async (filePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      const reqId = ++previewRequestSeqRef.current;
      diffRequestSeqRef.current += 1;
      setDiffTarget(null);
      setPreviewLoading(true);
      try {
        const res = (await client.call('file.preview', {
          filePath,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
        })) as FilePreviewData;
        if (previewRequestSeqRef.current !== reqId) return;
        setPreviewFile(res);
      } catch (err) {
        if (previewRequestSeqRef.current !== reqId) return;
        setPreviewFile({
          exists: false,
          path: filePath,
          name: filePath.split(/[\\/]/).pop() ?? filePath,
          kind: 'unsupported',
          sizeBytes: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (previewRequestSeqRef.current === reqId) {
          setPreviewLoading(false);
        }
      }
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath]
  );

  const resolveFileStat = useCallback(
    async (filePath: string) => {
      const client = clientRef.current;
      if (!client) return null;
      try {
        return (await client.call('file.stat', {
          filePath,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
        })) as {
          exists: boolean;
          resolvedPath: string;
          name: string;
          ext: string;
          isImage: boolean;
          isDirectory: boolean;
          sizeBytes: number;
        };
      } catch {
        return null;
      }
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath]
  );

  const handleRevealInExplorer = useCallback(
    (filePath: string) => {
      const invokeReveal = (resolved: string) => {
        if (window.liteAgentElectron?.showItemInFolder) {
          void window.liteAgentElectron.showItemInFolder(resolved);
          return;
        }
        void clientRef.current?.call('file.revealInExplorer', {
          filePath: resolved,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
        });
      };
      if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('/')) {
        invokeReveal(filePath);
        return;
      }
      void resolveFileStat(filePath).then((st) => {
        invokeReveal(st?.resolvedPath || filePath);
      });
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath, resolveFileStat]
  );

  const handleOpenWithDefaultApp = useCallback(
    (filePath: string) => {
      const invokeOpen = (resolved: string) => {
        if (window.liteAgentElectron?.openPath) {
          void window.liteAgentElectron.openPath(resolved);
          return;
        }
        void clientRef.current?.call('file.openExternal', {
          filePath: resolved,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
        });
      };
      if (/^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('/')) {
        invokeOpen(filePath);
        return;
      }
      void resolveFileStat(filePath).then((st) => {
        invokeOpen(st?.resolvedPath || filePath);
      });
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath, resolveFileStat]
  );

  // Round-38 Item 3: Right-click File / Image Context Menu + 7 Desktop Actions
  const handleFileContextMenu = useCallback(
    (e: React.MouseEvent, target: FileContextTarget) => {
      e.preventDefault();
      e.stopPropagation();
      const seq = ++ctxStatSeqRef.current;
      setFileContextMenu({
        x: e.clientX,
        y: e.clientY,
        target: { ...target, statLoaded: false },
      });
      void resolveFileStat(target.filePath).then((st) => {
        if (ctxStatSeqRef.current !== seq || !st) return;
        setFileContextMenu((prev) =>
          prev
            ? {
                ...prev,
                target: {
                  ...prev.target,
                  resolvedPath: st.resolvedPath || prev.target.filePath,
                  existsOnDisk: st.exists,
                  isImage: prev.target.isImage ?? st.isImage,
                  statLoaded: true,
                },
              }
            : null
        );
      });
    },
    [resolveFileStat]
  );

  const handleCtxOpenInSidebar = useCallback(
    (target: FileContextTarget) => {
      if (target.diffTarget) {
        handleOpenDiffDrawer(target.diffTarget);
        return;
      }
      if (target.isImage && (target.dataUrl || target.mediaUrl)) {
        handleOpenImagePreview({
          name: target.displayName,
          path: target.resolvedPath || target.filePath,
          dataUrl: target.dataUrl || target.mediaUrl || '',
          mimeType: target.mimeType,
          width: target.width,
          height: target.height,
        });
        return;
      }
      void handleOpenFilePreview(target.resolvedPath || target.filePath);
    },
    [handleOpenDiffDrawer, handleOpenFilePreview, handleOpenImagePreview]
  );

  const handleCtxOpenInModal = useCallback(
    (target: FileContextTarget) => {
      const targetPath = target.resolvedPath || target.filePath;
      if (target.isImage && (target.dataUrl || target.mediaUrl)) {
        setLightboxMedia({
          id: `ctx_${Date.now().toString(36)}`,
          name: target.displayName,
          kind: 'image',
          src: target.dataUrl || target.mediaUrl || '',
          mimeType: target.mimeType || 'image/png',
          localPath: targetPath,
          dataUrl: target.dataUrl,
          mediaUrl: target.mediaUrl,
        });
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      const reqId = ++modalRequestSeqRef.current;
      setModalPreviewLoading(true);
      setModalPreviewFile(null);
      void client
        .call('file.preview', {
          filePath: targetPath,
          sessionId: activeSessionId,
          workspacePath: activeMeta?.workspacePath ?? draftWorkspacePath ?? null,
        })
        .then((res: FilePreviewData) => {
          if (modalRequestSeqRef.current !== reqId) return;
          setModalPreviewLoading(false);
          if (res?.exists && res.kind === 'image' && res.dataUrl) {
            setLightboxMedia({
              id: `ctx_img_${Date.now().toString(36)}`,
              name: res.name || target.displayName,
              kind: 'image',
              src: res.dataUrl,
              mimeType: res.mimeType || 'image/png',
              localPath: res.path,
              dataUrl: res.dataUrl,
            });
            return;
          }
          if (!res?.exists && (target.diffTarget?.after || target.diffTarget?.before)) {
            setModalPreviewFile({
              exists: true,
              path: targetPath,
              name: target.displayName,
              kind: 'code',
              sizeBytes: (target.diffTarget.after || target.diffTarget.before).length,
              content: target.diffTarget.after || target.diffTarget.before,
            });
            return;
          }
          setModalPreviewFile(res);
        })
        .catch((err) => {
          if (modalRequestSeqRef.current !== reqId) return;
          setModalPreviewLoading(false);
          setModalPreviewFile({
            exists: false,
            path: targetPath,
            name: target.displayName,
            kind: 'unsupported',
            sizeBytes: 0,
            error: err instanceof Error ? err.message : t('previewFileUnavailable'),
          });
        });
    },
    [activeMeta?.workspacePath, activeSessionId, clientRef, draftWorkspacePath, t]
  );

  const handleCtxCopyFilePath = useCallback(
    (target: FileContextTarget) => {
      const doCopy = (pathText: string) => {
        void navigator.clipboard?.writeText(pathText).then(() => {
          pushToast('success', t('toastPathCopied'));
        });
      };
      if (target.resolvedPath) {
        doCopy(target.resolvedPath);
        return;
      }
      void resolveFileStat(target.filePath).then((st) => {
        doCopy(st?.resolvedPath || target.filePath);
      });
    },
    [pushToast, resolveFileStat, t]
  );

  const handleCtxSaveAs = useCallback(
    async (target: FileContextTarget) => {
      const st = target.resolvedPath ? null : await resolveFileStat(target.filePath);
      const absPath = target.resolvedPath || st?.resolvedPath || target.filePath;
      const existsOnDisk = target.statLoaded ? Boolean(target.existsOnDisk) : Boolean(st?.exists);
      const fallbackContent = target.diffTarget?.after || target.diffTarget?.before;

      if (window.liteAgentElectron?.saveAttachmentCopy) {
        const res = await window.liteAgentElectron.saveAttachmentCopy({
          sourcePath: existsOnDisk ? absPath : undefined,
          dataUrl: target.dataUrl,
          mediaUrl: target.mediaUrl,
          content: !existsOnDisk ? fallbackContent : undefined,
          defaultName: target.displayName || absPath.split(/[\\/]/).pop() || 'file',
        });
        if (res?.saved) {
          pushToast('success', t('toastSavedFile'));
        }
        return;
      }

      const href = target.dataUrl || target.mediaUrl;
      if (href) {
        const a = document.createElement('a');
        a.href = href;
        a.download = target.displayName || 'file';
        document.body.appendChild(a);
        a.click();
        a.remove();
        pushToast('success', t('toastSavedFile'));
      }
    },
    [pushToast, resolveFileStat, t]
  );

  const handleCtxAddToChat = useCallback(
    async (target: FileContextTarget) => {
      const st = target.resolvedPath ? null : await resolveFileStat(target.filePath);
      const absPath = target.resolvedPath || st?.resolvedPath || target.filePath;
      const existsOnDisk = target.statLoaded ? Boolean(target.existsOnDisk) : Boolean(st?.exists);
      if (existsOnDisk && clientRef.current) {
        try {
          const metas = (await clientRef.current.call('attachment.importLocal', {
            filePaths: [absPath],
          })) as AttachmentMeta[];
          if (Array.isArray(metas) && metas.length > 0) {
            setInjectedContext({ seq: Date.now(), attachments: metas });
            pushToast('success', t('toastAddedToChat'));
            return;
          }
        } catch {
          // fall through to path reference text
        }
      }
      setInjectedContext({ seq: Date.now(), fallbackRefText: absPath });
      pushToast('success', t('toastAddedToChat'));
    },
    [clientRef, pushToast, resolveFileStat, t]
  );

  const handleRecallMessage = useCallback(
    async (
      eventId: string,
      refillText?: string,
      refillAttachments?: AttachmentMeta[],
      restoreFiles = false
    ) => {
      const client = clientRef.current;
      if (!client || !activeSessionId || recalling) return;
      setRecalling(true);
      try {
        const res = await client.call('session.recallMessage', {
          sessionId: activeSessionId,
          eventId,
          restoreFiles,
        });
        if (res?.detail?.metadata) {
          onSetSessionDirect(
            res.detail.metadata,
            res.detail.events ?? [],
            res.detail.projection ?? null,
            null,
            false,
            {
              hasMoreBefore: Boolean(res.detail.hasMoreBefore),
              oldestSeq: res.detail.oldestSeq,
              turnOutline: res.detail.turnOutline,
              turnOutlineComplete: res.detail.turnOutlineComplete ?? true,
            }
          );
        }
        if (restoreFiles) {
          const restoredN = Array.isArray(res?.restoredFiles) ? res.restoredFiles.length : 0;
          const removedN = Array.isArray(res?.removedFiles) ? res.removedFiles.length : 0;
          const isEn = settings.account.language === 'en-US';
          if (res?.filesRestored) {
            pushToast(
              'success',
              isEn
                ? `Restored workspace snapshot (${restoredN} reverted, ${removedN} removed)`
                : `已恢复工作区文件快照（还原 ${restoredN} 个，清理 ${removedN} 个）`
            );
          } else {
            pushToast(
              'info',
              isEn ? 'Turn undone (workspace already matched snapshot)' : '已撤回该轮（工作区文件无差异）'
            );
          }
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
    [activeSessionId, clientRef, onSetSessionDirect, pushToast, recalling, settings.account.language]
  );

  const handleForkSession = useCallback(
    async (upToEventId: string) => {
      const client = clientRef.current;
      if (!client || !activeSessionId || recalling) return;
      setRecalling(true);
      try {
        const res = await client.call('session.fork', {
          sessionId: activeSessionId,
          upToEventId,
        });
        if (res?.detail?.metadata) {
          onSetSessionDirect(
            res.detail.metadata,
            res.detail.events ?? [],
            res.detail.projection ?? null,
            null,
            false,
            {
              hasMoreBefore: Boolean(res.detail.hasMoreBefore),
              oldestSeq: res.detail.oldestSeq,
              turnOutline: res.detail.turnOutline,
              turnOutlineComplete: res.detail.turnOutlineComplete ?? true,
            }
          );
          const isEn = settings.account.language === 'en-US';
          pushToast('success', isEn ? 'Forked into new session branch' : '已分叉为独立新会话');
        }
      } catch (err) {
        setGuardError(err instanceof Error ? err.message : String(err));
      } finally {
        setRecalling(false);
      }
    },
    [activeSessionId, clientRef, onSetSessionDirect, pushToast, recalling, settings.account.language]
  );

  const handleAddReviewComment = useCallback(
    (comment: DiffLineComment) => {
      setReviewComments((prev) => [...prev, comment]);
      const isEn = settings.account.language === 'en-US';
      pushToast(
        'success',
        isEn
          ? `Added review note (${comment.displayName}:L${comment.lineNumber})`
          : `已添加审查批注 (${comment.displayName}:L${comment.lineNumber})`
      );
    },
    [pushToast, settings.account.language]
  );

  const handleRemoveReviewComment = useCallback((id: string) => {
    setReviewComments((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const handleClearReviewComments = useCallback(() => {
    setReviewComments([]);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsInitialSection('appearance');
        setSettingsOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        setFindOpen(true);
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

  // Round-13 Item 2(3) + Round-17 Item 2 + Round-28 FSM: Async rAF scroll-to-bottom + lightweight GPU viewport-enter
  useEffect(() => {
    pendingPrependAnchorRef.current = null;
    pendingJumpTurnIdRef.current = null;
    setJumpingTurnId(null);
    setDiffTarget(null);
    setPreviewFile(null);
    setReviewComments([]);
    setFindOpen(false);
    setFindQuery('');
    setFindActiveIdx(0);
    setHeroLeaving(false);
    setFreshLaunchTurnId(null);
    dispatchScrollLock({ type: 'session.switched' });
    const innerEl = conversationInnerRef.current;
    if (innerEl) {
      innerEl.classList.remove('viewport-enter');
      void innerEl.offsetWidth;
      innerEl.classList.add('viewport-enter');
    }
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [activeSessionId, dispatchScrollLock]);

  useEffect(() => {
    return () => {
      if (permNoticeTimerRef.current) clearTimeout(permNoticeTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollEndCleanupRef.current?.();
    };
  }, []);

  // Round-14 Item 1: Turn-based older-history load with exact viewport scroll-position anchoring
  const handleLoadOlderHistory = useCallback(async () => {
    if (loadingOlderHistory || !activeBuffer.hasMoreBefore) return;
    const el = scrollContainerRef.current;

    // Immediately detach auto-scroll so prepended events NEVER yank the viewport to the bottom
    dispatchScrollLock({ type: 'wheel.up', now: Date.now() + 450, hasOverflow: true });

    let anchorSegId: string | null = null;
    let anchorTopBefore = 0;
    let prevScrollHeight = 0;
    let prevScrollTop = 0;

    if (el) {
      prevScrollHeight = el.scrollHeight;
      prevScrollTop = el.scrollTop;
      const containerRect = el.getBoundingClientRect();
      const segNodes = el.querySelectorAll<HTMLElement>('[data-seg-id]');
      for (const node of segNodes) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > containerRect.top + 8) {
          anchorSegId = node.getAttribute('data-seg-id');
          anchorTopBefore = rect.top;
          break;
        }
      }
      pendingPrependAnchorRef.current = {
        anchorSegId,
        anchorTopBefore,
        prevScrollHeight,
        prevScrollTop,
      };
    }

    const prepended = await onLoadOlderHistory({ turns: 6 });
    prependCooldownUntilRef.current = Date.now() + 400;
    if (prepended === 0) {
      pendingPrependAnchorRef.current = null;
    }
  }, [activeBuffer.hasMoreBefore, loadingOlderHistory, onLoadOlderHistory]);

  // Round-14 Item 1: Compensate exact scroll offset immediately after older turns prepend
  useLayoutEffect(() => {
    const pending = pendingPrependAnchorRef.current;
    if (!pending) return;
    const el = scrollContainerRef.current;
    if (!el) {
      pendingPrependAnchorRef.current = null;
      return;
    }

    let compensated = false;
    if (pending.anchorSegId) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(pending.anchorSegId)
          : pending.anchorSegId.replace(/"/g, '\\"');
      const anchorNode = el.querySelector<HTMLElement>(`[data-seg-id="${escaped}"]`);
      if (anchorNode) {
        const shift = anchorNode.getBoundingClientRect().top - pending.anchorTopBefore;
        if (Math.abs(shift) > 0.5) {
          el.scrollTop = Math.max(0, el.scrollTop + shift);
        }
        compensated = true;
      }
    }

    if (!compensated && Math.abs(el.scrollTop - pending.prevScrollTop) < 2) {
      const delta = el.scrollHeight - pending.prevScrollHeight;
      if (delta > 0) {
        el.scrollTop = pending.prevScrollTop + delta;
      }
    }

    lastScrollTopRef.current = el.scrollTop;
    pendingPrependAnchorRef.current = null;
  }, [activeBuffer.events.length]);

  // Auto-scroll when persisted events grow (live stream growth handled directly by LiveTurnTail)
  useEffect(() => {
    if (canAutoPinScroll(scrollLockStateRef.current, Date.now())) {
      scheduleScrollToBottom();
    }
  }, [activeBuffer.events.length, scheduleScrollToBottom]);

  const handleScrollViewport = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    if (isProgrammaticScrollingRef.current) {
      return;
    }

    const now = Date.now();
    const distanceFromBottom = el.scrollHeight - curTop - el.clientHeight;
    dispatchScrollLock({
      type: 'scroll.moved',
      now,
      curTop,
      prevTop,
      distanceFromBottom,
    });

    if (
      curTop < prevTop - 1 &&
      curTop < 80 &&
      activeBuffer.hasMoreBefore &&
      !loadingOlderHistory &&
      now >= prependCooldownUntilRef.current
    ) {
      void handleLoadOlderHistory();
    }
  };

  const handleWheelViewport = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (isProgrammaticScrollingRef.current && el) {
      cancelSmoothScroll(el);
      releaseProgrammaticScrollLock(false);
    }
    if (e.deltaY < 0) {
      const hasOverflow = Boolean(el && el.scrollHeight > el.clientHeight + 12);
      dispatchScrollLock({ type: 'wheel.up', now: Date.now(), hasOverflow });
    }
  };

  // Ephemeral Draft Session: Materialize a persisted session ONLY when sending first message
  const ensureActiveSession = useCallback(async (): Promise<string> => {
    if (activeSessionId) return activeSessionId;
    const client = clientRef.current;
    if (!client) throw new Error('Host RPC unavailable');
    const resolvedWs = draftWorkspacePath ?? selectedWorkspacePath ?? activeMeta?.workspacePath ?? null;
    const created = (await client.call('session.create', {
      workspacePath: resolvedWs,
      reuseBlank: false,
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
  }, [activeSessionId, activeMeta, clientRef, draftWorkspacePath, onSetSessionDirect, selectedWorkspacePath]);

  const handleNewTask = useCallback(
    (targetWorkspacePath?: string | null) => {
      // Top "+ 新建任务" passes `undefined` -> inherit currently selected folder or active session folder;
      // explicit string or explicit `null` overrides and updates active folder selection.
      const inheritedWs = selectedWorkspacePath ?? activeMeta?.workspacePath ?? null;
      const normalizedWs =
        targetWorkspacePath === undefined
          ? inheritedWs
          : typeof targetWorkspacePath === 'string' && targetWorkspacePath.trim()
            ? targetWorkspacePath.trim()
            : null;
      onSelectWorkspace(normalizedWs);
      // Idempotent guard: clicking "+ 新建任务" while already in the same empty draft is a clean no-op
      if (!activeSessionId && !loadingSessionId && (draftWorkspacePath ?? null) === normalizedWs) {
        setGuardError(null);
        return;
      }
      setGuardError(null);
      setHeroLeaving(false);
      setFreshLaunchTurnId(null);
      setReviewComments([]);
      setDiffTarget(null);
      setPreviewFile(null);
      onEnterDraft(normalizedWs);
    },
    [
      activeMeta?.workspacePath,
      activeSessionId,
      draftWorkspacePath,
      loadingSessionId,
      onEnterDraft,
      onSelectWorkspace,
      selectedWorkspacePath,
    ]
  );

  const handleMountWorkspace = useCallback(
    async (workspacePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      const res = await client.call('workspace.mount', { workspacePath });
      const mountedPath = typeof res?.workspacePath === 'string' ? res.workspacePath : workspacePath;
      onSelectWorkspace(mountedPath);
    },
    [clientRef, onSelectWorkspace]
  );

  const handleCreateWorkspaceFolder = useCallback(
    async (name: string) => {
      const client = clientRef.current;
      if (!client) return;
      const res = await client.call('workspace.createFolder', { name });
      if (typeof res?.workspacePath === 'string' && res.workspacePath.trim()) {
        onSelectWorkspace(res.workspacePath);
      }
    },
    [clientRef, onSelectWorkspace]
  );

  const handleUnmountWorkspace = useCallback(
    async (workspacePath: string) => {
      const client = clientRef.current;
      if (!client) return;
      await client.call('workspace.unmount', { workspacePath });
      if (
        selectedWorkspacePath &&
        selectedWorkspacePath.toLowerCase() === workspacePath.toLowerCase()
      ) {
        onSelectWorkspace(null);
      }
    },
    [clientRef, onSelectWorkspace, selectedWorkspacePath]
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
      if (deletingSession) return;
      setDeletingSession(true);
      try {
        // Round-23 Item 10: Inline loading -> simultaneous modal close + top pill toast + 180ms row collapse
        await new Promise((r) => setTimeout(r, 180));
        setDeleteImpact(null);
        setExitingSessionIds((prev) => ({ ...prev, [sessionId]: true }));
        pushToast('success', t('toastSessionDeleted'));
        await new Promise((r) => setTimeout(r, 185));
        await clientRef.current?.call('session.delete', { sessionId });
        if (sessionId === activeSessionId) {
          onResetSessionState();
        }
      } finally {
        setDeletingSession(false);
        setExitingSessionIds((prev) => {
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
      }
    },
    [activeSessionId, clientRef, deletingSession, onResetSessionState, pushToast, t]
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

      const sentAtMs = Date.now();
      setGuardError(null);
      dispatchScrollLock({ type: 'session.switched' });
      setHeroLeaving(true);
      pendingSendLaunchRef.current = sentAtMs;

      const client = clientRef.current;
      if (!client) return;
      try {
        const sid = await ensureActiveSession();
        // Round-25 P0: Immediate optimistic running feedback (<100ms) before RPC/network completes
        onMarkOptimisticRunning(sid, sentAtMs);
        await client.call('session.sendMessage', {
          sessionId: sid,
          text,
          attachments,
          mode,
          providerId: activeProv,
          modelId: activeMod,
          reasoningEffort: settings.model.reasoningEffort,
          toolMode: settings.model.toolMode,
          clientSentAtMs: sentAtMs,
        });
      } catch (err) {
        setGuardError(err instanceof Error ? err.message : String(err));
      }
    },
    [clientRef, ensureActiveSession, onMarkOptimisticRunning, providers, settings.model, t]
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
      const electronPath =
        window.liteAgentElectron?.getPathForFile?.(file) ||
        (file as File & { path?: string }).path ||
        '';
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
    async (preset: 'strict' | 'review' | 'full') => {
      const client = clientRef.current;
      if (!client) return;
      // Round-33 P1: Changing permission mode inside an ephemeral draft updates defaultPreset without persisting a blank session
      if (!activeSessionId) {
        onPatchSettings({
          permissions: {
            ...settings.permissions,
            defaultPreset: preset,
          },
        });
        if (permNoticeTimerRef.current) clearTimeout(permNoticeTimerRef.current);
        setPermissionNotice(null);
        return;
      }
      const res = await client.call('permissions.setPreset', { sessionId: activeSessionId, preset });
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
    [activeSessionId, clientRef, onPatchSettings, settings.permissions, t]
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

  // Round-25 P0 (Split Persisted vs Live Memos): Historical turns NEVER re-fold or re-render during streaming!
  const persistedConversation = useMemo(() => {
    const cacheKey = activeSessionId ?? '__none__';
    const hit = persistedStateCacheRef.current.get(cacheKey);
    if (
      hit &&
      hit.events === activeBuffer.events &&
      hit.showThinking === settings.appearance.showThinkingProcess
    ) {
      return hit.state;
    }
    const computed = buildPersistedConversationState(
      activeBuffer.events,
      settings.appearance.showThinkingProcess
    );
    persistedStateCacheRef.current.set(cacheKey, {
      events: activeBuffer.events,
      showThinking: settings.appearance.showThinkingProcess,
      state: computed,
    });
    if (persistedStateCacheRef.current.size > 12) {
      const oldestKey = persistedStateCacheRef.current.keys().next().value;
      if (oldestKey && oldestKey !== cacheKey) {
        persistedStateCacheRef.current.delete(oldestKey);
      }
    }
    return computed;
  }, [activeSessionId, activeBuffer.events, settings.appearance.showThinkingProcess]);

  const segments = persistedConversation.segments;

  const estimateSegmentHeight = useCallback((seg: ConversationSegment): number => {
    if (seg.kind === 'user') return 68;
    if (seg.kind === 'timeline') return 42;
    if (seg.kind === 'changed_files') return 56;
    if (seg.kind === 'turn_metrics') return 30;
    if (seg.kind === 'model_switch') return 46;
    return Math.min(360, Math.max(72, Math.ceil(seg.text.length / 3)));
  }, []);

  // Round-17 Item 5: Trigger Apple Spring Launch ONLY for newly sent user messages (never on historical switch)
  const latestUserSegId = useMemo(() => {
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i]!.kind === 'user') return segments[i]!.id;
    }
    return null;
  }, [segments]);

  useEffect(() => {
    if (!latestUserSegId) return;
    if (Date.now() - pendingSendLaunchRef.current > 2500) return;
    pendingSendLaunchRef.current = 0;
    setHeroLeaving(false);
    setFreshLaunchTurnId(latestUserSegId);
    const timer = setTimeout(() => {
      setFreshLaunchTurnId((cur) => (cur === latestUserSegId ? null : cur));
    }, 650);
    return () => clearTimeout(timer);
  }, [latestUserSegId]);

  const getSegmentTurnAnchor = useCallback(
    (seg: ConversationSegment): string | undefined =>
      seg.turnId && seg.turnId !== 'init' ? seg.turnId : undefined,
    []
  );

  // Round-14 Item 2: Full-session turn outline (uses complete server outline when available, else derives locally)
  const turnOutlineItems = useMemo<TurnOutlineItem[]>(() => {
    if (activeBuffer.turnOutline && activeBuffer.turnOutline.length > 0) {
      return activeBuffer.turnOutline;
    }
    return extractTurnOutlineFromClientEvents(activeBuffer.events);
  }, [activeBuffer.events, activeBuffer.turnOutline]);

  // Complete pending cross-page Minimap jump right after target turn commits into `segments`
  useEffect(() => {
    const pendingId = pendingJumpTurnIdRef.current;
    if (!pendingId) return;
    if (!segments.some((s) => s.kind === 'user' && s.id === pendingId)) return;
    pendingJumpTurnIdRef.current = null;
    setJumpingTurnId(null);
    beginProgrammaticScrollLock(680);
    requestAnimationFrame(() => {
      feedRef.current?.scrollToItemId(pendingId, {
        onEnd: () => releaseProgrammaticScrollLock(),
      });
    });
  }, [beginProgrammaticScrollLock, releaseProgrammaticScrollLock, segments]);

  const handleJumpToTurn = useCallback(
    (turn: TurnOutlineItem) => {
      beginProgrammaticScrollLock(680);

      const alreadyLoaded = segments.some((s) => s.kind === 'user' && s.id === turn.id);
      if (alreadyLoaded) {
        pendingJumpTurnIdRef.current = null;
        setJumpingTurnId(null);
        const ok = feedRef.current?.scrollToItemId(turn.id, {
          onEnd: () => releaseProgrammaticScrollLock(),
        });
        if (!ok) releaseProgrammaticScrollLock();
        return;
      }

      // Target turn is older than the currently loaded tail window -> lazy-load directly to `turn.seq`
      pendingPrependAnchorRef.current = null;
      pendingJumpTurnIdRef.current = turn.id;
      setJumpingTurnId(turn.id);
      void onLoadOlderHistory({ targetSeq: turn.seq })
        .then((loaded) => {
          if (loaded === 0 && pendingJumpTurnIdRef.current === turn.id) {
            pendingJumpTurnIdRef.current = null;
            setJumpingTurnId(null);
            releaseProgrammaticScrollLock();
          }
        })
        .catch(() => {
          if (pendingJumpTurnIdRef.current === turn.id) {
            pendingJumpTurnIdRef.current = null;
            setJumpingTurnId(null);
            releaseProgrammaticScrollLock();
          }
        });
    },
    [beginProgrammaticScrollLock, onLoadOlderHistory, releaseProgrammaticScrollLock, segments]
  );

  const handleEditUserMessage = useCallback(
    (id: string, txt: string, atts?: AttachmentMeta[]) => {
      void handleRecallMessage(id, txt, atts, false);
    },
    [handleRecallMessage]
  );

  const handleRecallUserMessage = useCallback(
    (id: string, restoreFiles = false) => {
      void handleRecallMessage(id, undefined, undefined, restoreFiles);
    },
    [handleRecallMessage]
  );

  // In-Session Find (Ctrl+F): Match segments across user/assistant/timeline
  const findMatchingSegIds = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!findOpen || !q) return [] as string[];
    const hits: string[] = [];
    for (const seg of segments) {
      if (seg.kind === 'user' && seg.text.toLowerCase().includes(q)) {
        hits.push(seg.id);
      } else if (seg.kind === 'assistant_text' && seg.text.toLowerCase().includes(q)) {
        hits.push(seg.id);
      } else if (
        seg.kind === 'changed_files' &&
        seg.files.some((f) => f.path.toLowerCase().includes(q) || f.fileName.toLowerCase().includes(q))
      ) {
        hits.push(seg.id);
      } else if (
        seg.kind === 'timeline' &&
        seg.items.some((it) =>
          it.kind === 'thinking'
            ? it.text.toLowerCase().includes(q)
            : it.toolName.toLowerCase().includes(q) ||
              Boolean(it.callCard?.path && it.callCard.path.toLowerCase().includes(q))
        )
      ) {
        hits.push(seg.id);
      }
    }
    return hits;
  }, [findOpen, findQuery, segments]);

  const activeFindSegId =
    findOpen && findMatchingSegIds.length > 0
      ? findMatchingSegIds[Math.min(findActiveIdx, findMatchingSegIds.length - 1)] ?? null
      : null;

  const jumpToFindIndex = useCallback(
    (nextIdx: number) => {
      if (findMatchingSegIds.length === 0) return;
      const wrapped =
        ((nextIdx % findMatchingSegIds.length) + findMatchingSegIds.length) %
        findMatchingSegIds.length;
      setFindActiveIdx(wrapped);
      const targetId = findMatchingSegIds[wrapped]!;
      beginProgrammaticScrollLock(520, true);
      const ok = feedRef.current?.scrollToItemId(targetId, {
        onEnd: () => releaseProgrammaticScrollLock(false),
      });
      if (!ok) releaseProgrammaticScrollLock(false);
    },
    [beginProgrammaticScrollLock, findMatchingSegIds, releaseProgrammaticScrollLock]
  );

  const handleChangeFindQuery = useCallback((q: string) => {
    setFindQuery(q);
    setFindActiveIdx(0);
  }, []);

  const handleFindNext = useCallback(() => {
    jumpToFindIndex(findActiveIdx + 1);
  }, [findActiveIdx, jumpToFindIndex]);

  const handleFindPrev = useCallback(() => {
    jumpToFindIndex(findActiveIdx - 1);
  }, [findActiveIdx, jumpToFindIndex]);

  const handleCloseFind = useCallback(() => {
    setFindOpen(false);
  }, []);

  const handleCopiedToast = useCallback(() => {
    pushToast('success', t('toastCopied'));
  }, [pushToast, t]);

  const handleOpenMediaLightbox = useCallback((item: LightboxMediaItem) => {
    setLightboxMedia(item);
  }, []);

  const renderConversationSegment = useCallback(
    (seg: ConversationSegment) => {
      const isFindHit = activeFindSegId === seg.id;
      if (seg.kind === 'user') {
        return (
          <UserMessageRow
            eventId={seg.id}
            text={seg.text}
            attachments={seg.attachments}
            hasSnapshot={seg.hasSnapshot}
            findHighlighted={isFindHit}
            disabled={recalling}
            freshLaunch={freshLaunchTurnId === seg.id}
            onEdit={handleEditUserMessage}
            onRecall={handleRecallUserMessage}
            onFork={handleForkSession}
            onCopied={handleCopiedToast}
            onOpenFilePreview={handleOpenFilePreview}
            onOpenMediaLightbox={handleOpenMediaLightbox}
            onFileContextMenu={handleFileContextMenu}
          />
        );
      }
      if (seg.kind === 'timeline') {
        return (
          <div className={`msg-row ${isFindHit ? 'find-match-pulse' : ''}`}>
            <ExecutionTimeline
              items={seg.items}
              turnRunning={Boolean(seg.isActiveTurnTail)}
              freshReply={Boolean(freshLaunchTurnId && seg.turnId === freshLaunchTurnId)}
              onOpenFilePreview={handleOpenFilePreview}
              onOpenImagePreview={handleOpenImagePreview}
              onOpenDiffDrawer={handleOpenDiffDrawer}
              onOpenMediaLightbox={handleOpenMediaLightbox}
              onFileContextMenu={handleFileContextMenu}
            />
          </div>
        );
      }
      if (seg.kind === 'changed_files') {
        return (
          <div className={`msg-row ${isFindHit ? 'find-match-pulse' : ''}`}>
            <ChangedFilesSummaryCard
              files={seg.files}
              onOpenDiffDrawer={handleOpenDiffDrawer}
              onFileContextMenu={handleFileContextMenu}
            />
          </div>
        );
      }
      if (seg.kind === 'turn_metrics') {
        return (
          <TurnMetricsRow
            durationMs={seg.durationMs}
            tokensPerSec={seg.tokensPerSec}
          />
        );
      }
      if (seg.kind === 'model_switch') {
        return (
          <ModelSwitchDividerRow
            modelName={seg.modelName}
            reasoningEffort={seg.reasoningEffort}
            supportsReasoning={seg.supportsReasoning}
          />
        );
      }
      return (
        <AssistantMessageRow
          text={seg.text}
          interrupted={seg.interrupted}
          streaming={seg.streaming}
          errorRawDetail={seg.errorRawDetail}
          findHighlighted={isFindHit}
          onOpenFilePreview={handleOpenFilePreview}
          onFileContextMenu={handleFileContextMenu}
        />
      );
    },
    [
      activeFindSegId,
      freshLaunchTurnId,
      handleCopiedToast,
      handleEditUserMessage,
      handleFileContextMenu,
      handleForkSession,
      handleOpenDiffDrawer,
      handleOpenFilePreview,
      handleOpenImagePreview,
      handleOpenMediaLightbox,
      handleRecallUserMessage,
      recalling,
    ]
  );

  // Round-12 Item 3: NEVER flash empty zero-state hero while switching/loading a historical session
  const isEmptyConversation =
    !loadingSessionId &&
    segments.length === 0 &&
    persistedConversation.pendingTimeline.length === 0 &&
    !sessionRunning &&
    (!activeMeta || activeMeta.blank);
  const pendingApprovals = activeBuffer.projection?.values.pendingApprovals ?? [];
  const inbox: InboxQueueState = activeBuffer.projection?.values.inbox ?? {
    followup: [],
    steer: [],
  };
  const permView = activeBuffer.projection?.values.permissions;

  const openModelSettings = useCallback(() => {
    setSettingsInitialSection('models');
    setSettingsOpen(true);
  }, []);

  const handleToggleCollapseSidebar = useCallback(() => setSidebarCollapsed(true), []);
  const handleExpandSidebar = useCallback(() => setSidebarCollapsed(false), []);
  const handleOpenGeneralSettings = useCallback(() => {
    setSettingsInitialSection('appearance');
    setSettingsOpen(true);
  }, []);
  const handleDismissGuardError = useCallback(() => setGuardError(null), []);
  const handleConsumeDraftOverride = useCallback(() => setDraftOverride(null), []);
  const handleConsumeInjectedContext = useCallback(() => setInjectedContext(null), []);
  const handleSubmitPrompt = useCallback(
    (txt: string, atts: AttachmentMeta[], mode: 'auto' | 'followup' | 'steer') => {
      void handleSendMessage(txt, atts, mode);
    },
    [handleSendMessage]
  );
  const handleCancelActiveTurn = useCallback(() => {
    if (activeSessionId) {
      // Round-31 P1: Instant <16ms optimistic stop unlock while backend aborts socket
      liveStreamStore.setStatus(activeSessionId, false);
      void clientRef.current?.call('session.cancel', { sessionId: activeSessionId });
    }
  }, [activeSessionId, clientRef]);
  const handleCancelQueuedMsg = useCallback(
    (messageId: string) => {
      if (activeSessionId) {
        void clientRef.current?.call('session.cancelQueued', {
          sessionId: activeSessionId,
          messageId,
        });
      }
    },
    [activeSessionId, clientRef]
  );
  const handleSelectPermPresetCb = useCallback(
    (preset: 'strict' | 'review' | 'full') => {
      void handleSelectPermissionPreset(preset);
    },
    [handleSelectPermissionPreset]
  );
  // Round-34 P1 (On-Send Trigger): Changing model/effort in composer ONLY updates pending state;
  // NEVER inserts a model/switch divider immediately before sending a message!
  const handleSelectModelCb = useCallback(
    (providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => {
      setGuardError(null);
      onPatchSettings({
        model: {
          ...settings.model,
          activeProviderId: providerId,
          activeModelId: modelId,
          reasoningEffort: nextEffort,
        },
      });
    },
    [onPatchSettings, settings.model]
  );
  const handleSelectEffortCb = useCallback(
    (effort: ReasoningEffort) => {
      onPatchSettings({
        model: { ...settings.model, reasoningEffort: effort },
      });
    },
    [onPatchSettings, settings.model]
  );
  const handleSelectContextWindowCb = useCallback(
    (providerId: ProviderId, modelId: string, contextWindow: number) => {
      const client = clientRef.current;
      if (!client) return;
      void client
        .call('providers.setModelContextWindow', {
          providerId,
          modelId,
          contextWindow,
          sessionId: activeSessionId ?? null,
        })
        .then((res) => {
          if (res) onSyncProviders(res);
        })
        .catch(() => {
          // ignore transient RPC disconnect
        });
    },
    [activeSessionId, clientRef, onSyncProviders]
  );
  const handleScanProviderCb = useCallback(
    async (providerId: ProviderId) => {
      if (!clientRef.current) return;
      await clientRef.current.call('providers.scan', { providerId });
      const fresh = await clientRef.current.call('providers.list');
      onRefreshProviders(fresh);
    },
    [clientRef, onRefreshProviders]
  );
  const handleSearchSessionsCb = useCallback(
    async (query: string): Promise<SearchHit[]> => {
      if (!clientRef.current) return [];
      return clientRef.current.call('session.search', {
        query,
        activeSessionId: activeSessionId ?? undefined,
      });
    },
    [activeSessionId, clientRef]
  );
  const handleNewTaskCb = useCallback(
    (wsPath?: string | null) => {
      void handleNewTask(wsPath);
    },
    [handleNewTask]
  );
  const handleSelectSessionCb = useCallback(
    (id: string) => {
      void onLoadSession(id);
    },
    [onLoadSession]
  );
  const handleRenameSessionCb = useCallback(
    (id: string, title: string) => {
      void handleRenameSession(id, title);
    },
    [handleRenameSession]
  );
  const handleRequestDeleteCb = useCallback(
    (id: string) => {
      void handleRequestDeleteSession(id);
    },
    [handleRequestDeleteSession]
  );

  // Round-17 Item 4: Always keep Composer docked at bottom (centered={false}) so zero-state & chat match pixel-for-pixel!
  const composerElement = (
    <PromptComposer
      centered={false}
      running={sessionRunning}
      permissionPreset={permView?.preset ?? settings.permissions.defaultPreset}
      permissionNotice={permissionNotice}
      tokenMeter={activeBuffer.projection?.values.tokenMeter ?? null}
      todos={activeBuffer.projection?.values.todos ?? []}
      draftOverride={draftOverride}
      onConsumeDraftOverride={handleConsumeDraftOverride}
      injectedContext={injectedContext}
      onConsumeInjectedContext={handleConsumeInjectedContext}
      providers={providers}
      activeProviderId={settings.model.activeProviderId}
      activeModelId={settings.model.activeModelId}
      reasoningEffort={settings.model.reasoningEffort}
      inbox={inbox}
      reviewComments={reviewComments}
      onRemoveReviewComment={handleRemoveReviewComment}
      onClearReviewComments={handleClearReviewComments}
      guardError={guardError}
      onDismissGuardError={handleDismissGuardError}
      onSubmit={handleSubmitPrompt}
      onCancel={handleCancelActiveTurn}
      onCancelQueued={handleCancelQueuedMsg}
      onImportLocalFiles={handleImportLocalFiles}
      onUploadAttachment={handleUploadAttachment}
      onDropError={setGuardError}
      onOpenMediaLightbox={handleOpenMediaLightbox}
      onSelectPermissionPreset={handleSelectPermPresetCb}
      onSelectModel={handleSelectModelCb}
      onSelectEffort={handleSelectEffortCb}
      onSelectContextWindow={handleSelectContextWindowCb}
      onScanProvider={handleScanProviderCb}
      onOpenModelSettings={openModelSettings}
    />
  );

  return (
    <div className="app-shell">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleCollapseSidebar}
        sessionGroups={sessionGroups}
        activeSessionId={loadingSessionId ?? activeSessionId}
        selectedWorkspacePath={selectedWorkspacePath}
        exitingSessionIds={exitingSessionIds}
        onSelectWorkspace={onSelectWorkspace}
        onNewTask={handleNewTaskCb}
        onSelectSession={handleSelectSessionCb}
        onRenameSession={handleRenameSessionCb}
        onRequestDeleteSession={handleRequestDeleteCb}
        onOpenSessionFolder={handleRevealInExplorer}
        onNotify={pushToast}
        onMountWorkspace={handleMountWorkspace}
        onCreateWorkspaceFolder={handleCreateWorkspaceFolder}
        onUnmountWorkspace={handleUnmountWorkspace}
        onSearchSessions={handleSearchSessionsCb}
        onOpenSettings={handleOpenGeneralSettings}
        updateState={updateState}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />

      <main className="main-column">
        <TitleBar
          title={
            activeMeta && !activeMeta.blank
              ? activeMeta.title
              : draftWorkspacePath
                ? `${t('newTask')} · ${draftWorkspacePath.split(/[\\/]/).filter(Boolean).pop() ?? draftWorkspacePath}`
                : t('newTask')
          }
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={handleExpandSidebar}
        />

        <div className="workspace-body">
          <section className="canvas-area">
            {loadingSessionId && <div className="session-loading-bar" aria-hidden="true" />}
            {isEmptyConversation ? (
              <div className="canvas-empty">
                <div className="canvas-empty-hero">
                  <div className="hero-ambient-aura" aria-hidden="true" />
                  <h1
                    key={heroHeadline}
                    className={`hero-headline ${heroLeaving ? 'leaving' : ''}`}
                  >
                    {heroHeadline}
                  </h1>
                </div>
                {composerElement}
              </div>
            ) : (
              <>
                <SessionFindBar
                  open={findOpen}
                  query={findQuery}
                  matchCount={findMatchingSegIds.length}
                  activeMatchIndex={Math.min(findActiveIdx, Math.max(0, findMatchingSegIds.length - 1))}
                  onChangeQuery={handleChangeFindQuery}
                  onNext={handleFindNext}
                  onPrev={handleFindPrev}
                  onClose={handleCloseFind}
                />
                <div
                  ref={scrollContainerRef}
                  className="conversation-scroll"
                  onScroll={handleScrollViewport}
                  onWheel={handleWheelViewport}
                >
                  <div ref={conversationInnerRef} className="conversation-inner">
                    {activeBuffer.hasMoreBefore && (
                      <button
                        type="button"
                        className="load-earlier-btn"
                        disabled={loadingOlderHistory}
                        onClick={() => void handleLoadOlderHistory()}
                      >
                        {loadingOlderHistory
                          ? t('loadingEarlierMessages')
                          : t('loadEarlierMessages')}
                      </button>
                    )}
                    <ErrorBoundary compact>
                      <VirtualizedFeed
                        ref={feedRef}
                        items={segments}
                        scrollContainerRef={scrollContainerRef}
                        estimateHeight={estimateSegmentHeight}
                        getTurnAnchor={getSegmentTurnAnchor}
                        renderItem={renderConversationSegment}
                      />
                    </ErrorBoundary>

                    {/* Round-26 P0: Leaf-isolated live streaming tail — updates at 36ms with ZERO parent re-renders */}
                    <ErrorBoundary compact>
                      <LiveTurnTail
                        sessionId={activeSessionId}
                        persisted={persistedConversation}
                        showThinking={settings.appearance.showThinkingProcess}
                        freshLaunchTurnId={freshLaunchTurnId}
                        onOpenFilePreview={handleOpenFilePreview}
                        onOpenImagePreview={handleOpenImagePreview}
                        onOpenDiffDrawer={handleOpenDiffDrawer}
                        onOpenMediaLightbox={handleOpenMediaLightbox}
                        onFileContextMenu={handleFileContextMenu}
                        onContentGrow={scheduleScrollToBottom}
                      />
                    </ErrorBoundary>

                    {pendingApprovals.map((apr) => (
                      <ApprovalCard
                        key={apr.requestId}
                        item={apr}
                        onResolve={(id, res) => void handleResolveApproval(id, res)}
                      />
                    ))}

                    {/* Round-26 P0 + Round-34 P1: Leaf-isolated live timer (completed turns render inline via TurnMetricsRow above any model_switch divider) */}
                    <PinnedExecutionTimer
                      sessionId={activeSessionId}
                      hasPersistedTailMetrics={
                        segments.length > 0 &&
                        segments[segments.length - 1]?.kind === 'turn_metrics'
                      }
                    />
                  </div>
                </div>

                {/* Round-14 Item 2 + Round-20 Item 4: Right-Edge Floating Turn Minimap (snap-back locked) */}
                <FloatingTurnMinimap
                  turns={turnOutlineItems}
                  scrollContainerRef={scrollContainerRef}
                  isProgrammaticScrollingRef={isProgrammaticScrollingRef}
                  jumpingTurnId={jumpingTurnId}
                  onJumpToTurn={handleJumpToTurn}
                />

                {composerElement}
              </>
            )}
          </section>

          {/* Round-26 P0 + Round-38 P0: Keyed Diff Drawer eliminates same-file switch white screen */}
          {diffTarget && (
            <Suspense fallback={null}>
              <LazyDiffInspectorDrawer
                key={`${diffTarget.filePath}::${diffTarget.stepId ?? diffTarget.deferredDiffEventId ?? 'diff'}`}
                target={diffTarget}
                onClose={() => setDiffTarget(null)}
                onRevealInExplorer={handleRevealInExplorer}
                onAddLineComment={handleAddReviewComment}
              />
            </Suspense>
          )}

          {(previewFile || previewLoading) && (
            <Suspense fallback={null}>
              <LazyInspectorPane
                previewFile={previewFile}
                previewLoading={previewLoading}
                onClosePreview={() => setPreviewFile(null)}
                onOpenFilePreview={(p) => void handleOpenFilePreview(p)}
                onRevealInExplorer={handleRevealInExplorer}
              />
            </Suspense>
          )}
        </div>
      </main>

      <FileContextMenu
        menu={fileContextMenu}
        onClose={() => setFileContextMenu(null)}
        onOpenInSidebar={handleCtxOpenInSidebar}
        onOpenInModal={handleCtxOpenInModal}
        onShowInFolder={(tgt) => handleRevealInExplorer(tgt.resolvedPath || tgt.filePath)}
        onOpenWithDefaultApp={(tgt) => handleOpenWithDefaultApp(tgt.resolvedPath || tgt.filePath)}
        onCopyFilePath={handleCtxCopyFilePath}
        onSaveAs={(tgt) => void handleCtxSaveAs(tgt)}
        onAddToChat={(tgt) => void handleCtxAddToChat(tgt)}
      />

      <FilePreviewModal
        file={modalPreviewFile}
        loading={modalPreviewLoading}
        onClose={() => {
          modalRequestSeqRef.current += 1;
          setModalPreviewLoading(false);
          setModalPreviewFile(null);
        }}
        onOpenInSidebar={(f) => {
          setDiffTarget(null);
          setPreviewLoading(false);
          setPreviewFile(f);
        }}
        onSaveAs={(f) => {
          void handleCtxSaveAs({
            filePath: f.path,
            displayName: f.name,
            resolvedPath: f.path,
            existsOnDisk: f.exists,
            statLoaded: true,
            dataUrl: f.dataUrl,
            diffTarget: f.content
              ? { filePath: f.path, displayName: f.name, before: '', after: f.content }
              : undefined,
          });
        }}
      />

      {settingsOpen && (
        <Suspense fallback={null}>
          <LazySettingsModal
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
            onFetchUsageAnalytics={async (): Promise<UsageAnalyticsSummary> => {
              return clientRef.current!.call('analytics.getSummary');
            }}
            onNotify={pushToast}
          />
        </Suspense>
      )}

      <DeleteSessionDialog
        impact={deleteImpact}
        deleting={deletingSession}
        onCancel={() => setDeleteImpact(null)}
        onConfirm={(id) => void handleConfirmDeleteSession(id)}
      />

      <ToastHost toasts={toasts} />

      {lightboxMedia && (
        <Suspense fallback={null}>
          <LazyMediaLightbox item={lightboxMedia} onClose={() => setLightboxMedia(null)} />
        </Suspense>
      )}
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

  // Round-13 Item 2(2): Bounded 12-Session In-Memory Projection Cache + Tail Pagination
  const MAX_CACHED_SESSIONS = 12;
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
  const [draftWorkspacePath, setDraftWorkspacePath] = useState<string | null>(null);
  const [selectedWorkspacePath, setSelectedWorkspacePath] = useState<string | null>(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const loadingOlderRef = useRef(false);
  const [updateState, setUpdateState] = useState<AppUpdateState | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    const api = window.liteAgentElectron;
    if (!api?.getUpdateState) return;
    void api.getUpdateState().then((st) => {
      if (st) setUpdateState(st);
    });
    const unsub = api.onUpdateStateChange?.((st) => setUpdateState(st));
    return () => {
      unsub?.();
    };
  }, []);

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
  const lastVisibilitySyncRef = useRef<number>(0);

  useEffect(() => {
    const resolvedTheme =
      settings.appearance.theme === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : settings.appearance.theme;
    const density =
      settings.appearance.fontSize === 'compact'
        ? 'compact'
        : settings.appearance.fontSize === 'comfortable'
          ? 'comfortable'
          : 'standard';
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    document.documentElement.setAttribute('data-font-size', settings.appearance.fontSize);
    document.documentElement.setAttribute('data-density', density);
    document.documentElement.setAttribute(
      'data-reduce-motion',
      settings.appearance.reduceMotion ? 'true' : 'false'
    );
    // Round-12 Item 4: Sync native BrowserWindow backgroundColor with active theme (zero white flash)
    void window.liteAgentElectron?.setWindowThemeBg?.(resolvedTheme);
  }, [settings.appearance.theme, settings.appearance.fontSize, settings.appearance.reduceMotion]);

  const hydrateSessionBuffer = useCallback(
    (
      sessionId: string,
      evs: SessionEvent[],
      proj: ProjectionSnapshot | null,
      live: LiveSessionStream | null,
      isRunning: boolean,
      tailMeta?: {
        hasMoreBefore?: boolean;
        oldestSeq?: number;
        turnOutline?: TurnOutlineItem[];
        turnOutlineComplete?: boolean;
      }
    ) => {
      sessionLruRef.current = [
        sessionId,
        ...sessionLruRef.current.filter((id) => id !== sessionId),
      ].slice(0, MAX_CACHED_SESSIONS);
      const keepSet = new Set(sessionLruRef.current);

      const lastTurnEnd = [...evs].reverse().find((e) => e.type === 'turn/end');
      const persistedDuration =
        typeof lastTurnEnd?.payload?.durationMs === 'number'
          ? lastTurnEnd.payload.durationMs
          : null;
      const persistedTps =
        typeof live?.tokensPerSec === 'number' && live.tokensPerSec > 0
          ? live.tokensPerSec
          : typeof lastTurnEnd?.payload?.tokensPerSec === 'number' &&
              lastTurnEnd.payload.tokensPerSec > 0
            ? lastTurnEnd.payload.tokensPerSec
            : null;
      liveStreamStore.hydrate(sessionId, live, isRunning, persistedDuration, persistedTps);

      setBuffersBySession((prev) => {
        const existing = prev[sessionId];
        const existingLastId = existing?.events[existing.events.length - 1]?.id;
        const incomingLastId = evs[evs.length - 1]?.id;
        if (
          existing &&
          !isRunning &&
          !liveStreamStore.isRunning(sessionId) &&
          existing.events.length >= evs.length &&
          existingLastId === incomingLastId &&
          (existing.projection?.asOfSeq ?? -1) === (proj?.asOfSeq ?? -1) &&
          existing.projection?.values?.permissions?.preset === proj?.values?.permissions?.preset &&
          (!tailMeta?.turnOutline ||
            (existing.turnOutline?.length ?? 0) >= tailMeta.turnOutline.length)
        ) {
          return prev;
        }

        const pruned: Record<string, SessionClientBuffer> = {};
        for (const [sid, buf] of Object.entries(prev)) {
          if (sid === sessionId || liveStreamStore.isRunning(sid) || keepSet.has(sid)) {
            pruned[sid] = buf;
          }
        }
        const resolvedOutline =
          Array.isArray(tailMeta?.turnOutline) && tailMeta.turnOutline.length > 0
            ? tailMeta.turnOutline
            : existing?.turnOutline && existing.turnOutline.length > 0
              ? existing.turnOutline
              : extractTurnOutlineFromClientEvents(evs);
        return {
          ...pruned,
          [sessionId]: {
            events: evs,
            hasMoreBefore: tailMeta?.hasMoreBefore ?? existing?.hasMoreBefore ?? false,
            oldestSeq: tailMeta?.oldestSeq ?? evs[0]?.seq ?? existing?.oldestSeq ?? 0,
            turnOutline: resolvedOutline,
            turnOutlineComplete:
              tailMeta?.turnOutlineComplete ?? existing?.turnOutlineComplete ?? !tailMeta?.hasMoreBefore,
            projection: proj,
          },
        };
      });
    },
    []
  );

  // Round-14 Item 2: Non-blocking background outline hydration for large cold JSONL sessions
  const fetchFullTurnOutlineIfNeeded = useCallback(
    (sessionId: string, detail: { hasMoreBefore?: boolean; turnOutlineComplete?: boolean }) => {
      if (!detail.hasMoreBefore || detail.turnOutlineComplete) return;
      const client = clientRef.current;
      if (!client) return;
      void client
        .call('session.getTurnOutline', { sessionId })
        .then((res) => {
          const fullTurns: TurnOutlineItem[] = Array.isArray(res?.turns) ? res.turns : [];
          if (fullTurns.length === 0) return;
          setBuffersBySession((prev) => {
            const slot = prev[sessionId];
            if (!slot) return prev;
            const oldestLoadedSeq = slot.oldestSeq ?? slot.events[0]?.seq ?? 0;
            const hasEarlierVisibleTurn =
              oldestLoadedSeq > 0 ? fullTurns.some((t) => t.seq < oldestLoadedSeq) : false;
            return {
              ...prev,
              [sessionId]: {
                ...slot,
                turnOutline: fullTurns,
                turnOutlineComplete: true,
                hasMoreBefore: hasEarlierVisibleTurn,
              },
            };
          });
        })
        .catch(() => {
          // ignore transient error
        });
    },
    []
  );

  const loadOlderHistory = useCallback(
    async (options?: { turns?: number; targetSeq?: number }): Promise<number> => {
      const client = clientRef.current;
      const sid = activeSessionIdRef.current;
      if (!client || !sid || loadingOlderRef.current) return 0;
      const cur = buffersBySessionRef.current[sid];
      if (!cur?.hasMoreBefore || !cur.oldestSeq) return 0;

      loadingOlderRef.current = true;
      setLoadingOlderHistory(true);
      try {
        const rpcParams: Record<string, unknown> = {
          sessionId: sid,
          beforeSeq: cur.oldestSeq,
        };
        if (typeof options?.targetSeq === 'number' && options.targetSeq > 0) {
          rpcParams.targetSeq = options.targetSeq;
        } else {
          rpcParams.turns = options?.turns ?? 6;
        }

        const page = await client.call('session.getHistoryPage', rpcParams);
        const older: SessionEvent[] = Array.isArray(page?.events) ? page.events : [];
        const fullOutline: TurnOutlineItem[] | undefined = Array.isArray(page?.turnOutline)
          ? page.turnOutline
          : undefined;
        const existingSet = new Set(
          (buffersBySessionRef.current[sid]?.events ?? []).map((e) => e.id)
        );
        const prependedCount = older.filter((e) => !existingSet.has(e.id)).length;

        setBuffersBySession((prev) => {
          const slot = prev[sid];
          if (!slot) return prev;
          const existingIds = new Set(slot.events.map((e) => e.id));
          const uniqueOlder = older.filter((e) => !existingIds.has(e.id));
          const merged = [...uniqueOlder, ...slot.events];
          return {
            ...prev,
            [sid]: {
              ...slot,
              events: merged,
              hasMoreBefore: Boolean(page?.hasMoreBefore),
              oldestSeq: page?.oldestSeq ?? merged[0]?.seq ?? slot.oldestSeq,
              turnOutline: fullOutline && fullOutline.length > 0 ? fullOutline : slot.turnOutline,
              turnOutlineComplete: true,
            },
          };
        });
        return prependedCount;
      } finally {
        loadingOlderRef.current = false;
        setLoadingOlderHistory(false);
      }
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

      // Round-13 Item 2(2): Instant zero-IPC LRU cache hit (<8ms, zero re-folding, zero empty flash!)
      if (cachedBuf && cachedMeta) {
        sessionLruRef.current = [
          sessionId,
          ...sessionLruRef.current.filter((id) => id !== sessionId),
        ].slice(0, MAX_CACHED_SESSIONS);
        setLoadingSessionId(null);
        setDraftWorkspacePath(null);
        setSelectedWorkspacePath(cachedMeta.workspacePath ?? null);
        startTransition(() => {
          setActiveMeta(cachedMeta);
          setActiveSessionId(sessionId);
        });
        // Only refetch if socket had disconnected while inactive
        if (wsNeedsResyncRef.current) {
          wsNeedsResyncRef.current = false;
          void client
            .call('session.get', { sessionId, tailTurns: 8 })
            .then((detail) => {
              if (!detail?.metadata) return;
              metaCacheRef.current.set(sessionId, detail.metadata);
              if (activeSessionIdRef.current === sessionId) setActiveMeta(detail.metadata);
              hydrateSessionBuffer(
                sessionId,
                detail.events ?? [],
                detail.projection ?? null,
                detail.liveStream ?? null,
                Boolean(detail.running),
                {
                  hasMoreBefore: Boolean(detail.hasMoreBefore),
                  oldestSeq: detail.oldestSeq,
                  turnOutline: detail.turnOutline,
                  turnOutlineComplete: detail.turnOutlineComplete,
                }
              );
              fetchFullTurnOutlineIfNeeded(sessionId, detail);
            })
            .catch(() => {});
        }
        return;
      }

      // Cold Path (Turn-Aligned Tail-Windowed Async Load): Keep current view intact -> atomic commit
      setLoadingSessionId(sessionId);
      try {
        const detail = await client.call('session.get', { sessionId, tailTurns: 8 });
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
            Boolean(detail.running),
            {
              hasMoreBefore: Boolean(detail.hasMoreBefore),
              oldestSeq: detail.oldestSeq,
              turnOutline: detail.turnOutline,
              turnOutlineComplete: detail.turnOutlineComplete,
            }
          );
          setActiveMeta(detail.metadata);
          setActiveSessionId(sessionId);
          setDraftWorkspacePath(null);
          setSelectedWorkspacePath(detail.metadata?.workspacePath ?? null);
          setLoadingSessionId(null);
        });
        fetchFullTurnOutlineIfNeeded(sessionId, detail);
      } catch {
        if (loadSeqRef.current === reqSeq) {
          setLoadingSessionId(null);
        }
      }
    },
    [fetchFullTurnOutlineIfNeeded, hydrateSessionBuffer]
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
        startTransition(() => {
          setSessionGroups(msg.groups);
        });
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
      } else if (msg.type === 'session/event-updated' && msg.sessionId && msg.event?.id) {
        const sid = String(msg.sessionId);
        setBuffersBySession((prev) => {
          const cur = prev[sid];
          if (!cur) return prev;
          const idx = cur.events.findIndex((e) => e.id === msg.event.id);
          if (idx === -1) {
            return { ...prev, [sid]: { ...cur, events: [...cur.events, msg.event] } };
          }
          const nextEvents = cur.events.slice();
          nextEvents[idx] = msg.event;
          return { ...prev, [sid]: { ...cur, events: nextEvents } };
        });
      } else if (msg.type === 'session/event' && msg.sessionId && msg.event?.id) {
        const sid = String(msg.sessionId);
        liveStreamStore.onSessionEvent(sid, msg.event.type, msg.event.payload);
        setBuffersBySession((prev) => {
          const cur = prev[sid] ?? EMPTY_BUFFER;
          const dup = cur.events.some((e) => e.id === msg.event.id);
          const nextEvents = dup ? cur.events : [...cur.events, msg.event];
          const isTurnStart = msg.event.type === 'turn/start';

          // Round-8 Item 4 + Round-16 Item 2: Strict Turn-Scoped Todo Reset & Instant Mirror
          let nextProjection = cur.projection;
          if (
            isTurnStart ||
            (msg.event.type === 'user/message' &&
              msg.event.source !== 'plugin' &&
              msg.event.source !== 'system' &&
              msg.event.payload?.steered !== true)
          ) {
            if ((cur.projection?.values.todos?.length ?? 0) > 0) {
              nextProjection = {
                sessionId: sid,
                asOfSeq: msg.event.seq ?? cur.projection?.asOfSeq ?? 0,
                values: {
                  ...(cur.projection?.values ?? {}),
                  todos: [],
                },
              };
            }
          } else if (msg.event.type === 'todo/update' && Array.isArray(msg.event.payload?.todos)) {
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

          let nextOutline = cur.turnOutline;
          if (
            !dup &&
            msg.event.type === 'user/message' &&
            msg.event.source !== 'plugin' &&
            msg.event.source !== 'system'
          ) {
            const base =
              cur.turnOutline && cur.turnOutline.length > 0
                ? cur.turnOutline
                : extractTurnOutlineFromClientEvents(cur.events);
            if (!base.some((t) => t.id === msg.event.id)) {
              nextOutline = [
                ...base,
                {
                  id: msg.event.id,
                  seq: msg.event.seq,
                  index: base.length + 1,
                  summary: summarizeClientTurnPrompt(msg.event),
                  timestamp: msg.event.timestamp,
                },
              ];
            }
          }

          return {
            ...prev,
            [sid]: {
              ...cur,
              events: nextEvents,
              turnOutline: nextOutline,
              projection: nextProjection,
            },
          };
        });
      } else if (msg.type === 'session/stream' && msg.sessionId && msg.event) {
        // Round-26 P0: High-frequency streaming updates go strictly to isolated liveStreamStore (ZERO App re-renders!)
        const sid = String(msg.sessionId);
        const ev = msg.event;
        if (ev.type === 'latency_probe') {
          requestAnimationFrame(() => {
            const t4 = Date.now();
            const renderMs = Math.max(0, t4 - Number(ev.t3FirstTokenAtMs ?? t4));
            const totalMs = Math.max(0, t4 - Number(ev.t0SentAtMs ?? t4));
            console.info(
              `[LiteCode][Latency] T0→T1=${ev.localAssembleMs}ms (local) | T1→T2=${ev.networkConnectMs}ms (connect) | T2→T3=${ev.ttftMs}ms (TTFT) | T3→T4=${renderMs}ms (render) | total=${totalMs}ms`
            );
          });
        } else if (ev.type === 'thinking_delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          liveStreamStore.enqueueDelta(sid, 'thinking', ev.text);
        } else if (ev.type === 'text_delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          liveStreamStore.enqueueDelta(sid, 'text', ev.text);
        } else if (ev.type === 'tool_call_progress' && ev.toolCallId) {
          liveStreamStore.setStreamingEdit(sid, {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            path: ev.path,
            created: ev.created,
            bytesWritten: Number(ev.bytesWritten ?? 0),
            addedLines: Number(ev.addedLines ?? 0),
            removedLines: Number(ev.removedLines ?? 0),
            updatedAt: Date.now(),
          });
        } else if (ev.type === 'throughput' && typeof ev.tokensPerSec === 'number') {
          liveStreamStore.setThroughput(sid, ev.tokensPerSec);
        } else if (ev.type === 'retry_wait' && typeof ev.delayMs === 'number') {
          liveStreamStore.setRetryWait(sid, {
            attempt: Number(ev.attempt ?? 1),
            maxAttempts: Number(ev.maxAttempts ?? 4),
            delayMs: Number(ev.delayMs),
            retryAtMs: Date.now() + Number(ev.delayMs),
            reason: String(ev.reason ?? 'rate_limit'),
          });
        } else if (ev.type === 'step_start' || ev.type === 'stream_tombstone') {
          liveStreamStore.onStepStart(sid);
        }
      } else if (msg.type === 'session/status' && msg.sessionId) {
        const sid = String(msg.sessionId);
        const isRunning = Boolean(msg.running);
        if (!isRunning) {
          startTransition(() => {
            liveStreamStore.setStatus(sid, false);
          });
        } else {
          liveStreamStore.setStatus(sid, true);
        }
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
      if (liveStreamStore.hasPendingDeltas()) {
        liveStreamStore.flushPendingDeltas();
      }
      if (document.visibilityState === 'hidden') return;
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      const shouldSync = liveStreamStore.isRunning(sid) || wsNeedsResyncRef.current;
      if (!shouldSync) return;

      const now = Date.now();
      if (now - lastVisibilitySyncRef.current < 1500) return;
      lastVisibilitySyncRef.current = now;
      wsNeedsResyncRef.current = false;
      void client
        .call('session.get', { sessionId: sid, tailTurns: 8 })
        .then((detail) => {
          if (activeSessionIdRef.current !== sid || !detail?.metadata) return;
          metaCacheRef.current.set(sid, detail.metadata);
          setActiveMeta(detail.metadata);
          hydrateSessionBuffer(
            sid,
            detail.events ?? [],
            detail.projection ?? null,
            detail.liveStream ?? null,
            Boolean(detail.running),
            {
              hasMoreBefore: Boolean(detail.hasMoreBefore),
              oldestSeq: detail.oldestSeq,
              turnOutline: detail.turnOutline,
              turnOutlineComplete: detail.turnOutlineComplete,
            }
          );
          fetchFullTurnOutlineIfNeeded(sid, detail);
        })
        .catch(() => {
          // silently ignore transient disconnect while resuming
        });
    };

    const syncVisibilityAttr = () => {
      document.documentElement.setAttribute(
        'data-window-hidden',
        document.visibilityState === 'hidden' ? 'true' : 'false'
      );
    };
    syncVisibilityAttr();
    document.addEventListener('visibilitychange', syncVisibilityAttr);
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
      document.removeEventListener('visibilitychange', syncVisibilityAttr);
      document.removeEventListener('visibilitychange', syncActiveOnResume);
      window.removeEventListener('focus', syncActiveOnResume);
      liveStreamStore.clearAllPending();
      unsubStatus();
      unsubPush();
      client.close();
    };
  }, [bootstrap, fetchFullTurnOutlineIfNeeded, hydrateSessionBuffer]);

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

  // Round-25 P0 (Long Task Profiler): Surface any >50ms renderer main-thread block in dev/diagnostics
  useEffect(() => {
    const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
    const enableProfiler = isDev || settings.developer.showRawEvents;
    if (!enableProfiler || typeof PerformanceObserver === 'undefined') return;
    let observer: PerformanceObserver | null = null;
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration > 50) {
            console.warn(
              `[LiteCode][LongTask] main-thread blocked for ${Math.round(entry.duration)}ms (name=${entry.name}, start=${Math.round(entry.startTime)}ms)`
            );
          }
        }
      });
      observer.observe({ entryTypes: ['longtask'] });
    } catch {
      // Browser/Electron runtime without longtask entry support
    }
    return () => {
      try {
        observer?.disconnect();
      } catch {
        // ignore
      }
    };
  }, [settings.developer.showRawEvents]);

  const handleMarkOptimisticRunning = useCallback((sessionId: string, startedAt: number) => {
    liveStreamStore.markOptimisticRunning(sessionId, startedAt);
  }, []);

  const activeBuffer = activeSessionId
    ? (buffersBySession[activeSessionId] ?? EMPTY_BUFFER)
    : EMPTY_BUFFER;

  return (
    <ErrorBoundary>
      <I18nProvider locale={settings.account.language}>
        <ActivePopoverProvider>
          <LiteAgentShell
        settings={settings}
        credentialsStatus={credentialsStatus}
        providers={providers}
        providerTemplates={providerTemplates}
        availableTerminals={availableTerminals}
        sessionGroups={sessionGroups}
        clientRef={clientRef}
        onPatchSettings={handlePatchSettings}
        onSyncProviders={(res) => {
          setSettings(res.settings);
          setSettingsRevision(res.revision);
          setProviders(res.providers);
          setCredentialsStatus(res.credentialsStatus);
        }}
        onRefreshProviders={setProviders}
        onRefreshTerminals={refreshTerminals}
        activeSessionId={activeSessionId}
        loadingSessionId={loadingSessionId}
        draftWorkspacePath={draftWorkspacePath}
        selectedWorkspacePath={selectedWorkspacePath}
        onSelectWorkspace={(wsPath) => {
          setSelectedWorkspacePath(wsPath);
          if (!activeSessionIdRef.current) {
            setDraftWorkspacePath(wsPath);
          }
        }}
        activeMeta={activeMeta}
        activeBuffer={activeBuffer}
        loadingOlderHistory={loadingOlderHistory}
        updateState={updateState}
        onDownloadUpdate={() => {
          void window.liteAgentElectron?.downloadUpdate?.();
        }}
        onInstallUpdate={() => {
          void window.liteAgentElectron?.installUpdate?.();
        }}
        onLoadOlderHistory={loadOlderHistory}
        onLoadSession={loadSession}
        onEnterDraft={(wsPath) => {
          loadSeqRef.current += 1;
          setLoadingSessionId(null);
          setActiveSessionId(null);
          setActiveMeta(null);
          const nextWs = wsPath ?? null;
          setDraftWorkspacePath(nextWs);
          setSelectedWorkspacePath(nextWs);
        }}
        onResetSessionState={() => {
          loadSeqRef.current += 1;
          setLoadingSessionId(null);
          setActiveSessionId(null);
          setActiveMeta(null);
          setDraftWorkspacePath(null);
        }}
        onMarkOptimisticRunning={handleMarkOptimisticRunning}
        onUpdateActiveMeta={(meta) => {
          metaCacheRef.current.set(meta.id, meta);
          setActiveMeta(meta);
        }}
        onSetSessionDirect={(meta, evs, proj, live, isRunning, tailMeta) => {
          metaCacheRef.current.set(meta.id, meta);
          setLoadingSessionId(null);
          setDraftWorkspacePath(null);
          setSelectedWorkspacePath(meta.workspacePath ?? null);
          setActiveSessionId(meta.id);
          setActiveMeta(meta);
          hydrateSessionBuffer(meta.id, evs, proj, live, isRunning, tailMeta);
        }}
      />
        </ActivePopoverProvider>
      </I18nProvider>
    </ErrorBoundary>
  );
};
