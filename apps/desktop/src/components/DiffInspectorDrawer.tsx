import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronsUpDown, FileWarning, MessageSquarePlus, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { BrandFolderIcon, BrandStepDiffDrawerIcon } from './BrandIcons';
import { ErrorBoundary } from './ErrorBoundary';
import {
  buildFoldedChunks,
  computeUnifiedDiff,
  countUnifiedDiffLines,
  splitNormalizedLines,
} from '../utils/unifiedDiff';
import { tokenizeCodeLine } from '../utils/syntaxHighlight';

export { countUnifiedDiffLines };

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
  stepId?: string;
  addedLines?: number;
  removedLines?: number;
  deferredDiffEventId?: string;
  beforeDiffEventId?: string;
  needsHydration?: boolean;
  loading?: boolean;
  fallbackContent?: string;
  error?: string;
}

function renderHighlightedCode(line: string, filePath?: string): React.ReactNode {
  const tokens = tokenizeCodeLine(line, filePath);
  if (tokens.length === 1 && tokens[0]!.kind === 'plain') {
    return tokens[0]!.text;
  }
  return tokens.map((tok, i) =>
    tok.kind === 'plain' ? (
      tok.text
    ) : (
      <span key={i} className={`syn-${tok.kind}`}>
        {tok.text}
      </span>
    )
  );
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
  const bodyRef = useRef<HTMLDivElement>(null);

  const renderKey = target
    ? `${target.filePath}::${target.stepId ?? target.deferredDiffEventId ?? 'diff'}`
    : '';

  useEffect(() => {
    setExpandedFolds({});
    setCommentingRowKey(null);
    setCommentDraft('');
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [renderKey, target?.before, target?.after, target?.fallbackContent]);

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
    () => (target && !target.loading ? computeUnifiedDiff(target.before, target.after) : []),
    [target]
  );

  const chunks = useMemo(() => buildFoldedChunks(diffLines), [diffLines]);

  const fallbackLines = useMemo(() => {
    if (!target || target.loading || chunks.length > 0) return [];
    const raw =
      typeof target.fallbackContent === 'string' && target.fallbackContent.length > 0
        ? target.fallbackContent
        : '';
    return raw ? splitNormalizedLines(raw) : [];
  }, [target, chunks.length]);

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

      <div className="diff-drawer-body" ref={bodyRef}>
        <ErrorBoundary compact>
          {target.loading ? (
            <div className="diff-skeleton-wrap" aria-busy="true" aria-label={t('previewLoading')}>
              {Array.from({ length: 12 }).map((_, idx) => (
                <div
                  key={idx}
                  className="diff-skeleton-line"
                  style={{ width: `${46 + ((idx * 17) % 48)}%` }}
                />
              ))}
            </div>
          ) : chunks.length > 0 ? (
            <div key={renderKey} className="unified-diff-table" role="table" aria-label={target.displayName}>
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
                        L{chunk.startLine}–L{chunk.endLine}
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
                            <span className="diff-ln single" role="cell">
                              {ln.kind === 'del' ? (ln.oldLine ?? '') : (ln.newLine ?? '')}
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
                              {renderHighlightedCode(ln.text, target.filePath || target.displayName)}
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
          ) : fallbackLines.length > 0 ? (
            <div key={`${renderKey}_fallback`} className="unified-diff-table" role="table" aria-label={target.displayName}>
              <div className="diff-fallback-banner">
                {t('diffFallbackFullSource')}
              </div>
              {fallbackLines.map((lineText, i) => (
                <div key={i} className="diff-row ctx" role="row">
                  <span className="diff-ln single" role="cell">
                    {i + 1}
                  </span>
                  <span className="diff-sign" role="cell">
                    <span className="diff-sign-char">{' '}</span>
                  </span>
                  <span className="diff-code" role="cell">
                    {renderHighlightedCode(lineText, target.filePath || target.displayName)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="preview-fallback">
              <FileWarning size={26} strokeWidth={1.4} color="var(--text-muted)" />
              <div className="muted-note" style={{ textAlign: 'center', maxWidth: 280 }}>
                {target.error || t('previewFileUnavailable')}
              </div>
            </div>
          )}
        </ErrorBoundary>
      </div>
    </aside>
  );
});
