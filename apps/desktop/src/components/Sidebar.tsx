import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Loader2,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  BrandFolderIcon,
  BrandFolderPlusIcon,
  BrandSettingsIcon,
  BrandStepSearchIcon,
} from './BrandIcons';
import { CrispTooltip } from './CrispTooltip';
import type {
  AppUpdateState,
  SearchHit,
  SessionMetadata,
  WorkspaceSessionGroup,
} from '../types';

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  sessionGroups: WorkspaceSessionGroup[];
  activeSessionId: string | null;
  exitingSessionIds?: Record<string, boolean>;
  onNewTask: (workspacePath?: string | null) => void;
  onSelectSession: (id: string) => void;
  onRenameSession: (id: string, title: string) => void;
  onRequestDeleteSession: (id: string) => void;
  onOpenSessionFolder?: (workspacePath: string) => void;
  onNotify?: (tone: 'success' | 'info' | 'error', message: string) => void;
  onMountWorkspace: (workspacePath: string) => Promise<void>;
  onCreateWorkspaceFolder: (name: string) => Promise<void>;
  onUnmountWorkspace: (workspacePath: string) => Promise<void>;
  onSearchSessions: (q: string) => Promise<SearchHit[]>;
  onOpenSettings: () => void;
  updateState?: AppUpdateState | null;
  onDownloadUpdate?: () => void;
  onInstallUpdate?: () => void;
}

const PINNED_STORAGE_KEY = 'litecode_pinned_sessions';

function loadPinnedIds(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePinnedIds(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

interface SessionCtxMenuState {
  session: SessionMetadata;
  top: number;
  left: number;
  closing?: boolean;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  onToggleCollapse,
  sessionGroups,
  activeSessionId,
  exitingSessionIds,
  onNewTask,
  onSelectSession,
  onRenameSession,
  onRequestDeleteSession,
  onOpenSessionFolder,
  onNotify,
  onMountWorkspace,
  onCreateWorkspaceFolder,
  onUnmountWorkspace,
  onSearchSessions,
  onOpenSettings,
  updateState,
  onDownloadUpdate,
  onInstallUpdate,
}) => {
  const { t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    __no_folder__: true,
  });
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pinnedIds, setPinnedIds] = useState<Record<string, boolean>>(() => loadPinnedIds());
  const [ctxMenu, setCtxMenu] = useState<SessionCtxMenuState | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const ctxCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Round-11 Item 1: Workspace Add/Create Folder Popover
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [wsMenuMode, setWsMenuMode] = useState<'menu' | 'create' | 'manualPath'>('menu');
  const [folderDraft, setFolderDraft] = useState('');
  const [wsError, setWsError] = useState('');
  const wsMenuRef = useRef<HTMLDivElement>(null);

  const formatRelativeTime = useCallback(
    (timestamp: number): string => {
      if (!Number.isFinite(timestamp) || timestamp <= 0) return t('timeJustNow');
      const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
      if (diffSec < 5) return t('timeJustNow');
      if (diffSec < 60) return t('timeSecondsAgo').replace('{n}', String(diffSec));
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return t('timeMinutesAgo').replace('{n}', String(diffMin));
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return t('timeHoursAgo').replace('{n}', String(diffHr));
      const diffDay = Math.floor(diffHr / 24);
      return t('timeDaysAgo').replace('{n}', String(diffDay));
    },
    [t]
  );

  const closeCtxMenu = useCallback(() => {
    setCtxMenu((prev) => {
      if (!prev || prev.closing) return prev;
      return { ...prev, closing: true };
    });
    if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    ctxCloseTimerRef.current = setTimeout(() => {
      ctxCloseTimerRef.current = null;
      setCtxMenu(null);
    }, 125);
  }, []);

  const openCtxMenu = useCallback((sess: SessionMetadata, anchorEl: HTMLElement) => {
    if (ctxCloseTimerRef.current) {
      clearTimeout(ctxCloseTimerRef.current);
      ctxCloseTimerRef.current = null;
    }
    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = 176;
    const estHeight = sess.workspacePath ? 156 : 122;
    const left = Math.min(window.innerWidth - menuWidth - 8, Math.max(8, rect.left - menuWidth + rect.width + 6));
    const top =
      rect.bottom + 6 + estHeight > window.innerHeight
        ? Math.max(8, rect.top - estHeight - 6)
        : rect.bottom + 6;
    setCtxMenu({ session: sess, top, left, closing: false });
  }, []);

  const togglePin = useCallback(
    (sessionId: string) => {
      setPinnedIds((prev) => {
        const nextVal = !prev[sessionId];
        const next = { ...prev };
        if (nextVal) next[sessionId] = true;
        else delete next[sessionId];
        savePinnedIds(next);
        onNotify?.('info', nextVal ? t('toastPinned') : t('toastUnpinned'));
        return next;
      });
    },
    [onNotify, t]
  );

  const commitRename = (sessionId: string) => {
    const clean = renameDraft.trim();
    setRenamingId(null);
    if (clean) {
      onRenameSession(sessionId, clean);
    }
  };

  useEffect(() => {
    return () => {
      if (ctxCloseTimerRef.current) clearTimeout(ctxCloseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!ctxMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) {
        closeCtxMenu();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCtxMenu();
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu, closeCtxMenu]);

  useEffect(() => {
    if (!wsMenuOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (wsMenuRef.current && !wsMenuRef.current.contains(e.target as Node)) {
        setWsMenuOpen(false);
        setWsMenuMode('menu');
        setFolderDraft('');
        setWsError('');
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [wsMenuOpen]);

  useEffect(() => {
    let cancelled = false;
    if (!searchQuery.trim()) {
      setSearchHits([]);
      return;
    }
    const timer = setTimeout(() => {
      void onSearchSessions(searchQuery).then((hits) => {
        if (!cancelled) setSearchHits(hits);
      });
    }, 160);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, onSearchSessions]);

  if (collapsed) return null;

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !(prev[key] ?? true) }));
  };

  const handleSelectExistingFolder = async () => {
    setWsError('');
    if (window.liteAgentElectron?.selectFolder) {
      const picked = await window.liteAgentElectron.selectFolder();
      if (picked) {
        try {
          await onMountWorkspace(picked);
          setExpandedGroups((prev) => ({ ...prev, [picked.toLowerCase()]: true }));
          setWsMenuOpen(false);
          setWsMenuMode('menu');
        } catch (err) {
          setWsError(err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }
    setWsMenuMode('manualPath');
    setFolderDraft('');
  };

  const handleSubmitFolderForm = async () => {
    const clean = folderDraft.trim();
    if (!clean) return;
    setWsError('');
    try {
      if (wsMenuMode === 'create') {
        await onCreateWorkspaceFolder(clean);
      } else {
        await onMountWorkspace(clean);
      }
      setFolderDraft('');
      setWsMenuMode('menu');
      setWsMenuOpen(false);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : String(err));
    }
  };

  const totalSessions = sessionGroups.reduce((acc, g) => acc + g.sessions.length, 0);

  return (
    <aside className="sidebar">
      <div className="sidebar-top-bar">
        <div className="sidebar-brand">
          <img
            src="./brand-icon.png"
            alt={t('appName')}
            className="sidebar-brand-mark"
            draggable={false}
          />
          <span className="sidebar-brand-title">{t('appName')}</span>
        </div>
        <button
          className="icon-btn"
          title={t('collapseSidebar')}
          onClick={onToggleCollapse}
          aria-label={t('collapseSidebar')}
        >
          <PanelLeftClose size={16} strokeWidth={1.5} />
        </button>
      </div>

      {/* Unified Top Actions: + 新建任务 + Always-Visible 搜索 Input */}
      <div className="sidebar-top-actions">
        <button
          type="button"
          className="new-task-btn"
          onClick={() => {
            setSearchQuery('');
            onNewTask(null);
          }}
        >
          <Plus size={15.5} strokeWidth={1.75} />
          <span>{t('newTask')}</span>
        </button>

        <div className="sidebar-search-box">
          <BrandStepSearchIcon size={14.5} strokeWidth={1.65} className="sidebar-search-icon" />
          <input
            type="text"
            className="sidebar-search-input"
            aria-label={t('searchPlaceholder')}
            placeholder={t('searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && searchQuery) {
                setSearchQuery('');
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="sidebar-search-clear"
              aria-label={t('close')}
              title={t('close')}
              onClick={() => setSearchQuery('')}
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>

      <div className="sidebar-hairline" />

      {/* Workspace Primary Section Header + Folder-Plus Trigger */}
      {!searchQuery.trim() && (
        <div className="sidebar-workspace-header" ref={wsMenuRef}>
          <span className="sidebar-workspace-title">{t('workspaceSection')}</span>
          <button
            type="button"
            className={`sidebar-workspace-add-btn ${wsMenuOpen ? 'active' : ''}`}
            title={t('addWorkspaceTooltip')}
            aria-label={t('addWorkspaceTooltip')}
            aria-expanded={wsMenuOpen}
            onClick={() => {
              setWsMenuOpen((v) => !v);
              setWsMenuMode('menu');
              setFolderDraft('');
              setWsError('');
            }}
          >
            <BrandFolderPlusIcon size={15} strokeWidth={1.5} />
          </button>

          {wsMenuOpen && (
            <div className="workspace-add-popover" role="menu">
              {wsMenuMode === 'menu' ? (
                <>
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => void handleSelectExistingFolder()}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <FolderOpen size={14} strokeWidth={1.55} />
                      <span>{t('workspaceSelectExisting')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => {
                      setWsMenuMode('create');
                      setFolderDraft('');
                      setWsError('');
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <FolderPlus size={14} strokeWidth={1.55} />
                      <span>{t('workspaceCreateNew')}</span>
                    </span>
                  </button>
                </>
              ) : (
                <div className="workspace-create-form">
                  <div className="muted-note" style={{ fontSize: 11.5 }}>
                    {wsMenuMode === 'create'
                      ? t('workspaceNewFolderPrompt')
                      : t('workspaceTitle')}
                  </div>
                  <input
                    type="text"
                    className="soft-filled-input"
                    style={{ width: '100%', height: 30, fontSize: 12.5 }}
                    placeholder={
                      wsMenuMode === 'create'
                        ? t('workspaceNewFolderPlaceholder')
                        : t('workspacePlaceholder')
                    }
                    value={folderDraft}
                    autoFocus
                    onChange={(e) => setFolderDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSubmitFolderForm();
                      } else if (e.key === 'Escape') {
                        setWsMenuMode('menu');
                        setWsError('');
                      }
                    }}
                  />
                  {wsError && (
                    <div style={{ fontSize: 11, color: 'var(--status-danger)' }}>{wsError}</div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ height: 26, fontSize: 12, padding: '0 8px' }}
                      onClick={() => {
                        setWsMenuMode('menu');
                        setWsError('');
                      }}
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      className="btn-pill-primary"
                      style={{ height: 26, fontSize: 12, padding: '0 10px' }}
                      disabled={!folderDraft.trim()}
                      onClick={() => void handleSubmitFolderForm()}
                    >
                      {t('confirm')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Tree Grouping & History List */}
      <div className="sidebar-history">
        {searchQuery.trim() ? (
          <div>
            <div className="muted-note" style={{ padding: '0 6px 8px' }}>
              {t('searchResults')} ({searchHits.length})
            </div>
            {searchHits.length === 0 ? (
              <div className="local-empty-state">{t('noSearchHits')}</div>
            ) : (
              searchHits.map((hit) => (
                <button
                  type="button"
                  key={hit.sessionId}
                  className={`history-item ${hit.sessionId === activeSessionId ? 'active' : ''}`}
                  onClick={() => {
                    onSelectSession(hit.sessionId);
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="search-hit-head">
                      <div className="history-item-title">{hit.sessionTitle}</div>
                      {(hit.matchCount ?? 0) > 1 && (
                        <span className="search-hit-count">
                          {t('searchMatchCount').replace('{count}', String(hit.matchCount))}
                        </span>
                      )}
                    </div>
                    <div
                      className="muted-note"
                      style={{
                        fontSize: 11,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {hit.snippet}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        ) : (
          <>
            {sessionGroups.map((group) => {
              const isOpen = expandedGroups[group.groupKey] ?? true;
              const isNoFolder = group.groupKey === '__no_folder__';
              const groupLabel = isNoFolder ? t('noFolder') : group.label;
              const sortedSessions = [...group.sessions].sort((a, b) => {
                const aPin = pinnedIds[a.id] ? 1 : 0;
                const bPin = pinnedIds[b.id] ? 1 : 0;
                if (aPin !== bPin) return bPin - aPin;
                return b.updatedAt - a.updatedAt;
              });
              return (
                <div className="tree-group" key={group.groupKey}>
                  <div
                    className="tree-group-header"
                    role="button"
                    tabIndex={0}
                    title={group.workspacePath ?? groupLabel}
                    onClick={() => toggleGroup(group.groupKey)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleGroup(group.groupKey);
                      }
                    }}
                  >
                    <span className="tree-group-label">
                      <BrandFolderIcon open={isOpen} size={15} />
                      <span className="tree-group-name">{groupLabel}</span>
                    </span>
                    <span className="tree-group-right">
                      {!isNoFolder && group.workspacePath && (
                        <span className="tree-group-actions">
                          <button
                            type="button"
                            className="history-item-del"
                            title={t('newTaskInWorkspace')}
                            aria-label={t('newTaskInWorkspace')}
                            onClick={(e) => {
                              e.stopPropagation();
                              onNewTask(group.workspacePath);
                            }}
                          >
                            <Plus size={12.5} strokeWidth={1.8} />
                          </button>
                          {group.sessions.length === 0 && (
                            <button
                              type="button"
                              className="history-item-del"
                              title={t('unmountWorkspace')}
                              aria-label={t('unmountWorkspace')}
                              onClick={(e) => {
                                e.stopPropagation();
                                void onUnmountWorkspace(group.workspacePath!);
                              }}
                            >
                              <X size={12} strokeWidth={1.7} />
                            </button>
                          )}
                        </span>
                      )}
                      {isOpen ? (
                        <ChevronDown size={14} strokeWidth={1.5} />
                      ) : (
                        <ChevronRight size={14} strokeWidth={1.5} />
                      )}
                    </span>
                  </div>

                  {isOpen && (
                    <div>
                      {sortedSessions.length === 0 ? (
                        isNoFolder && totalSessions === 0 ? (
                          <div className="local-empty-state">{t('emptyHistory')}</div>
                        ) : null
                      ) : (
                        sortedSessions.map((sess) => {
                          const isPinned = Boolean(pinnedIds[sess.id]);
                          const isExiting = Boolean(exitingSessionIds?.[sess.id]);
                          const isCtxOpen = ctxMenu?.session.id === sess.id && !ctxMenu.closing;
                          return (
                            <div
                              key={sess.id}
                              className={`history-item-collapse ${isExiting ? 'exiting' : ''}`}
                            >
                              <div className="history-item-collapse-inner">
                                <CrispTooltip
                                  label={sess.title}
                                  sublabel={formatRelativeTime(sess.updatedAt)}
                                  placement="right"
                                  delayMs={300}
                                  disabled={renamingId === sess.id || isCtxOpen || isExiting}
                                >
                                  <div
                                    className={`history-item ${sess.id === activeSessionId ? 'active' : ''} ${isCtxOpen ? 'menu-open' : ''}`}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => {
                                      if (renamingId === sess.id) return;
                                      onSelectSession(sess.id);
                                    }}
                                    onDoubleClick={(e) => {
                                      e.stopPropagation();
                                      setRenamingId(sess.id);
                                      setRenameDraft(sess.title);
                                    }}
                                    onKeyDown={(e) => {
                                      if (renamingId === sess.id) return;
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        onSelectSession(sess.id);
                                      }
                                    }}
                                  >
                                    {renamingId === sess.id ? (
                                      <input
                                        type="text"
                                        className="history-rename-input"
                                        value={renameDraft}
                                        autoFocus
                                        onClick={(e) => e.stopPropagation()}
                                        onChange={(e) => setRenameDraft(e.target.value)}
                                        onBlur={() => commitRename(sess.id)}
                                        onKeyDown={(e) => {
                                          e.stopPropagation();
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            commitRename(sess.id);
                                          } else if (e.key === 'Escape') {
                                            setRenamingId(null);
                                          }
                                        }}
                                      />
                                    ) : (
                                      <>
                                        <span className="history-item-title-wrap">
                                          {isPinned && (
                                            <Pin
                                              size={11}
                                              strokeWidth={1.9}
                                              className="history-item-pin-icon"
                                              aria-hidden="true"
                                            />
                                          )}
                                          <span className="history-item-title">{sess.title}</span>
                                        </span>
                                        <span className="history-item-actions">
                                          <button
                                            type="button"
                                            className={`history-item-more ${isCtxOpen ? 'active' : ''}`}
                                            aria-label={t('sessionMoreActions')}
                                            aria-haspopup="menu"
                                            aria-expanded={isCtxOpen}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              if (isCtxOpen) closeCtxMenu();
                                              else openCtxMenu(sess, e.currentTarget);
                                            }}
                                          >
                                            <MoreHorizontal size={14} strokeWidth={1.8} />
                                          </button>
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </CrispTooltip>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* Round-22 Section 4: Floating Context Menu for Session Rows */}
      {ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxMenuRef}
            className="session-ctx-menu"
            data-state={ctxMenu.closing ? 'closing' : 'open'}
            role="menu"
            style={{ top: ctxMenu.top, left: ctxMenu.left }}
          >
            <button
              type="button"
              role="menuitem"
              className="session-ctx-item"
              onClick={() => {
                const target = ctxMenu.session;
                closeCtxMenu();
                setRenamingId(target.id);
                setRenameDraft(target.title);
              }}
            >
              <Pencil size={13.5} strokeWidth={1.65} />
              <span>{t('ctxRename')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="session-ctx-item"
              onClick={() => {
                const id = ctxMenu.session.id;
                closeCtxMenu();
                togglePin(id);
              }}
            >
              {pinnedIds[ctxMenu.session.id] ? (
                <>
                  <PinOff size={13.5} strokeWidth={1.65} />
                  <span>{t('ctxUnpin')}</span>
                </>
              ) : (
                <>
                  <Pin size={13.5} strokeWidth={1.65} />
                  <span>{t('ctxPin')}</span>
                </>
              )}
            </button>
            {ctxMenu.session.workspacePath && (
              <button
                type="button"
                role="menuitem"
                className="session-ctx-item"
                onClick={() => {
                  const wsPath = ctxMenu.session.workspacePath!;
                  closeCtxMenu();
                  onOpenSessionFolder?.(wsPath);
                }}
              >
                <FolderOpen size={13.5} strokeWidth={1.65} />
                <span>{t('ctxOpenFolder')}</span>
              </button>
            )}
            <div className="popover-divider" />
            <button
              type="button"
              role="menuitem"
              className="session-ctx-item danger"
              onClick={() => {
                const id = ctxMenu.session.id;
                closeCtxMenu();
                onRequestDeleteSession(id);
              }}
            >
              <Trash2 size={13.5} strokeWidth={1.65} />
              <span>{t('ctxDelete')}</span>
            </button>
          </div>,
          document.body
        )}

      {/* Direct Pinned Settings Footer + Conditional Right-Side Update Pill */}
      <div className="sidebar-footer-wrap">
        <div className="sidebar-footer-row">
          <button
            type="button"
            className="sidebar-settings-btn"
            title={`${t('settings')} (Ctrl+,)`}
            onClick={onOpenSettings}
          >
            <BrandSettingsIcon size={16} strokeWidth={1.65} />
            <span>{t('settings')}</span>
          </button>

          {updateState &&
            (updateState.status === 'available' ||
              updateState.status === 'downloading' ||
              updateState.status === 'ready') && (
              <button
                type="button"
                className={`sidebar-update-pill ${updateState.status}`}
                disabled={updateState.status === 'downloading'}
                title={
                  updateState.status === 'ready'
                    ? t('updateReadyTooltip').replace('{version}', updateState.latestVersion ?? '')
                    : updateState.status === 'downloading'
                      ? t('updateDownloadingTooltip').replace(
                          '{pct}',
                          String(updateState.progressPercent ?? 0)
                        )
                      : t('updateAvailableTooltip').replace(
                          '{version}',
                          updateState.latestVersion ?? ''
                        )
                }
                onClick={(e) => {
                  e.stopPropagation();
                  if (updateState.status === 'available') {
                    onDownloadUpdate?.();
                  } else if (updateState.status === 'ready') {
                    onInstallUpdate?.();
                  }
                }}
              >
                {updateState.status === 'downloading' ? (
                  <>
                    <Loader2 size={12} strokeWidth={1.9} className="sidebar-update-spin" />
                    <span>
                      {t('updateDownloading').replace(
                        '{pct}',
                        String(updateState.progressPercent ?? 0)
                      )}
                    </span>
                  </>
                ) : updateState.status === 'ready' ? (
                  <>
                    <RotateCw size={12} strokeWidth={1.85} />
                    <span>{t('updateRestartNow')}</span>
                  </>
                ) : (
                  <>
                    <ArrowDown size={12} strokeWidth={1.95} />
                    <span>{t('updateNewVersion')}</span>
                  </>
                )}
              </button>
            )}
        </div>
      </div>
    </aside>
  );
};
