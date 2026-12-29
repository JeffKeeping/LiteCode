import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, FileWarning, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { FilePreviewData } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { BrandFolderIcon } from './BrandIcons';
import { ErrorBoundary } from './ErrorBoundary';
import { splitNormalizedLines } from '../utils/unifiedDiff';
import { tokenizeCodeLine, type PreviewLineRange } from '../utils/syntaxHighlight';
import {
  clampImageScale,
  computePointerCenteredZoom,
  MAX_IMAGE_SCALE,
  MIN_IMAGE_SCALE,
  stepZoomScale,
  type ImageTransformState,
} from '../utils/imageTransform';

interface InspectorPaneProps {
  previewFile: FilePreviewData | null;
  previewLoading?: boolean;
  highlightRange?: PreviewLineRange | null;
  onClosePreview: () => void;
  onOpenFilePreview: (filePath: string, lineRange?: PreviewLineRange) => void;
  onRevealInExplorer: (filePath: string) => void;
}

const DEFAULT_TRANSFORM: ImageTransformState = { scale: 1, tx: 0, ty: 0 };

function renderCodeTokens(line: string, filePath?: string): React.ReactNode {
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

/**
 * Round-5 / Round-36 / Round-38 / Round-43: On-demand Right Preview Drawer.
 * Unified side preview for code (single-column line numbers + shared syntax highlighting +
 * #L line-range auto-scroll & subtle focus tint), markdown, HTML (render/source toggle),
 * and high-res images with pointer-centered wheel zoom (25%–500%) & drag-pan.
 */
export const InspectorPane: React.FC<InspectorPaneProps> = React.memo(({
  previewFile,
  previewLoading,
  highlightRange,
  onClosePreview,
  onOpenFilePreview,
  onRevealInExplorer,
}) => {
  const { locale, t } = useI18n();
  const isEn = locale === 'en-US';
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<ImageTransformState>(DEFAULT_TRANSFORM);
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const [naturalDim, setNaturalDim] = useState<{ width: number; height: number } | null>(null);
  const [htmlViewMode, setHtmlViewMode] = useState<'render' | 'source'>(() =>
    highlightRange ? 'source' : 'render'
  );

  const previewKey = previewFile ? `${previewFile.path}::${previewFile.kind}::${previewFile.sizeBytes}` : '';
  const isHtmlFile = Boolean(!previewLoading && previewFile?.kind === 'html');
  const showSourceView = Boolean(
    !previewLoading &&
      previewFile &&
      previewFile.exists &&
      (previewFile.kind === 'code' || (previewFile.kind === 'html' && htmlViewMode === 'source'))
  );

  const codeLines = useMemo(() => {
    if (!showSourceView || typeof previewFile?.content !== 'string') return [];
    return splitNormalizedLines(previewFile.content);
  }, [showSourceView, previewFile?.content]);

  // Switch HTML view mode automatically to source when navigating to a specific line range (#L18-34)
  useEffect(() => {
    if (previewFile?.kind === 'html') {
      setHtmlViewMode(highlightRange ? 'source' : 'render');
    }
  }, [previewFile?.path, previewFile?.kind, highlightRange?.startLine, highlightRange?.endLine]);

  useEffect(() => {
    setTransform(DEFAULT_TRANSFORM);
    setDragging(false);
    dragOriginRef.current = null;
    if (bodyRef.current && !highlightRange) {
      bodyRef.current.scrollTop = 0;
      bodyRef.current.scrollLeft = 0;
    }
    if (
      typeof previewFile?.width === 'number' &&
      previewFile.width > 0 &&
      typeof previewFile?.height === 'number' &&
      previewFile.height > 0
    ) {
      setNaturalDim({ width: previewFile.width, height: previewFile.height });
    } else {
      setNaturalDim(null);
    }
  }, [previewFile?.path, previewFile?.dataUrl, previewFile?.width, previewFile?.height, highlightRange]);

  // Smoothly scroll highlighted starting line into view when opening e.g. `app.js #L18-34`
  useEffect(() => {
    if (!showSourceView || !highlightRange?.startLine || !bodyRef.current) return;
    const targetLine = highlightRange.startLine;
    const raf = requestAnimationFrame(() => {
      const el = bodyRef.current?.querySelector<HTMLElement>(`[data-line="${targetLine}"]`);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [showSourceView, previewKey, highlightRange?.startLine, highlightRange?.endLine]);

  // Round-11 Item 4: Synchronously tear down sandboxed HTML/WebGL/Canvas iframe on close or switch
  useEffect(() => {
    const frame = iframeRef.current;
    return () => {
      if (frame) {
        try {
          frame.srcdoc = '';
          frame.src = 'about:blank';
        } catch {
          // ignore
        }
      }
    };
  }, [previewFile?.path, previewFile?.kind, htmlViewMode]);

  useEffect(() => {
    if (!previewFile && !previewLoading) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClosePreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewFile, previewLoading, onClosePreview]);

  const isImagePreview = Boolean(!previewLoading && previewFile?.kind === 'image' && previewFile.dataUrl);

  // Round-38 Item 2: Native non-passive wheel listener for smooth pointer-centered zoom (25%–500%)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !isImagePreview) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const pointerOffsetX = e.clientX - cx;
      const pointerOffsetY = e.clientY - cy;
      setTransform((cur) => {
        const nextScale = stepZoomScale(cur.scale, e.deltaY, 1.12);
        return computePointerCenteredZoom({
          scale: cur.scale,
          tx: cur.tx,
          ty: cur.ty,
          nextScale,
          pointerOffsetX,
          pointerOffsetY,
        });
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [isImagePreview, previewKey]);

  // Window-level drag tracking so panning never stalls when pointer leaves the image edge
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      setTransform((cur) => ({
        ...cur,
        tx: origin.tx + (e.clientX - origin.x),
        ty: origin.ty + (e.clientY - origin.y),
      }));
    };
    const onUp = () => {
      setDragging(false);
      dragOriginRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [dragging]);

  const resetZoom = useCallback(() => {
    setTransform(DEFAULT_TRANSFORM);
  }, []);

  const stepButtonZoom = useCallback((direction: 1 | -1) => {
    setTransform((cur) => {
      const nextScale = clampImageScale(cur.scale + direction * 0.25);
      if (nextScale <= 1) return { scale: nextScale, tx: 0, ty: 0 };
      const ratio = nextScale / cur.scale;
      return { scale: nextScale, tx: cur.tx * ratio, ty: cur.ty * ratio };
    });
  }, []);

  if (!previewFile && !previewLoading) return null;

  const isLocalPath = Boolean(
    previewFile?.path && (/^[a-zA-Z]:[\\/]/.test(previewFile.path) || previewFile.path.startsWith('/'))
  );
  const canPan = transform.scale > 1.01;
  const zoomPct = Math.round(transform.scale * 100);
  const rangeLabel =
    showSourceView && highlightRange
      ? highlightRange.endLine && highlightRange.endLine > highlightRange.startLine
        ? `L${highlightRange.startLine}–L${highlightRange.endLine}`
        : `L${highlightRange.startLine}`
      : null;

  return (
    <aside className="inspector-pane preview-mode" aria-label={t('filePreviewTitle')}>
      <div className="preview-header">
        <div className="preview-title-wrap">
          <span className="preview-filename">
            {previewLoading ? t('previewLoading') : previewFile?.name}
          </span>
          {rangeLabel && (
            <span className="preview-range-badge">{rangeLabel}</span>
          )}
          {isImagePreview && naturalDim && (
            <span className="preview-resolution-badge">
              {naturalDim.width}×{naturalDim.height}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {isHtmlFile && (
            <div className="preview-mode-switch" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === 'source'}
                className={`preview-mode-btn ${htmlViewMode === 'source' ? 'active' : ''}`}
                onClick={() => setHtmlViewMode('source')}
              >
                {isEn ? 'Source' : '源码'}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={htmlViewMode === 'render'}
                className={`preview-mode-btn ${htmlViewMode === 'render' ? 'active' : ''}`}
                onClick={() => setHtmlViewMode('render')}
              >
                {isEn ? 'Preview' : '预览'}
              </button>
            </div>
          )}
          {isImagePreview && (
            <div className="preview-zoom-controls">
              <button
                type="button"
                className="icon-btn"
                aria-label={t('lightboxZoomOut')}
                disabled={transform.scale <= MIN_IMAGE_SCALE}
                onClick={() => stepButtonZoom(-1)}
              >
                <Minus size={13.5} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                className="preview-zoom-pct-btn"
                aria-label={t('lightboxResetZoom')}
                onClick={resetZoom}
              >
                {zoomPct}%
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={t('lightboxZoomIn')}
                disabled={transform.scale >= MAX_IMAGE_SCALE}
                onClick={() => stepButtonZoom(1)}
              >
                <Plus size={13.5} strokeWidth={1.8} />
              </button>
              {(transform.scale !== 1 || transform.tx !== 0 || transform.ty !== 0) && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t('lightboxResetZoom')}
                  onClick={resetZoom}
                >
                  <RotateCcw size={13} strokeWidth={1.6} />
                </button>
              )}
            </div>
          )}
          {previewFile?.path && isLocalPath && (
            <button
              type="button"
              className="icon-btn"
              aria-label={t('openInFileExplorer')}
              onClick={() => onRevealInExplorer(previewFile.path)}
            >
              <BrandFolderIcon size={15} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label={t('close')}
            onClick={onClosePreview}
          >
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <div className="preview-body" ref={bodyRef}>
        <ErrorBoundary compact>
          {previewLoading ? (
            <div className="diff-skeleton-wrap" aria-busy="true" aria-label={t('previewLoading')}>
              {Array.from({ length: 12 }).map((_, idx) => (
                <div
                  key={idx}
                  className="diff-skeleton-line"
                  style={{ width: `${48 + ((idx * 17) % 46)}%` }}
                />
              ))}
            </div>
          ) : !previewFile || previewFile.kind === 'unsupported' || !previewFile.exists ? (
            <div className="preview-fallback">
              <FileWarning size={28} strokeWidth={1.4} color="var(--text-muted)" />
              <div style={{ fontWeight: 500, fontSize: 13.5 }}>{previewFile?.name}</div>
              <div className="muted-note" style={{ textAlign: 'center', maxWidth: 260 }}>
                {previewFile?.error || t('previewFileUnavailable')}
              </div>
              {previewFile?.path && previewFile?.exists && (
                <button
                  type="button"
                  className="btn-pill-primary"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    marginTop: 6,
                    height: 32,
                  }}
                  onClick={() => onRevealInExplorer(previewFile.path)}
                >
                  <ExternalLink size={13} strokeWidth={1.7} />
                  <span>{t('openInFileExplorer')}</span>
                </button>
              )}
            </div>
          ) : previewFile.kind === 'html' && htmlViewMode === 'render' ? (
            <iframe
              ref={iframeRef}
              key={previewKey}
              title={previewFile.name}
              className="preview-iframe"
              sandbox="allow-scripts"
              srcDoc={previewFile.content ?? ''}
            />
          ) : previewFile.kind === 'image' && previewFile.dataUrl ? (
            <div
              ref={stageRef}
              className={`preview-image-wrap preview-image-stage ${canPan ? (dragging ? 'grabbing' : 'grabbable') : ''}`}
              onMouseDown={(e) => {
                if (e.button !== 0 || !canPan) return;
                e.preventDefault();
                setDragging(true);
                dragOriginRef.current = {
                  x: e.clientX,
                  y: e.clientY,
                  tx: transform.tx,
                  ty: transform.ty,
                };
              }}
              onDoubleClick={() => {
                setTransform((cur) =>
                  cur.scale !== 1 || cur.tx !== 0 || cur.ty !== 0
                    ? DEFAULT_TRANSFORM
                    : { scale: 2, tx: 0, ty: 0 }
                );
              }}
            >
              <img
                src={previewFile.dataUrl}
                alt={previewFile.name}
                draggable={false}
                className={`preview-image ${dragging ? 'dragging' : ''}`}
                style={{
                  transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0) scale(${transform.scale})`,
                }}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalDim({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
              />
            </div>
          ) : previewFile.kind === 'markdown' ? (
            <div key={previewKey} className="preview-markdown-wrap">
              <MarkdownRenderer
                text={previewFile.content ?? ''}
                onOpenFilePreview={onOpenFilePreview}
              />
            </div>
          ) : (
            <div
              key={previewKey}
              className="unified-diff-table preview-code-table"
              role="table"
              aria-label={previewFile.name}
            >
              {codeLines.map((lineText, idx) => {
                const lineNo = idx + 1;
                const isFocused = Boolean(
                  highlightRange &&
                    lineNo >= highlightRange.startLine &&
                    lineNo <= (highlightRange.endLine ?? highlightRange.startLine)
                );
                return (
                  <div
                    key={lineNo}
                    data-line={lineNo}
                    className={`diff-row ctx preview-code-row ${isFocused ? 'line-range-focus' : ''}`}
                    role="row"
                  >
                    <span className="diff-ln single" role="cell">
                      {lineNo}
                    </span>
                    <span className="diff-code preview-code-cell" role="cell">
                      {renderCodeTokens(lineText, previewFile.path || previewFile.name)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </ErrorBoundary>
      </div>
    </aside>
  );
});
