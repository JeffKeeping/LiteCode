export const MIN_IMAGE_SCALE = 0.25;
export const MAX_IMAGE_SCALE = 5.0;

export interface ImageTransformState {
  scale: number;
  tx: number;
  ty: number;
}

export function clampImageScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(MIN_IMAGE_SCALE, Math.min(MAX_IMAGE_SCALE, Math.round(scale * 1000) / 1000));
}

/**
 * Computes next zoom scale for a mouse wheel event (~12% per tick, bounded to 25%–500%).
 */
export function stepZoomScale(currentScale: number, deltaY: number, stepFactor = 1.12): number {
  if (deltaY === 0) return clampImageScale(currentScale);
  const factor = deltaY < 0 ? stepFactor : 1 / stepFactor;
  return clampImageScale(currentScale * factor);
}

/**
 * Pointer-centered zoom transform: keeps the image pixel under `(pointerOffsetX, pointerOffsetY)`
 * (measured relative to stage center) visually stationary while scaling.
 */
export function computePointerCenteredZoom(params: {
  scale: number;
  tx: number;
  ty: number;
  nextScale: number;
  pointerOffsetX: number;
  pointerOffsetY: number;
}): ImageTransformState {
  const oldScale = Math.max(MIN_IMAGE_SCALE, params.scale);
  const newScale = clampImageScale(params.nextScale);
  if (newScale === oldScale) {
    return { scale: oldScale, tx: params.tx, ty: params.ty };
  }
  const ratio = newScale / oldScale;
  const rawTx = params.pointerOffsetX - (params.pointerOffsetX - params.tx) * ratio;
  const rawTy = params.pointerOffsetY - (params.pointerOffsetY - params.ty) * ratio;

  // Gently recenter when zoomed back out to fit view (<= 100%)
  if (newScale <= 1) {
    return { scale: newScale, tx: 0, ty: 0 };
  }
  return {
    scale: newScale,
    tx: Math.round(rawTx * 100) / 100,
    ty: Math.round(rawTy * 100) / 100,
  };
}

/**
 * Clamps context menu coordinates strictly within the viewport with `padding` px safe margin.
 */
export function clampContextMenuPosition(params: {
  x: number;
  y: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  padding?: number;
}): { left: number; top: number } {
  const pad = params.padding ?? 12;
  const maxLeft = Math.max(pad, params.viewportWidth - params.menuWidth - pad);
  const maxTop = Math.max(pad, params.viewportHeight - params.menuHeight - pad);
  return {
    left: Math.round(Math.max(pad, Math.min(maxLeft, params.x))),
    top: Math.round(Math.max(pad, Math.min(maxTop, params.y))),
  };
}
