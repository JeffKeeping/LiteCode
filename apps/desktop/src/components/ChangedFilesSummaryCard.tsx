import React, { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  BrandCodeFileIcon,
  BrandDocFileIcon,
  BrandImageFileIcon,
  BrandMarkdownFileIcon,
} from './BrandIcons';
import type { DiffDrawerTarget } from './DiffInspectorDrawer';
import type { FileContextTarget } from './FileContextMenu';

export interface ChangedFileEntry {
  path: string;
  fileName: string;
  dirPath: string;
  addedLines: number;
  removedLines: number;
  before: string;
  after: string;
  deferredDiffEventId?: string;
  beforeDiffEventId?: string;
  needsHydration?: boolean;
}

interface ChangedFilesSummaryCardProps {
  files: ChangedFileEntry[];
  onOpenDiffDrawer: (target: DiffDrawerTarget) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}

function renderFileMicroIcon(fileName: string) {
  const lower = fileName.toLowerCase();
  if (/\.(?:png|jpe?g|webp|gif|bmp|svg|ico)$/i.test(lower)) {
    return <BrandImageFileIcon size={14} strokeWidth={1.65} />;
  }
  if (/\.(?:md|markdown|mdx)$/i.test(lower)) {
    return <BrandMarkdownFileIcon size={14} strokeWidth={1.65} />;
  }
  if (
    /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|hpp|cs|rb|php|html|htm|css|scss|less|json|yaml|yml|toml|xml|sql|sh|ps1|bat|cmd|vue|svelte)$/i.test(
      lower
    )
  ) {
    return <BrandCodeFileIcon size={14} strokeWidth={1.65} />;
  }
  return <BrandDocFileIcon size={14} strokeWidth={1.65} />;
}

export const ChangedFilesSummaryCard: React.FC<ChangedFilesSummaryCardProps> = React.memo(
  ({ files, onOpenDiffDrawer, onFileContextMenu }) => {
    const { t } = useI18n();
    const [expanded, setExpanded] = useState(false);
    const [rendered, setRendered] = useState(false);

    useEffect(() => {
      if (expanded) {
        setRendered(true);
        return;
      }
      const timer = setTimeout(() => setRendered(false), 230);
      return () => clearTimeout(timer);
    }, [expanded]);

    if (!files || files.length === 0) return null;

    const totalAdded = files.reduce((acc, f) => acc + f.addedLines, 0);
    const totalRemoved = files.reduce((acc, f) => acc + f.removedLines, 0);

    const buildDiff = (file: ChangedFileEntry): DiffDrawerTarget => ({
      filePath: file.path,
      displayName: file.fileName,
      stepId: file.deferredDiffEventId ?? file.path,
      before: file.before,
      after: file.after,
      addedLines: file.addedLines,
      removedLines: file.removedLines,
      deferredDiffEventId: file.deferredDiffEventId,
      beforeDiffEventId: file.beforeDiffEventId,
      needsHydration: file.needsHydration,
    });

    const openFileDiff = (file: ChangedFileEntry) => {
      onOpenDiffDrawer(buildDiff(file));
    };

    return (
      <div className="changed-files-card">
        <div className="changed-files-header">
          <button
            type="button"
            className="changed-files-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="changed-files-title">
              {t('changedFilesCount').replace('{count}', String(files.length))}
            </span>
            <span className="diff-delta-group">
              <span className="diff-delta-add">+{totalAdded}</span>
              <span className="diff-delta-del">-{totalRemoved}</span>
            </span>
            <ChevronRight
              size={14}
              strokeWidth={1.7}
              className="caret-rotate"
              style={{
                color: 'var(--text-muted)',
                transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
              }}
            />
          </button>

          <button
            type="button"
            className="changed-files-review-btn"
            onClick={() => {
              if (files[0]) openFileDiff(files[0]);
            }}
          >
            {t('changedFilesReview')}
          </button>
        </div>

        {(rendered || expanded) && (
          <div
            className={`changed-files-accordion ${expanded ? 'open' : 'closed'}`}
            aria-hidden={!expanded}
          >
            <div className="changed-files-accordion-inner">
              <div className="changed-files-list">
                {files.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="changed-file-row"
                    tabIndex={expanded ? 0 : -1}
                    onClick={() => openFileDiff(file)}
                    onContextMenu={(e) => {
                      if (!onFileContextMenu) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onFileContextMenu(e, {
                        filePath: file.path,
                        displayName: file.fileName,
                        isImage: /\.(?:png|jpe?g|webp|gif|bmp|svg|ico)$/i.test(file.fileName),
                        diffTarget: buildDiff(file),
                      });
                    }}
                  >
                    <span className="changed-file-left">
                      <span className="changed-file-icon">
                        {renderFileMicroIcon(file.fileName)}
                      </span>
                      <span className="changed-file-name">{file.fileName}</span>
                      {file.dirPath && <span className="changed-file-dir">{file.dirPath}</span>}
                    </span>
                    <span className="diff-delta-group">
                      <span className="diff-delta-add">+{file.addedLines}</span>
                      <span className="diff-delta-del">-{file.removedLines}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);
