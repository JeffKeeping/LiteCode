/**
 * Pure, linear-time, streaming-safe Markdown block & inline parser.
 * Guarantees strict monotonic forward progress (zero infinite loops on partial
 * streaming tokens like `"### "` or ```` ```ts title=x ````) and O(n) worst-case
 * runtime (zero catastrophic regex backtracking / ReDoS on unclosed syntax).
 */

export type MarkdownBlock =
  | { type: 'code'; lang: string; code: string }
  | { type: 'hr' }
  | { type: 'heading'; level: number; text: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'paragraph'; lines: string[] };

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: InlineToken[] }
  | { type: 'del'; children: InlineToken[] }
  | { type: 'em'; children: InlineToken[] }
  | { type: 'link'; label: string; href: string }
  | { type: 'winpath'; path: string };

const MAX_INLINE_DEPTH = 4;
const MAX_INLINE_SCAN_LEN = 12_000;
const MAX_DELIM_SPAN = 1_200;

export function matchFenceOpen(line: string): { lang: string } | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('```')) return null;
  const info = trimmed.slice(3).trim();
  const lang = info ? (info.split(/\s+/)[0] ?? '') : '';
  return { lang };
}

export function isFenceClose(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('```') && /^`{3,}$/.test(trimmed);
}

export function isHrLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  const ch = trimmed.charCodeAt(0);
  if (ch !== 45 && ch !== 42 && ch !== 95) return false; // '-', '*', '_'
  for (let i = 1; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) !== ch) return false;
  }
  return true;
}

export function matchHeadingLine(line: string): { level: number; text: string } | null {
  let hashes = 0;
  while (hashes < line.length && hashes < 6 && line.charCodeAt(hashes) === 35) {
    hashes++;
  }
  if (hashes === 0) return null;
  if (hashes === line.length) {
    // Bare "###" while streaming
    return { level: hashes, text: '' };
  }
  const nextCh = line.charCodeAt(hashes);
  if (nextCh !== 32 && nextCh !== 9) return null; // Not followed by whitespace (e.g., #hashtag)
  return { level: hashes, text: line.slice(hashes + 1).trim() };
}

export function isBlockquoteLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed === '>' || trimmed.startsWith('> ');
}

export function stripBlockquotePrefix(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('> ')) return trimmed.slice(2);
  if (trimmed === '>') return '';
  return trimmed;
}

export function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|') || !trimmed.includes('-')) return false;
  for (let k = 0; k < trimmed.length; k++) {
    const ch = trimmed.charCodeAt(k);
    // Allow only '|', '-', ':', ' ', '\t'
    if (ch !== 124 && ch !== 45 && ch !== 58 && ch !== 32 && ch !== 9) return false;
  }
  return true;
}

export function isUnorderedListLine(line: string): boolean {
  return /^\s*[-*•][ \t]+/.test(line);
}

export function isOrderedListLine(line: string): boolean {
  return /^\s*\d+\.[ \t]+/.test(line);
}

function isBlockStarter(lines: readonly string[], idx: number): boolean {
  const line = lines[idx]!;
  if (!line.trim()) return true;
  if (matchFenceOpen(line)) return true;
  if (isHrLine(line)) return true;
  if (matchHeadingLine(line)) return true;
  if (isBlockquoteLine(line)) return true;
  if (isUnorderedListLine(line)) return true;
  if (isOrderedListLine(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1]!)) {
    return true;
  }
  return false;
}

function parseTableRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  if (!text) return [];

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const iterStart = i;
    const line = lines[i]!;

    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && isFenceClose(lines[i]!)) i++;
      blocks.push({ type: 'code', lang: fence.lang, code: codeLines.join('\n') });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (isHrLine(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const head = matchHeadingLine(line);
    if (head) {
      // Mid-stream partial heading like "### " with no title yet: skip cleanly without stalling
      if (head.text.length > 0) {
        blocks.push({ type: 'heading', level: Math.min(4, head.level), text: head.text });
      }
      i++;
      continue;
    }

    if (isBlockquoteLine(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isBlockquoteLine(lines[i]!)) {
        quoteLines.push(stripBlockquotePrefix(lines[i]!));
        i++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    if (isUnorderedListLine(line)) {
      const items: string[] = [];
      while (i < lines.length && isUnorderedListLine(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•][ \t]+/, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (isOrderedListLine(line)) {
      const items: string[] = [];
      while (i < lines.length && isOrderedListLine(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.[ \t]+/, ''));
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length === 0) {
      // Guaranteed forward-progress fallback for any edge-case line
      paraLines.push(line);
      i++;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });

    // Hard invariant: outer loop must strictly advance
    if (i <= iterStart) {
      i = iterStart + 1;
    }
  }

  return blocks;
}

function findBounded(str: string, needle: string, from: number, maxSpan: number): number {
  const limit = Math.min(str.length, from + maxSpan);
  const idx = str.indexOf(needle, from);
  if (idx === -1 || idx >= limit) return -1;
  return idx;
}

function matchWinPathAt(text: string, pos: number): string | null {
  if (pos + 4 >= text.length) return null;
  const c0 = text.charCodeAt(pos);
  const isAlpha = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
  if (!isAlpha || text.charCodeAt(pos + 1) !== 58 || text.charCodeAt(pos + 2) !== 92) {
    return null;
  }
  let end = pos + 3;
  const maxEnd = Math.min(text.length, pos + 260);
  while (end < maxEnd) {
    const ch = text.charCodeAt(end);
    // Stop at whitespace or ` ' " < > | ) ]
    if (
      ch <= 32 ||
      ch === 96 ||
      ch === 39 ||
      ch === 34 ||
      ch === 60 ||
      ch === 62 ||
      ch === 124 ||
      ch === 41 ||
      ch === 93
    ) {
      break;
    }
    end++;
  }
  const candidate = text.slice(pos, end);
  if (/\.[a-zA-Z0-9]{1,8}$/.test(candidate)) {
    return candidate;
  }
  return null;
}

function isLikelyLocalLinkHref(href: string): boolean {
  if (!href || href.length > 260) return false;
  if (/[\s<>"]/.test(href)) return false;
  if (/^(?:javascript|data|vbscript):/i.test(href)) return false;
  if (href.startsWith('#')) return false;
  const clean = href.replace(/#.*$/, '').replace(/\?.*$/, '');
  if (!clean) return false;
  return /\.[a-zA-Z0-9]{1,10}$/.test(clean);
}

/**
 * O(n) bounded inline Markdown tokenizer — immune to catastrophic backtracking (ReDoS)
 * on unclosed delimiters, nested markers, or streaming partial links.
 */
export function tokenizeInlineMarkdown(text: string, depth = 0): InlineToken[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH || text.length > MAX_INLINE_SCAN_LEN) {
    return [{ type: 'text', text }];
  }

  const tokens: InlineToken[] = [];
  let plainStart = 0;
  let pos = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ type: 'text', text: text.slice(plainStart, end) });
    }
  };

  while (pos < text.length) {
    const ch = text.charCodeAt(pos);

    // 1. Inline code: `...`
    if (ch === 96 /* ` */) {
      const close = findBounded(text, '`', pos + 1, MAX_DELIM_SPAN);
      if (close > pos + 1 && !text.slice(pos + 1, close).includes('\n')) {
        flushPlain(pos);
        tokens.push({ type: 'code', text: text.slice(pos + 1, close) });
        pos = close + 1;
        plainStart = pos;
        continue;
      }
      pos++;
      continue;
    }

    // 2. Bold: **...** or __...__
    if (
      (ch === 42 /* * */ && text.charCodeAt(pos + 1) === 42) ||
      (ch === 95 /* _ */ && text.charCodeAt(pos + 1) === 95)
    ) {
      const marker = ch === 42 ? '**' : '__';
      const close = findBounded(text, marker, pos + 2, MAX_DELIM_SPAN);
      if (close > pos + 2) {
        const inner = text.slice(pos + 2, close);
        if (!inner.includes('\n')) {
          flushPlain(pos);
          tokens.push({
            type: 'strong',
            children: tokenizeInlineMarkdown(inner, depth + 1),
          });
          pos = close + 2;
          plainStart = pos;
          continue;
        }
      }
      pos += 2;
      continue;
    }

    // 3. Strikethrough: ~~...~~
    if (ch === 126 /* ~ */ && text.charCodeAt(pos + 1) === 126) {
      const close = findBounded(text, '~~', pos + 2, MAX_DELIM_SPAN);
      if (close > pos + 2) {
        const inner = text.slice(pos + 2, close);
        if (!inner.includes('\n')) {
          flushPlain(pos);
          tokens.push({
            type: 'del',
            children: tokenizeInlineMarkdown(inner, depth + 1),
          });
          pos = close + 2;
          plainStart = pos;
          continue;
        }
      }
      pos += 2;
      continue;
    }

    // 4. Italic: *...*
    if (ch === 42 /* * */ && text.charCodeAt(pos + 1) !== 42) {
      const close = findBounded(text, '*', pos + 1, MAX_DELIM_SPAN);
      if (close > pos + 1) {
        const inner = text.slice(pos + 1, close);
        if (!inner.includes('\n') && inner.trim().length > 0) {
          flushPlain(pos);
          tokens.push({
            type: 'em',
            children: tokenizeInlineMarkdown(inner, depth + 1),
          });
          pos = close + 1;
          plainStart = pos;
          continue;
        }
      }
      pos++;
      continue;
    }

    // 5. Link: [label](href) — supports https://, http://, mailto:, file://, and local/relative file paths
    if (ch === 91 /* [ */) {
      const closeBracket = findBounded(text, '](', pos + 1, MAX_DELIM_SPAN);
      if (closeBracket > pos + 1) {
        const rawLabel = text.slice(pos + 1, closeBracket);
        if (!rawLabel.includes('\n') && !rawLabel.includes('[')) {
          const closeParen = findBounded(text, ')', closeBracket + 2, MAX_DELIM_SPAN);
          if (closeParen > closeBracket + 2) {
            const href = text.slice(closeBracket + 2, closeParen).trim();
            if (
              /^(?:file:\/\/\/?|https?:\/\/|mailto:)[^\s)]+$/i.test(href) ||
              isLikelyLocalLinkHref(href)
            ) {
              const cleanLabel =
                rawLabel.length >= 2 && rawLabel.startsWith('`') && rawLabel.endsWith('`')
                  ? rawLabel.slice(1, -1)
                  : rawLabel;
              flushPlain(pos);
              tokens.push({ type: 'link', label: cleanLabel, href });
              pos = closeParen + 1;
              plainStart = pos;
              continue;
            }
          }
        }
      }
      pos++;
      continue;
    }

    // 6. Bare Windows absolute file path: C:\...ext
    if (
      ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) &&
      text.charCodeAt(pos + 1) === 58 &&
      text.charCodeAt(pos + 2) === 92
    ) {
      const winPath = matchWinPathAt(text, pos);
      if (winPath) {
        flushPlain(pos);
        tokens.push({ type: 'winpath', path: winPath });
        pos += winPath.length;
        plainStart = pos;
        continue;
      }
    }

    pos++;
  }

  flushPlain(text.length);
  return tokens;
}

/**
 * Round-25 P0 (Incremental Block-Level Streaming Split):
 * Splits long streaming Markdown into immutable completed top-level sections (delimited by blank
 * lines outside fenced code blocks) plus the live active tail section. Completed sections stay
 * string-identical across streaming chunks so React.memo skips re-parsing & re-rendering them!
 */
export function splitMarkdownStreamingChunks(text: string): {
  completedChunks: string[];
  activeTail: string;
} {
  if (!text) return { completedChunks: [], activeTail: '' };
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const completedChunks: string[] = [];
  let currentLines: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence && matchFenceOpen(line)) {
      inFence = true;
      currentLines.push(line);
      continue;
    }
    if (inFence && isFenceClose(line)) {
      inFence = false;
      currentLines.push(line);
      continue;
    }
    if (!inFence && line.trim() === '') {
      if (currentLines.length > 0) {
        completedChunks.push(currentLines.join('\n'));
        currentLines = [];
      }
      continue;
    }
    currentLines.push(line);
  }

  // Keep the last non-empty section as activeTail so any in-progress paragraph/table/code block
  // updates smoothly without breaking stability of all preceding completed sections.
  if (currentLines.length > 0) {
    return { completedChunks, activeTail: currentLines.join('\n') };
  }
  if (completedChunks.length > 0) {
    const tail = completedChunks.pop()!;
    return { completedChunks, activeTail: tail };
  }
  return { completedChunks: [], activeTail: '' };
}
