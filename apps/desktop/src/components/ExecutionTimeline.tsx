import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BrandStepCommandIcon,
  BrandStepDiffDrawerIcon,
  BrandStepEditIcon,
  BrandStepReadIcon,
  BrandStepToolIcon,
  BrandThinkingIcon,
  BrandTimerIcon,
} from './BrandIcons';
import { useI18n } from '../i18n';
import type { ToolCallCardView, ToolResultCardView } from '../types';
import type { DiffDrawerTarget } from './DiffInspectorDrawer';
import { ErrorBoundary } from './ErrorBoundary';

export type TimelineStepItem =
  | {
      id: string;
      kind: 'thinking';
      text: string;
      streaming?: boolean;
      timestamp?: number;
    }
  | {
      id: string;
      kind: 'tool';
      toolName: string;
      args?: Record<string, unknown>;
      callCard?: ToolCallCardView;
      resultCard?: ToolResultCardView;
      pending?: boolean;
      timestamp?: number;
    };

type SemanticActionCategory = 'thinking' | 'read' | 'command' | 'edit' | 'generic';

const INITIAL_LINE_WINDOW = 120;
const LINE_WINDOW_STEP = 200;
const MAX_LINE_CHARS = 1200;

function safeText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return '';
  try {
    return typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val);
  } catch {
    return '';
  }
}

function classifyTool(toolName: string, cardKind?: string): SemanticActionCategory {
  if (toolName === 'edit_file' || toolName === 'write_file' || cardKind === 'diff') {
    return 'edit';
  }
  if (toolName === 'run_shell' || toolName === 'run_code' || cardKind === 'terminal') {
    return 'command';
  }
  if (
    toolName === 'read_file' ||
    toolName === 'list_dir' ||
    toolName === 'search_files' ||
    toolName === 'web_fetch' ||
    cardKind === 'read' ||
    cardKind === 'search' ||
    cardKind === 'web'
  ) {
    return 'read';
  }
  return 'generic';
}

function extractRawFilePath(step: Extract<TimelineStepItem, { kind: 'tool' }>): string | null {
  const candidate =
    step.resultCard?.path ??
    step.callCard?.path ??
    (typeof step.args?.path === 'string' ? step.args.path : undefined);
  if (!candidate || candidate === '.' || candidate === './') return null;
  return candidate;
}

function shortTargetLabel(step: Extract<TimelineStepItem, { kind: 'tool' }>): string {
  const rawPath = extractRawFilePath(step);
  if (rawPath) {
    const segs = rawPath.split(/[\\/]/).filter(Boolean);
    return segs.length > 0 ? segs[segs.length - 1]! : rawPath;
  }
  if (step.callCard?.command) return safeText(step.callCard.command).slice(0, 64);
  if (step.callCard?.query) return `"${safeText(step.callCard.query).slice(0, 48)}"`;
  if (step.callCard?.url) return safeText(step.callCard.url).slice(0, 64);
  return step.toolName;
}

function estimateFallbackDiffLines(before?: unknown, after?: unknown): { added: number; removed: number } {
  const bStr = safeText(before);
  const aStr = safeText(after);
  return {
    added: aStr ? aStr.split(/\r?\n/).length : 0,
    removed: bStr ? bStr.split(/\r?\n/).length : 0,
  };
}

function formatCompactDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

/**
 * Item 7: High-affordance enlarged disclosure triangle (13px-14px visual glyph inside >=24x24px hit target).
 */
const DisclosureTriangle: React.FC<{ open: boolean; size?: number }> = ({ open, size = 13 }) => (
  <span className="disclosure-hit-target" aria-hidden="true">
    <svg
      className={`disclosure-triangle-svg ${open ? 'open' : ''}`}
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
    >
      <path d="M3.75 2.1L9 6L3.75 9.9V2.1Z" fill="currentColor" />
    </svg>
  </span>
);

/**
 * Windowed paginated text viewer so expanding 512KB terminal stdout NEVER blocks or crashes Chromium.
 */
const PaginatedLogBlock: React.FC<{
  text: string;
  danger?: boolean;
}> = ({ text, danger }) => {
  const { t } = useI18n();
  const [visibleLines, setVisibleLines] = useState(INITIAL_LINE_WINDOW);

  const lines = useMemo(() => {
    const rawLines = safeText(text).split(/\r?\n/);
    return rawLines.map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} …` : l));
  }, [text]);

  if (lines.length === 0 || (lines.length === 1 && !lines[0])) return null;

  const shown = lines.slice(0, visibleLines);
  const remaining = Math.max(0, lines.length - shown.length);

  return (
    <div style={danger ? { color: 'var(--status-danger)' } : undefined}>
      <div>{shown.join('\n')}</div>
      {remaining > 0 && (
        <button
          type="button"
          className="ghost-dropdown-btn"
          style={{ marginTop: 6, height: 24, fontSize: 11.5 }}
          onClick={(e) => {
            e.stopPropagation();
            setVisibleLines((n) => n + LINE_WINDOW_STEP);
          }}
        >
          {t('loadMoreLines')} (+{remaining})
        </button>
      )}
    </div>
  );
};

const TimelineRowInner: React.FC<{
  item: TimelineStepItem;
  onOpenFilePreview?: (filePath: string) => void;
  onOpenDiffDrawer?: (target: DiffDrawerTarget) => void;
}> = React.memo(({ item, onOpenFilePreview, onOpenDiffDrawer }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  if (item.kind === 'thinking') {
    const body = safeText(item.text);
    if (!body.trim()) return null;
    return (
      <div className="timeline-node">
        <button
          type="button"
          className="timeline-row-trigger"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          <DisclosureTriangle open={expanded} size={13} />
          <span className="timeline-icon thinking">
            <BrandThinkingIcon size={14} strokeWidth={1.65} />
          </span>
          <span className="timeline-action-label">{t('actionThinking')}</span>
          {item.streaming && <span className="timeline-live-dot" />}
        </button>
        {expanded && (
          <div className="timeline-detail thinking-body">
            <PaginatedLogBlock text={body} />
          </div>
        )}
      </div>
    );
  }

  const category = classifyTool(item.toolName, item.resultCard?.kind ?? item.callCard?.kind);
  const rawFilePath = extractRawFilePath(item);
  const target = shortTargetLabel(item);
  const status = item.pending ? 'running' : (item.resultCard?.status ?? 'ok');
  const isFileClickable =
    Boolean(rawFilePath && onOpenFilePreview) &&
    (category === 'edit' || item.toolName === 'read_file');

  let actionLabel = t('actionGeneric');
  let icon = <BrandStepToolIcon size={14} strokeWidth={1.65} />;
  if (category === 'read') {
    actionLabel = t('actionRead');
    icon = <BrandStepReadIcon size={14} strokeWidth={1.65} />;
  } else if (category === 'command') {
    actionLabel = t('actionRunCommand');
    icon = <BrandStepCommandIcon size={14} strokeWidth={1.65} />;
  } else if (category === 'edit') {
    actionLabel = t('actionEditFile');
    icon = <BrandStepEditIcon size={14} strokeWidth={1.65} />;
  }

  let addedLines: number | undefined = item.resultCard?.addedLines;
  let removedLines: number | undefined = item.resultCard?.removedLines;
  if (
    category === 'edit' &&
    item.resultCard &&
    addedLines === undefined &&
    removedLines === undefined
  ) {
    const est = estimateFallbackDiffLines(item.resultCard.before, item.resultCard.after);
    addedLines = est.added;
    removedLines = est.removed;
  }

  const beforeText = safeText(item.resultCard?.before);
  const afterText = safeText(item.resultCard?.after);
  const stdoutText = safeText(item.resultCard?.stdout);
  const stderrText = safeText(item.resultCard?.stderr);

  // Round-5 Item 4: Clicking an `edit` step opens the Slide-out IDE Unified Diff Drawer
  // instead of expanding a cramped inline code block inside the chat stream.
  const isDiffDrawerStep = category === 'edit';

  const triggerDiffDrawer = () => {
    if (!onOpenDiffDrawer) return;
    onOpenDiffDrawer({
      filePath: rawFilePath ?? target,
      displayName: target,
      before: beforeText,
      after: afterText,
      addedLines,
      removedLines,
    });
  };

  return (
    <div className="timeline-node">
      <div
        className={`timeline-row-trigger ${isDiffDrawerStep ? 'diff-trigger-row' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={isDiffDrawerStep ? undefined : expanded}
        title={isDiffDrawerStep ? t('openDiffDrawerTooltip') : undefined}
        onClick={(e) => {
          e.stopPropagation();
          if (isDiffDrawerStep) {
            triggerDiffDrawer();
          } else {
            setExpanded((v) => !v);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (isDiffDrawerStep) {
              triggerDiffDrawer();
            } else {
              setExpanded((v) => !v);
            }
          }
        }}
      >
        {isDiffDrawerStep ? (
          <span className="disclosure-hit-target diff-open-affordance" aria-hidden="true">
            <BrandStepDiffDrawerIcon size={13} strokeWidth={1.7} />
          </span>
        ) : (
          <DisclosureTriangle open={expanded} size={13} />
        )}
        <span className={`timeline-icon ${category}`}>{icon}</span>
        <span className="timeline-action-label">{actionLabel}</span>

        {isDiffDrawerStep ? (
          <span className="inline-file-link timeline-target-link" title={rawFilePath ?? target}>
            {target}
          </span>
        ) : isFileClickable ? (
          <button
            type="button"
            className="inline-file-link timeline-target-link"
            title={target}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFilePreview?.(rawFilePath!);
            }}
          >
            {target}
          </button>
        ) : (
          <span className="timeline-target">{target}</span>
        )}

        <span className="timeline-right-meta">
          {category === 'edit' && !item.pending && status === 'ok' && (
            <span className="diff-delta-group">
              {(addedLines ?? 0) > 0 && <span className="diff-delta-add">+{addedLines}</span>}
              {(removedLines ?? 0) > 0 && <span className="diff-delta-del">-{removedLines}</span>}
              {(addedLines ?? 0) === 0 && (removedLines ?? 0) === 0 && (
                <span className="diff-delta-add">+0</span>
              )}
            </span>
          )}

          {status === 'running' && <span className="timeline-live-dot" />}
          {(status === 'error' || status === 'denied') && (
            <span className={`tool-status-badge ${status}`}>
              {status === 'denied' ? t('toolDenied') : t('toolError')}
            </span>
          )}
        </span>
      </div>

      {!isDiffDrawerStep && expanded && (
        <div className="timeline-detail">
          {!item.resultCard ? (
            <div className="muted-note">{t('toolRunning')}...</div>
          ) : category === 'command' ? (
            <div className="timeline-code">
              {item.callCard?.command && (
                <div style={{ color: 'var(--text-muted)', marginBottom: 4 }}>
                  $ {safeText(item.callCard.command)}
                </div>
              )}
              {stdoutText && <PaginatedLogBlock text={stdoutText} />}
              {stderrText && <PaginatedLogBlock text={stderrText} danger />}
              {!stdoutText && !stderrText && <div className="muted-note">({t('noOutput')})</div>}
            </div>
          ) : Array.isArray(item.resultCard.matches) && item.resultCard.matches.length > 0 ? (
            <div className="timeline-code">
              {item.resultCard.matches.slice(0, 60).map((m, i) => (
                <div key={i}>
                  {safeText(m.path)}
                  {m.line ? `:${m.line}` : ''} — {safeText(m.preview)}
                </div>
              ))}
            </div>
          ) : (
            <div className="timeline-code">
              <PaginatedLogBlock
                text={safeText(item.resultCard.content || item.resultCard.summary || t('toolDone'))}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * Item 3 & 7: Two-Level Nested Accordion Execution Timeline
 * Round-5 Item 3: Master summary row hides red "失败" badge to eliminate anxiety from intermediate retries.
 * Round-5 Item 4: Edit steps trigger the Slide-out IDE Unified Diff Drawer instead of inline expansion.
 */
export const ExecutionTimeline: React.FC<{
  items: TimelineStepItem[];
  durationMs?: number | null;
  onOpenFilePreview?: (filePath: string) => void;
  onOpenDiffDrawer?: (target: DiffDrawerTarget) => void;
}> = React.memo(({ items, durationMs, onOpenFilePreview, onOpenDiffDrawer }) => {
  const { t } = useI18n();

  const nonEmpty = useMemo(
    () => items.filter((it) => it.kind === 'tool' || safeText(it.text).trim().length > 0),
    [items]
  );

  const summary = useMemo(() => {
    let isLive = false;
    let totalAdded = 0;
    let totalRemoved = 0;
    let hasEdits = false;
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = 0;
    const categoryOrder: SemanticActionCategory[] = [];

    for (const item of nonEmpty) {
      if (typeof item.timestamp === 'number' && item.timestamp > 0) {
        if (item.timestamp < minTs) minTs = item.timestamp;
        if (item.timestamp > maxTs) maxTs = item.timestamp;
      }
      if (item.kind === 'thinking') {
        if (item.streaming) isLive = true;
        if (!categoryOrder.includes('thinking')) categoryOrder.push('thinking');
      } else {
        if (item.pending) isLive = true;
        const cat = classifyTool(item.toolName, item.resultCard?.kind ?? item.callCard?.kind);
        if (!categoryOrder.includes(cat)) categoryOrder.push(cat);
        if (cat === 'edit' && item.resultCard && item.resultCard.status === 'ok') {
          hasEdits = true;
          if (item.resultCard.addedLines !== undefined || item.resultCard.removedLines !== undefined) {
            totalAdded += item.resultCard.addedLines ?? 0;
            totalRemoved += item.resultCard.removedLines ?? 0;
          } else {
            const est = estimateFallbackDiffLines(item.resultCard.before, item.resultCard.after);
            totalAdded += est.added;
            totalRemoved += est.removed;
          }
        }
      }
    }

    const spanMs =
      typeof durationMs === 'number' && durationMs > 0
        ? durationMs
        : Number.isFinite(minTs) && maxTs > minTs
          ? maxTs - minTs
          : null;

    return {
      isLive,
      totalAdded,
      totalRemoved,
      hasEdits,
      categoryOrder,
      spanMs,
    };
  }, [nonEmpty, durationMs]);

  const [masterExpanded, setMasterExpanded] = useState<boolean>(summary.isLive);
  const userToggledRef = useRef(false);
  const prevLiveRef = useRef(summary.isLive);

  useEffect(() => {
    if (prevLiveRef.current !== summary.isLive) {
      if (!userToggledRef.current) {
        setMasterExpanded(summary.isLive);
      }
      prevLiveRef.current = summary.isLive;
    }
  }, [summary.isLive]);

  if (nonEmpty.length === 0) return null;

  const categoryLabelMap: Record<SemanticActionCategory, string> = {
    thinking: t('actionThinking'),
    read: t('actionRead'),
    command: t('actionRunCommand'),
    edit: t('actionEditFile'),
    generic: t('actionGeneric'),
  };

  const categoriesText = summary.categoryOrder.map((c) => categoryLabelMap[c]).join(' / ');
  const headlinePrefix = summary.isLive
    ? t('masterStepsRunning').replace('{count}', String(nonEmpty.length))
    : t('masterStepsDone').replace('{count}', String(nonEmpty.length));

  return (
    <div className={`master-timeline-group ${masterExpanded ? 'expanded' : 'collapsed'}`}>
      <button
        type="button"
        className="master-timeline-header"
        aria-expanded={masterExpanded}
        onClick={() => {
          userToggledRef.current = true;
          setMasterExpanded((v) => !v);
        }}
      >
        <DisclosureTriangle open={masterExpanded} size={14} />

        {summary.isLive && <span className="timeline-live-dot" />}

        <span className="master-timeline-summary">
          <span className="master-timeline-headline">{headlinePrefix}</span>
          {categoriesText && (
            <>
              <span className="master-timeline-sep">·</span>
              <span className="master-timeline-cats">{categoriesText}</span>
            </>
          )}
        </span>

        <span className="timeline-right-meta">
          {summary.hasEdits && (
            <span className="diff-delta-group">
              {summary.totalAdded > 0 && <span className="diff-delta-add">+{summary.totalAdded}</span>}
              {summary.totalRemoved > 0 && (
                <span className="diff-delta-del">-{summary.totalRemoved}</span>
              )}
              {summary.totalAdded === 0 && summary.totalRemoved === 0 && (
                <span className="diff-delta-add">+0</span>
              )}
            </span>
          )}
          {!summary.isLive && summary.spanMs !== null && summary.spanMs >= 1000 && (
            <span className="master-timeline-duration">
              <BrandTimerIcon size={12} strokeWidth={1.65} />
              <span>{formatCompactDuration(summary.spanMs)}</span>
            </span>
          )}
        </span>
      </button>

      {masterExpanded && (
        <div className="master-timeline-body">
          <div className="execution-timeline">
            {nonEmpty.map((item) => (
              <ErrorBoundary key={item.id} compact>
                <TimelineRowInner
                  item={item}
                  onOpenFilePreview={onOpenFilePreview}
                  onOpenDiffDrawer={onOpenDiffDrawer}
                />
              </ErrorBoundary>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});
