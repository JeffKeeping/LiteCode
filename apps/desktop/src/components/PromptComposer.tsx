import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Paperclip,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  AttachmentMeta,
  InboxQueueState,
  PermissionPreset,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
  TodoItem,
  TokenMeterState,
} from '../types';
import { CompositeStatusTrigger } from './CompositeStatusTrigger';
import { ContextUsageRing } from './ContextUsageRing';
import { FloatingTodoBar } from './FloatingTodoBar';
import {
  BrandFolderIcon,
  BrandShieldFullIcon,
  BrandShieldReviewIcon,
} from './BrandIcons';

export interface ComposerDraftOverride {
  seq: number;
  text: string;
}

interface PromptComposerProps {
  centered: boolean;
  running: boolean;
  workspacePath: string | null;
  permissionPreset: PermissionPreset;
  tokenMeter?: TokenMeterState | null;
  todos?: TodoItem[];
  draftOverride?: ComposerDraftOverride | null;
  onConsumeDraftOverride?: () => void;
  providers: ProviderRouteConfig[];
  activeProviderId: ProviderId | null;
  activeModelId: string | null;
  reasoningEffort: ReasoningEffort;
  multiAgentEnabled: boolean;
  activeSubagentCount: number;
  inbox: InboxQueueState;
  guardError: string | null;
  onDismissGuardError: () => void;
  onSubmit: (text: string, attachments: AttachmentMeta[], mode: 'auto' | 'followup' | 'steer') => void;
  onCancel: () => void;
  onCancelQueued: (id: string) => void;
  onUploadAttachment: (file: File) => Promise<AttachmentMeta>;
  onSelectWorkspace: (path: string | null) => void;
  onSelectPermissionPreset: (preset: 'review' | 'full') => void;
  onSelectModel: (providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onToggleMultiAgent: (enabled: boolean) => void;
  onScanProvider: (providerId: ProviderId) => Promise<void>;
  onOpenModelSettings: () => void;
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  centered,
  running,
  workspacePath,
  permissionPreset,
  tokenMeter,
  todos,
  draftOverride,
  onConsumeDraftOverride,
  providers,
  activeProviderId,
  activeModelId,
  reasoningEffort,
  multiAgentEnabled,
  activeSubagentCount,
  inbox,
  guardError,
  onDismissGuardError,
  onSubmit,
  onCancel,
  onCancelQueued,
  onUploadAttachment,
  onSelectWorkspace,
  onSelectPermissionPreset,
  onSelectModel,
  onSelectEffort,
  onToggleMultiAgent,
  onScanProvider,
  onOpenModelSettings,
}) => {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([]);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [wsPopoverOpen, setWsPopoverOpen] = useState(false);
  const [wsInput, setWsInput] = useState(workspacePath ?? '');
  const [dragActive, setDragActive] = useState(false);
  const permRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setWsInput(workspacePath ?? '');
  }, [workspacePath]);

  // Item 6: Support refilling the composer when the user clicks "Edit" on a past user bubble
  useEffect(() => {
    if (!draftOverride) return;
    setText(draftOverride.text);
    onConsumeDraftOverride?.();
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.style.height = 'auto';
      el.style.height = `${Math.min(220, el.scrollHeight)}px`;
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }, [draftOverride, onConsumeDraftOverride]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (permRef.current && !permRef.current.contains(e.target as Node)) setPermMenuOpen(false);
      if (wsRef.current && !wsRef.current.contains(e.target as Node)) setWsPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const hasValidModel = Boolean(
    activeProviderId &&
      activeModelId &&
      providers.some((p) => p.id === activeProviderId && p.models.some((m) => m.id === activeModelId))
  );

  const handleSend = (mode: 'auto' | 'followup' | 'steer' = 'auto') => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    if (!hasValidModel) {
      onSubmit(trimmed, attachments, mode);
      return;
    }
    onSubmit(trimmed, attachments, mode);
    setText('');
    setAttachments([]);
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
  };

  const handleUploadFiles = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      try {
        const meta = await onUploadAttachment(file);
        setAttachments((prev) => [...prev, meta]);
      } catch {
        // ignore upload error
      }
    }
  };

  const handleChooseWorkspaceFolder = async () => {
    if (window.liteAgentElectron) {
      const picked = await window.liteAgentElectron.selectFolder();
      if (picked) {
        onSelectWorkspace(picked);
        setWsPopoverOpen(false);
      }
      return;
    }
    setWsPopoverOpen((v) => !v);
  };

  const folderLabel = workspacePath
    ? workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspacePath
    : t('noFolder');

  const queuedItems = [
    ...inbox.steer.map((m) => ({ ...m, kind: 'steer' as const })),
    ...inbox.followup.map((m) => ({ ...m, kind: 'followup' as const })),
  ];

  const canSubmit = text.trim().length > 0 || attachments.length > 0;

  return (
    <div className={`composer-dock ${centered ? 'centered' : ''}`}>
      {guardError && (
        <div className="composer-guard-alert" role="alert">
          <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <AlertCircle size={15} strokeWidth={1.7} />
            <span>{guardError}</span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn-pill-primary"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => {
                onDismissGuardError();
                onOpenModelSettings();
              }}
            >
              {t('goConfigureModel')}
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24, color: 'inherit' }}
              onClick={onDismissGuardError}
              aria-label={t('close')}
            >
              <X size={13} strokeWidth={1.7} />
            </button>
          </div>
        </div>
      )}

      {queuedItems.length > 0 && (
        <div className="queued-pills">
          {queuedItems.map((q) => (
            <span className="queued-pill" key={q.id}>
              <span>
                {q.kind === 'steer' ? t('queuedSteer') : t('queuedFollowup')}: {q.text.slice(0, 32)}
              </span>
              <button
                type="button"
                aria-label={t('cancelQueued')}
                onClick={() => onCancelQueued(q.id)}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Round-5 Item 1: Floating Contextual Todo Bar directly above Prompt Composer */}
      <FloatingTodoBar todos={todos ?? []} />

      {/* Items 4 & 5: Sunken Unified Omni-Input Card — External toolbar eliminated; all controls cohesive inside */}
      <div
        className={`omni-input-card ${dragActive ? 'drag-active' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            setDragActive(true);
          }
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer?.files?.length) {
            void handleUploadFiles(e.dataTransfer.files);
          }
        }}
      >
        {attachments.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {attachments.map((att) => (
              <span className="pill-chip" key={att.id}>
                <Paperclip size={12} strokeWidth={1.5} />
                <span>{att.name}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                >
                  <X size={11} strokeWidth={1.7} />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="omni-textarea"
          rows={centered ? 2 : 1}
          placeholder={running ? t('composerRunningPlaceholder') : t('composerPlaceholder')}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (guardError) onDismissGuardError();
            e.target.style.height = 'auto';
            e.target.style.height = `${Math.min(220, e.target.scrollHeight)}px`;
          }}
          onPaste={(e) => {
            const files = e.clipboardData?.files;
            if (files && files.length > 0) {
              void handleUploadFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSend(running && e.altKey ? 'steer' : 'auto');
            }
          }}
        />

        {/* Round-5 Item 2: Cohesive Inner Footer Bar:
            Left: Workspace Selector + Permission Pill
            Right: Circular Context Ring + Model Selector + Steer / Stop / Submit */}
        <div className="omni-footer-row">
          <div className="omni-footer-left">
            {/* Workspace Selector migrated into inner left */}
            <div style={{ position: 'relative' }} ref={wsRef}>
              <button
                type="button"
                className={`ghost-dropdown-btn inner-control ${wsPopoverOpen ? 'open' : ''}`}
                onClick={() => void handleChooseWorkspaceFolder()}
                title={workspacePath ?? t('workspaceTitle')}
              >
                <BrandFolderIcon size={15} />
                <span className="inner-control-label">{folderLabel}</span>
                <ChevronDown size={13} strokeWidth={1.5} />
              </button>

              {wsPopoverOpen && (
                <div className="cascading-root-popover" style={{ minWidth: 300, padding: 10 }}>
                  <div className="muted-note" style={{ marginBottom: 6 }}>
                    {t('workspaceTitle')}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      className="soft-filled-input"
                      style={{ width: '100%', height: 30 }}
                      placeholder={t('workspacePlaceholder')}
                      value={wsInput}
                      onChange={(e) => setWsInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          onSelectWorkspace(wsInput.trim() || null);
                          setWsPopoverOpen(false);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn-pill-primary"
                      onClick={() => {
                        onSelectWorkspace(wsInput.trim() || null);
                        setWsPopoverOpen(false);
                      }}
                    >
                      {t('confirm')}
                    </button>
                  </div>
                  {workspacePath && (
                    <button
                      type="button"
                      className="popover-item"
                      style={{ marginTop: 6 }}
                      onClick={() => {
                        onSelectWorkspace(null);
                        setWsPopoverOpen(false);
                      }}
                    >
                      <span>{t('clearWorkspace')}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Permission Mode Capsule migrated directly to the right of Workspace Selector */}
            <div className="mode-chip-wrap" ref={permRef}>
              <button
                type="button"
                className={`mode-chip inner-perm-chip ${permissionPreset === 'full' ? 'full' : ''}`}
                onClick={() => setPermMenuOpen((v) => !v)}
              >
                {permissionPreset === 'full' ? (
                  <BrandShieldFullIcon size={14} strokeWidth={1.65} />
                ) : (
                  <BrandShieldReviewIcon size={14} strokeWidth={1.65} />
                )}
                <span>
                  {permissionPreset === 'full' ? t('permissionFull') : t('permissionReview')}
                </span>
                <ChevronDown
                  size={13}
                  strokeWidth={1.5}
                  className={`caret-rotate ${permMenuOpen ? 'inverted' : ''}`}
                />
              </button>

              {permMenuOpen && (
                <div
                  className="cascading-root-popover"
                  style={{ left: 0, right: 'auto', minWidth: 164 }}
                  role="menu"
                >
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => {
                      onSelectPermissionPreset('review');
                      setPermMenuOpen(false);
                    }}
                  >
                    <span>{t('permissionReview')}</span>
                    {permissionPreset === 'review' && <Check size={14} strokeWidth={2} />}
                  </button>
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => {
                      onSelectPermissionPreset('full');
                      setPermMenuOpen(false);
                    }}
                  >
                    <span>{t('permissionFull')}</span>
                    {permissionPreset === 'full' && <Check size={14} strokeWidth={2} />}
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="omni-footer-right">
            <ContextUsageRing tokenMeter={tokenMeter} />

            <CompositeStatusTrigger
              providers={providers}
              activeProviderId={activeProviderId}
              activeModelId={activeModelId}
              reasoningEffort={reasoningEffort}
              multiAgentEnabled={multiAgentEnabled}
              activeSubagentCount={activeSubagentCount}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onToggleMultiAgent={onToggleMultiAgent}
              onScanProvider={onScanProvider}
              onOpenModelSettings={onOpenModelSettings}
            />

            {running && canSubmit && (
              <button
                type="button"
                className="btn-pill-secondary"
                onClick={() => handleSend('steer')}
              >
                {t('steerNow')}
              </button>
            )}

            {running && !canSubmit ? (
              <button
                type="button"
                className="submit-icon-btn stop"
                title={t('stopRun')}
                aria-label={t('stopRun')}
                onClick={onCancel}
              >
                <Square size={13} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                className="submit-icon-btn"
                disabled={!canSubmit}
                title={t('send')}
                aria-label={t('send')}
                onClick={() => handleSend(running ? 'followup' : 'auto')}
              >
                <ArrowUp size={16} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
