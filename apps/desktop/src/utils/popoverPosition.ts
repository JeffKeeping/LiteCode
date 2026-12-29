export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PopoverShiftInput {
  anchorRect: RectLike;
  popoverWidth: number;
  popoverHeight?: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Optional left boundary (e.g. `.canvas-area` left edge so popover clears left sidebar) */
  boundaryLeft?: number;
  /** Preferred horizontal alignment relative to anchor trigger */
  align?: 'center' | 'start' | 'end';
  /** Vertical gap between trigger and popover in pixels */
  gap?: number;
  /** Safe padding from viewport & boundary edges in pixels */
  padding?: number;
}

export interface ClampedPopoverPosition {
  left: number;
  bottom?: number;
  top?: number;
  placement: 'top' | 'bottom';
  maxWidth: number;
}

/**
 * Pure collision-avoidance positioning helper (equivalent to Floating UI `flip()` + `shift({ padding: 12 })`).
 * Keeps portaled bottom-composer popovers (Context Usage, Permission Menu, Model Selector)
 * completely visible above both the left sidebar and right preview drawer even in narrow split-pane mode.
 */
export function computeClampedPopoverPosition(input: PopoverShiftInput): ClampedPopoverPosition {
  const padding = input.padding ?? 12;
  const gap = input.gap ?? 10;
  const align = input.align ?? 'center';
  const maxWidth = Math.max(180, Math.floor(input.viewportWidth - padding * 2));
  const width = Math.min(Math.max(120, input.popoverWidth), maxWidth);

  let rawLeft: number;
  if (align === 'start') {
    rawLeft = input.anchorRect.left;
  } else if (align === 'end') {
    rawLeft = input.anchorRect.right - width;
  } else {
    rawLeft = input.anchorRect.left + input.anchorRect.width / 2 - width / 2;
  }

  const viewportMinLeft = padding;
  const viewportMaxLeft = Math.max(padding, input.viewportWidth - width - padding);

  let minLeft = viewportMinLeft;
  if (typeof input.boundaryLeft === 'number' && Number.isFinite(input.boundaryLeft)) {
    const safeCanvasMin = Math.max(viewportMinLeft, input.boundaryLeft + padding);
    if (safeCanvasMin <= viewportMaxLeft) {
      minLeft = safeCanvasMin;
    }
  }

  const clampedLeft = Math.round(Math.max(minLeft, Math.min(viewportMaxLeft, rawLeft)));

  const spaceAbove = input.anchorRect.top - gap - padding;
  const spaceBelow = input.viewportHeight - input.anchorRect.bottom - gap - padding;
  const needHeight = input.popoverHeight ?? 0;

  if (needHeight > 0 && spaceAbove < needHeight && spaceBelow >= needHeight) {
    return {
      left: clampedLeft,
      top: Math.round(input.anchorRect.bottom + gap),
      placement: 'bottom',
      maxWidth,
    };
  }

  return {
    left: clampedLeft,
    bottom: Math.round(Math.max(padding, input.viewportHeight - input.anchorRect.top + gap)),
    placement: 'top',
    maxWidth,
  };
}

/**
 * Finds the `.canvas-area` left edge (right edge of the left sidebar) for a given anchor element.
 */
export function resolveCanvasBoundaryLeft(anchorEl: HTMLElement | null): number | undefined {
  if (!anchorEl || typeof anchorEl.closest !== 'function') return undefined;
  const canvas = anchorEl.closest('.canvas-area') as HTMLElement | null;
  if (!canvas) return undefined;
  const rect = canvas.getBoundingClientRect();
  return Number.isFinite(rect.left) ? rect.left : undefined;
}
