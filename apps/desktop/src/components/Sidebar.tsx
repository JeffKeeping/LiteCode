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
import { useActivePopover, usePresence } from './Presence';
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
  selectedWorkspacePath: string | null;
  exitingSessionIds?: Record<string, boolean>;
  onSelectWorkspace: (workspacePath: string | null) => void;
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
const SIDEBAR_WIDTH_STORAGE_KEY = 'litecode_sidebar_width';
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_DEFAULT_WIDTH = 260;

function loadSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return SIDEBAR_DEFAULT_WIDTH;
    return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(parsed)));
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function saveSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // ignore storage quota errors
  }
}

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
}

export const Sidebar: React.FC<SidebarProps> = React.memo(({
  collapsed,
  onToggleCollapse,
  sessionGroups,
  activeSessionId,
  selectedWorkspacePath,
  exitingSessionIds,
  onSelectWorkspace,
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
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [pinnedIds, setPinnedIds] = useState<Record<string, boolean>>(() => loadPinnedIds());
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => loadSidebarWidth());
  const [isResizing, setIsResizing] = useState(false);
  const resizeStartXRef = useRef(0);
  const resizeStartWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const latestWidthRef = useRef(sidebarWidth);
  latestWidthRef.current = sidebarWidth;

  const handleResizeMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    resizeStartXRef.current = e.clientX;
    resizeStartWidthRef.current = latestWidthRef.current;
    setIsResizing(true);
    document.body.classList.add('sidebar-resizing');

    const onMouseMove = (moveEv: MouseEvent) => {
      const delta = moveEv.clientX - resizeStartXRef.current;
      const next = Math.min(
        SIDEBAR_MAX_WIDTH,
        Math.max(SIDEBAR_MIN_WIDTH, Math.round(resizeStartWidthRef.current + delta))
      );
      setSidebarWidth(next);
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.body.classList.remove('sidebar-resizing');
      setIsResizing(false);
      saveSidebarWidth(latestWidthRef.current);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, []);

  const handleResizeDoubleClick = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);
  const { open: ctxPopoverOpen, setOpen: setCtxPopoverOpen } = useActivePopover('session-ctx');
  const [ctxMenu, setCtxMenu] = useState<SessionCtxMenuState | null>(null);
  const ctxPresence = usePresence(ctxPopoverOpen && ctxMenu !== null, 130);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const ctxTriggerRef = useRef<HTMLElement | null>(null);

  // Round-11 Item 1 + Round-23 Item 9: Workspace Add/Create Folder Popover coordinated globally
  const { open: wsMenuOpen, setOpen: setWsMenuOpen, toggle: toggleWsMenu } =
    useActivePopover('workspace-add');
  const wsPresence = usePresence(wsMenuOpen, 130);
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
    setCtxPopoverOpen(false);
    ctxTriggerRef.current = null;
  }, [setCtxPopoverOpen]);

  const openCtxMenu = useCallback(
    (sess: SessionMetadata, anchorEl: HTMLElement) => {
      const rect = anchorEl.getBoundingClientRect();
      const menuWidth = 176;
      const estHeight = sess.workspacePath ? 156 : 122;
      // Anchor top-left near the `...` trigger button without overflowing viewport
      const left = Math.min(window.innerWidth - menuWidth - 8, Math.max(8, rect.left));
      const top =
        rect.bottom + 6 + estHeight > window.innerHeight
          ? Math.max(8, rect.top - estHeight - 6)
          : rect.bottom + 6;
      ctxTriggerRef.current = anchorEl;
      setCtxMenu({ session: sess, top, left });
      setCtxPopoverOpen(true);
    },
    [setCtxPopoverOpen]
  );

  // Auto-focus and select all text when entering rename mode via `... -> 重命名`
  useEffect(() => {
    if (!renamingId) return;
    requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    });
  }, [renamingId]);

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

  // Round-23 Item 3: Exclude BOTH menu panel AND `...` trigger button from click-outside so 2nd click closes cleanly!
  useEffect(() => {
    if (!ctxPopoverOpen) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ctxMenuRef.current?.contains(target) || ctxTriggerRef.current?.contains(target)) {
        return;
      }
      closeCtxMenu();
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
  }, [ctxPopoverOpen, closeCtxMenu]);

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
  }, [wsMenuOpen, setWsMenuOpen]);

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

  useEffect(() => {
    if (!selectedWorkspacePath) return;
    const normSel = selectedWorkspacePath.toLowerCase();
    const match = sessionGroups.find(
      (g) => g.workspacePath && g.workspacePath.toLowerCase() === normSel
    );
    if (match) {
      setExpandedGroups((prev) => (prev[match.groupKey] === true ? prev : { ...prev, [match.groupKey]: true }));
    }
  }, [selectedWorkspacePath, sessionGroups]);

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

  const isVisibleSidebarSession = (sess: SessionMetadata) =>
    !(sess.blank && sess.messageCount === 0 && sess.id !== activeSessionId);

  const totalSessions = sessionGroups.reduce(
    (acc, g) => acc + g.sessions.filter(isVisibleSidebarSession).length,
    0
  );

  return (
    <aside
      className={`sidebar ${isResizing ? 'resizing' : ''}`}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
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
            onNewTask();
          }}
        >
          <Plus size={14} strokeWidth={1.5} />
          <span>{t('newTask')}</span>
        </button>

        <div className="sidebar-search-box">
          <BrandStepSearchIcon size={14} strokeWidth={1.5} className="sidebar-search-icon" />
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
              toggleWsMenu();
              setWsMenuMode('menu');
              setFolderDraft('');
              setWsError('');
            }}
          >
            <BrandFolderPlusIcon size={15} strokeWidth={1.5} />
          </button>

          {wsPresence.present && (
            <div
              className="workspace-add-popover"
              data-state={wsPresence.state}
              onAnimationEnd={wsPresence.onAnimationEnd}
              role="menu"
            >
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
              const isSelectedFolder = isNoFolder
                ? selectedWorkspacePath === null
                : Boolean(
                    selectedWorkspacePath &&
                      group.workspacePath &&
                      selectedWorkspacePath.toLowerCase() === group.workspacePath.toLowerCase()
                  );
              const groupLabel = isNoFolder ? t('noFolder') : group.label;
              const visibleGroupSessions = group.sessions.filter(isVisibleSidebarSession);
              const sortedSessions = [...visibleGroupSessions].sort((a, b) => {
                const aPin = pinnedIds[a.id] ? 1 : 0;
                const bPin = pinnedIds[b.id] ? 1 : 0;
                if (aPin !== bPin) return bPin - aPin;
                return b.updatedAt - a.updatedAt;
              });
              const handleSelectOrToggleFolder = () => {
                const nextWs = isNoFolder ? null : (group.workspacePath ?? null);
                onSelectWorkspace(nextWs);
                if (!isSelectedFolder) {
                  setExpandedGroups((prev) => ({ ...prev, [group.groupKey]: true }));
                } else {
                  toggleGroup(group.groupKey);
                }
              };
              return (
                <div className="tree-group" key={group.groupKey}>
                  <div
                    className={`tree-group-header ${isSelectedFolder ? 'selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    title={group.workspacePath ?? groupLabel}
                    onClick={handleSelectOrToggleFolder}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectOrToggleFolder();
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
                          {visibleGroupSessions.length === 0 && (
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
                          const isCtxOpen = ctxPopoverOpen && ctxMenu?.session.id === sess.id;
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
                                  delayMs={200}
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
                                    onKeyDown={(e) => {
                                      if (renamingId === sess.id) return;
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        onSelectSession(sess.id);
                                      }
                                    }}
                                  >
                                    {renamingId === sess.id ? (
                                      <input
                                        ref={renameInputRef}
                                        type="text"
                                        className="history-rename-input"
                                        value={renameDraft}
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

      {/* Round-22 & Round-23 Section 4/6/7: Presence-driven Floating Context Menu for Session Rows */}
      {ctxPresence.present &&
        ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxMenuRef}
            className="session-ctx-menu"
            data-state={ctxPresence.state}
            onAnimationEnd={ctxPresence.onAnimationEnd}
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
      {/* Round-25/26 P1: Draggable sidebar divider starting strictly below the 44px topbar */}
      <div
        className={`sidebar-resize-handle ${isResizing ? 'dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        onMouseDown={handleResizeMouseDown}
        onDoubleClick={handleResizeDoubleClick}
      />
    </aside>
  );
});
