import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Minus,
  PanelLeftOpen,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { SubagentSummary } from '../types';
import { BrandMultiAgentIcon } from './BrandIcons';

interface TitleBarProps {
  title: string;
  sidebarCollapsed: boolean;
  subagents: SubagentSummary[];
  onExpandSidebar: () => void;
}

export const TitleBar: React.FC<TitleBarProps> = ({
  title,
  sidebarCollapsed,
  subagents,
  onExpandSidebar,
}) => {
  const { t } = useI18n();
  const electron = window.liteAgentElectron;
  const [subPopoverOpen, setSubPopoverOpen] = useState(false);
  const subRef = useRef<HTMLDivElement>(null);

  const hasSubagents = subagents.length > 0;
  const runningCount = subagents.filter((s) => s.status === 'running').length;

  useEffect(() => {
    if (!hasSubagents && subPopoverOpen) {
      setSubPopoverOpen(false);
    }
  }, [hasSubagents, subPopoverOpen]);

  useEffect(() => {
    if (!subPopoverOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (subRef.current && !subRef.current.contains(e.target as Node)) {
        setSubPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSubPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [subPopoverOpen]);

  return (
    <header className="title-bar">
      <div className="title-bar-left">
        {sidebarCollapsed && (
          <button
            className="icon-btn"
            title={t('expandSidebar')}
            onClick={onExpandSidebar}
            aria-label={t('expandSidebar')}
          >
            <PanelLeftOpen size={16} strokeWidth={1.5} />
          </button>
        )}
        <span className="title-context">{title}</span>
      </div>

      {/* Round-5 Item 1: Persistent right sidebar toggle removed.
          Top-right stays pure unless a Sub-Agent is actually invoked/active! */}
      <div className="title-bar-right">
        {hasSubagents && (
          <div className="subagent-trigger-wrap" ref={subRef}>
            <button
              type="button"
              className={`subagent-status-btn ${runningCount > 0 ? 'running' : ''} ${subPopoverOpen ? 'open' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={subPopoverOpen}
              title={t('subagentStatusTooltip')}
              aria-label={t('subagentStatusTooltip')}
              onClick={() => setSubPopoverOpen((v) => !v)}
            >
              {runningCount > 0 && <span className="timeline-live-dot" />}
              <BrandMultiAgentIcon size={14.5} strokeWidth={1.65} />
              <span className="subagent-count-text">
                {runningCount > 0 ? runningCount : subagents.length}
              </span>
            </button>

            {subPopoverOpen && (
              <div className="subagent-popover" role="dialog" aria-label={t('inspectorSubagents')}>
                <div className="subagent-popover-head">
                  <span>{t('inspectorSubagents')}</span>
                  <span className="subagent-popover-badge">{subagents.length}</span>
                </div>
                <div className="subagent-popover-list">
                  {subagents.map((s) => (
                    <div className="subagent-popover-item" key={s.id}>
                      <div className="subagent-popover-row">
                        <span className="subagent-role-name">{s.role}</span>
                        <span className={`subagent-state-pill ${s.status}`}>
                          {s.status === 'running' ? (
                            <span className="timeline-live-dot" />
                          ) : s.status === 'completed' ? (
                            <CheckCircle2 size={11} strokeWidth={2} />
                          ) : (
                            <XCircle size={11} strokeWidth={2} />
                          )}
                          <span>{s.status}</span>
                        </span>
                      </div>
                      {s.lastReport && (
                        <div className="subagent-report-preview">
                          {s.lastReport.slice(0, 140)}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="window-controls">
          <button
            className="win-ctrl-btn"
            title={t('minimize')}
            onClick={() => void electron?.minimize()}
            aria-label={t('minimize')}
          >
            <Minus size={14} strokeWidth={1.5} />
          </button>
          <button
            className="win-ctrl-btn"
            title={t('maximize')}
            onClick={() => void electron?.toggleMaximize()}
            aria-label={t('maximize')}
          >
            <Square size={12} strokeWidth={1.5} />
          </button>
          <button
            className="win-ctrl-btn close"
            title={t('close')}
            onClick={() => void electron?.close()}
            aria-label={t('close')}
          >
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </header>
  );
};
