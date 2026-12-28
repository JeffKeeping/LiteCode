import React, { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, Copy, Loader2, Pencil, Play, Undo2 } from 'lucide-react';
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
  StreamingEditState,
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
} from './components/PromptComposer';
import { MediaLightbox, type LightboxMediaItem } from './components/MediaLightbox';
import { ApprovalCard } from './components/ToolCards';
import { ExecutionTimeline, type TimelineStepItem } from './components/ExecutionTimeline';
import {
  ChangedFilesSummaryCard,
  type ChangedFileEntry,
} from './components/ChangedFilesSummaryCard';
import { VirtualizedFeed, type VirtualizedFeedHandle } from './components/VirtualizedFeed';
import { cancelSmoothScroll, smoothScrollTo } from './utils/smoothScroll';
import { FloatingTurnMinimap } from './components/FloatingTurnMinimap';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { InspectorPane } from './components/InspectorPane';
import {
  countUnifiedDiffLines,
  DiffInspectorDrawer,
  type DiffDrawerTarget,
} from './components/DiffInspectorDrawer';
import { SettingsModal, type SettingsSectionId } from './components/SettingsModal';
import { ToastHost, type ToastItem } from './components/ToastHost';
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
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
  thinking: string;
  text: string;
  streamingEdits?: Record<string, StreamingEditState>;
}

const EMPTY_BUFFER: SessionClientBuffer = {
  events: [],
  hasMoreBefore: false,
  oldestSeq: 0,
  turnOutline: [],
  turnOutlineComplete: true,
  projection: null,
  running: false,
  startedAt: null,
  lastDurationMs: null,
  tokensPerSec: null,
  thinking: '',
  text: '',
  streamingEdits: undefined,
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

/* Bug #3 & Round-9 Item 6 & Round-15 Item 4: Pinned Borderless Execution Timer + 5s Throttled Throughput */
const PinnedExecutionTimer: React.FC<{
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
  tokensPerSec: number | null;
}> = React.memo(({ running, startedAt, lastDurationMs, tokensPerSec }) => {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const [displayedTps, setDisplayedTps] = useState<number | null>(tokensPerSec);
  const lastTpsDisplayAtRef = useRef<number>(0);

  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 250);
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
  deleting: boolean;
  onCancel: () => void;
  onConfirm: (sessionId: string) => void;
}> = ({ impact, deleting, onCancel, onConfirm }) => {
  const { t } = useI18n();
  const [renderedImpact, setRenderedImpact] = useState<SessionDeleteImpact | null>(impact);
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (impact) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setClosing(false);
      setRenderedImpact(impact);
    } else if (renderedImpact) {
      setClosing(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setRenderedImpact(null);
        setClosing(false);
      }, 145);
    }
  }, [impact, renderedImpact]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!renderedImpact) return null;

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
      data-state={closing ? 'closing' : 'open'}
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
          {renderedImpact.files.length === 0 ? (
            <div className="muted-note">{t('deleteDialogNoFiles')}</div>
          ) : (
            renderedImpact.files.map((f) => (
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
            onClick={() => onConfirm(renderedImpact.sessionId)}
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
  disabled?: boolean;
  freshLaunch?: boolean;
  onEdit: (eventId: string, text: string, attachments?: AttachmentMeta[]) => void;
  onRecall: (eventId: string) => void;
  onCopied?: () => void;
  onOpenFilePreview: (filePath: string) => void;
  onOpenMediaLightbox: (item: LightboxMediaItem) => void;
}> = React.memo(({ eventId, text, attachments, disabled, freshLaunch, onEdit, onRecall, onCopied, onOpenFilePreview, onOpenMediaLightbox }) => {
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
      onCopied?.();
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className={`msg-row user ${freshLaunch ? 'fresh-launch' : ''}`} data-turn-id={eventId}>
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
  streaming?: boolean;
  onOpenFilePreview: (filePath: string) => void;
}> = React.memo(({ text, interrupted, streaming, onOpenFilePreview }) => {
  const { t } = useI18n();
  return (
    <div className="msg-row">
      <div className={`msg-assistant ${streaming ? 'streaming' : ''}`}>
        <ErrorBoundary compact>
          <MarkdownRenderer text={text} onOpenFilePreview={onOpenFilePreview} />
        </ErrorBoundary>
      </div>
      {interrupted && <span className="muted-note">[{t('interruptedNote')}]</span>}
    </div>
  );
});

type ConversationSegment =
  | { kind: 'user'; id: string; turnId: string; text: string; attachments?: AttachmentMeta[] }
  | { kind: 'timeline'; id: string; turnId: string; items: TimelineStepItem[]; isActiveTurnTail?: boolean }
  | { kind: 'assistant_text'; id: string; turnId: string; text: string; interrupted?: boolean; streaming?: boolean }
  | { kind: 'changed_files'; id: string; turnId: string; files: ChangedFileEntry[] };

function splitDisplayPath(rawPath: string): { fileName: string; dirPath: string } {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { fileName: normalized, dirPath: '' };
  return {
    fileName: normalized.slice(idx + 1) || normalized,
    dirPath: normalized.slice(0, idx),
  };
}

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
  sessionRunning: boolean,
  streamingEdits?: Record<string, StreamingEditState>
): ConversationSegment[] {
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
      });
    } else if (ev.type === 'tool/call') {
      const callId = String(ev.payload.toolCallId ?? '');
      const toolName = String(ev.payload.toolName ?? '');
      const resEv = toolResultsByCallId.get(callId);
      const liveEdit = !resEv && callId ? streamingEdits?.[callId] : undefined;
      pendingTimeline.push({
        id: callId ? `tool_call_${callId}` : `tool_${ev.id}`,
        kind: 'tool',
        toolName,
        args: ev.payload.args,
        callCard: ev.payload.callCard,
        resultCard: resEv?.payload?.resultCard,
        pending: !resEv,
        liveBytesWritten: liveEdit?.bytesWritten,
        liveAddedLines: liveEdit?.addedLines,
        liveRemovedLines: liveEdit?.removedLines,
        liveCreated: liveEdit?.created,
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
          const exactCounts =
            !isDeferred && (beforeStr.length > 0 || afterStr.length > 0)
              ? countUnifiedDiffLines(beforeStr, afterStr)
              : null;
          const added =
            exactCounts !== null
              ? exactCounts.added
              : typeof rc.addedLines === 'number'
                ? rc.addedLines
                : afterStr
                  ? afterStr.split(/\r?\n/).length
                  : 0;
          const removed =
            exactCounts !== null
              ? exactCounts.removed
              : typeof rc.removedLines === 'number'
                ? rc.removedLines
                : beforeStr
                  ? beforeStr.split(/\r?\n/).length
                  : 0;
          const isCreatedOp = Boolean(rc.meta?.created) || toolName === 'create_file';
          const prevEntry = turnChangedFiles.get(rawPath);
          if (prevEntry) {
            if (prevEntry.createdFirst) {
              // File was created earlier in this same turn and subsequently edited:
              // show the latest edit window (before -> after) so deleted lines & counts match 100%!
              prevEntry.before = beforeStr;
              prevEntry.after = afterStr;
              prevEntry.addedLines = added;
              prevEntry.removedLines = removed;
              prevEntry.deferredDiffEventId = resultEventId;
              prevEntry.beforeDiffEventId = resultEventId;
              prevEntry.needsHydration = isDeferred;
            } else {
              // Existing file modified multiple times in this turn:
              // compare turn-initial before (firstEventId) against latest after (resultEventId).
              prevEntry.after = afterStr;
              prevEntry.deferredDiffEventId = resultEventId;
              prevEntry.beforeDiffEventId = prevEntry.firstEventId;
              if (prevEntry.needsHydration || isDeferred) {
                prevEntry.needsHydration = true;
                prevEntry.addedLines = added;
                prevEntry.removedLines = removed;
              } else {
                const netCounts = countUnifiedDiffLines(prevEntry.before, afterStr);
                prevEntry.addedLines = netCounts.added;
                prevEntry.removedLines = netCounts.removed;
              }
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
              needsHydration: isDeferred,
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
  // Round-15 Item 1: Immediately mount streaming file edit steps with live +xx / -xx before tool_call_complete!
  if (sessionRunning && streamingEdits) {
    const activeEntries = Object.values(streamingEdits);
    for (const edit of activeEntries) {
      if (!edit.toolCallId || persistedCallIds.has(edit.toolCallId)) continue;
      if (!edit.path) continue;
      pendingTimeline.push({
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
  flushTimeline();

  if (typeof liveText === 'string' && liveText.trim()) {
    segments.push({
      kind: 'assistant_text',
      id: `live_text_${currentTurnAnchor}`,
      turnId: currentTurnAnchor,
      text: liveText,
      streaming: true,
    });
  }

  // Only render the tail turn's Changed Files Summary Card once the turn finishes (or when non-running)
  if (!sessionRunning) {
    flushChangedFiles();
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
  activeMeta: SessionMetadata | null;
  activeBuffer: SessionClientBuffer;
  loadingOlderHistory: boolean;
  updateState: AppUpdateState | null;
  onDownloadUpdate: () => void;
  onInstallUpdate: () => void;
  onLoadOlderHistory: (options?: { turns?: number; targetSeq?: number }) => Promise<number>;
  onLoadSession: (id: string) => Promise<void>;
  onResetSessionState: () => void;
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
  activeMeta,
  activeBuffer,
  loadingOlderHistory,
  updateState,
  onDownloadUpdate,
  onInstallUpdate,
  onLoadOlderHistory,
  onLoadSession,
  onResetSessionState,
  onUpdateActiveMeta,
  onSetSessionDirect,
}) => {
  const { t } = useI18n();
  const heroHeadline = useRotatingHeroHeadline(settings.account.language);

  // Round-9 Item 2: Unified Directional Smart Scroll Detach refs & state (zero scroll fighting!)
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<VirtualizedFeedHandle>(null);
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
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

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
  const [draftOverride, setDraftOverride] = useState<ComposerDraftOverride | null>(null);
  const [recalling, setRecalling] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [heroLeaving, setHeroLeaving] = useState(false);
  const [freshLaunchTurnId, setFreshLaunchTurnId] = useState<string | null>(null);
  const pendingSendLaunchRef = useRef<number>(0);
  const conversationInnerRef = useRef<HTMLDivElement>(null);
  const permNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  // Round-13 Item 2(2): Pre-computed UI Projection Snapshot Cache (12 sessions) — zero re-folding on revisit
  const segmentsProjectionCacheRef = useRef<
    Map<
      string,
      {
        events: SessionEvent[];
        thinking: string;
        text: string;
        showThinking: boolean;
        running: boolean;
        streamingEdits?: Record<string, StreamingEditState>;
        segments: ConversationSegment[];
      }
    >
  >(new Map());

  const scheduleScrollToBottom = useCallback(() => {
    if (isProgrammaticScrollingRef.current) return;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (isProgrammaticScrollingRef.current) return;
      const el = scrollContainerRef.current;
      if (!el) return;
      if (isPinnedToBottomRef.current && Date.now() >= upwardLockUntilRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    });
  }, []);

  // Round-20 Item 4 + Round-21 Item 2: Programmatic Scroll Lock synced directly with rAF easeInOutCubic lifecycle
  const releaseProgrammaticScrollLock = useCallback(() => {
    if (programmaticScrollTimerRef.current) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
    programmaticScrollEndCleanupRef.current?.();
    programmaticScrollEndCleanupRef.current = null;
    isProgrammaticScrollingRef.current = false;
    const curEl = scrollContainerRef.current;
    if (curEl) {
      curEl.classList.remove('programmatic-scrolling');
      lastScrollTopRef.current = curEl.scrollTop;
    }
  }, []);

  const beginProgrammaticScrollLock = useCallback(
    (fallbackMs = 680) => {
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

      isProgrammaticScrollingRef.current = true;
      isPinnedToBottomRef.current = false;
      upwardLockUntilRef.current = Date.now() + Math.max(fallbackMs + 400, 1100);
      el?.classList.add('programmatic-scrolling');
      programmaticScrollTimerRef.current = setTimeout(releaseProgrammaticScrollLock, fallbackMs);
    },
    [releaseProgrammaticScrollLock]
  );

  const handleOpenDiffDrawer = useCallback(
    (target: DiffDrawerTarget) => {
      setPreviewFile(null);
      setPreviewLoading(false);
      setDiffTarget(target);
      if (
        target.deferredDiffEventId &&
        (target.needsHydration || (!target.before && !target.after)) &&
        activeSessionId &&
        clientRef.current
      ) {
        const eventId = target.deferredDiffEventId;
        const beforeEventId = target.beforeDiffEventId;
        void clientRef.current
          .call('session.getToolDiff', {
            sessionId: activeSessionId,
            eventId,
            beforeEventId: beforeEventId && beforeEventId !== eventId ? beforeEventId : undefined,
          })
          .then((res) => {
            if (!res?.found) return;
            setDiffTarget((prev) =>
              prev && prev.deferredDiffEventId === eventId
                ? {
                    ...prev,
                    before: String(res.before ?? ''),
                    after: String(res.after ?? ''),
                    addedLines: res.addedLines ?? prev.addedLines,
                    removedLines: res.removedLines ?? prev.removedLines,
                    needsHydration: false,
                  }
                : prev
            );
          })
          .catch(() => {});
      }
    },
    [activeSessionId, clientRef]
  );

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
            false,
            {
              hasMoreBefore: Boolean(res.detail.hasMoreBefore),
              oldestSeq: res.detail.oldestSeq,
              turnOutline: res.detail.turnOutline,
              turnOutlineComplete: res.detail.turnOutlineComplete ?? true,
            }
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

  // Round-13 Item 2(3) + Round-17 Item 2: Async rAF scroll-to-bottom + lightweight GPU viewport-enter on session switch
  useEffect(() => {
    isPinnedToBottomRef.current = true;
    upwardLockUntilRef.current = 0;
    pendingPrependAnchorRef.current = null;
    pendingJumpTurnIdRef.current = null;
    setJumpingTurnId(null);
    setShowJumpToBottom(false);
    setDiffTarget(null);
    setPreviewFile(null);
    setHeroLeaving(false);
    setFreshLaunchTurnId(null);
    scheduleScrollToBottom();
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
  }, [activeSessionId, scheduleScrollToBottom]);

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
    isPinnedToBottomRef.current = false;
    upwardLockUntilRef.current = Date.now() + 900;
    setShowJumpToBottom(true);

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

  // Round-9 Item 2 + Round-13 Item 2(3): Asynchronous rAF smart auto-scroll (zero synchronous layout thrashing)
  useEffect(() => {
    if (isPinnedToBottomRef.current && Date.now() >= upwardLockUntilRef.current) {
      scheduleScrollToBottom();
    }
  }, [activeBuffer.events.length, activeBuffer.text, activeBuffer.thinking, scheduleScrollToBottom]);

  const handleScrollViewport = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (isProgrammaticScrollingRef.current) {
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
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
      if (
        curTop < 80 &&
        activeBuffer.hasMoreBefore &&
        !loadingOlderHistory &&
        Date.now() >= prependCooldownUntilRef.current
      ) {
        void handleLoadOlderHistory();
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
    const el = scrollContainerRef.current;
    if (isProgrammaticScrollingRef.current && el) {
      cancelSmoothScroll(el);
      releaseProgrammaticScrollLock();
    }
    // Immediate zero-interference detach on ANY upward user wheel gesture
    if (e.deltaY < 0) {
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
    if (!el) return;
    beginProgrammaticScrollLock(680);
    smoothScrollTo(el, el.scrollHeight, {
      onEnd: (interrupted) => {
        releaseProgrammaticScrollLock();
        if (!interrupted) {
          isPinnedToBottomRef.current = true;
          setShowJumpToBottom(false);
        }
      },
    });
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
      setGuardError(null);
      setHeroLeaving(false);
      setFreshLaunchTurnId(null);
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
      if (deletingSession) return;
      setDeletingSession(true);
      try {
        // Show inline loading state briefly, then smoothly collapse row and emit top pill toast
        await new Promise((r) => setTimeout(r, 200));
        setDeleteImpact(null);
        setExitingSessionIds((prev) => ({ ...prev, [sessionId]: true }));
        await new Promise((r) => setTimeout(r, 185));
        await clientRef.current?.call('session.delete', { sessionId });
        if (sessionId === activeSessionId) {
          onResetSessionState();
        }
        pushToast('success', t('toastSessionDeleted'));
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

      setGuardError(null);
      isPinnedToBottomRef.current = true;
      setShowJumpToBottom(false);
      setHeroLeaving(true);
      pendingSendLaunchRef.current = Date.now();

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

  // Round-13 Item 2(2): Pre-computed UI Projection Cache hit avoids re-folding on revisit
  const segments = useMemo(() => {
    const cacheKey = activeSessionId ?? '__none__';
    const hit = segmentsProjectionCacheRef.current.get(cacheKey);
    if (
      hit &&
      hit.events === activeBuffer.events &&
      hit.thinking === activeBuffer.thinking &&
      hit.text === activeBuffer.text &&
      hit.showThinking === settings.appearance.showThinkingProcess &&
      hit.running === activeBuffer.running &&
      hit.streamingEdits === activeBuffer.streamingEdits
    ) {
      return hit.segments;
    }
    const computed = buildConversationSegments(
      activeBuffer.events,
      activeBuffer.thinking,
      activeBuffer.text,
      settings.appearance.showThinkingProcess,
      activeBuffer.running,
      activeBuffer.streamingEdits
    );
    segmentsProjectionCacheRef.current.set(cacheKey, {
      events: activeBuffer.events,
      thinking: activeBuffer.thinking,
      text: activeBuffer.text,
      showThinking: settings.appearance.showThinkingProcess,
      running: activeBuffer.running,
      streamingEdits: activeBuffer.streamingEdits,
      segments: computed,
    });
    if (segmentsProjectionCacheRef.current.size > 12) {
      const oldestKey = segmentsProjectionCacheRef.current.keys().next().value;
      if (oldestKey && oldestKey !== cacheKey) {
        segmentsProjectionCacheRef.current.delete(oldestKey);
      }
    }
    return computed;
  }, [
    activeSessionId,
    activeBuffer.events,
    activeBuffer.thinking,
    activeBuffer.text,
    settings.appearance.showThinkingProcess,
    activeBuffer.running,
    activeBuffer.streamingEdits,
  ]);

  const estimateSegmentHeight = useCallback((seg: ConversationSegment): number => {
    if (seg.kind === 'user') return 68;
    if (seg.kind === 'timeline') return 42;
    if (seg.kind === 'changed_files') return 56;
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
      setShowJumpToBottom(true);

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

  const renderConversationSegment = useCallback(
    (seg: ConversationSegment) => {
      if (seg.kind === 'user') {
        return (
          <UserMessageRow
            eventId={seg.id}
            text={seg.text}
            attachments={seg.attachments}
            disabled={recalling}
            freshLaunch={freshLaunchTurnId === seg.id}
            onEdit={(id, txt, atts) => void handleRecallMessage(id, txt, atts)}
            onRecall={(id) => void handleRecallMessage(id)}
            onCopied={() => pushToast('success', t('toastCopied'))}
            onOpenFilePreview={handleOpenFilePreview}
            onOpenMediaLightbox={(item) => setLightboxMedia(item)}
          />
        );
      }
      if (seg.kind === 'timeline') {
        return (
          <div className="msg-row">
            <ExecutionTimeline
              items={seg.items}
              turnRunning={Boolean(seg.isActiveTurnTail)}
              freshReply={Boolean(freshLaunchTurnId && seg.turnId === freshLaunchTurnId)}
              onOpenFilePreview={handleOpenFilePreview}
              onOpenDiffDrawer={handleOpenDiffDrawer}
              onOpenMediaLightbox={(item) => setLightboxMedia(item)}
            />
          </div>
        );
      }
      if (seg.kind === 'changed_files') {
        return (
          <div className="msg-row">
            <ChangedFilesSummaryCard
              files={seg.files}
              onOpenDiffDrawer={handleOpenDiffDrawer}
            />
          </div>
        );
      }
      return (
        <AssistantMessageRow
          text={seg.text}
          interrupted={seg.interrupted}
          streaming={seg.streaming}
          onOpenFilePreview={handleOpenFilePreview}
        />
      );
    },
    [freshLaunchTurnId, handleOpenDiffDrawer, handleOpenFilePreview, handleRecallMessage, recalling]
  );

  // Round-12 Item 3: NEVER flash empty zero-state hero while switching/loading a historical session
  const isEmptyConversation =
    !loadingSessionId &&
    segments.length === 0 &&
    !activeBuffer.running &&
    (!activeMeta || activeMeta.blank);
  const pendingApprovals = activeBuffer.projection?.values.pendingApprovals ?? [];
  const inbox: InboxQueueState = activeBuffer.projection?.values.inbox ?? {
    followup: [],
    steer: [],
  };
  const permView = activeBuffer.projection?.values.permissions;

  const openModelSettings = () => {
    setSettingsInitialSection('models');
    setSettingsOpen(true);
  };

  // Round-17 Item 4: Always keep Composer docked at bottom (centered={false}) so zero-state & chat match pixel-for-pixel!
  const composerElement = (
    <PromptComposer
      centered={false}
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
      onDropError={(msg) => setGuardError(msg)}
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
        sessionGroups={sessionGroups}
        activeSessionId={loadingSessionId ?? activeSessionId}
        exitingSessionIds={exitingSessionIds}
        onNewTask={(wsPath) => void handleNewTask(wsPath)}
        onSelectSession={(id) => void onLoadSession(id)}
        onRenameSession={(id, title) => void handleRenameSession(id, title)}
        onRequestDeleteSession={(id) => void handleRequestDeleteSession(id)}
        onOpenSessionFolder={(wsPath) => handleRevealInExplorer(wsPath)}
        onNotify={pushToast}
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
        updateState={updateState}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />

      <main className="main-column">
        <TitleBar
          title={activeMeta && !activeMeta.blank ? activeMeta.title : t('newTask')}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={() => setSidebarCollapsed(false)}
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

                {/* Round-14 Item 2 + Round-20 Item 4: Right-Edge Floating Turn Minimap (snap-back locked) */}
                <FloatingTurnMinimap
                  turns={turnOutlineItems}
                  scrollContainerRef={scrollContainerRef}
                  isProgrammaticScrollingRef={isProgrammaticScrollingRef}
                  jumpingTurnId={jumpingTurnId}
                  onJumpToTurn={handleJumpToTurn}
                />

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
        onFetchUsageAnalytics={async (): Promise<UsageAnalyticsSummary> => {
          return clientRef.current!.call('analytics.getSummary');
        }}
      />

      <DeleteSessionDialog
        impact={deleteImpact}
        deleting={deletingSession}
        onCancel={() => setDeleteImpact(null)}
        onConfirm={(id) => void handleConfirmDeleteSession(id)}
      />

      <ToastHost toasts={toasts} />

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

  // Round-13 Item 2(2): Bounded 12-Session In-Memory Projection Cache + Tail Pagination
  const MAX_CACHED_SESSIONS = 12;
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);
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

      setBuffersBySession((prev) => {
        const existing = prev[sessionId];
        const existingLastId = existing?.events[existing.events.length - 1]?.id;
        const incomingLastId = evs[evs.length - 1]?.id;
        if (
          existing &&
          !isRunning &&
          !existing.running &&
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
            running: isRunning,
            startedAt: isRunning ? (live?.startedAt ?? existing?.startedAt ?? Date.now()) : null,
            lastDurationMs: persistedDuration,
            tokensPerSec: persistedTps,
            thinking: mergedThinking,
            text: mergedText,
            streamingEdits: isRunning
              ? (live?.streamingEdits ?? existing?.streamingEdits)
              : undefined,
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

          let nextStreamingEdits = cur.streamingEdits;
          if (isTurnEnd) {
            nextStreamingEdits = undefined;
          } else if (
            msg.event.type === 'tool/result' &&
            typeof msg.event.payload?.toolCallId === 'string' &&
            cur.streamingEdits &&
            msg.event.payload.toolCallId in cur.streamingEdits
          ) {
            const copy = { ...cur.streamingEdits };
            delete copy[msg.event.payload.toolCallId];
            nextStreamingEdits = Object.keys(copy).length > 0 ? copy : undefined;
          }

          return {
            ...prev,
            [sid]: {
              ...cur,
              events: nextEvents,
              turnOutline: nextOutline,
              projection: nextProjection,
              startedAt: isTurnEnd ? null : startedFromStart,
              lastDurationMs: durationFromEnd,
              tokensPerSec: tpsFromEvent,
              thinking: clearStepStream || isTurnEnd ? '' : cur.thinking,
              text: clearStepStream || isTurnEnd ? '' : cur.text,
              streamingEdits: nextStreamingEdits,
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
        } else if (ev.type === 'tool_call_progress' && ev.toolCallId) {
          setBuffersBySession((prev) => {
            const cur = prev[sid] ?? EMPTY_BUFFER;
            return {
              ...prev,
              [sid]: {
                ...cur,
                running: true,
                streamingEdits: {
                  ...(cur.streamingEdits ?? {}),
                  [ev.toolCallId]: {
                    toolCallId: ev.toolCallId,
                    toolName: ev.toolName,
                    path: ev.path,
                    created: ev.created,
                    bytesWritten: Number(ev.bytesWritten ?? 0),
                    addedLines: Number(ev.addedLines ?? 0),
                    removedLines: Number(ev.removedLines ?? 0),
                    updatedAt: Date.now(),
                  },
                },
              },
            };
          });
        } else if (ev.type === 'throughput' && typeof ev.tokensPerSec === 'number') {
          setBuffersBySession((prev) => {
            const cur = prev[sid] ?? EMPTY_BUFFER;
            return { ...prev, [sid]: { ...cur, tokensPerSec: ev.tokensPerSec } };
          });
        } else if (ev.type === 'step_start') {
          pendingDeltasRef.current.delete(sid);
          setBuffersBySession((prev) => {
            const cur = prev[sid] ?? EMPTY_BUFFER;
            return {
              ...prev,
              [sid]: { ...cur, running: true, thinking: '', text: '', streamingEdits: undefined },
            };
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
              streamingEdits: isRunning ? cur.streamingEdits : undefined,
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
      stopSmoothSchedulers();
      pendingDeltasRef.current.clear();
      unsubStatus();
      unsubPush();
      client.close();
    };
  }, [bootstrap, fetchFullTurnOutlineIfNeeded, flushPendingDeltas, hydrateSessionBuffer, scheduleSmoothDrain, stopSmoothSchedulers]);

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
        onResetSessionState={() => {
          setLoadingSessionId(null);
          setActiveSessionId(null);
          setActiveMeta(null);
        }}
        onUpdateActiveMeta={(meta) => {
          metaCacheRef.current.set(meta.id, meta);
          setActiveMeta(meta);
        }}
        onSetSessionDirect={(meta, evs, proj, live, isRunning, tailMeta) => {
          metaCacheRef.current.set(meta.id, meta);
          setLoadingSessionId(null);
          setActiveSessionId(meta.id);
          setActiveMeta(meta);
          hydrateSessionBuffer(meta.id, evs, proj, live, isRunning, tailMeta);
        }}
      />
      </I18nProvider>
    </ErrorBoundary>
  );
};
