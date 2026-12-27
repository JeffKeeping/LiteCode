import React, { useEffect, useRef } from 'react';
import { ExternalLink, FileWarning, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { FilePreviewData } from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { BrandFolderIcon } from './BrandIcons';
import { ErrorBoundary } from './ErrorBoundary';

interface InspectorPaneProps {
  previewFile: FilePreviewData | null;
  previewLoading?: boolean;
  onClosePreview: () => void;
  onOpenFilePreview: (filePath: string) => void;
  onRevealInExplorer: (filePath: string) => void;
}

/**
 * Round-5 Item 1: Persistent right sidebar & file-changes list completely removed.
 * Only slides open on-demand when the user clicks an inline filename link to preview a file.
 */
export const InspectorPane: React.FC<InspectorPaneProps> = React.memo(({
  previewFile,
  previewLoading,
  onClosePreview,
  onOpenFilePreview,
  onRevealInExplorer,
}) => {
  const { t } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement>(null);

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
  }, [previewFile?.path, previewFile?.kind]);

  useEffect(() => {
    if (!previewFile && !previewLoading) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClosePreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewFile, previewLoading, onClosePreview]);

  if (!previewFile && !previewLoading) return null;

  return (
    <aside className="inspector-pane preview-mode" aria-label={t('filePreviewTitle')}>
      <div className="preview-header">
        <div className="preview-title-wrap">
          <span className="preview-filename" title={previewFile?.path}>
            {previewLoading ? t('previewLoading') : previewFile?.name}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {previewFile?.path && (
            <button
              type="button"
              className="icon-btn"
              title={t('openInFileExplorer')}
              aria-label={t('openInFileExplorer')}
              onClick={() => onRevealInExplorer(previewFile.path)}
            >
              <BrandFolderIcon size={15} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={t('close')}
            aria-label={t('close')}
            onClick={onClosePreview}
          >
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <div className="preview-body">
        <ErrorBoundary compact>
          {previewLoading ? (
            <div className="preview-fallback">
              <div className="muted-note">{t('previewLoading')}</div>
            </div>
          ) : !previewFile || previewFile.kind === 'unsupported' || !previewFile.exists ? (
            <div className="preview-fallback">
              <FileWarning size={28} strokeWidth={1.4} color="var(--text-muted)" />
              <div style={{ fontWeight: 500, fontSize: 13.5 }}>{previewFile?.name}</div>
              <div className="muted-note" style={{ textAlign: 'center', maxWidth: 260 }}>
                {previewFile?.error || t('previewUnsupportedDesc')}
              </div>
              {previewFile?.path && (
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
          ) : previewFile.kind === 'html' ? (
            <iframe
              ref={iframeRef}
              key={previewFile.path}
              title={previewFile.name}
              className="preview-iframe"
              sandbox="allow-scripts"
              srcDoc={previewFile.content ?? ''}
            />
          ) : previewFile.kind === 'image' && previewFile.dataUrl ? (
            <div className="preview-image-wrap">
              <img src={previewFile.dataUrl} alt={previewFile.name} className="preview-image" />
            </div>
          ) : previewFile.kind === 'markdown' ? (
            <div className="preview-markdown-wrap">
              <MarkdownRenderer
                text={previewFile.content ?? ''}
                onOpenFilePreview={onOpenFilePreview}
              />
            </div>
          ) : (
            <pre className="preview-code-wrap">
              <code>{previewFile.content ?? ''}</code>
            </pre>
          )}
        </ErrorBoundary>
      </div>
    </aside>
  );
});
