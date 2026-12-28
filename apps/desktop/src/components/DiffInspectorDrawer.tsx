import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsUpDown, MessageSquarePlus, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { BrandFolderIcon, BrandStepDiffDrawerIcon } from './BrandIcons';
import { ErrorBoundary } from './ErrorBoundary';

export interface DiffLineComment {
  id: string;
  filePath: string;
  displayName: string;
  lineNumber: number;
  lineKind: 'ctx' | 'add' | 'del';
  codeLine: string;
  comment: string;
}

export interface DiffDrawerTarget {
  filePath: string;
  displayName: string;
  before: string;
  after: string;
  addedLines?: number;
  removedLines?: number;
  deferredDiffEventId?: string;
  beforeDiffEventId?: string;
  needsHydration?: boolean;
}

interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

type DiffRenderChunk =
  | { type: 'line'; line: DiffLine; idx: number }
  | {
      type: 'collapsed';
      id: string;
      lines: DiffLine[];
      startOld: number;
      endOld: number;
    };

const CONTEXT_MARGIN = 3;
const MIN_FOLD_LINES = 6;
const MAX_LCS_CELLS = 1_200_000;

function splitLines(raw: string): string[] {
  if (!raw) return [];
  return raw.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Computes a genuine line-by-line unified diff with O(N) common prefix/suffix trimming
 * and exact LCS DP for the changed middle window (safe fallback for giant files).
 */
function computeUnifiedDiff(beforeRaw: string, afterRaw: string): DiffLine[] {
  const a = splitLines(beforeRaw);
  const b = splitLines(afterRaw);

  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) {
    return b.map((text, idx) => ({ kind: 'add', oldLine: null, newLine: idx + 1, text }));
  }
  if (b.length === 0) {
    return a.map((text, idx) => ({ kind: 'del', oldLine: idx + 1, newLine: null, text }));
  }

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const result: DiffLine[] = [];

  for (let i = 0; i < prefix; i++) {
    result.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i]! });
  }

  const m = midA.length;
  const n = midB.length;

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
    }
  } else if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      const rowOff = i * stride;
      const nextRowOff = (i + 1) * stride;
      const ai = midA[i];
      for (let j = n - 1; j >= 0; j--) {
        if (ai === midB[j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
        } else {
          const down = dp[nextRowOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        result.push({
          kind: 'ctx',
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midA[i]!,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
        i++;
      } else {
        result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
        j++;
      }
    }
    while (i < m) {
      result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
      i++;
    }
    while (j < n) {
      result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
      j++;
    }
  } else {
    // Fallback for gigantic diff blocks: clean deletion + addition block without freezing renderer
    for (let i = 0; i < m; i++) {
      result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
    }
    for (let j = 0; j < n; j++) {
      result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    result.push({
      kind: 'ctx',
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: a[oldIdx]!,
    });
  }

  return result;
}

export function countUnifiedDiffLines(beforeRaw: string, afterRaw: string): {
  added: number;
  removed: number;
} {
  const lines = computeUnifiedDiff(beforeRaw, afterRaw);
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === 'add') added++;
    else if (l.kind === 'del') removed++;
  }
  return { added, removed };
}

/**
 * Collapses long stretches of unchanged context lines outside the +/- 3 line hunk margin.
 */
function buildFoldedChunks(lines: DiffLine[]): DiffRenderChunk[] {
  const n = lines.length;
  if (n === 0) return [];

  const visible = new Uint8Array(n);
  let hasAnyChange = false;
  for (let i = 0; i < n; i++) {
    if (lines[i]!.kind !== 'ctx') {
      hasAnyChange = true;
      const start = Math.max(0, i - CONTEXT_MARGIN);
      const end = Math.min(n - 1, i + CONTEXT_MARGIN);
      for (let k = start; k <= end; k++) visible[k] = 1;
    }
  }

  if (!hasAnyChange) {
    return lines.map((line, idx) => ({ type: 'line', line, idx }));
  }

  const chunks: DiffRenderChunk[] = [];
  let i = 0;
  while (i < n) {
    if (visible[i]) {
      chunks.push({ type: 'line', line: lines[i]!, idx: i });
      i++;
    } else {
      const start = i;
      while (i < n && !visible[i]) i++;
      const hidden = lines.slice(start, i);
      if (hidden.length < MIN_FOLD_LINES) {
        for (let k = start; k < i; k++) {
          chunks.push({ type: 'line', line: lines[k]!, idx: k });
        }
      } else {
        chunks.push({
          type: 'collapsed',
          id: `fold_${start}_${i}`,
          lines: hidden,
          startOld: hidden[0]?.oldLine ?? start + 1,
          endOld: hidden[hidden.length - 1]?.oldLine ?? i,
        });
      }
    }
  }
  return chunks;
}

const TOKEN_RE =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Za-z][A-Za-z0-9-]*\b|\b(?:import|export|from|default|const|let|var|function|return|async|await|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|implements|interface|type|enum|public|private|protected|readonly|static|true|false|null|undefined|void|typeof|instanceof|def|elif|pass|yield|lambda|with|as|in|not|and|or|struct|fn|pub|mut|match|impl|use|mod)\b|\b\d+(?:\.\d+)?\b)/gm;

function renderHighlightedCode(line: string): React.ReactNode {
  if (!line) return '\u00A0';
  if (line.length > 900) return line;

  const trimmed = line.trimStart();
  if (trimmed.startsWith('#') && !trimmed.startsWith('#include') && !trimmed.startsWith('#!')) {
    // Python/YAML/Shell comment heuristic
    return <span className="syn-comment">{line}</span>;
  }

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  TOKEN_RE.lastIndex = 0;

  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const tok = match[0];
    let cls = 'syn-kw';
    if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('<!--')) {
      cls = 'syn-comment';
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      cls = 'syn-str';
    } else if (tok.startsWith('<')) {
      cls = 'syn-tag';
    } else if (/^\d/.test(tok)) {
      cls = 'syn-num';
    }
    nodes.push(
      <span key={key++} className={cls}>
        {tok}
      </span>
    );
    lastIndex = TOKEN_RE.lastIndex;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes.length > 0 ? nodes : line;
}

export const DiffInspectorDrawer: React.FC<{
  target: DiffDrawerTarget | null;
  onClose: () => void;
  onRevealInExplorer: (filePath: string) => void;
  onAddLineComment?: (comment: DiffLineComment) => void;
}> = React.memo(({ target, onClose, onRevealInExplorer, onAddLineComment }) => {
  const { locale, t } = useI18n();
  const isEn = locale === 'en-US';
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({});
  const [commentingRowKey, setCommentingRowKey] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const commentInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setExpandedFolds({});
    setCommentingRowKey(null);
    setCommentDraft('');
  }, [target?.filePath, target?.before, target?.after]);

  useEffect(() => {
    if (!commentingRowKey) return;
    requestAnimationFrame(() => commentInputRef.current?.focus());
  }, [commentingRowKey]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (commentingRowKey) {
          setCommentingRowKey(null);
          setCommentDraft('');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose, commentingRowKey]);

  const diffLines = useMemo(
    () => (target ? computeUnifiedDiff(target.before, target.after) : []),
    [target]
  );

  const chunks = useMemo(() => buildFoldedChunks(diffLines), [diffLines]);

  const stats = useMemo(() => {
    if (diffLines.length === 0) {
      return {
        added: target?.addedLines ?? 0,
        removed: target?.removedLines ?? 0,
      };
    }
    let added = 0;
    let removed = 0;
    for (const l of diffLines) {
      if (l.kind === 'add') added++;
      else if (l.kind === 'del') removed++;
    }
    return { added, removed };
  }, [diffLines, target?.addedLines, target?.removedLines]);

  if (!target) return null;

  return (
    <aside className="diff-drawer-pane" aria-label={t('diffDrawerTitle')}>
      <div className="diff-drawer-header">
        <div className="diff-drawer-title-group">
          <span className="diff-drawer-icon">
            <BrandStepDiffDrawerIcon size={15} strokeWidth={1.65} />
          </span>
          <div className="diff-drawer-path-wrap">
            <span className="diff-drawer-filename" title={target.filePath}>
              {target.displayName}
            </span>
            <span className="diff-drawer-fullpath" title={target.filePath}>
              {target.filePath}
            </span>
          </div>
        </div>

        <div className="diff-drawer-actions">
          <span className="diff-delta-group diff-drawer-stats">
            <span className="diff-delta-add">+{stats.added}</span>
            <span className="diff-delta-del">-{stats.removed}</span>
          </span>
          {target.filePath && (
            <button
              type="button"
              className="icon-btn"
              title={t('openInFileExplorer')}
              aria-label={t('openInFileExplorer')}
              onClick={() => onRevealInExplorer(target.filePath)}
            >
              <BrandFolderIcon size={15} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={t('close')}
            aria-label={t('close')}
            onClick={onClose}
          >
            <X size={15} strokeWidth={1.7} />
          </button>
        </div>
      </div>

      <div className="diff-drawer-body">
        <ErrorBoundary compact>
          {chunks.length === 0 ? (
            <div className="preview-fallback">
              <div className="muted-note">{t('diffEmpty')}</div>
            </div>
          ) : (
            <div className="unified-diff-table" role="table" aria-label={target.displayName}>
              {chunks.map((chunk) => {
                if (chunk.type === 'collapsed' && !expandedFolds[chunk.id]) {
                  return (
                    <button
                      key={chunk.id}
                      type="button"
                      className="diff-fold-bar"
                      onClick={() =>
                        setExpandedFolds((prev) => ({ ...prev, [chunk.id]: true }))
                      }
                    >
                      <span className="diff-fold-gutter">
                        <ChevronsUpDown size={13} strokeWidth={1.7} />
                      </span>
                      <span className="diff-fold-label">
                        {t('diffExpandLines').replace('{count}', String(chunk.lines.length))}
                      </span>
                      <span className="diff-fold-range">
                        L{chunk.startOld}–L{chunk.endOld}
                      </span>
                    </button>
                  );
                }

                const linesToRender = chunk.type === 'line' ? [chunk.line] : chunk.lines;
                return (
                  <React.Fragment key={chunk.type === 'line' ? `l_${chunk.idx}` : chunk.id}>
                    {linesToRender.map((ln, subIdx) => {
                      const rowKey = `${chunk.type === 'line' ? chunk.idx : chunk.id}_${subIdx}`;
                      const lineNum = ln.newLine ?? ln.oldLine ?? 1;
                      const isCommenting = commentingRowKey === rowKey;
                      const submitLineComment = () => {
                        const clean = commentDraft.trim();
                        if (!clean || !onAddLineComment) return;
                        onAddLineComment({
                          id: `dc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
                          filePath: target.filePath,
                          displayName: target.displayName,
                          lineNumber: lineNum,
                          lineKind: ln.kind,
                          codeLine: ln.text.trim().slice(0, 140),
                          comment: clean,
                        });
                        setCommentingRowKey(null);
                        setCommentDraft('');
                      };
                      return (
                        <React.Fragment key={rowKey}>
                          <div className={`diff-row ${ln.kind}`} role="row">
                            <span className="diff-ln old" role="cell">
                              {ln.oldLine ?? ''}
                            </span>
                            <span className="diff-ln new" role="cell">
                              {ln.newLine ?? ''}
                            </span>
                            <span className="diff-sign" role="cell">
                              {onAddLineComment ? (
                                <button
                                  type="button"
                                  className="diff-line-comment-btn"
                                  title={isEn ? 'Add review comment to composer' : '添加行内批注到输入框'}
                                  aria-label={isEn ? 'Add review comment' : '添加行内批注'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setCommentingRowKey(isCommenting ? null : rowKey);
                                    setCommentDraft('');
                                  }}
                                >
                                  <MessageSquarePlus size={11.5} strokeWidth={1.85} />
                                </button>
                              ) : null}
                              <span className="diff-sign-char">
                                {ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '}
                              </span>
                            </span>
                            <span className="diff-code" role="cell">
                              {renderHighlightedCode(ln.text)}
                            </span>
                          </div>
                          {isCommenting && (
                            <div className="diff-inline-comment-box">
                              <span className="diff-inline-comment-loc">L{lineNum}</span>
                              <input
                                ref={commentInputRef}
                                type="text"
                                className="diff-inline-comment-input"
                                value={commentDraft}
                                placeholder={isEn ? 'Write review comment… (Enter to attach)' : '输入代码修改意见…（回车挂载到输入框）'}
                                onChange={(e) => setCommentDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    submitLineComment();
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setCommentingRowKey(null);
                                    setCommentDraft('');
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="btn-pill-primary diff-inline-comment-save"
                                disabled={!commentDraft.trim()}
                                onClick={submitLineComment}
                              >
                                {isEn ? 'Add' : '添加'}
                              </button>
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </ErrorBoundary>
      </div>
    </aside>
  );
});
