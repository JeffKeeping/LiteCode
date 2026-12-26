import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  BrandShieldFullIcon,
  BrandStepCommandIcon,
  BrandStepEditIcon,
  BrandStepReadIcon,
  BrandStepSearchIcon,
  BrandStepToolIcon,
  BrandStepWebIcon,
} from './BrandIcons';
import { useI18n } from '../i18n';
import type {
  PendingApprovalItem,
  ToolCallCardView,
  ToolResultCardView,
} from '../types';

interface ToolCardProps {
  toolName: string;
  callCard?: ToolCallCardView;
  resultCard?: ToolResultCardView;
  pending?: boolean;
}

export const ToolCardRenderer: React.FC<ToolCardProps> = ({
  toolName,
  callCard,
  resultCard,
  pending,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(
    resultCard?.kind === 'terminal' || resultCard?.kind === 'diff'
  );
  const kind = resultCard?.kind ?? callCard?.kind ?? 'generic';
  const title = resultCard?.title ?? callCard?.title ?? toolName;

  const renderIcon = () => {
    switch (kind) {
      case 'terminal':
        return <BrandStepCommandIcon size={14} strokeWidth={1.65} />;
      case 'diff':
        return <BrandStepEditIcon size={14} strokeWidth={1.65} />;
      case 'search':
        return <BrandStepSearchIcon size={14} strokeWidth={1.65} />;
      case 'read':
        return <BrandStepReadIcon size={14} strokeWidth={1.65} />;
      case 'web':
        return <BrandStepWebIcon size={14} strokeWidth={1.65} />;
      default:
        return <BrandStepToolIcon size={14} strokeWidth={1.65} />;
    }
  };

  const status = pending ? 'running' : resultCard?.status ?? 'ok';

  return (
    <div className="tool-card">
      <div className="tool-card-header" onClick={() => setExpanded((v) => !v)}>
        <div className="tool-card-title">
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.5} />
          ) : (
            <ChevronRight size={14} strokeWidth={1.5} />
          )}
          {renderIcon()}
          <span>{title}</span>
          {(callCard?.path || callCard?.command || callCard?.query || callCard?.url) && (
            <span className="muted-note" style={{ fontWeight: 400 }}>
              {callCard.command || callCard.path || callCard.query || callCard.url}
            </span>
          )}
        </div>
        <span className={`tool-status-badge ${status}`}>
          {status === 'running'
            ? t('toolRunning')
            : status === 'denied'
              ? t('toolDenied')
              : status === 'error'
                ? t('toolError')
                : resultCard?.summary || t('toolDone')}
        </span>
      </div>

      {expanded && resultCard && (
        <div className="tool-card-body">
          {kind === 'terminal' && (
            <>
              {callCard?.command && (
                <div style={{ color: 'var(--text-muted)', marginBottom: 6 }}>
                  $ {callCard.command}
                </div>
              )}
              {resultCard.stdout && <div>{resultCard.stdout}</div>}
              {resultCard.stderr && (
                <div style={{ color: 'var(--status-danger)' }}>{resultCard.stderr}</div>
              )}
              {!resultCard.stdout && !resultCard.stderr && (
                <div className="muted-note">({t('noOutput')})</div>
              )}
            </>
          )}

          {kind === 'diff' && (
            <>
              {resultCard.before && <div className="diff-del">- {resultCard.before}</div>}
              {resultCard.after && <div className="diff-add">+ {resultCard.after}</div>}
            </>
          )}

          {kind === 'search' && resultCard.matches && (
            <div>
              {resultCard.matches.map((m, i) => (
                <div key={i}>
                  {m.path}
                  {m.line ? `:${m.line}` : ''} — {m.preview}
                </div>
              ))}
            </div>
          )}

          {(kind === 'read' || kind === 'web' || kind === 'generic') && (
            <div>{resultCard.content || resultCard.summary || t('toolDone')}</div>
          )}
        </div>
      )}
    </div>
  );
};

interface ApprovalCardProps {
  item: PendingApprovalItem;
  onResolve: (
    requestId: string,
    resolution: { approved: boolean; rememberForSession?: boolean; reason?: string }
  ) => void;
}

/* Item 4: De-noised Review / Approval Card — core payload & action buttons only */
export const ApprovalCard: React.FC<ApprovalCardProps> = ({ item, onResolve }) => {
  const { t } = useI18n();
  return (
    <div className="approval-card" role="alertdialog" aria-label={t('approvalTitle')}>
      <div className="approval-card-head">
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <BrandShieldFullIcon size={16} color="var(--accent)" strokeWidth={1.7} />
          <span>{item.toolName}</span>
          {item.sourceSubagentRole && (
            <span className="pill-chip">
              {t('approvalSubagentBadge')}: {item.sourceSubagentRole}
            </span>
          )}
        </span>
      </div>

      <div style={{ fontSize: 13 }}>{item.summary}</div>

      <pre
        style={{
          margin: 0,
          padding: '8px 10px',
          borderRadius: 8,
          background: 'var(--bg-subtle)',
          fontSize: 12,
          overflowX: 'auto',
        }}
      >
        {JSON.stringify(item.argsPreview, null, 2)}
      </pre>

      <div className="approval-actions">
        <button
          type="button"
          className="btn-pill-danger"
          onClick={() =>
            onResolve(item.requestId, { approved: false, reason: t('approvalDeniedReason') })
          }
        >
          {t('approvalDeny')}
        </button>
        <button
          type="button"
          className="btn-pill-secondary"
          onClick={() => onResolve(item.requestId, { approved: true, rememberForSession: true })}
        >
          {t('approvalAllowSession')}
        </button>
        <button
          type="button"
          className="btn-pill-primary"
          onClick={() => onResolve(item.requestId, { approved: true, rememberForSession: false })}
        >
          {t('approvalAllowOnce')}
        </button>
      </div>
    </div>
  );
};
