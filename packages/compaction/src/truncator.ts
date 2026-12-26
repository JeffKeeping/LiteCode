export type TruncateMode = 'head' | 'tail' | 'headTail';

export interface CodePointTruncateOptions {
  mode: TruncateMode;
  maxCodePoints: number;
  headCount?: number;
  tailCount?: number;
  marker?: string;
}

/**
 * Zero-dependency Unicode code-point safe truncator.
 * Operates on Unicode scalar values (never tears UTF-16 surrogate pairs).
 */
export function truncateCodePoints(
  input: string,
  options: CodePointTruncateOptions
): { text: string; truncated: boolean; originalCodePoints: number; keptCodePoints: number } {
  const codePoints = Array.from(input);
  const total = codePoints.length;
  if (total <= options.maxCodePoints) {
    return { text: input, truncated: false, originalCodePoints: total, keptCodePoints: total };
  }

  const marker =
    options.marker ??
    `\n... [truncated ${total - options.maxCodePoints} code points] ...\n`;

  if (options.mode === 'head') {
    const kept = codePoints.slice(0, options.maxCodePoints).join('');
    return {
      text: kept + marker,
      truncated: true,
      originalCodePoints: total,
      keptCodePoints: options.maxCodePoints,
    };
  }

  if (options.mode === 'tail') {
    const kept = codePoints.slice(total - options.maxCodePoints).join('');
    return {
      text: marker + kept,
      truncated: true,
      originalCodePoints: total,
      keptCodePoints: options.maxCodePoints,
    };
  }

  const headCount = options.headCount ?? Math.floor(options.maxCodePoints * 0.75);
  const tailCount = options.tailCount ?? Math.max(0, options.maxCodePoints - headCount);
  const omitted = Math.max(0, total - headCount - tailCount);
  const head = codePoints.slice(0, headCount).join('');
  const tail = tailCount > 0 ? codePoints.slice(total - tailCount).join('') : '';
  const midMarker =
    options.marker ??
    `\n... [pruned ${omitted} code points; original preserved in audit log] ...\n`;
  return {
    text: head + midMarker + tail,
    truncated: true,
    originalCodePoints: total,
    keptCodePoints: headCount + tailCount,
  };
}
