import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Download, FileWarning, PanelRight, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { FilePreviewData } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { ErrorBoundary } from './ErrorBoundary';
import { tokenizeCodeLine } from '../utils/syntaxHighlight';

interface FilePreviewModalProps {
  file: FilePreviewData | null;
  loading?: boolean;
  onClose: () => void;
  onOpenInSidebar?: (file: FilePreviewData) => void;
  onSaveAs?: (file: FilePreviewData) => void;
}

/**
 * Round-38 Item 3: Centered large modal viewer for "在浮窗中打开" on code/markdown/HTML files.
 */
export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  loading,
  onClose,
  onOpenInSidebar,
  onSaveAs,
}) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [file?.path, file?.name]);

  useEffect(() => {
    if (!file && !loading) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [file, loading, onClose]);

  if ((!file && !loading) || typeof document === 'undefined') return null;

  const copyableText = typeof file?.content === 'string' ? file.content : '';
  const sourceLines =
    file && (file.kind === 'code' || file.kind === 'html') && typeof file.content === 'string'
      ? file.content.replace(/\r\n/g, '\n').split('\n')
      : [];

  return createPortal(
    <div
      className="file-preview-modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={file?.name || t('filePreviewTitle')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="file-preview-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="file-preview-modal-head">
          <div className="file-preview-modal-title-group">
            <span className="file-preview-modal-name">
              {loading ? t('previewLoading') : file?.name}
            </span>
            {file?.path && <span className="file-preview-modal-path">{file.path}</span>}
          </div>
          <div className="file-preview-modal-actions">
            {copyableText && (
              <button
                type="button"
                className="icon-btn"
                aria-label={copied ? t('copiedCode') : t('copyCode')}
                onClick={() => {
                  void navigator.clipboard?.writeText(copyableText).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.65} />}
              </button>
            )}
            {file && onOpenInSidebar && (
              <button
                type="button"
                className="icon-btn"
                aria-label={t('ctxOpenInSidebar')}
                onClick={() => {
                  onOpenInSidebar(file);
                  onClose();
                }}
              >
                <PanelRight size={14} strokeWidth={1.65} />
              </button>
            )}
            {file && onSaveAs && (
              <button
                type="button"
                className="icon-btn"
                aria-label={t('ctxSaveAs')}
                onClick={() => onSaveAs(file)}
              >
                <Download size={14} strokeWidth={1.65} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={t('close')}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.7} />
            </button>
          </div>
        </div>

        <div className="file-preview-modal-body">
          <ErrorBoundary compact>
            {loading ? (
              <div className="diff-skeleton-wrap">
                {Array.from({ length: 10 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="diff-skeleton-line"
                    style={{ width: `${52 + ((idx * 19) % 42)}%` }}
                  />
                ))}
              </div>
            ) : !file || !file.exists || file.kind === 'unsupported' ? (
              <div className="preview-fallback">
                <FileWarning size={28} strokeWidth={1.4} color="var(--text-muted)" />
                <div style={{ fontWeight: 500, fontSize: 13.5 }}>{file?.name}</div>
                <div className="muted-note" style={{ textAlign: 'center', maxWidth: 320 }}>
                  {file?.error || t('previewFileUnavailable')}
                </div>
              </div>
            ) : file.kind === 'markdown' ? (
              <div className="preview-markdown-wrap">
                <MarkdownRenderer text={file.content ?? ''} />
              </div>
            ) : (
              <div className="modal-code-table" role="table" aria-label={file.name}>
                {sourceLines.map((line, i) => {
                  const tokens = tokenizeCodeLine(line, file.path || file.name);
                  return (
                    <div key={i} className="modal-code-row" role="row">
                      <span className="modal-code-ln" role="cell">
                        {i + 1}
                      </span>
                      <span className="modal-code-text" role="cell">
                        {tokens.length === 1 && tokens[0]!.kind === 'plain'
                          ? tokens[0]!.text
                          : tokens.map((tok, idx) =>
                              tok.kind === 'plain' ? (
                                tok.text
                              ) : (
                                <span key={idx} className={`syn-${tok.kind}`}>
                                  {tok.text}
                                </span>
                              )
                            )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </ErrorBoundary>
        </div>
      </div>
    </div>,
    document.body
  );
};
