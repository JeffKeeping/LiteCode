import React, { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import type { UsageAnalyticsSummary } from '../types';

interface UsageAnalyticsPanelProps {
  data: UsageAnalyticsSummary | null;
  loading: boolean;
}

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(2)}K`;
  return String(Math.round(n));
}

function formatTooltipTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return Math.round(n).toLocaleString('en-US');
}

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const sec = Math.floor(ms / 1000);
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${remSec}s`;
  return `${remSec}s`;
}

function intensityLevel(value: number, maxVal: number): number {
  if (value <= 0 || maxVal <= 0) return 0;
  const ratio = value / maxVal;
  if (ratio >= 0.72) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

export const UsageAnalyticsPanel: React.FC<UsageAnalyticsPanelProps> = ({ data, loading }) => {
  const { t } = useI18n();
  const [heatmapMode, setHeatmapMode] = useState<'daily' | 'weekly' | 'cumulative'>('daily');
  const [trendRange, setTrendRange] = useState<7 | 30>(7);
  const [hoveredTip, setHoveredTip] = useState<string>('');
  const [hoveredBarIdx, setHoveredBarIdx] = useState<number | null>(null);

  const heatmapCells = useMemo(() => {
    const series = data?.dailySeries ?? [];
    if (series.length === 0) return { weeks: [] as Array<Array<{ date: string; value: number; level: number; turns: number }>>, maxVal: 0 };

    let values: number[];
    if (heatmapMode === 'weekly') {
      values = series.map((_, idx) => {
        let sum = 0;
        for (let j = Math.max(0, idx - 6); j <= idx; j++) sum += series[j]!.tokens;
        return sum;
      });
    } else if (heatmapMode === 'cumulative') {
      let running = 0;
      values = series.map((d) => {
        running += d.tokens;
        return running;
      });
    } else {
      values = series.map((d) => d.tokens);
    }

    const maxVal = Math.max(0, ...values);
    const weeks: Array<Array<{ date: string; value: number; level: number; turns: number }>> = [];
    for (let i = 0; i < series.length; i += 7) {
      const col = [];
      for (let j = i; j < Math.min(series.length, i + 7); j++) {
        const entry = series[j]!;
        const v = values[j] ?? 0;
        col.push({
          date: entry.date,
          value: v,
          level: intensityLevel(v, maxVal),
          turns: entry.turns,
        });
      }
      weeks.push(col);
    }
    return { weeks, maxVal };
  }, [data?.dailySeries, heatmapMode]);

  const trendBars = useMemo(() => {
    const series = data?.dailySeries ?? [];
    const slice = series.slice(-trendRange);
    const maxVal = Math.max(1, ...slice.map((d) => d.tokens));
    const totalCols = slice.length;
    return slice.map((d, idx) => {
      let tooltipAlign: 'left' | 'center' | 'right' = 'center';
      if (totalCols <= 7) {
        if (idx === 0) tooltipAlign = 'left';
        else if (idx === totalCols - 1) tooltipAlign = 'right';
      } else {
        if (idx <= 3) tooltipAlign = 'left';
        else if (idx >= totalCols - 4) tooltipAlign = 'right';
      }
      return {
        date: d.date,
        shortLabel:
          trendRange === 7 || idx % 5 === 0 || idx === totalCols - 1
            ? d.date.slice(5)
            : '',
        tokens: d.tokens,
        inputTokens: d.inputTokens,
        outputTokens: d.outputTokens,
        heightPct: d.tokens > 0 ? Math.max(6, Math.round((d.tokens / maxVal) * 100)) : 2,
        tooltipAlign,
      };
    });
  }, [data?.dailySeries, trendRange]);

  if (loading && !data) {
    return <div className="local-empty-state">{t('analyticsLoading')}</div>;
  }

  if (!data || (data.totalTokens === 0 && data.totalTurns === 0)) {
    return <div className="local-empty-state">{t('analyticsEmpty')}</div>;
  }

  return (
    <div className="analytics-panel">
      {/* 5-Card KPI Strip */}
      <div className="analytics-kpi-grid">
        <div className="analytics-kpi-card">
          <span className="analytics-kpi-label">{t('analyticsKpiTotalTokens')}</span>
          <span className="analytics-kpi-value accent">
            {formatCompactTokens(data.totalTokens)}
          </span>
        </div>
        <div className="analytics-kpi-card">
          <span className="analytics-kpi-label">{t('analyticsKpiPeakTokens')}</span>
          <span className="analytics-kpi-value">
            {formatCompactTokens(data.peakDailyTokens)}
          </span>
        </div>
        <div className="analytics-kpi-card">
          <span className="analytics-kpi-label">{t('analyticsKpiLongestSession')}</span>
          <span className="analytics-kpi-value">
            {formatDurationCompact(data.longestSessionDurationMs)}
          </span>
        </div>
        <div className="analytics-kpi-card">
          <span className="analytics-kpi-label">{t('analyticsKpiCurrentStreak')}</span>
          <span className="analytics-kpi-value">
            {data.currentStreakDays} {t('analyticsDaysUnit')}
          </span>
        </div>
        <div className="analytics-kpi-card">
          <span className="analytics-kpi-label">{t('analyticsKpiLongestStreak')}</span>
          <span className="analytics-kpi-value">
            {data.longestStreakDays} {t('analyticsDaysUnit')}
          </span>
        </div>
      </div>

      {/* 180-Day Electric Purple Activity Heatmap */}
      <div className="analytics-card">
        <div className="analytics-card-head">
          <span className="analytics-card-title">{t('analyticsHeatmapTitle')}</span>
          <div className="analytics-seg-group" role="tablist">
            {(
              [
                ['daily', t('analyticsModeDaily')],
                ['weekly', t('analyticsModeWeekly')],
                ['cumulative', t('analyticsModeCumulative')],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={heatmapMode === mode}
                className={`analytics-seg-btn ${heatmapMode === mode ? 'active' : ''}`}
                onClick={() => setHeatmapMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="analytics-heatmap-scroll">
          <div className="analytics-heatmap-grid">
            {heatmapCells.weeks.map((week, wIdx) => (
              <div key={wIdx} className="analytics-heatmap-week">
                {week.map((cell) => {
                  const tip = `${cell.date} · ${formatCompactTokens(cell.value)} tokens`;
                  return (
                    <div
                      key={cell.date}
                      className={`analytics-heatmap-cell ${cell.level > 0 ? `lv-${cell.level}` : ''}`}
                      title={tip}
                      onMouseEnter={() => setHoveredTip(tip)}
                      onMouseLeave={() => setHoveredTip('')}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        <div className="analytics-heatmap-footer">
          <span>{hoveredTip || `${data.totalTurns} turns`}</span>
          <span className="analytics-legend-scale">
            <span>{t('analyticsLess')}</span>
            <span className="analytics-heatmap-cell" />
            <span className="analytics-heatmap-cell lv-1" />
            <span className="analytics-heatmap-cell lv-2" />
            <span className="analytics-heatmap-cell lv-3" />
            <span className="analytics-heatmap-cell lv-4" />
            <span>{t('analyticsMore')}</span>
          </span>
        </div>
      </div>

      {/* 7d / 30d Token Trend Bar Chart */}
      <div className="analytics-card analytics-trend-card">
        <div className="analytics-card-head">
          <span className="analytics-card-title">{t('analyticsTrendTitle')}</span>
          <div className="analytics-seg-group" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={trendRange === 7}
              className={`analytics-seg-btn ${trendRange === 7 ? 'active' : ''}`}
              onClick={() => {
                setHoveredBarIdx(null);
                setTrendRange(7);
              }}
            >
              {t('analyticsRange7d')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={trendRange === 30}
              className={`analytics-seg-btn ${trendRange === 30 ? 'active' : ''}`}
              onClick={() => {
                setHoveredBarIdx(null);
                setTrendRange(30);
              }}
            >
              {t('analyticsRange30d')}
            </button>
          </div>
        </div>

        <div
          className="analytics-trend-bars"
          onMouseLeave={() => setHoveredBarIdx(null)}
        >
          {trendBars.map((bar, idx) => {
            const isHovered = hoveredBarIdx === idx;
            const hasBreakdown = bar.inputTokens > 0 || bar.outputTokens > 0;
            return (
              <div
                key={bar.date}
                className={`analytics-bar-col ${isHovered ? 'hovered' : ''}`}
                tabIndex={0}
                role="figure"
                aria-label={`${bar.date}: ${formatTooltipTokenCount(bar.tokens)} tokens`}
                onMouseEnter={() => setHoveredBarIdx(idx)}
                onFocus={() => setHoveredBarIdx(idx)}
                onBlur={() => setHoveredBarIdx((cur) => (cur === idx ? null : cur))}
              >
                {isHovered && (
                  <div
                    className={`analytics-bar-tooltip align-${bar.tooltipAlign}`}
                    role="tooltip"
                  >
                    <div className="analytics-bar-tooltip-date">{bar.date}</div>
                    <div className="analytics-bar-tooltip-total">
                      {formatTooltipTokenCount(bar.tokens)} tokens
                    </div>
                    {hasBreakdown && (
                      <div className="analytics-bar-tooltip-sub">
                        <span>
                          {t('analyticsTooltipInput')} {formatTooltipTokenCount(bar.inputTokens)}
                        </span>
                        <span className="analytics-bar-tooltip-sep">/</span>
                        <span>
                          {t('analyticsTooltipOutput')} {formatTooltipTokenCount(bar.outputTokens)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
                <div className="analytics-bar-track">
                  <div
                    className={`analytics-bar-fill ${bar.tokens === 0 ? 'empty' : ''}`}
                    style={{
                      height: `${bar.heightPct}%`,
                    }}
                  />
                </div>
                <span className="analytics-bar-label">{bar.shortLabel || '\u00A0'}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Per-Model Usage Distribution */}
      {data.modelBreakdown.length > 0 && (
        <div className="analytics-card">
          <div className="analytics-card-head">
            <span className="analytics-card-title">{t('analyticsModelTitle')}</span>
          </div>
          <div className="analytics-model-list">
            {data.modelBreakdown.slice(0, 8).map((item) => (
              <div className="analytics-model-row" key={`${item.providerId}:${item.modelId}`}>
                <div className="analytics-model-top">
                  <span className="analytics-model-name">{item.modelId}</span>
                  <span className="analytics-model-meta">
                    {formatCompactTokens(item.tokens)} · {item.calls} {t('analyticsCallsUnit')} ·{' '}
                    {item.sharePct.toFixed(1)}%
                  </span>
                </div>
                <div className="analytics-model-track">
                  <div
                    className="analytics-model-fill"
                    style={{
                      transform: `scaleX(${Math.max(0.02, Math.min(1, item.sharePct / 100))})`,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
