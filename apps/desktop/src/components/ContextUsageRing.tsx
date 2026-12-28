import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { CrispTooltip } from './CrispTooltip';
import type { TokenMeterState } from '../types';

interface ContextUsageRingProps {
  tokenMeter?: TokenMeterState | null;
}

const DEFAULT_METER: TokenMeterState = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  contextWindow: 262_144,
  utilization: 0,
  compactionCount: 0,
};

function formatWindowSize(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '256K';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

/**
 * Round-9 Item 7: Strict 2-decimal truncation with ZERO rounding-up.
 * Example: 99,998 / 100,000 -> 99.99% (NEVER rounds to 100.00%).
 */
export function formatTruncatedPercent2(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) {
    return '0.00%';
  }
  const clamped = Math.min(part, total);
  const hundredths = Math.floor((clamped * 10_000) / total);
  return `${(hundredths / 100).toFixed(2)}%`;
}

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(({ tokenMeter }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [closing, setClosing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openPopover = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setClosing(false);
    setRendered(true);
    setOpen(true);
  };

  const closePopover = () => {
    if (!open && !rendered) return;
    setOpen(false);
    setClosing(true);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setRendered(false);
      setClosing(false);
    }, 125);
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!rendered) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        closePopover();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePopover();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [rendered, open]);

  const meter = tokenMeter ?? DEFAULT_METER;
  const rawUtil = Number.isFinite(meter.utilization) ? meter.utilization : 0;
  const pct = Math.max(0, Math.min(100, Math.floor(rawUtil * 100)));
  const cacheHitLabel = formatTruncatedPercent2(meter.cachedTokens, meter.inputTokens);

  const ctxWin = Math.max(1, meter.contextWindow || 262_144);
  const sysTokens = Math.max(0, meter.breakdown?.systemPromptTokens ?? 0);
  const toolTokens = Math.max(0, meter.breakdown?.toolDefinitionTokens ?? 0);
  const msgTokens =
    meter.breakdown !== undefined
      ? Math.max(0, meter.breakdown.messageTokens)
      : Math.max(0, meter.inputTokens - sysTokens - toolTokens);

  const sysWidthPct = Math.min(100, (sysTokens / ctxWin) * 100);
  const toolWidthPct = Math.min(Math.max(0, 100 - sysWidthPct), (toolTokens / ctxWin) * 100);
  const msgWidthPct = Math.min(
    Math.max(0, 100 - sysWidthPct - toolWidthPct),
    (msgTokens / ctxWin) * 100
  );

  const toneClass = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : 'normal';
  const strokeColor =
    toneClass === 'danger'
      ? 'var(--status-danger)'
      : toneClass === 'warn'
        ? '#f59e0b'
        : 'var(--accent)';

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);

  return (
    <div className="context-ring-wrap" ref={wrapRef}>
      <CrispTooltip
        label={t('inspectorContext')}
        sublabel={`${pct}%`}
        placement="top"
        disabled={open}
      >
        <button
          type="button"
          className={`context-ring-trigger ${toneClass} ${open ? 'open' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${t('inspectorContext')} ${pct}%`}
          onClick={() => (open ? closePopover() : openPopover())}
        >
        <svg
          className="context-ring-svg"
          width="20"
          height="20"
          viewBox="0 0 22 22"
          aria-hidden="true"
        >
          <circle
            className="context-ring-track"
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            strokeWidth="2.4"
          />
          <circle
            className="context-ring-progress"
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 11 11)"
          />
        </svg>
        <span className="context-ring-pct">{pct}%</span>
      </button>
      </CrispTooltip>

      {rendered && (
        <div
          className="usage-popover"
          data-state={closing ? 'closing' : 'open'}
          role="dialog"
          aria-label={t('inspectorContext')}
        >
          <div className="usage-popover-head">
            <span className="usage-popover-title">{t('inspectorContext')}</span>
            <span className={`usage-popover-pct ${toneClass}`}>
              {formatTruncatedPercent2(meter.inputTokens, ctxWin)}
            </span>
          </div>

          {/* Round-9 Item 7: Multi-Segment Stacked Context Breakdown Bar */}
          <div className="meter-track segmented" aria-label={t('inspectorContext')}>
            {sysWidthPct > 0 && (
              <div
                className="meter-seg system"
                style={{ width: `${sysWidthPct}%` }}
                title={`${t('usageSystemPrompt')}: ${sysTokens.toLocaleString()}`}
              />
            )}
            {toolWidthPct > 0 && (
              <div
                className="meter-seg tools"
                style={{ width: `${toolWidthPct}%` }}
                title={`${t('usageToolDefs')}: ${toolTokens.toLocaleString()}`}
              />
            )}
            {msgWidthPct > 0 && (
              <div
                className="meter-seg messages"
                style={{ width: `${msgWidthPct}%` }}
                title={`${t('usageMessages')}: ${msgTokens.toLocaleString()}`}
              />
            )}
          </div>

          {/* 3-Segment Color-Dot Breakdown Legend */}
          <div className="usage-legend">
            <div className="usage-legend-row">
              <span className="usage-legend-left">
                <span className="usage-legend-dot system" />
                <span>{t('usageSystemPrompt')}</span>
              </span>
              <span className="usage-metric-val">
                {sysTokens.toLocaleString()} ({formatTruncatedPercent2(sysTokens, ctxWin)})
              </span>
            </div>
            <div className="usage-legend-row">
              <span className="usage-legend-left">
                <span className="usage-legend-dot tools" />
                <span>{t('usageToolDefs')}</span>
              </span>
              <span className="usage-metric-val">
                {toolTokens.toLocaleString()} ({formatTruncatedPercent2(toolTokens, ctxWin)})
              </span>
            </div>
            <div className="usage-legend-row">
              <span className="usage-legend-left">
                <span className="usage-legend-dot messages" />
                <span>{t('usageMessages')}</span>
              </span>
              <span className="usage-metric-val">
                {msgTokens.toLocaleString()} ({formatTruncatedPercent2(msgTokens, ctxWin)})
              </span>
            </div>
          </div>

          <div className="popover-divider" style={{ margin: '0' }} />

          <div className="usage-popover-grid">
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('usageInputWindow')}</span>
              <span className="usage-metric-val">
                {meter.inputTokens.toLocaleString()} / {formatWindowSize(ctxWin)}
              </span>
            </div>
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('usageOutputTokens')}</span>
              <span className="usage-metric-val">{meter.outputTokens.toLocaleString()}</span>
            </div>
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('inspectorCacheHit')}</span>
              <span className="usage-metric-val">{cacheHitLabel}</span>
            </div>
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('inspectorCompactions')}</span>
              <span className="usage-metric-val">{meter.compactionCount}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
