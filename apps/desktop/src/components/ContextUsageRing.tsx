import React, { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { TokenMeterState } from '../types';

interface ContextUsageRingProps {
  tokenMeter?: TokenMeterState | null;
}

const DEFAULT_METER: TokenMeterState = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  contextWindow: 128_000,
  utilization: 0,
  compactionCount: 0,
};

function formatWindowSize(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '128K';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export const ContextUsageRing: React.FC<ContextUsageRingProps> = React.memo(({ tokenMeter }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const meter = tokenMeter ?? DEFAULT_METER;
  const rawUtil = Number.isFinite(meter.utilization) ? meter.utilization : 0;
  const pct = Math.max(0, Math.min(100, Math.round(rawUtil * 100)));
  const cacheRate =
    meter.inputTokens > 0
      ? Math.max(0, Math.min(100, Math.round((meter.cachedTokens / meter.inputTokens) * 100)))
      : 0;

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
      <button
        type="button"
        className={`context-ring-trigger ${toneClass} ${open ? 'open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t('inspectorContext')} ${pct}%`}
        title={`${t('inspectorContext')}: ${pct}%`}
        onClick={() => setOpen((v) => !v)}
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

      {open && (
        <div className="usage-popover" role="dialog" aria-label={t('inspectorContext')}>
          <div className="usage-popover-head">
            <span className="usage-popover-title">{t('inspectorContext')}</span>
            <span className={`usage-popover-pct ${toneClass}`}>{pct}%</span>
          </div>

          <div className="meter-track">
            <div
              className="meter-fill"
              style={{
                width: `${pct}%`,
                background: strokeColor,
              }}
            />
          </div>

          <div className="usage-popover-grid">
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('usageInputWindow')}</span>
              <span className="usage-metric-val">
                {meter.inputTokens.toLocaleString()} / {formatWindowSize(meter.contextWindow)}
              </span>
            </div>
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('usageOutputTokens')}</span>
              <span className="usage-metric-val">{meter.outputTokens.toLocaleString()}</span>
            </div>
            <div className="usage-metric-row">
              <span className="usage-metric-label">{t('inspectorCacheHit')}</span>
              <span className="usage-metric-val">{cacheRate}%</span>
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
