import React, { useState } from 'react';
import { Check, Copy, FileText } from 'lucide-react';
import { useI18n } from '../i18n';

interface MarkdownRendererProps {
  text: string;
  onOpenFilePreview?: (filePath: string) => void;
}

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
  // Bare filename like `index.html`, `report.md`, `App.tsx`
  if (/^[a-zA-Z0-9._\-\u4e00-\u9fff]+$/.test(trimmed) && FILE_EXT_RE.test(trimmed)) return true;
  return false;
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

/**
 * Parses inline Markdown spans safely into React elements, including Item 4:
 * clean semantic-blue clickable filename references hiding verbose absolute paths!
 */
function renderInline(
  text: string,
  keyPrefix: string,
  onOpenFilePreview?: (filePath: string) => void
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|\*[^*\n]+?\*|\[([^\]\n]+)\]\((file:\/\/\/?[^\s)]+|https?:\/\/[^\s)]+)\)|([a-zA-Z]:\\[^\s`'"<>|)\]]+\.[a-zA-Z0-9]{1,8}))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    const key = `${keyPrefix}_${partIdx++}`;

    if (raw.startsWith('`') && raw.endsWith('`')) {
      const inner = raw.slice(1, -1);
      if (onOpenFilePreview && isLikelyFilePath(inner)) {
        const cleanName = extractBasename(inner);
        nodes.push(
          <button
            key={key}
            type="button"
            className="inline-file-link"
            onClick={() => onOpenFilePreview(inner)}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>{cleanName}</span>
          </button>
        );
      } else {
        nodes.push(
          <code key={key} className="md-inline-code">
            {inner}
          </code>
        );
      }
    } else if (
      (raw.startsWith('**') && raw.endsWith('**')) ||
      (raw.startsWith('__') && raw.endsWith('__'))
    ) {
      nodes.push(
        <strong key={key} className="md-strong">
          {renderInline(raw.slice(2, -2), `${key}_b`, onOpenFilePreview)}
        </strong>
      );
    } else if (raw.startsWith('~~') && raw.endsWith('~~')) {
      nodes.push(
        <del key={key} className="md-del">
          {renderInline(raw.slice(2, -2), `${key}_s`, onOpenFilePreview)}
        </del>
      );
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      nodes.push(
        <em key={key} className="md-em">
          {renderInline(raw.slice(1, -1), `${key}_i`, onOpenFilePreview)}
        </em>
      );
    } else if (match[2] && match[3]) {
      const href = match[3];
      if (/^file:/i.test(href) && onOpenFilePreview) {
        const localPath = decodeURIComponent(href.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, ''));
        const displayName = extractBasename(match[2] || localPath);
        nodes.push(
          <button
            key={key}
            type="button"
            className="inline-file-link"
            onClick={() => onOpenFilePreview(localPath)}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>{displayName}</span>
          </button>
        );
      } else {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="md-link"
          >
            {match[2]}
          </a>
        );
      }
    } else if (match[4] && onOpenFilePreview && FILE_EXT_RE.test(match[4])) {
      const fullWinPath = match[4];
      const displayName = extractBasename(fullWinPath);
      nodes.push(
        <button
          key={key}
          type="button"
          className="inline-file-link"
          onClick={() => onOpenFilePreview(fullWinPath)}
        >
          <FileText size={12} strokeWidth={1.7} />
          <span>{displayName}</span>
        </button>
      );
    } else {
      nodes.push(raw);
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(({
  text,
  onOpenFilePreview,
}) => {
  if (!text) return null;

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    const fenceMatch = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && lines[i]!.startsWith('```')) i++;
      blocks.push(<CodeBlock key={`b_${blockKey++}`} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(<hr key={`b_${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    const headMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headMatch) {
      const level = headMatch[1]!.length;
      const content = renderInline(headMatch[2]!, `h_${blockKey}`, onOpenFilePreview);
      const Tag = `h${Math.min(4, level)}` as 'h1' | 'h2' | 'h3' | 'h4';
      blocks.push(
        <Tag key={`b_${blockKey++}`} className={`md-h md-h${level}`}>
          {content}
        </Tag>
      );
      i++;
      continue;
    }

    if (line.trimStart().startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith('> ')) {
        quoteLines.push(lines[i]!.trimStart().slice(2));
        i++;
      }
      blocks.push(
        <blockquote key={`b_${blockKey++}`} className="md-blockquote">
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, `q_${blockKey}_${qi}`, onOpenFilePreview)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)
    ) {
      const parseRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(parseRow(lines[i]!));
        i++;
      }
      const tk = `t_${blockKey++}`;
      blocks.push(
        <div key={tk} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h, `${tk}_h_${hi}`, onOpenFilePreview)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((cell, ci) => (
                    <td key={ci}>{renderInline(cell, `${tk}_r_${ri}_${ci}`, onOpenFilePreview)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      const lk = `ul_${blockKey++}`;
      blocks.push(
        <ul key={lk} className="md-list">
          {items.map((item, ii) => (
            <li key={ii}>{renderInline(item, `${lk}_${ii}`, onOpenFilePreview)}</li>
          ))}
        </ul>
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      const lk = `ol_${blockKey++}`;
      blocks.push(
        <ol key={lk} className="md-list ordered">
          {items.map((item, ii) => (
            <li key={ii}>{renderInline(item, `${lk}_${ii}`, onOpenFilePreview)}</li>
          ))}
        </ol>
      );
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !lines[i]!.trimStart().startsWith('> ') &&
      !/^\s*(---+|\*\*\*+|___+)\s*$/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    const pk = `p_${blockKey++}`;
    blocks.push(
      <p key={pk} className="md-p">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `${pk}_${pi}`, onOpenFilePreview)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="md-content">{blocks}</div>;
});
