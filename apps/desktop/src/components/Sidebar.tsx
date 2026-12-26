import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Monitor,
  Moon,
  PanelLeftClose,
  Plus,
  Sun,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  BrandAccountIcon,
  BrandFolderIcon,
  BrandMemorySkillsIcon,
  BrandSettingsIcon,
  BrandSignInIcon,
  BrandSignOutIcon,
  BrandStepSearchIcon,
  BrandTasksIcon,
} from './BrandIcons';
import type {
  LiteAgentSettings,
  SearchHit,
  WorkspaceSessionGroup,
} from '../types';

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activeView: 'tasks' | 'memory';
  onChangeView: (v: 'tasks' | 'memory') => void;
  sessionGroups: WorkspaceSessionGroup[];
  activeSessionId: string | null;
  onNewTask: () => void;
  onSelectSession: (id: string) => void;
  onRequestDeleteSession: (id: string) => void;
  onSearchSessions: (q: string) => Promise<SearchHit[]>;
  settings: LiteAgentSettings;
  onPatchSettings: (patch: Partial<LiteAgentSettings>) => void;
  onOpenSettings: () => void;
  onOpenSignIn: () => void;
  onSignOut: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  onToggleCollapse,
  activeView,
  onChangeView,
  sessionGroups,
  activeSessionId,
  onNewTask,
  onSelectSession,
  onRequestDeleteSession,
  onSearchSessions,
  settings,
  onPatchSettings,
  onOpenSettings,
  onOpenSignIn,
  onSignOut,
}) => {
  const { t } = useI18n();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    __no_folder__: true,
  });
  const [accountOpen, setAccountOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<'theme' | 'lang' | null>(null);
  const accountWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (accountWrapRef.current && !accountWrapRef.current.contains(e.target as Node)) {
        setAccountOpen(false);
        setActiveSubmenu(null);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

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

  const totalSessions = sessionGroups.reduce((acc, g) => acc + g.sessions.length, 0);
  const signedIn = Boolean(settings.account.signedIn);
  const displayLabel = signedIn
    ? settings.account.displayName || settings.account.callUserAs || t('notSignedIn')
    : t('notSignedIn');
  const avatarChar = (
    settings.account.avatarInitials ||
    settings.account.displayName.slice(0, 1) ||
    ''
  ).toUpperCase();

  return (
    <aside className="sidebar" aria-label={t('appName')}>
      {/* Item 1 & 8: Flush-left unified brand emblem + Lite Agent title */}
      <div className="sidebar-top-bar">
        <div className="sidebar-brand">
          <img
            src="./brand-icon.png"
            alt=""
            className="sidebar-brand-mark"
            width={20}
            height={20}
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

      {/* Secondary Emphasis "+ 新建" Button */}
      <div className="sidebar-section">
        <button className="new-task-btn" onClick={onNewTask}>
          <Plus size={16} strokeWidth={1.75} />
          <span>{t('newTask')}</span>
        </button>
      </div>

      {/* Vertical Navigation List */}
      <nav className="sidebar-nav-list">
        <button
          className={`sidebar-nav-item ${activeView === 'tasks' && !searchOpen ? 'active' : ''}`}
          onClick={() => {
            setSearchOpen(false);
            onChangeView('tasks');
          }}
        >
          <BrandTasksIcon size={16} strokeWidth={1.65} />
          <span>{t('tasks')}</span>
        </button>
        <button
          className={`sidebar-nav-item ${searchOpen ? 'active' : ''}`}
          onClick={() => setSearchOpen((v) => !v)}
        >
          <BrandStepSearchIcon size={16} strokeWidth={1.65} />
          <span>{t('historySearch')}</span>
        </button>
        <button
          className={`sidebar-nav-item ${activeView === 'memory' ? 'active' : ''}`}
          onClick={() => {
            setSearchOpen(false);
            onChangeView('memory');
          }}
        >
          <BrandMemorySkillsIcon size={16} strokeWidth={1.65} />
          <span>{t('memoryAndSkills')}</span>
        </button>
      </nav>

      {/* Sidebar Search Input with clean placeholder */}
      {searchOpen && (
        <div className="sidebar-search-wrap">
          <div className="search-input-container">
            <BrandStepSearchIcon size={14} strokeWidth={1.65} className="search-input-icon" />
            <input
              type="text"
              className="soft-search-input"
              aria-label={t('historySearch')}
              placeholder={t('searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoFocus
            />
          </div>
        </div>
      )}

      <div className="sidebar-hairline" />

      {/* Collapsible Tree Grouping & History List */}
      <div className="sidebar-history">
        {searchOpen && searchQuery.trim() ? (
          <div>
            <div className="muted-note" style={{ padding: '0 6px 8px' }}>
              {t('searchResults')} ({searchHits.length})
            </div>
            {searchHits.length === 0 ? (
              <div className="local-empty-state">{t('noSearchHits')}</div>
            ) : (
              searchHits.map((hit) => (
                <button
                  key={`${hit.sessionId}-${hit.seq}`}
                  className={`history-item ${hit.sessionId === activeSessionId ? 'active' : ''}`}
                  onClick={() => {
                    onSelectSession(hit.sessionId);
                    onChangeView('tasks');
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="history-item-title">{hit.sessionTitle}</div>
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
              return (
                <div className="tree-group" key={group.groupKey}>
                  <button
                    className="tree-group-header"
                    onClick={() => toggleGroup(group.groupKey)}
                  >
                    <span className="tree-group-label">
                      <BrandFolderIcon open={isOpen} size={15} />
                      <span>{groupLabel}</span>
                    </span>
                    {isOpen ? (
                      <ChevronDown size={14} strokeWidth={1.5} />
                    ) : (
                      <ChevronRight size={14} strokeWidth={1.5} />
                    )}
                  </button>

                  {isOpen && (
                    <div>
                      {group.sessions.length === 0 ? (
                        isNoFolder && totalSessions === 0 ? (
                          <div className="local-empty-state">{t('emptyHistory')}</div>
                        ) : null
                      ) : (
                        group.sessions.map((sess) => (
                          <div
                            key={sess.id}
                            className={`history-item ${sess.id === activeSessionId && activeView === 'tasks' ? 'active' : ''}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              onSelectSession(sess.id);
                              onChangeView('tasks');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                onSelectSession(sess.id);
                                onChangeView('tasks');
                              }
                            }}
                          >
                            <span className="history-item-title">{sess.title}</span>
                            <button
                              className="history-item-del"
                              title={t('deleteSessionTooltip')}
                              onClick={(e) => {
                                e.stopPropagation();
                                onRequestDeleteSession(sess.id);
                              }}
                              aria-label={t('deleteSessionTooltip')}
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* Item 2: Bottom Account Bar + State-Driven Drop-up Popover */}
      <div className="sidebar-account-wrap" ref={accountWrapRef}>
        {accountOpen && (
          <div className="popover-menu drop-up-popover" role="menu">
            {/* Show identity header & divider ONLY when signed in; remove completely when unauthenticated */}
            {signedIn && (
              <>
                <div className="popover-header-muted">
                  {settings.account.displayName}
                  {settings.account.email ? ` · ${settings.account.email}` : ''}
                </div>
                <div className="popover-divider" />
              </>
            )}

            <button
              className="popover-item"
              role="menuitem"
              onMouseEnter={() => setActiveSubmenu(null)}
              onClick={() => {
                setAccountOpen(false);
                onOpenSettings();
              }}
            >
              <span className="popover-item-left">
                <BrandSettingsIcon size={15} strokeWidth={1.65} />
                <span>{t('settings')}</span>
              </span>
              <span className="shortcut-hint">Ctrl+,</span>
            </button>

            <div style={{ position: 'relative' }} onMouseEnter={() => setActiveSubmenu('theme')}>
              <button className="popover-item" role="menuitem">
                <span className="popover-item-left">
                  {settings.appearance.theme === 'dark' ? (
                    <Moon size={15} strokeWidth={1.5} />
                  ) : (
                    <Sun size={15} strokeWidth={1.5} />
                  )}
                  <span>{t('theme')}</span>
                </span>
                <span className="popover-item-right">
                  <span>
                    {settings.appearance.theme === 'light'
                      ? t('themeLight')
                      : settings.appearance.theme === 'dark'
                        ? t('themeDark')
                        : t('themeSystem')}
                  </span>
                  <ChevronRight size={14} strokeWidth={1.5} />
                </span>
              </button>

              {activeSubmenu === 'theme' && (
                <div className="submenu-flyout" role="menu">
                  {(
                    [
                      { id: 'light', label: t('themeLightMode'), icon: Sun },
                      { id: 'dark', label: t('themeDarkMode'), icon: Moon },
                      { id: 'system', label: t('themeSystem'), icon: Monitor },
                    ] as const
                  ).map((opt) => {
                    const Icon = opt.icon;
                    return (
                      <button
                        key={opt.id}
                        className="popover-item"
                        onClick={() => {
                          onPatchSettings({
                            appearance: { ...settings.appearance, theme: opt.id },
                          });
                          setAccountOpen(false);
                          setActiveSubmenu(null);
                        }}
                      >
                        <span className="popover-item-left">
                          <Icon size={14} strokeWidth={1.5} />
                          <span>{opt.label}</span>
                        </span>
                        {settings.appearance.theme === opt.id && (
                          <Check size={14} strokeWidth={1.8} />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div style={{ position: 'relative' }} onMouseEnter={() => setActiveSubmenu('lang')}>
              <button className="popover-item" role="menuitem">
                <span className="popover-item-left">
                  <Globe size={15} strokeWidth={1.5} />
                  <span>{t('language')}</span>
                </span>
                <span className="popover-item-right">
                  <span>{settings.account.language === 'zh-CN' ? t('langZh') : t('langEn')}</span>
                  <ChevronRight size={14} strokeWidth={1.5} />
                </span>
              </button>

              {activeSubmenu === 'lang' && (
                <div className="submenu-flyout" role="menu">
                  {(
                    [
                      { id: 'zh-CN', label: t('langZh') },
                      { id: 'en-US', label: t('langEn') },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      className="popover-item"
                      onClick={() => {
                        onPatchSettings({
                          account: { ...settings.account, language: opt.id },
                        });
                        setAccountOpen(false);
                        setActiveSubmenu(null);
                      }}
                    >
                      <span>{opt.label}</span>
                      {settings.account.language === opt.id && (
                        <Check size={14} strokeWidth={1.8} />
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="popover-divider" />

            {signedIn ? (
              <button
                className="popover-item danger"
                role="menuitem"
                onMouseEnter={() => setActiveSubmenu(null)}
                onClick={() => {
                  setAccountOpen(false);
                  onSignOut();
                }}
              >
                <span className="popover-item-left">
                  <BrandSignOutIcon size={15} strokeWidth={1.65} />
                  <span>{t('signOut')}</span>
                </span>
              </button>
            ) : (
              <button
                className="popover-item"
                role="menuitem"
                onMouseEnter={() => setActiveSubmenu(null)}
                onClick={() => {
                  setAccountOpen(false);
                  onOpenSignIn();
                }}
              >
                <span className="popover-item-left">
                  <BrandSignInIcon size={15} strokeWidth={1.65} />
                  <span>{t('signIn')}</span>
                </span>
              </button>
            )}
          </div>
        )}

        <button
          className={`account-trigger ${accountOpen ? 'open' : ''}`}
          aria-haspopup="menu"
          aria-expanded={accountOpen}
          onClick={() => setAccountOpen((v) => !v)}
        >
          {signedIn ? (
            <span className="initials-avatar">
              {avatarChar || 'U'}
            </span>
          ) : (
            <span className="initials-avatar guest">
              <BrandAccountIcon size={14} strokeWidth={1.65} />
            </span>
          )}
          <span className="account-name">{displayLabel}</span>
          <ChevronDown
            size={14}
            strokeWidth={1.5}
            className={`caret-rotate ${accountOpen ? 'inverted' : ''}`}
          />
        </button>
      </div>
    </aside>
  );
};
