import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  BrandCodeFileIcon,
  BrandDocFileIcon,
  BrandFolderIcon,
  BrandImageFileIcon,
  BrandMarkdownFileIcon,
  BrandStepSearchIcon,
  BrandStepToolIcon,
  BrandStepWebIcon,
  BrandThinkingIcon,
  BrandTimerIcon,
  BrandVideoFileIcon,
} from './BrandIcons';
import { useI18n, type Locale } from '../i18n';
import type { ToolCallCardView, ToolResultCardView } from '../types';
import type { DiffDrawerTarget } from './DiffInspectorDrawer';
import type { FileContextTarget } from './FileContextMenu';
import type { PreviewLineRange } from '../utils/syntaxHighlight';
import type { LightboxMediaItem } from './MediaLightbox';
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
      /** Round-16 Item 3: Live streaming byte volume while file arguments are still arriving */
      liveBytesWritten?: number;
      liveAddedLines?: number;
      liveRemovedLines?: number;
      liveCreated?: boolean;
      timestamp?: number;
    };

type MasterSummaryBucket = 'thinking' | 'explore' | 'image' | 'command' | 'create' | 'edit' | 'tool';

const INITIAL_LINE_WINDOW = 120;
const LINE_WINDOW_STEP = 200;
const MAX_LINE_CHARS = 1200;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|m4v)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const CODE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|hpp|cs|rb|php|html|htm|css|scss|less|json|yaml|yml|toml|xml|sql|sh|ps1|bat|cmd|vue|svelte)$/i;

function safeText(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return '';
  try {
    return typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val);
  } catch {
    return '';
  }
}

function extractRawFilePath(step: Extract<TimelineStepItem, { kind: 'tool' }>): string | null {
  const candidate =
    step.resultCard?.path ??
    step.callCard?.path ??
    (typeof step.args?.path === 'string' ? step.args.path : undefined);
  if (!candidate) return null;
  return candidate;
}

function baseFileName(filePath: string): string {
  const cleaned = filePath.replace(/[\\/]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === './') return '.';
  const segs = cleaned.split(/[\\/]/).filter(Boolean);
  return segs.length > 0 ? segs[segs.length - 1]! : cleaned;
}

function isImageReadStep(step: Extract<TimelineStepItem, { kind: 'tool' }>): boolean {
  if (step.toolName !== 'read_file') return false;
  const metaCat = step.resultCard?.meta?.category ?? step.callCard?.meta?.category;
  if (metaCat === 'image') return true;
  const p = extractRawFilePath(step);
  return Boolean(p && IMAGE_EXT_RE.test(p));
}

function isCreatedFileStep(step: Extract<TimelineStepItem, { kind: 'tool' }>): boolean {
  if (step.toolName === 'create_file') return true;
  if (step.toolName !== 'write_file') return false;
  if (typeof step.resultCard?.meta?.created === 'boolean') {
    return step.resultCard.meta.created;
  }
  if (typeof step.liveCreated === 'boolean') {
    return step.liveCreated;
  }
  const before = safeText(step.resultCard?.before);
  return !before;
}

function extractLineRange(step: Extract<TimelineStepItem, { kind: 'tool' }>): PreviewLineRange | undefined {
  if (step.toolName !== 'read_file' || isImageReadStep(step)) return undefined;
  const metaStart = step.resultCard?.meta?.startLine ?? step.callCard?.meta?.startLine;
  const metaEnd = step.resultCard?.meta?.endLine ?? step.callCard?.meta?.endLine;
  if (typeof metaStart === 'number' && metaStart > 0) {
    const end = typeof metaEnd === 'number' && metaEnd >= metaStart ? metaEnd : undefined;
    return { startLine: metaStart, endLine: end };
  }
  const argStart = typeof step.args?.startLine === 'number' ? step.args.startLine : undefined;
  const argEnd = typeof step.args?.endLine === 'number' ? step.args.endLine : undefined;
  if (argStart !== undefined || argEnd !== undefined) {
    const start = Math.max(1, argStart ?? 1);
    const end = argEnd !== undefined && argEnd >= start ? argEnd : undefined;
    return { startLine: start, endLine: end };
  }
  const argOffset = typeof step.args?.offset === 'number' ? step.args.offset : undefined;
  const argLimit = typeof step.args?.limit === 'number' ? step.args.limit : undefined;
  if (argOffset !== undefined || argLimit !== undefined) {
    const start = Math.max(1, argOffset ?? 1);
    const end = argLimit ? start + Math.max(1, argLimit) - 1 : undefined;
    return { startLine: start, endLine: end };
  }
  return undefined;
}

function extractLineRangeBadge(step: Extract<TimelineStepItem, { kind: 'tool' }>): string | null {
  if (step.toolName !== 'read_file' || isImageReadStep(step)) return null;
  const metaStart = step.resultCard?.meta?.startLine ?? step.callCard?.meta?.startLine;
  const metaEnd = step.resultCard?.meta?.endLine ?? step.callCard?.meta?.endLine;
  if (typeof metaStart === 'number' && typeof metaEnd === 'number' && metaStart > 0 && metaEnd >= metaStart) {
    return metaStart === metaEnd ? `#L${metaStart}` : `#L${metaStart}-${metaEnd}`;
  }
  const argStart = typeof step.args?.startLine === 'number' ? step.args.startLine : undefined;
  const argEnd = typeof step.args?.endLine === 'number' ? step.args.endLine : undefined;
  if (argStart !== undefined || argEnd !== undefined) {
    const start = Math.max(1, argStart ?? 1);
    return argEnd !== undefined ? (argEnd === start ? `#L${start}` : `#L${start}-${argEnd}`) : `#L${start}+`;
  }
  const argOffset = typeof step.args?.offset === 'number' ? step.args.offset : undefined;
  const argLimit = typeof step.args?.limit === 'number' ? step.args.limit : undefined;
  if (argOffset !== undefined || argLimit !== undefined) {
    const start = Math.max(1, argOffset ?? 1);
    const end = argLimit ? start + Math.max(1, argLimit) - 1 : start;
    return argLimit ? `#L${start}-${end}` : `#L${start}+`;
  }
  return null;
}

function renderFileTypeMicroIcon(filePath: string | null, forceKind?: 'folder' | 'image' | 'video') {
  if (forceKind === 'folder') return <BrandFolderIcon size={13.5} strokeWidth={1.65} />;
  if (forceKind === 'image') return <BrandImageFileIcon size={13.5} strokeWidth={1.65} />;
  if (forceKind === 'video') return <BrandVideoFileIcon size={13.5} strokeWidth={1.65} />;
  const p = (filePath ?? '').toLowerCase();
  if (IMAGE_EXT_RE.test(p)) return <BrandImageFileIcon size={13.5} strokeWidth={1.65} />;
  if (VIDEO_EXT_RE.test(p)) return <BrandVideoFileIcon size={13.5} strokeWidth={1.65} />;
  if (MARKDOWN_EXT_RE.test(p)) return <BrandMarkdownFileIcon size={13.5} strokeWidth={1.65} />;
  if (CODE_EXT_RE.test(p)) return <BrandCodeFileIcon size={13.5} strokeWidth={1.65} />;
  return <BrandDocFileIcon size={13.5} strokeWidth={1.65} />;
}

/**
 * Round-11 Item 3: Concise, restrained command summary without repetitive over-translated filler.
 * Uses a short justification when supplied; otherwise distills the real normalized command snippet.
 */
function conciseCommandSummary(rawCommand: string, subtitle?: string, locale: Locale = 'zh-CN'): string {
  const cleanSub = (subtitle ?? '').replace(/\s+/g, ' ').trim();
  if (cleanSub && cleanSub.length <= 46 && !/^(?:powershell|pwsh|cmd|bash|sh)\b/i.test(cleanSub)) {
    return cleanSub;
  }

  const lines = rawCommand
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  const firstReal = (lines[0] ?? '')
    .replace(/^\s*(?:cd|Set-Location|Push-Location)\s+[^;&|]+[;&|]+\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!firstReal) {
    return locale === 'en-US' ? 'shell' : '终端脚本';
  }
  return firstReal.length > 48 ? `${firstReal.slice(0, 48)}…` : firstReal;
}

function summarizeGenericToolTarget(step: Extract<TimelineStepItem, { kind: 'tool' }>, locale: Locale): string {
  const isEn = locale === 'en-US';
  if (step.toolName === 'todo_write') {
    const items = Array.isArray(step.args?.items) ? step.args.items.length : 0;
    return isEn
      ? `todo_write · update tasks (${items})`
      : `todo_write · 更新待办清单 (${items} 项)`;
  }
  if (step.toolName.startsWith('mcp__')) {
    const parts = step.toolName.slice(5).split('__');
    const server = parts[0] ?? 'mcp';
    const tool = parts.slice(1).join('.') || 'call';
    return `${server} / ${tool}`;
  }
  const argPath = typeof step.args?.path === 'string' ? baseFileName(step.args.path) : '';
  if (argPath) return `${step.toolName} · ${argPath}`;
  if (step.callCard?.subtitle) return `${step.toolName} · ${step.callCard.subtitle.slice(0, 42)}`;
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

function formatStreamingSizeKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const kb = bytes < 1024 ? 1 : Math.max(1, Math.round(bytes / 1024));
  return `${kb} KB`;
}

function classifyMasterBucket(item: TimelineStepItem): MasterSummaryBucket {
  if (item.kind === 'thinking') return 'thinking';
  const kind = item.resultCard?.kind ?? item.callCard?.kind;
  if (item.toolName === 'write_file' || item.toolName === 'create_file') {
    return isCreatedFileStep(item) ? 'create' : 'edit';
  }
  if (item.toolName === 'edit_file' || kind === 'diff') return 'edit';
  if (item.toolName === 'run_shell' || item.toolName === 'run_code' || kind === 'terminal') {
    return 'command';
  }
  if (isImageReadStep(item) || item.toolName === 'preview_page_capture') {
    return 'image';
  }
  if (
    item.toolName === 'read_file' ||
    item.toolName === 'list_dir' ||
    item.toolName === 'glob_files' ||
    item.toolName === 'search_files' ||
    item.toolName === 'web_fetch' ||
    kind === 'read' ||
    kind === 'search' ||
    kind === 'web'
  ) {
    return 'explore';
  }
  return 'tool';
}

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

/**
 * Round-8 & Round-9 Non-Intrusive Smart Sticky-Bottom Auto-Scroll for Thinking Trace.
 */
const ThinkingDetailViewport: React.FC<{
  text: string;
  streaming: boolean;
}> = React.memo(({ text, streaming }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const isPinnedRef = useRef<boolean>(streaming);
  const lastScrollTopRef = useRef<number>(0);
  const upwardLockUntilRef = useRef<number>(0);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (streaming && isPinnedRef.current && Date.now() >= upwardLockUntilRef.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [text, streaming]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (e.deltaY < 0 && el && el.scrollHeight > el.clientHeight + 2) {
      isPinnedRef.current = false;
      upwardLockUntilRef.current = Date.now() + 450;
    }
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    const distanceFromBottom = el.scrollHeight - curTop - el.clientHeight;
    if (curTop < prevTop - 1) {
      isPinnedRef.current = false;
      return;
    }
    if (Date.now() < upwardLockUntilRef.current) {
      return;
    }
    if (curTop > prevTop && distanceFromBottom <= 20) {
      isPinnedRef.current = true;
    } else if (distanceFromBottom > 32) {
      isPinnedRef.current = false;
    }
  };

  const liveBody = useMemo(() => {
    if (!streaming) return null;
    const rawLines = safeText(text).split(/\r?\n/);
    const slice = rawLines.length > 2000 ? rawLines.slice(-2000) : rawLines;
    return slice
      .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} …` : l))
      .join('\n');
  }, [text, streaming]);

  return (
    <div
      ref={scrollRef}
      className="timeline-detail thinking-body"
      onWheel={handleWheel}
      onScroll={handleScroll}
    >
      {streaming ? <div>{liveBody}</div> : <PaginatedLogBlock text={text} />}
    </div>
  );
});

/**
 * Round-18 Section 3(1): Interruptible CSS Grid Nested Accordion (`0fr` <-> `1fr`, 220ms).
 * Unmounts heavy inner DOM cleanly after collapse finishes so idle memory & DOM stay minimal.
 */
const SmoothAccordion: React.FC<{
  open: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ open, className, children }) => {
  const [rendered, setRendered] = useState(open);

  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    const timer = setTimeout(() => setRendered(false), 240);
    return () => clearTimeout(timer);
  }, [open]);

  if (!rendered && !open) return null;

  return (
    <div className={`accordion-grid ${open ? 'open' : 'closed'} ${className ?? ''}`}>
      <div className="accordion-grid-inner">{children}</div>
    </div>
  );
};

/**
 * Round-10 Item 1: Clean Verb-First Typed Action Row
 * Uniform inline layout: `[Semantic Verb] + [File-Type / Action Micro-Icon] + [Target] + [Metadata / >]`
 */
export interface ImagePreviewTarget {
  name: string;
  path: string;
  dataUrl: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

const TimelineRowInner: React.FC<{
  item: TimelineStepItem;
  onOpenFilePreview?: (filePath: string, lineRange?: PreviewLineRange) => void;
  onOpenImagePreview?: (target: ImagePreviewTarget) => void;
  onOpenDiffDrawer?: (target: DiffDrawerTarget) => void;
  onOpenMediaLightbox?: (item: LightboxMediaItem) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}> = React.memo(({ item, onOpenFilePreview, onOpenImagePreview, onOpenDiffDrawer, onFileContextMenu }) => {
  const { locale, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [cmdCopied, setCmdCopied] = useState(false);
  const wasPendingRef = useRef<boolean>(item.kind === 'tool' ? Boolean(item.pending) : false);
  const [justSettled, setJustSettled] = useState(false);

  const isToolPending = item.kind === 'tool' ? Boolean(item.pending) : false;
  useEffect(() => {
    if (wasPendingRef.current && !isToolPending) {
      setJustSettled(true);
      const timer = setTimeout(() => setJustSettled(false), 320);
      wasPendingRef.current = false;
      return () => clearTimeout(timer);
    }
    wasPendingRef.current = isToolPending;
  }, [isToolPending]);

  if (item.kind === 'thinking') {
    const body = safeText(item.text);
    if (!body.trim()) return null;
    return (
      <div className="timeline-node">
        <button
          type="button"
          className="timeline-row-trigger verb-first-row"
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          <span className="timeline-verb">{t('actionThinking')}</span>
          <span className="timeline-micro-icon thinking">
            <BrandThinkingIcon size={13.5} strokeWidth={1.65} />
          </span>
          {item.streaming && <span className="timeline-live-dot" />}
          <ChevronRight
            size={13}
            strokeWidth={1.75}
            className={`timeline-row-chevron ${expanded ? 'open' : ''}`}
          />
        </button>
        <SmoothAccordion open={expanded}>
          <ThinkingDetailViewport text={body} streaming={Boolean(item.streaming)} />
        </SmoothAccordion>
      </div>
    );
  }

  const rawFilePath = extractRawFilePath(item);
  const status = item.pending ? 'running' : (item.resultCard?.status ?? 'ok');
  const cardKind = item.resultCard?.kind ?? item.callCard?.kind;

  const isEditOrCreate =
    item.toolName === 'edit_file' ||
    item.toolName === 'write_file' ||
    item.toolName === 'create_file' ||
    cardKind === 'diff';
  const isCommand =
    item.toolName === 'run_shell' || item.toolName === 'run_code' || cardKind === 'terminal';
  const isImageAnalyze = isImageReadStep(item);
  const isVisualInspect = item.toolName === 'preview_page_capture';
  const isImageDrawerStep = isImageAnalyze || isVisualInspect;
  const isFileRead = item.toolName === 'read_file' && !isImageAnalyze;
  const isListDir = item.toolName === 'list_dir';
  const isSearch = item.toolName === 'search_files' || item.toolName === 'glob_files' || cardKind === 'search';
  const isWeb = item.toolName === 'web_fetch' || cardKind === 'web';

  let verb = t('verbCallTool');
  let microIcon: React.ReactNode = <BrandStepToolIcon size={13.5} strokeWidth={1.65} />;
  let targetText = summarizeGenericToolTarget(item, locale);
  let inlineMeta: string | null = null;
  let showChevron = true;

  if (isEditOrCreate) {
    const created = isCreatedFileStep(item);
    verb = created ? t('verbCreateFile') : t('verbEditFile');
    microIcon = renderFileTypeMicroIcon(rawFilePath);
    targetText = rawFilePath ? baseFileName(rawFilePath) : item.toolName;
    showChevron = false;
  } else if (isImageAnalyze) {
    verb = t('verbAnalyzeImage');
    microIcon = renderFileTypeMicroIcon(rawFilePath, 'image');
    targetText = rawFilePath ? baseFileName(rawFilePath) : item.toolName;
    showChevron = false;
  } else if (isVisualInspect) {
    verb = t('verbAnalyzeImage');
    microIcon = <BrandImageFileIcon size={13.5} strokeWidth={1.65} />;
    const targetUrl =
      typeof item.args?.target === 'string'
        ? baseFileName(item.args.target)
        : typeof item.resultCard?.url === 'string' && item.resultCard.url
          ? baseFileName(item.resultCard.url.replace(/[?#].*$/, ''))
          : safeText(item.callCard?.url || item.callCard?.title || 'page');
    targetText = targetUrl;
    showChevron = false;
  } else if (isFileRead) {
    verb = t('verbAnalyzeFile');
    microIcon = renderFileTypeMicroIcon(rawFilePath);
    targetText = rawFilePath ? baseFileName(rawFilePath) : item.toolName;
    inlineMeta = extractLineRangeBadge(item);
  } else if (isListDir) {
    verb = t('verbListDir');
    microIcon = renderFileTypeMicroIcon(rawFilePath, 'folder');
    targetText = rawFilePath ? baseFileName(rawFilePath) : '.';
  } else if (isSearch) {
    verb = t('verbSearchFiles');
    microIcon = <BrandStepSearchIcon size={13.5} strokeWidth={1.65} />;
    targetText = item.callCard?.query
      ? `"${safeText(item.callCard.query).slice(0, 48)}"`
      : safeText(item.args?.pattern || item.args?.query || 'files');
    const matchCount = Array.isArray(item.resultCard?.matches) ? item.resultCard.matches.length : 0;
    if (matchCount > 0) inlineMeta = `${matchCount}`;
  } else if (isWeb) {
    verb = t('verbWebFetch');
    microIcon = <BrandStepWebIcon size={13.5} strokeWidth={1.65} />;
    targetText = safeText(item.callCard?.url || item.args?.url || '').slice(0, 60);
  } else if (isCommand) {
    const rawCmd = safeText(item.callCard?.command ?? item.args?.command ?? '');
    const cmdSummary =
      item.toolName === 'run_code'
        ? locale === 'en-US'
          ? 'run_code'
          : '代码编排'
        : conciseCommandSummary(rawCmd, item.callCard?.subtitle, locale);
    const stdoutText = safeText(item.resultCard?.stdout);
    const stderrText = safeText(item.resultCard?.stderr);
    const hasOutput = stdoutText.trim().length > 0 || stderrText.trim().length > 0;
    const cwdLabel =
      typeof item.resultCard?.meta?.cwdLabel === 'string' && item.resultCard.meta.cwdLabel.trim()
        ? item.resultCard.meta.cwdLabel.trim()
        : 'workspace';
    const cmdLines = rawCmd
      ? rawCmd.split(/\r?\n/)
      : [item.toolName === 'run_code' ? safeText(item.args?.code ?? '') : ''];
    const dotClass =
      status === 'running'
        ? 'running'
        : status === 'error' || status === 'denied'
          ? 'error'
          : 'ok';

    return (
      <div className="timeline-node">
        <button
          type="button"
          className={`timeline-row-trigger verb-first-row terminal-header-row ${expanded ? 'expanded' : ''}`}
          aria-expanded={expanded}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          <ChevronRight
            size={13}
            strokeWidth={1.75}
            className={`terminal-toggle-chevron timeline-row-chevron ${expanded ? 'open' : ''}`}
          />
          <span className="timeline-verb">{t('verbRunCommandCard')}</span>
          <span className="terminal-header-sep">·</span>
          <span className="terminal-header-summary">{cmdSummary}</span>
          <span className="timeline-right-meta">
            {status === 'running' && <span className="timeline-live-dot" />}
            {(status === 'error' || status === 'denied') && (
              <span className={`tool-status-badge ${status}`}>
                {status === 'denied' ? t('toolDenied') : t('toolError')}
              </span>
            )}
          </span>
        </button>

        {/* Round-11 Item 3 + Round-18 Section 3(1): Smooth Grid Accordion Terminal Card */}
        <SmoothAccordion open={expanded}>
          <div className="terminal-exec-card">
            <div className="terminal-card-cmd-zone">
              <div className="terminal-card-top">
                <span className="terminal-card-meta-left">
                  <span className={`terminal-status-dot ${dotClass}`} aria-hidden="true" />
                  <span className="terminal-cwd-label">{cwdLabel}</span>
                </span>
                <button
                  type="button"
                  className={`terminal-copy-btn ${cmdCopied ? 'copied' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const copySrc = rawCmd || cmdLines.join('\n');
                    if (!copySrc) return;
                    void navigator.clipboard?.writeText(copySrc).then(() => {
                      setCmdCopied(true);
                      setTimeout(() => setCmdCopied(false), 1400);
                    });
                  }}
                >
                  {cmdCopied ? t('copiedCode') : t('copyCode')}
                </button>
              </div>
              <div className="terminal-cmd-lines">
                {cmdLines.map((line, idx) => (
                  <div className="terminal-cmd-line" key={idx}>
                    <span className="terminal-cmd-prompt">$</span>
                    <span className="terminal-cmd-text">{line}</span>
                  </div>
                ))}
              </div>
            </div>

            {hasOutput && (
              <div className="terminal-card-output-zone">
                {stdoutText.trim().length > 0 && <PaginatedLogBlock text={stdoutText} />}
                {stderrText.trim().length > 0 && <PaginatedLogBlock text={stderrText} danger />}
              </div>
            )}
          </div>
        </SmoothAccordion>
      </div>
    );
  } else if (item.toolName.startsWith('mcp__')) {
    verb = t('verbCallMcp');
    microIcon = <BrandStepToolIcon size={13.5} strokeWidth={1.65} />;
  }

  let addedLines: number | undefined = item.resultCard?.addedLines;
  let removedLines: number | undefined = item.resultCard?.removedLines;
  const isLiveStreamingEdit =
    isEditOrCreate &&
    Boolean(item.pending) &&
    typeof item.liveBytesWritten === 'number';
  const liveSizeLabel = isLiveStreamingEdit
    ? formatStreamingSizeKb(item.liveBytesWritten ?? 0)
    : '';
  if (!isLiveStreamingEdit && isEditOrCreate && item.resultCard && addedLines === undefined && removedLines === undefined) {
    const est = estimateFallbackDiffLines(item.resultCard.before, item.resultCard.after);
    addedLines = est.added;
    removedLines = est.removed;
  }

  const beforeText = safeText(item.resultCard?.before);
  const afterText = safeText(item.resultCard?.after);
  const stdoutText = safeText(item.resultCard?.stdout);
  const stderrText = safeText(item.resultCard?.stderr);

  const captureMediaUrl =
    typeof item.resultCard?.meta?.captureMediaUrl === 'string' &&
    item.resultCard.meta.captureMediaUrl.length > 0
      ? item.resultCard.meta.captureMediaUrl
      : '';
  const captureLocalPath =
    typeof item.resultCard?.meta?.captureLocalPath === 'string'
      ? item.resultCard.meta.captureLocalPath
      : undefined;
  const captureMimeType =
    typeof item.resultCard?.meta?.captureMimeType === 'string'
      ? item.resultCard.meta.captureMimeType
      : 'image/jpeg';
  const captureWidth =
    typeof item.resultCard?.meta?.width === 'number' ? item.resultCard.meta.width : undefined;
  const captureHeight =
    typeof item.resultCard?.meta?.height === 'number' ? item.resultCard.meta.height : undefined;

  const triggerImageDrawer = () => {
    if (item.pending) return;
    if (isVisualInspect && captureMediaUrl && onOpenImagePreview) {
      onOpenImagePreview({
        name: targetText,
        path: captureLocalPath || rawFilePath || targetText,
        dataUrl: captureMediaUrl,
        mimeType: captureMimeType,
        width: captureWidth,
        height: captureHeight,
      });
      return;
    }
    const localTarget = captureLocalPath || rawFilePath;
    if (localTarget && onOpenFilePreview) {
      onOpenFilePreview(localTarget);
    }
  };

  const canOpenImageDrawer =
    isImageDrawerStep &&
    !item.pending &&
    Boolean(
      (isVisualInspect && captureMediaUrl && onOpenImagePreview) ||
        ((captureLocalPath || rawFilePath) && onOpenFilePreview)
    );
  const isFilePreviewClickable = Boolean(rawFilePath && onOpenFilePreview && isFileRead);
  const isDrawerOnlyStep = isEditOrCreate || isImageDrawerStep;

  const buildDiffTarget = (): DiffDrawerTarget => {
    const deferredEventId =
      typeof item.resultCard?.meta?.deferredDiffEventId === 'string'
        ? item.resultCard.meta.deferredDiffEventId
        : undefined;
    return {
      filePath: rawFilePath ?? targetText,
      displayName: targetText,
      stepId: item.id,
      before: beforeText,
      after: afterText,
      addedLines,
      removedLines,
      deferredDiffEventId: deferredEventId,
      needsHydration: Boolean(deferredEventId) || (!beforeText && !afterText),
    };
  };

  const triggerDiffDrawer = () => {
    if (!onOpenDiffDrawer || item.pending) return;
    onOpenDiffDrawer(buildDiffTarget());
  };

  const handleRowContextMenu = (e: React.MouseEvent) => {
    if (!onFileContextMenu) return;
    if (isEditOrCreate) {
      e.preventDefault();
      e.stopPropagation();
      onFileContextMenu(e, {
        filePath: rawFilePath ?? targetText,
        displayName: targetText,
        isImage: false,
        diffTarget: buildDiffTarget(),
      });
    } else if (isImageDrawerStep) {
      e.preventDefault();
      e.stopPropagation();
      onFileContextMenu(e, {
        filePath: captureLocalPath || rawFilePath || targetText,
        displayName: targetText,
        isImage: true,
        mimeType: captureMimeType,
        dataUrl: captureMediaUrl || undefined,
        mediaUrl: captureMediaUrl || undefined,
        width: captureWidth,
        height: captureHeight,
      });
    } else if (isFilePreviewClickable && rawFilePath) {
      e.preventDefault();
      e.stopPropagation();
      onFileContextMenu(e, {
        filePath: rawFilePath,
        displayName: targetText,
        isImage: false,
      });
    }
  };

  return (
    <div className="timeline-node">
      <div
        className={`timeline-row-trigger verb-first-row ${isEditOrCreate ? 'diff-trigger-row' : ''} ${isImageDrawerStep ? 'image-preview-trigger-row' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={isDrawerOnlyStep ? undefined : expanded}
        onContextMenu={handleRowContextMenu}
        onClick={(e) => {
          e.stopPropagation();
          if (isEditOrCreate) {
            triggerDiffDrawer();
          } else if (isImageDrawerStep) {
            triggerImageDrawer();
          } else {
            setExpanded((v) => !v);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (isEditOrCreate) {
              triggerDiffDrawer();
            } else if (isImageDrawerStep) {
              triggerImageDrawer();
            } else {
              setExpanded((v) => !v);
            }
          }
        }}
      >
        <span className="timeline-verb">{verb}</span>

        {microIcon && <span className="timeline-micro-icon">{microIcon}</span>}

        {isEditOrCreate ? (
          <span
            className="inline-file-link timeline-target-link"
            onContextMenu={handleRowContextMenu}
          >
            {targetText}
          </span>
        ) : isImageDrawerStep ? (
          <button
            type="button"
            className="inline-file-link timeline-target-link"
            disabled={!canOpenImageDrawer}
            onContextMenu={handleRowContextMenu}
            onClick={(e) => {
              e.stopPropagation();
              triggerImageDrawer();
            }}
          >
            {targetText}
          </button>
        ) : isFilePreviewClickable ? (
          <button
            type="button"
            className="inline-file-link timeline-target-link"
            onContextMenu={handleRowContextMenu}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFilePreview?.(rawFilePath!, extractLineRange(item));
            }}
          >
            {targetText}
          </button>
        ) : (
          <span className={`timeline-target ${isCommand ? 'command-intent' : ''}`}>
            {targetText}
          </span>
        )}

        {inlineMeta && <span className="timeline-inline-meta">{inlineMeta}</span>}

        {isEditOrCreate && isLiveStreamingEdit && liveSizeLabel && (
          <span className="streaming-size-badge">{liveSizeLabel}</span>
        )}

        {isEditOrCreate && !item.pending && status === 'ok' && (
          <span className={`diff-delta-group inline-diff-delta ${justSettled ? 'settled' : ''}`}>
            <span className="diff-delta-add">+{addedLines ?? 0}</span>
            <span className="diff-delta-del">-{removedLines ?? 0}</span>
          </span>
        )}

        <span className="timeline-right-meta">
          {status === 'running' && <span className="timeline-live-dot" />}
          {(status === 'error' || status === 'denied') && (
            <span className={`tool-status-badge ${status}`}>
              {status === 'denied' ? t('toolDenied') : t('toolError')}
            </span>
          )}
          {showChevron && (
            <ChevronRight
              size={13}
              strokeWidth={1.75}
              className={`timeline-row-chevron ${expanded ? 'open' : ''}`}
            />
          )}
        </span>
      </div>

      {!isDrawerOnlyStep && (
        <SmoothAccordion open={expanded}>
          <div className="timeline-detail">
            {!item.resultCard ? (
              <div className="muted-note">{t('toolRunning')}...</div>
            ) : isCommand ? (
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
                {item.args &&
                  Object.keys(item.args).length > 0 &&
                  !isFileRead && (
                    <div style={{ color: 'var(--text-muted)', marginBottom: 6 }}>
                      {safeText(item.args)}
                    </div>
                  )}
                <PaginatedLogBlock
                  text={safeText(item.resultCard.content || item.resultCard.summary || t('toolDone'))}
                />
              </div>
            )}
          </div>
        </SmoothAccordion>
      )}
    </div>
  );
});

/**
 * Round-10 Item 1: Structured Semantic Action Log (Verb-First Clean Execution Stream)
 * - Compact single-line Master Summary Header (`已探索文件、执行命令、编辑文件 v`)
 * - Preserves Round-9 stable expansion across step transitions (`turnRunning`)
 * - Borderless high-density typed action rows with right Diff Drawer integration
 */
export const ExecutionTimeline: React.FC<{
  items: TimelineStepItem[];
  durationMs?: number | null;
  turnRunning?: boolean;
  waitingFirstToken?: boolean;
  retryNotice?: string | null;
  freshReply?: boolean;
  onOpenFilePreview?: (filePath: string, lineRange?: PreviewLineRange) => void;
  onOpenImagePreview?: (target: ImagePreviewTarget) => void;
  onOpenDiffDrawer?: (target: DiffDrawerTarget) => void;
  onOpenMediaLightbox?: (item: LightboxMediaItem) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}> = React.memo(({ items, durationMs, turnRunning, waitingFirstToken, retryNotice, freshReply, onOpenFilePreview, onOpenImagePreview, onOpenDiffDrawer, onOpenMediaLightbox, onFileContextMenu }) => {
  const { locale, t } = useI18n();

  const nonEmpty = useMemo(
    () => items.filter((it) => it.kind === 'tool' || it.streaming || safeText(it.text).trim().length > 0),
    [items]
  );

  const summary = useMemo(() => {
    let hasLiveStep = false;
    let totalAdded = 0;
    let totalRemoved = 0;
    let hasEdits = false;
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = 0;
    const buckets: MasterSummaryBucket[] = [];

    for (const item of nonEmpty) {
      if (typeof item.timestamp === 'number' && item.timestamp > 0) {
        if (item.timestamp < minTs) minTs = item.timestamp;
        if (item.timestamp > maxTs) maxTs = item.timestamp;
      }
      if (item.kind === 'thinking') {
        if (item.streaming) hasLiveStep = true;
      } else {
        if (item.pending) hasLiveStep = true;
        const kind = item.resultCard?.kind ?? item.callCard?.kind;
        const isEditTool =
          item.toolName === 'edit_file' ||
          item.toolName === 'write_file' ||
          item.toolName === 'create_file' ||
          kind === 'diff';
        if (isEditTool && item.resultCard && item.resultCard.status === 'ok') {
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
      const bucket = classifyMasterBucket(item);
      if (!buckets.includes(bucket)) {
        buckets.push(bucket);
      }
    }

    // If there are concrete tool actions alongside thinking, omit "thinking" from the headline for crispness
    const displayBuckets =
      buckets.length > 1 ? buckets.filter((b) => b !== 'thinking') : buckets;

    const spanMs =
      typeof durationMs === 'number' && durationMs > 0
        ? durationMs
        : Number.isFinite(minTs) && maxTs > minTs
          ? maxTs - minTs
          : null;

    const isLive = hasLiveStep || Boolean(turnRunning);

    return {
      isLive,
      totalAdded,
      totalRemoved,
      hasEdits,
      displayBuckets,
      spanMs,
    };
  }, [nonEmpty, durationMs, turnRunning]);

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

  const bucketPhraseMap: Record<MasterSummaryBucket, string> = {
    thinking: t('summaryBucketThinking'),
    explore: t('summaryBucketExplore'),
    image: t('summaryBucketImage'),
    command: t('summaryBucketCommand'),
    create: t('summaryBucketCreate'),
    edit: t('summaryBucketEdit'),
    tool: t('summaryBucketTool'),
  };

  const sep = locale === 'en-US' ? ', ' : '、';
  const joinedVerbs = summary.displayBuckets.map((b) => bucketPhraseMap[b]).join(sep);
  const onlyConnectingPlaceholder =
    nonEmpty.length > 0 &&
    nonEmpty.every((it) => it.kind === 'thinking' && !safeText(it.text).trim());
  const masterHeadline =
    summary.isLive && retryNotice
      ? retryNotice
      : summary.isLive && waitingFirstToken && onlyConnectingPlaceholder
        ? t('waitingFirstTokenHint')
        : summary.isLive
          ? `${t('masterRunningPrefix')}${joinedVerbs}`
          : `${t('masterDonePrefix')}${joinedVerbs}`;

  return (
    <div
      className={`master-timeline-group ${masterExpanded ? 'expanded' : 'collapsed'} ${freshReply ? 'fresh-reply' : ''}`}
    >
      <button
        type="button"
        className="master-timeline-header verb-first-master"
        aria-expanded={masterExpanded}
        onClick={() => {
          userToggledRef.current = true;
          setMasterExpanded((v) => !v);
        }}
      >
        {summary.isLive && <span className="timeline-live-dot" />}

        <span className="master-timeline-summary">
          <span className="master-timeline-headline">{masterHeadline}</span>
          <ChevronRight
            size={13.5}
            strokeWidth={1.8}
            className={`master-summary-chevron ${masterExpanded ? 'open' : ''}`}
          />
        </span>

        <span className="timeline-right-meta">
          {summary.hasEdits && (
            <span className="diff-delta-group">
              <span className="diff-delta-add">+{summary.totalAdded}</span>
              <span className="diff-delta-del">-{summary.totalRemoved}</span>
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

      <SmoothAccordion open={masterExpanded && nonEmpty.some((it) => it.kind === 'tool' || safeText(it.text).trim().length > 0)}>
        <div className="master-timeline-body">
          <div className="execution-timeline">
            {nonEmpty
              .filter((it) => it.kind === 'tool' || safeText(it.text).trim().length > 0)
              .map((item) => (
                <ErrorBoundary key={item.id} compact>
                  <TimelineRowInner
                    item={item}
                    onOpenFilePreview={onOpenFilePreview}
                    onOpenImagePreview={onOpenImagePreview}
                    onOpenDiffDrawer={onOpenDiffDrawer}
                    onOpenMediaLightbox={onOpenMediaLightbox}
                    onFileContextMenu={onFileContextMenu}
                  />
                </ErrorBoundary>
              ))}
          </div>
        </div>
      </SmoothAccordion>
    </div>
  );
});
