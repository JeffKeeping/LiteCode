import React, { useMemo, useState } from 'react';
import { Check, Copy, FileText } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  parseMarkdownBlocks,
  splitMarkdownStreamingChunks,
  tokenizeInlineMarkdown,
  type InlineToken,
} from './markdownParser';
import type { FileContextTarget } from './FileContextMenu';
import { parseFilePathLineRange, type PreviewLineRange } from '../utils/syntaxHighlight';

interface MarkdownRendererProps {
  text: string;
  onOpenFilePreview?: (filePath: string, lineRange?: PreviewLineRange) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i;

const FILE_EXT_RE =
  /\.(html?|md|markdown|tsx?|jsx?|mjs|cjs|json|css|scss|py|rs|go|java|c|cpp|h|hpp|cs|sh|ps1|yaml|yml|toml|sql|xml|csv|txt|png|jpe?g|gif|webp|svg|pdf|docx?|xlsx?|zip|exe)$/i;

function extractBasename(p: string): string {
  const clean = p.replace(/^file:\/\/\/?/i, '').replace(/#.*$/, '');
  const segs = clean.split(/[\\/]/).filter(Boolean);
  return segs.length > 0 ? segs[segs.length - 1]! : clean;
}

function isLikelyFilePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) && FILE_EXT_RE.test(trimmed)) return true;
  if (trimmed.includes('/') && !trimmed.includes(' ') && FILE_EXT_RE.test(trimmed)) return true;
  if (trimmed.includes('\\') && FILE_EXT_RE.test(trimmed)) return true;
  if (/^[a-zA-Z0-9._\-\u4e00-\u9fff]+$/.test(trimmed) && FILE_EXT_RE.test(trimmed)) return true;
  return false;
}

export function resolveLocalMarkdownLinkPath(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (/^(?:https?:\/\/|mailto:|javascript:|data:)/i.test(trimmed) || trimmed.startsWith('#')) {
    return null;
  }
  if (/^file:/i.test(trimmed)) {
    let localPath = trimmed.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '').replace(/#.*$/, '');
    try {
      localPath = decodeURIComponent(localPath);
    } catch {
      // keep raw path on malformed percent encoding
    }
    return localPath || null;
  }
  let clean = trimmed.replace(/#.*$/, '').replace(/\?.*$/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw path
  }
  clean = clean.replace(/^\.\//, '');
  if (FILE_EXT_RE.test(clean) || isLikelyFilePath(clean)) {
    return clean;
  }
  return null;
}

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || 'text'}</span>
        <button type="button" className="md-code-copy" onClick={handleCopy}>
          {copied ? <Check size={12} strokeWidth={1.8} /> : <Copy size={12} strokeWidth={1.6} />}
          <span>{copied ? t('copiedCode') : t('copyCode')}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderInlineTokens(
  tokens: readonly InlineToken[],
  keyPrefix: string,
  onOpenFilePreview?: (filePath: string, lineRange?: PreviewLineRange) => void,
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void
): React.ReactNode[] {
  const handleCtx = (e: React.MouseEvent, filePath: string, displayName: string) => {
    if (!onFileContextMenu) return;
    e.preventDefault();
    e.stopPropagation();
    onFileContextMenu(e, {
      filePath,
      displayName,
      isImage: IMAGE_EXT_RE.test(filePath) || IMAGE_EXT_RE.test(displayName),
    });
  };

  return tokens.map((tok, idx) => {
    const key = `${keyPrefix}_${idx}`;
    if (tok.type === 'text') {
      return tok.text;
    }
    if (tok.type === 'code') {
      if (onOpenFilePreview && isLikelyFilePath(tok.text)) {
        const cleanName = extractBasename(tok.text);
        return (
          <button
            key={key}
            type="button"
            className="inline-file-link"
            onClick={() => onOpenFilePreview(tok.text)}
            onContextMenu={(e) => handleCtx(e, tok.text, cleanName)}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>{cleanName}</span>
          </button>
        );
      }
      return (
        <code key={key} className="md-inline-code">
          {tok.text}
        </code>
      );
    }
    if (tok.type === 'strong') {
      return (
        <strong key={key} className="md-strong">
          {renderInlineTokens(tok.children, `${key}_b`, onOpenFilePreview, onFileContextMenu)}
        </strong>
      );
    }
    if (tok.type === 'del') {
      return (
        <del key={key} className="md-del">
          {renderInlineTokens(tok.children, `${key}_s`, onOpenFilePreview, onFileContextMenu)}
        </del>
      );
    }
    if (tok.type === 'em') {
      return (
        <em key={key} className="md-em">
          {renderInlineTokens(tok.children, `${key}_i`, onOpenFilePreview, onFileContextMenu)}
        </em>
      );
    }
    if (tok.type === 'link') {
      const localPath = resolveLocalMarkdownLinkPath(tok.href);
      if (localPath) {
        const parsedRange = parseFilePathLineRange(tok.href).lineRange;
        const displayName = extractBasename(tok.label || localPath);
        return (
          <button
            key={key}
            type="button"
            className="inline-file-link"
            onClick={() => onOpenFilePreview?.(localPath, parsedRange)}
            onContextMenu={(e) => handleCtx(e, localPath, displayName)}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>{displayName}</span>
          </button>
        );
      }
      return (
        <a
          key={key}
          href={tok.href}
          target="_blank"
          rel="noreferrer noopener"
          className="md-link"
        >
          {tok.label}
        </a>
      );
    }
    if (tok.type === 'winpath') {
      if (onOpenFilePreview && FILE_EXT_RE.test(tok.path)) {
        const displayName = extractBasename(tok.path);
        return (
          <button
            key={key}
            type="button"
            className="inline-file-link"
            onClick={() => onOpenFilePreview(tok.path)}
            onContextMenu={(e) => handleCtx(e, tok.path, displayName)}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>{displayName}</span>
          </button>
        );
      }
      return tok.path;
    }
    return null;
  });
}

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenFilePreview?: (filePath: string) => void,
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void
): React.ReactNode[] {
  return renderInlineTokens(tokenizeInlineMarkdown(text), keyPrefix, onOpenFilePreview, onFileContextMenu);
}

/**
 * Memoized single top-level Markdown section so streaming tokens in the active tail
 * NEVER re-parse or re-reconcile completed paragraphs/code blocks/tables above it.
 */
const MarkdownChunkView: React.FC<{
  chunk: string;
  chunkIdx: number;
  onOpenFilePreview?: (filePath: string) => void;
  onFileContextMenu?: (e: React.MouseEvent, target: FileContextTarget) => void;
}> = React.memo(({ chunk, chunkIdx, onOpenFilePreview, onFileContextMenu }) => {
  const parsedBlocks = useMemo(() => parseMarkdownBlocks(chunk), [chunk]);

  return (
    <>
      {parsedBlocks.map((blk, blockKey) => {
        const keyBase = `c${chunkIdx}_b${blockKey}`;
        if (blk.type === 'code') {
          return <CodeBlock key={keyBase} lang={blk.lang} code={blk.code} />;
        }
        if (blk.type === 'hr') {
          return <hr key={keyBase} className="md-hr" />;
        }
        if (blk.type === 'heading') {
          const Tag = `h${Math.min(4, Math.max(1, blk.level))}` as 'h1' | 'h2' | 'h3' | 'h4';
          return (
            <Tag key={keyBase} className={`md-h md-h${blk.level}`}>
              {renderInline(blk.text, `${keyBase}_h`, onOpenFilePreview, onFileContextMenu)}
            </Tag>
          );
        }
        if (blk.type === 'blockquote') {
          return (
            <blockquote key={keyBase} className="md-blockquote">
              {blk.lines.map((ql, qi) => (
                <div key={qi}>{renderInline(ql, `${keyBase}_q_${qi}`, onOpenFilePreview, onFileContextMenu)}</div>
              ))}
            </blockquote>
          );
        }
        if (blk.type === 'table') {
          return (
            <div key={keyBase} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>
                    {blk.headers.map((h, hi) => (
                      <th key={hi}>{renderInline(h, `${keyBase}_h_${hi}`, onOpenFilePreview, onFileContextMenu)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {blk.rows.map((r, ri) => (
                    <tr key={ri}>
                      {r.map((cell, ci) => (
                        <td key={ci}>
                          {renderInline(cell, `${keyBase}_r_${ri}_${ci}`, onOpenFilePreview, onFileContextMenu)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (blk.type === 'ul') {
          return (
            <ul key={keyBase} className="md-list">
              {blk.items.map((item, ii) => (
                <li key={ii}>{renderInline(item, `${keyBase}_ul_${ii}`, onOpenFilePreview, onFileContextMenu)}</li>
              ))}
            </ul>
          );
        }
        if (blk.type === 'ol') {
          return (
            <ol key={keyBase} className="md-list ordered">
              {blk.items.map((item, ii) => (
                <li key={ii}>{renderInline(item, `${keyBase}_ol_${ii}`, onOpenFilePreview, onFileContextMenu)}</li>
              ))}
            </ol>
          );
        }
        return (
          <p key={keyBase} className="md-p">
            {blk.lines.map((pl, pi) => (
              <React.Fragment key={pi}>
                {pi > 0 && <br />}
                {renderInline(pl, `${keyBase}_p_${pi}`, onOpenFilePreview, onFileContextMenu)}
              </React.Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
});

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(({
  text,
  onOpenFilePreview,
  onFileContextMenu,
}) => {
  const { completedChunks, activeTail } = useMemo(
    () => splitMarkdownStreamingChunks(text),
    [text]
  );

  if (!text) return null;

  return (
    <div className="md-content">
      {completedChunks.map((chunk, idx) => (
        <MarkdownChunkView
          key={`done_${idx}`}
          chunk={chunk}
          chunkIdx={idx}
          onOpenFilePreview={onOpenFilePreview}
          onFileContextMenu={onFileContextMenu}
        />
      ))}
      {activeTail && (
        <MarkdownChunkView
          key={`tail_${completedChunks.length}`}
          chunk={activeTail}
          chunkIdx={completedChunks.length}
          onOpenFilePreview={onOpenFilePreview}
          onFileContextMenu={onFileContextMenu}
        />
      )}
    </div>
  );
});
