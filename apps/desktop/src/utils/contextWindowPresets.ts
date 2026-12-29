export interface ContextWindowPreset {
  tokens: number;
  label: string;
  isMax: boolean;
}

export interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SidePopoverPosition {
  left: number;
  top: number;
  side: 'right' | 'left';
}

/**
 * Crisp human-readable context window formatter used across Model Selector, Detail Card & Context Ring.
 * Avoids awkward `1.0M` for `1,048,576` / `1,047,576` and formats `131,072` cleanly as `128K`.
 */
export function formatCompactContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '128K';
  if (tokens >= 2_000_000 && tokens <= 2_100_000) return '2M';
  if (tokens >= 1_000_000 && tokens <= 1_060_000) return '1M';
  if (tokens >= 1_000_000) {
    const m = Math.round((tokens / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens === 131_072) return '128K';
  return `${Math.round(tokens / 1000)}K`;
}

/**
 * Resolves the true hardware/upstream upper ceiling for a model so the user can always
 * step back up to full capacity after selecting a smaller context tier.
 */
export function resolveModelMaxContextWindow(model: {
  contextWindow: number;
  maxContextWindow?: number;
}): number {
  const cur = Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? Math.round(model.contextWindow) : 128_000;
  const max =
    typeof model.maxContextWindow === 'number' &&
    Number.isFinite(model.maxContextWindow) &&
    model.maxContextWindow > 0
      ? Math.round(model.maxContextWindow)
      : cur;
  return Math.max(cur, max);
}

/**
 * Dynamically generates stepped context window presets strictly bounded by the model's real maximum ceiling:
 * - 2M models: 300K / 600K / 1M / 2M
 * - 1M models: 300K / 600K / 1M
 * - 200K / 262K models: 128K / 200K (or 262K)
 * - 128K models: 64K / 128K
 * - Smaller models (<100K): half / max
 * Preserves any manually entered custom tier <= ceiling so active checkmark always resolves cleanly.
 */
export function buildContextWindowPresets(
  maxContextWindow: number,
  currentContextWindow?: number
): ContextWindowPreset[] {
  const ceiling =
    Number.isFinite(maxContextWindow) && maxContextWindow > 0
      ? Math.round(maxContextWindow)
      : 128_000;

  let rawTiers: number[];
  if (ceiling >= 1_800_000) {
    rawTiers = [300_000, 600_000, 1_000_000, ceiling];
  } else if (ceiling >= 900_000) {
    rawTiers = [300_000, 600_000, ceiling];
  } else if (ceiling >= 180_000) {
    rawTiers = [128_000, ceiling];
  } else if (ceiling >= 100_000) {
    rawTiers = [64_000, ceiling];
  } else if (ceiling >= 32_000) {
    rawTiers = [Math.max(16_384, Math.round(ceiling / 2 / 1000) * 1000), ceiling];
  } else {
    rawTiers = [ceiling];
  }

  // Filter strictly <= ceiling & deduplicate by both token value and display label (prefer ceiling on label tie)
  const bounded = rawTiers.filter((v) => v > 0 && v <= ceiling);
  if (
    typeof currentContextWindow === 'number' &&
    Number.isFinite(currentContextWindow) &&
    currentContextWindow > 0 &&
    currentContextWindow <= ceiling &&
    !bounded.some((v) => v === Math.round(currentContextWindow))
  ) {
    const curRounded = Math.round(currentContextWindow);
    const curLabel = formatCompactContextWindow(curRounded);
    // Avoid duplicate label (e.g. 131_072 vs 128_000 both formatting as 128K)
    if (!bounded.some((v) => formatCompactContextWindow(v) === curLabel)) {
      bounded.push(curRounded);
    }
  }

  const sorted = Array.from(new Set(bounded)).sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const val of sorted) {
    const lbl = formatCompactContextWindow(val);
    const prevIdx = deduped.findIndex((x) => formatCompactContextWindow(x) === lbl);
    if (prevIdx !== -1) {
      if (val === ceiling) deduped[prevIdx] = val;
    } else {
      deduped.push(val);
    }
  }

  return deduped.map((tokens) => ({
    tokens,
    label: formatCompactContextWindow(tokens),
    isMax: tokens === ceiling,
  }));
}

/**
 * Checks whether a preset tier matches the model's currently active context window.
 */
export function isContextPresetActive(presetTokens: number, activeContextWindow: number): boolean {
  if (presetTokens === activeContextWindow) return true;
  return formatCompactContextWindow(presetTokens) === formatCompactContextWindow(activeContextWindow);
}

/**
 * Pure anti-overflow positioning for cascading side popovers (Model Detail Card & Context Window Submenu)
 * mounted via `createPortal(..., document.body)`.
 * Automatically flips between right and left of anchor and clamps within viewport safe padding.
 */
export function computeCascadingSideCardPosition(params: {
  anchorRect: RectBox;
  preferredTop: number;
  cardWidth: number;
  cardHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  preferredSide?: 'right' | 'left';
  gap?: number;
  padding?: number;
}): SidePopoverPosition {
  const gap = params.gap ?? 8;
  const padding = params.padding ?? 12;
  const preferredSide = params.preferredSide ?? 'right';

  const rightCandidate = params.anchorRect.right + gap;
  const leftCandidate = params.anchorRect.left - gap - params.cardWidth;

  const fitsRight = rightCandidate + params.cardWidth <= params.viewportWidth - padding;
  const fitsLeft = leftCandidate >= padding;

  let side: 'right' | 'left';
  let rawLeft: number;

  if (preferredSide === 'right') {
    if (fitsRight) {
      side = 'right';
      rawLeft = rightCandidate;
    } else if (fitsLeft) {
      side = 'left';
      rawLeft = leftCandidate;
    } else {
      // Pick whichever side has more room, then clamp within viewport
      const roomRight = params.viewportWidth - params.anchorRect.right;
      const roomLeft = params.anchorRect.left;
      side = roomRight >= roomLeft ? 'right' : 'left';
      rawLeft = side === 'right' ? rightCandidate : leftCandidate;
    }
  } else {
    if (fitsLeft) {
      side = 'left';
      rawLeft = leftCandidate;
    } else if (fitsRight) {
      side = 'right';
      rawLeft = rightCandidate;
    } else {
      const roomLeft = params.anchorRect.left;
      const roomRight = params.viewportWidth - params.anchorRect.right;
      side = roomLeft >= roomRight ? 'left' : 'right';
      rawLeft = side === 'left' ? leftCandidate : rightCandidate;
    }
  }

  const maxLeft = Math.max(padding, params.viewportWidth - params.cardWidth - padding);
  const clampedLeft = Math.round(Math.max(padding, Math.min(maxLeft, rawLeft)));

  const maxTop = Math.max(padding, params.viewportHeight - params.cardHeight - padding);
  const clampedTop = Math.round(Math.max(padding, Math.min(maxTop, params.preferredTop)));

  return { left: clampedLeft, top: clampedTop, side };
}
