import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, Copy, Pencil, Undo2 } from 'lucide-react';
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
import { BrandTimerIcon } from './components/BrandIcons';
import { Sidebar } from './components/Sidebar';
import { TitleBar } from './components/TitleBar';
import { PromptComposer, type ComposerDraftOverride } from './components/PromptComposer';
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
  thinking: string;
  text: string;
}

const EMPTY_BUFFER: SessionClientBuffer = {
  events: [],
  projection: null,
  running: false,
  startedAt: null,
  lastDurationMs: null,
  thinking: '',
  text: '',
};

function formatElapsedTabular(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

/* Bug #3: Pinned Execution Timer anchored directly below conversation content */
const PinnedExecutionTimer: React.FC<{
  running: boolean;
  startedAt: number | null;
  lastDurationMs: number | null;
}> = ({ running, startedAt, lastDurationMs }) => {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [running, startedAt]);

  if (running && startedAt) {
    const elapsed = Math.max(0, now - startedAt);
    return (
      <div className="conversation-timer-row active" aria-live="off">
        <span className="timeline-live-dot" />
        <BrandTimerIcon size={12.5} strokeWidth={1.65} />
        <span>{t('timerElapsed')}</span>
        <span className="timer-digits">{formatElapsedTabular(elapsed)}</span>
      </div>
    );
  }

  if (lastDurationMs !== null && lastDurationMs > 0) {
    return (
      <div className="conversation-timer-row">
        <BrandTimerIcon size={12.5} strokeWidth={1.65} />
        <span>{t('timerFinished')}</span>
        <span className="timer-digits">{formatElapsedTabular(lastDurationMs)}</span>
      </div>
    );
  }

  return null;
};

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

const SignInDialog: React.FC<{
  open: boolean;
  onCancel: () => void;
  onSubmit: (name: string, email: string) => void;
}> = ({ open, onCancel, onSubmit }) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');

  if (!open) return null;

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={t('signInTitle')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <form
        className="alert-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          const cleanName = name.trim();
          if (!cleanName) return;
          onSubmit(cleanName, email.trim());
          setName('');
          setEmail('');
        }}
      >
        <h3 className="alert-dialog-title">{t('signInTitle')}</h3>
        <div className="well-field">
          <label className="well-field-label">{t('signInNameLabel')}</label>
          <input
            type="text"
            className="soft-filled-input"
            style={{ width: '100%' }}
            placeholder={t('signInNamePlaceholder')}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        <div className="well-field">
          <label className="well-field-label">{t('signInEmailLabel')}</label>
          <input
            type="email"
            className="soft-filled-input"
            style={{ width: '100%' }}
            placeholder={t('signInEmailPlaceholder')}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="alert-dialog-footer">
          <button type="button" className="btn-outline" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button
            type="submit"
            className="btn-pill-primary"
            style={{ height: 32, padding: '0 16px' }}
            disabled={!name.trim()}
          >
            {t('signInConfirm')}
          </button>
        </div>
      </form>
    </div>
  );
};

/* Item 6: User message bubble with smooth hover-triggered Copy / Edit / Recall micro-toolbar below */
const UserMessageRow: React.FC<{
  eventId: string;
  text: string;
  disabled?: boolean;
  onEdit: (eventId: string, text: string) => void;
  onRecall: (eventId: string) => void;
}> = React.memo(({ eventId, text, disabled, onEdit, onRecall }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="msg-row user">
      <div className="user-msg-group">
        <div className="msg-user-bubble">{text}</div>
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
            onClick={() => onEdit(eventId, text)}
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

type ConversationSegment =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'timeline'; id: string; items: TimelineStepItem[] }
  | { kind: 'assistant_text'; id: string; text: string; interrupted?: boolean };

/**
 * Groups persisted events + active session live stream into clean chronological segments:
 * User messages, Structured Execution Timelines (Thinking / Read / Command / Edit), and Markdown responses.
 */
function buildConversationSegments(
  events: readonly SessionEvent[],
  liveThinking: string,
  liveText: string,
  showThinking: boolean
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

  const flushTimeline = (idSeed: string) => {
    if (pendingTimeline.length > 0) {
      segments.push({ kind: 'timeline', id: `tl_${idSeed}`, items: pendingTimeline });
      pendingTimeline = [];
    }
  };

  for (const ev of safeEvents) {
    if (!ev || !ev.payload) continue;
    if (ev.type === 'user/message' && ev.source !== 'plugin' && ev.source !== 'system') {
      flushTimeline(ev.id);
      segments.push({
        kind: 'user',
        id: ev.id,
        text: String(ev.payload.text ?? ev.payload.content ?? ''),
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
        flushTimeline(ev.id);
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
  flushTimeline('tail');

  if (typeof liveText === 'string' && liveText.trim()) {
    segments.push({
      kind: 'assistant_text',
      id: 'live_text',
      text: liveText,
    });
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
  activeMeta,
  activeBuffer,
  onLoadSession,
  onResetSessionState,
  onUpdateActiveMeta,
  onSetSessionDirect,
}) => {
  const { t } = useI18n();
  const heroHeadline = useRotatingHeroHeadline(settings.account.language);

  // Item 3: Smart Auto-Scroll / Scroll Detach refs & state
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const isPinnedToBottomRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const [activeView, setActiveView] = useState<'tasks' | 'memory'>('tasks');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId>('account');
  const [signInOpen, setSignInOpen] = useState(false);
  const [deleteImpact, setDeleteImpact] = useState<SessionDeleteImpact | null>(null);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffDrawerTarget | null>(null);
  const [draftOverride, setDraftOverride] = useState<ComposerDraftOverride | null>(null);
  const [recalling, setRecalling] = useState(false);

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
    async (eventId: string, refillText?: string) => {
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
          setDraftOverride({ seq: Date.now(), text: refillText });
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
        setSettingsInitialSection('account');
        setSettingsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (settingsOpen) {
      onRefreshTerminals();
    }
  }, [settingsOpen, onRefreshTerminals]);

  // Re-engage auto-scroll and dismiss stale right drawers when switching sessions
  useEffect(() => {
    isPinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
    setDiffTarget(null);
    setPreviewFile(null);
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSessionId]);

  // Smart Auto-Scroll: ONLY follow new tokens when viewport is pinned at bottom!
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (isPinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeBuffer.events.length, activeBuffer.text, activeBuffer.thinking]);

  const handleScrollViewport = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= 28) {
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
    // Immediate scroll detach on any upward user wheel gesture
    if (e.deltaY < 0 && isPinnedToBottomRef.current) {
      const el = scrollContainerRef.current;
      if (el && el.scrollHeight > el.clientHeight + 20) {
        isPinnedToBottomRef.current = false;
        setShowJumpToBottom(true);
      }
    }
  };

  const jumpToBottom = () => {
    const el = scrollContainerRef.current;
    isPinnedToBottomRef.current = true;
    setShowJumpToBottom(false);
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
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

  const handleNewTask = useCallback(async () => {
    setActiveView('tasks');
    setGuardError(null);
    const client = clientRef.current;
    if (!client) {
      onResetSessionState();
      return;
    }
    const created = (await client.call('session.create', {
      workspacePath: null,
      reuseBlank: true,
    })) as SessionMetadata;
    await onLoadSession(created.id);
  }, [clientRef, onLoadSession, onResetSessionState]);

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

  const handleUploadAttachment = useCallback(
    async (file: File): Promise<AttachmentMeta> => {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
      const base64 = btoa(binary);
      return clientRef.current!.call('session.uploadAttachment', {
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64,
      });
    },
    [clientRef]
  );

  const handleSelectWorkspace = useCallback(
    async (workspacePath: string | null) => {
      const client = clientRef.current;
      if (!client) return;
      const sid = await ensureActiveSession();
      const updated = await client.call('session.setWorkspace', { sessionId: sid, workspacePath });
      onUpdateActiveMeta(updated);
    },
    [clientRef, ensureActiveSession, onUpdateActiveMeta]
  );

  const handleSelectPermissionPreset = useCallback(
    async (preset: 'review' | 'full') => {
      const client = clientRef.current;
      if (!client) return;
      const sid = await ensureActiveSession();
      await client.call('permissions.setPreset', { sessionId: sid, preset });
    },
    [clientRef, ensureActiveSession]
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
        settings.appearance.showThinkingProcess
      ),
    [
      activeBuffer.events,
      activeBuffer.thinking,
      activeBuffer.text,
      settings.appearance.showThinkingProcess,
    ]
  );

  const isEmptyConversation = segments.length === 0 && !activeBuffer.running;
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
      workspacePath={activeMeta?.workspacePath ?? null}
      permissionPreset={permView?.preset ?? settings.permissions.defaultPreset}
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
      onUploadAttachment={handleUploadAttachment}
      onSelectWorkspace={(p) => void handleSelectWorkspace(p)}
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
        activeSessionId={activeSessionId}
        onNewTask={() => void handleNewTask()}
        onSelectSession={(id) => void onLoadSession(id)}
        onRequestDeleteSession={(id) => void handleRequestDeleteSession(id)}
        onSearchSessions={async (query): Promise<SearchHit[]> => {
          if (!clientRef.current) return [];
          return clientRef.current.call('session.search', {
            query,
            activeSessionId: activeSessionId ?? undefined,
          });
        }}
        settings={settings}
        onPatchSettings={onPatchSettings}
        onOpenSettings={() => {
          setSettingsInitialSection('account');
          setSettingsOpen(true);
        }}
        onOpenSignIn={() => setSignInOpen(true)}
        onSignOut={() => {
          onPatchSettings({
            account: {
              ...settings.account,
              signedIn: false,
              displayName: '',
              callUserAs: '',
              email: '',
              avatarInitials: '',
            },
          });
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
                    <ErrorBoundary compact>
                      {segments.map((seg) => {
                        if (seg.kind === 'user') {
                          return (
                            <UserMessageRow
                              key={seg.id}
                              eventId={seg.id}
                              text={seg.text}
                              disabled={recalling}
                              onEdit={(id, txt) => void handleRecallMessage(id, txt)}
                              onRecall={(id) => void handleRecallMessage(id)}
                            />
                          );
                        }

                        if (seg.kind === 'timeline') {
                          return (
                            <div className="msg-row" key={seg.id}>
                              <ExecutionTimeline
                                items={seg.items}
                                onOpenFilePreview={(p) => void handleOpenFilePreview(p)}
                                onOpenDiffDrawer={handleOpenDiffDrawer}
                              />
                            </div>
                          );
                        }

                        return (
                          <div className="msg-row" key={seg.id}>
                            <div className="msg-assistant">
                              <ErrorBoundary compact>
                                <MarkdownRenderer
                                  text={seg.text}
                                  onOpenFilePreview={(p) => void handleOpenFilePreview(p)}
                                />
                              </ErrorBoundary>
                            </div>
                            {seg.interrupted && (
                              <span className="muted-note">[{t('interruptedNote')}]</span>
                            )}
                          </div>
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

                    {/* Bug #3: Pinned Execution Timer right below conversation content */}
                    <PinnedExecutionTimer
                      running={activeBuffer.running}
                      startedAt={activeBuffer.startedAt}
                      lastDurationMs={activeBuffer.lastDurationMs}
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

      <SignInDialog
        open={signInOpen}
        onCancel={() => setSignInOpen(false)}
        onSubmit={(name, email) => {
          onPatchSettings({
            account: {
              ...settings.account,
              signedIn: true,
              displayName: name,
              callUserAs: name,
              email,
              avatarInitials: name.slice(0, 1).toUpperCase(),
            },
          });
          setSignInOpen(false);
        }}
      />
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

  // Item 2: Session-Scoped State Store (never loses streaming reasoning/text when switching sessions!)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const [activeMeta, setActiveMeta] = useState<SessionMetadata | null>(null);
  const [buffersBySession, setBuffersBySession] = useState<Record<string, SessionClientBuffer>>({});

  // P0 Bug #1: 50ms frame-coalesced stream accumulator so background burst frames never OOM or crash React
  const pendingDeltasRef = useRef<Map<string, { thinking: string; text: string }>>(new Map());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastVisibilitySyncRef = useRef<number>(0);

  const flushPendingDeltas = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (pendingDeltasRef.current.size === 0) return;
    const batch = Array.from(pendingDeltasRef.current.entries());
    pendingDeltasRef.current.clear();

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
  }, []);

  useEffect(() => {
    const resolvedTheme =
      settings.appearance.theme === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : settings.appearance.theme;
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    document.documentElement.setAttribute('data-font-size', settings.appearance.fontSize);
  }, [settings.appearance.theme, settings.appearance.fontSize]);

  const hydrateSessionBuffer = useCallback(
    (
      sessionId: string,
      evs: SessionEvent[],
      proj: ProjectionSnapshot | null,
      live: LiveSessionStream | null,
      isRunning: boolean
    ) => {
      setBuffersBySession((prev) => {
        const existing = prev[sessionId];
        // Preserve full accumulated thinking/text without losing any chars received during RPC transit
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
        return {
          ...prev,
          [sessionId]: {
            events: evs,
            projection: proj,
            running: isRunning,
            startedAt: isRunning ? (live?.startedAt ?? existing?.startedAt ?? Date.now()) : null,
            lastDurationMs: persistedDuration,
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
      setActiveSessionId(sessionId);
      const detail = await client.call('session.get', { sessionId });
      setActiveMeta(detail.metadata);
      hydrateSessionBuffer(
        sessionId,
        detail.events ?? [],
        detail.projection ?? null,
        detail.liveStream ?? null,
        Boolean(detail.running)
      );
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
      if (isConn) {
        void bootstrap(client).catch(() => {});
      }
    });

    // Always route push events into their session-scoped buffer even when viewing another session!
    const unsubPush = client.onPush((msg: any) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'sessions/changed' && Array.isArray(msg.groups)) {
        setSessionGroups(msg.groups);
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
          flushPendingDeltas();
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
          const startedFromStart =
            isTurnStart && typeof msg.event.payload?.startedAt === 'number'
              ? msg.event.payload.startedAt
              : cur.startedAt;
          return {
            ...prev,
            [sid]: {
              ...cur,
              events: nextEvents,
              startedAt: isTurnEnd ? null : startedFromStart,
              lastDurationMs: durationFromEnd,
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
          if (!flushTimerRef.current) {
            flushTimerRef.current = setTimeout(flushPendingDeltas, 50);
          }
        } else if (ev.type === 'text_delta' && typeof ev.text === 'string' && ev.text.length > 0) {
          const slot = pendingDeltasRef.current.get(sid) ?? { thinking: '', text: '' };
          slot.text += ev.text;
          pendingDeltasRef.current.set(sid, slot);
          if (!flushTimerRef.current) {
            flushTimerRef.current = setTimeout(flushPendingDeltas, 50);
          }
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

    // P0 Bug #1: Safe background-to-foreground visibility/focus resync
    const syncActiveOnResume = () => {
      flushPendingDeltas();
      if (document.visibilityState === 'hidden') return;
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      const now = Date.now();
      if (now - lastVisibilitySyncRef.current < 1500) return;
      lastVisibilitySyncRef.current = now;
      void client
        .call('session.get', { sessionId: sid })
        .then((detail) => {
          if (activeSessionIdRef.current !== sid || !detail?.metadata) return;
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
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      pendingDeltasRef.current.clear();
      unsubStatus();
      unsubPush();
      client.close();
    };
  }, [bootstrap, flushPendingDeltas, hydrateSessionBuffer]);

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
        activeMeta={activeMeta}
        activeBuffer={activeBuffer}
        onLoadSession={loadSession}
        onResetSessionState={() => {
          setActiveSessionId(null);
          setActiveMeta(null);
        }}
        onUpdateActiveMeta={setActiveMeta}
        onSetSessionDirect={(meta, evs, proj, live, isRunning) => {
          setActiveSessionId(meta.id);
          setActiveMeta(meta);
          hydrateSessionBuffer(meta.id, evs, proj, live, isRunning);
        }}
      />
      </I18nProvider>
    </ErrorBoundary>
  );
};
