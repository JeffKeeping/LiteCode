export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export type DiffRenderChunk =
  | { type: 'line'; line: DiffLine; idx: number }
  | {
      type: 'collapsed';
      id: string;
      lines: DiffLine[];
      startLine: number;
      endLine: number;
    };

const CONTEXT_MARGIN = 3;
const MIN_FOLD_LINES = 6;
const MAX_MYERS_D = 3000;

/**
 * Normalizes Windows CRLF (`\r\n`) and legacy CR (`\r`) into canonical LF (`\n`)
 * so line-ending differences NEVER cause spurious full-file diffs.
 */
export function normalizeLineEndings(raw: string): string {
  if (!raw) return '';
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function splitNormalizedLines(raw: string): string[] {
  if (!raw) return [];
  return normalizeLineEndings(raw).split('\n');
}

/**
 * Eugene Myers O((N + M) * D) shortest-edit-script line diff algorithm.
 * Handles multi-thousand-line files with sparse distant edits (e.g. +2 -3 across 2,500 lines)
 * in sub-millisecond time without quadratic memory blowup or false full-file red/green floods.
 */
function myersDiffMiddle(
  a: readonly string[],
  b: readonly string[],
  oldOffset: number,
  newOffset: number
): DiffLine[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_MYERS_D);
  const vOffset = maxD;
  const vSize = 2 * maxD + 1;
  const v = new Int32Array(vSize);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + vOffset;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1]! < v[kIdx + 1]!)) {
        x = v[kIdx + 1]!;
      } else {
        x = v[kIdx - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        // Backtrack shortest edit path
        const rev: DiffLine[] = [];
        let bx = n;
        let by = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step]!;
          const bk = bx - by;
          let prevK: number;
          if (bk === -step || (bk !== step && prevV[bk - 1 + vOffset]! < prevV[bk + 1 + vOffset]!)) {
            prevK = bk + 1;
          } else {
            prevK = bk - 1;
          }
          const prevX = prevV[prevK + vOffset]!;
          const prevY = prevX - prevK;

          while (bx > prevX && by > prevY) {
            rev.push({
              kind: 'ctx',
              oldLine: oldOffset + bx,
              newLine: newOffset + by,
              text: a[bx - 1]!,
            });
            bx--;
            by--;
          }

          if (bx === prevX) {
            rev.push({
              kind: 'add',
              oldLine: null,
              newLine: newOffset + by,
              text: b[by - 1]!,
            });
            by--;
          } else {
            rev.push({
              kind: 'del',
              oldLine: oldOffset + bx,
              newLine: null,
              text: a[bx - 1]!,
            });
            bx--;
          }
        }
        while (bx > 0 && by > 0) {
          rev.push({
            kind: 'ctx',
            oldLine: oldOffset + bx,
            newLine: newOffset + by,
            text: a[bx - 1]!,
          });
          bx--;
          by--;
        }
        rev.reverse();
        return rev;
      }
    }
  }
  return null;
}

/**
 * Computes an exact, CRLF-normalized unified line diff.
 * Uses O(N) prefix/suffix trimming + Myers O((N+M)*D) SES for exact minimal diffs on large files.
 */
export function computeUnifiedDiff(beforeRaw: string, afterRaw: string): DiffLine[] {
  const a = splitNormalizedLines(beforeRaw);
  const b = splitNormalizedLines(afterRaw);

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

  if (midA.length === 0) {
    for (let j = 0; j < midB.length; j++) {
      result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
    }
  } else if (midB.length === 0) {
    for (let i = 0; i < midA.length; i++) {
      result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
    }
  } else {
    const myers = myersDiffMiddle(midA, midB, prefix, prefix);
    if (myers) {
      for (const ln of myers) result.push(ln);
    } else {
      // Extreme >3000-edit rewrite fallback: clean deletion + addition block without UI freeze
      for (let i = 0; i < midA.length; i++) {
        result.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: midA[i]! });
      }
      for (let j = 0; j < midB.length; j++) {
        result.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: midB[j]! });
      }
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
export function buildFoldedChunks(lines: DiffLine[]): DiffRenderChunk[] {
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
          startLine: hidden[0]?.newLine ?? hidden[0]?.oldLine ?? start + 1,
          endLine: hidden[hidden.length - 1]?.newLine ?? hidden[hidden.length - 1]?.oldLine ?? i,
        });
      }
    }
  }
  return chunks;
}
