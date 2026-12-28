import React, { useCallback, useEffect, useRef } from 'react';
import { useI18n } from '../i18n';
import { CrispTooltip } from './CrispTooltip';
import { useActivePopover, usePresence } from './Presence';
import type { TokenMeterState } from '../types';

interface ContextUsageRingProps {
  tokenMeter?: TokenMeterState | null;
  activeModelContextWindow?: number | null;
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

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(
  ({ tokenMeter, activeModelContextWindow }) => {
  const { t } = useI18n();
  const { open, setOpen, toggle } = useActivePopover('context-usage');
  const presence = usePresence(open, 130);
  const wrapRef = useRef<HTMLDivElement>(null);
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinnedByClickRef = useRef(false);

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current) {
      clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) pinnedByClickRef.current = false;
  }, [open]);

  useEffect(() => {
    return () => clearHoverTimers();
  }, [clearHoverTimers]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        pinnedByClickRef.current = false;
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        pinnedByClickRef.current = false;
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen]);

  const handleMouseEnter = () => {
    clearHoverTimers();
    if (open) return;
    // Round-23 Item 10: 80ms hover delay before smoothly floating the context card up
    hoverOpenTimerRef.current = setTimeout(() => {
      hoverOpenTimerRef.current = null;
      setOpen(true);
    }, 80);
  };

  const handleMouseLeave = () => {
    clearHoverTimers();
    if (pinnedByClickRef.current) return;
    hoverCloseTimerRef.current = setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setOpen(false);
    }, 130);
  };

  const meter = tokenMeter ?? DEFAULT_METER;
  const ctxWin = Math.max(
    1,
    typeof activeModelContextWindow === 'number' && activeModelContextWindow > 0
      ? activeModelContextWindow
      : meter.contextWindow || 262_144
  );
  const rawUtil =
    meter.inputTokens > 0
      ? Math.min(1, meter.inputTokens / ctxWin)
      : Number.isFinite(meter.utilization)
        ? meter.utilization
        : 0;
  const pct = Math.max(0, Math.min(100, Math.floor(rawUtil * 100)));
  const cacheHitLabel = formatTruncatedPercent2(meter.cachedTokens, meter.inputTokens);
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

  // Round-32 Achromatic Minimalism: neutral charcoal arc (#525252), soft amber only above 85%
  const toneClass = pct >= 85 ? 'warn' : 'normal';
  const strokeColor =
    pct >= 85 ? 'var(--status-warn)' : 'var(--context-ring-arc)';

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);

  return (
    <div
      className="context-ring-wrap"
      ref={wrapRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <CrispTooltip
        label={t('inspectorContext')}
        sublabel={`${pct}%`}
        placement="top"
        disabled={open || presence.present}
      >
        <button
          type="button"
          className={`context-ring-trigger ${toneClass} ${open ? 'open' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${t('inspectorContext')} ${pct}%`}
          onClick={() => {
            clearHoverTimers();
            if (open && pinnedByClickRef.current) {
              pinnedByClickRef.current = false;
              setOpen(false);
            } else {
              pinnedByClickRef.current = true;
              if (!open) toggle();
            }
          }}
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

      {presence.present && (
        <div
          className="usage-popover"
          data-state={presence.state}
          onAnimationEnd={presence.onAnimationEnd}
          role="dialog"
          aria-label={t('inspectorContext')}
        >
          <div className="usage-popover-head">
            <span className="usage-popover-title">{t('inspectorContext')}</span>
            <span className={`usage-popover-pct ${toneClass}`}>
              {formatTruncatedPercent2(meter.inputTokens, ctxWin)}
            </span>
          </div>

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
