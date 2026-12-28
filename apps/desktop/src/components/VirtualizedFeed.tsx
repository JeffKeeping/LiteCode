import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { smoothScrollTo } from '../utils/smoothScroll';

export interface ScrollToItemOptions {
  onStart?: () => void;
  onEnd?: (interrupted: boolean) => void;
}

export interface VirtualizedFeedHandle {
  scrollToItemId: (id: string, options?: ScrollToItemOptions) => boolean;
}

interface VirtualizedFeedProps<T extends { id: string }> {
  items: readonly T[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  estimateHeight: (item: T) => number;
  renderItem: (item: T) => React.ReactNode;
  getTurnAnchor?: (item: T) => string | undefined;
  /** Below this count, render directly with zero virtualization overhead */
  virtualizeThreshold?: number;
  overscanPx?: number;
}

const GAP_PX = 18;

/**
 * Round-13 Item 2(4) + Round-14 Item 2:
 * Lightweight Variable-Height Virtualized Message List with imperative `scrollToItemId`
 * and `data-seg-id` / `data-turn-anchor` tagging for exact scroll anchoring and Turn Minimap tracking.
 */
function VirtualizedFeedInner<T extends { id: string }>(
  {
    items,
    scrollContainerRef,
    estimateHeight,
    renderItem,
    getTurnAnchor,
    virtualizeThreshold = 24,
    overscanPx = 680,
  }: VirtualizedFeedProps<T>,
  ref: React.ForwardedRef<VirtualizedFeedHandle>
): React.ReactElement {
  const shouldVirtualize = items.length > virtualizeThreshold;
  const heightsRef = useRef<Map<string, number>>(new Map());
  const offsetsRef = useRef<number[]>([]);
  const observerRef = useRef<ResizeObserver | null>(null);
  const nodeMapRef = useRef<Map<Element, string>>(new Map());
  const [, setMeasureTick] = useState(0);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 760 });
  const rafRef = useRef<number | null>(null);
  const measureRafRef = useRef<number | null>(null);
  const refineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync scroll viewport asynchronously via rAF (never forced synchronous layout!)
  useEffect(() => {
    if (!shouldVirtualize) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const syncViewport = () => {
      rafRef.current = null;
      const el = scrollContainerRef.current;
      if (!el) return;
      const nextTop = el.scrollTop;
      const nextH = el.clientHeight || 760;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextTop) < 32 && Math.abs(prev.height - nextH) < 24
          ? prev
          : { scrollTop: nextTop, height: nextH }
      );
    };

    const scheduleSync = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(syncViewport);
    };

    scheduleSync();
    container.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    return () => {
      container.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scrollContainerRef, shouldVirtualize, items.length]);

  useEffect(() => {
    return () => {
      if (refineTimerRef.current) {
        clearTimeout(refineTimerRef.current);
        refineTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!shouldVirtualize || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      let dirty = false;
      for (const entry of entries) {
        const id = nodeMapRef.current.get(entry.target);
        if (!id) continue;
        const h = Math.round(entry.contentRect.height);
        if (h > 0 && Math.abs((heightsRef.current.get(id) ?? 0) - h) >= 3) {
          heightsRef.current.set(id, h);
          dirty = true;
        }
      }
      if (dirty && measureRafRef.current === null) {
        measureRafRef.current = requestAnimationFrame(() => {
          measureRafRef.current = null;
          setMeasureTick((v) => v + 1);
        });
      }
    });
    observerRef.current = ro;
    return () => {
      ro.disconnect();
      observerRef.current = null;
      nodeMapRef.current.clear();
      if (measureRafRef.current !== null) {
        cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = null;
      }
    };
  }, [shouldVirtualize]);

  const attachMeasureRef = useCallback((id: string, el: HTMLDivElement | null) => {
    const ro = observerRef.current;
    if (!ro) return;
    if (el) {
      nodeMapRef.current.set(el, id);
      ro.observe(el);
    }
  }, []);

  const layout = useMemo(() => {
    if (!shouldVirtualize) {
      offsetsRef.current = [];
      return null;
    }
    const offsets: number[] = new Array(items.length);
    const heights: number[] = new Array(items.length);
    let y = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const h = heightsRef.current.get(it.id) ?? estimateHeight(it);
      offsets[i] = y;
      heights[i] = h;
      y += h + GAP_PX;
    }
    offsetsRef.current = offsets;
    const totalHeight = Math.max(0, y - GAP_PX);
    const minY = Math.max(0, viewport.scrollTop - overscanPx);
    const maxY = viewport.scrollTop + viewport.height + overscanPx;

    // Binary search for first visible index
    let lo = 0;
    let hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid]! + heights[mid]! < minY) lo = mid + 1;
      else hi = mid;
    }
    const startIdx = Math.max(0, lo);
    let endIdx = startIdx;
    while (endIdx < items.length - 1 && offsets[endIdx]! <= maxY) {
      endIdx++;
    }
    // Always keep the trailing 2 segments mounted so sticky-bottom streaming stays seamless
    if (endIdx >= items.length - 3) {
      endIdx = items.length - 1;
    }

    const topSpacer = startIdx > 0 ? Math.max(0, offsets[startIdx]! - GAP_PX) : 0;
    const lastRenderedBottom = offsets[endIdx]! + heights[endIdx]!;
    const bottomSpacer =
      endIdx < items.length - 1 ? Math.max(0, totalHeight - lastRenderedBottom - GAP_PX) : 0;

    return { startIdx, endIdx, topSpacer, bottomSpacer };
  }, [estimateHeight, items, overscanPx, shouldVirtualize, viewport.height, viewport.scrollTop]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToItemId(id: string, options?: ScrollToItemOptions): boolean {
        const container = scrollContainerRef.current;
        if (!container) return false;

        if (refineTimerRef.current) {
          clearTimeout(refineTimerRef.current);
          refineTimerRef.current = null;
        }

        const escapeId =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(id)
            : id.replace(/"/g, '\\"');
        const directEl = container.querySelector<HTMLElement>(`[data-seg-id="${escapeId}"]`);
        if (directEl) {
          const containerRect = container.getBoundingClientRect();
          const elRect = directEl.getBoundingClientRect();
          const targetTop = Math.max(0, container.scrollTop + (elRect.top - containerRect.top) - 18);
          smoothScrollTo(container, targetTop, {
            onStart: options?.onStart,
            onEnd: options?.onEnd,
          });
          return true;
        }

        const idx = items.findIndex((it) => it.id === id);
        if (idx === -1) return false;

        const estimatedOffset = offsetsRef.current[idx];
        if (typeof estimatedOffset !== 'number') return false;

        // Account for any top header/button inside `.conversation-inner` before the feed
        const innerEl = container.firstElementChild as HTMLElement | null;
        const firstBtn = innerEl?.querySelector<HTMLElement>('.load-earlier-btn');
        const topPadding = firstBtn ? firstBtn.offsetHeight + GAP_PX + 20 : 20;
        const approxTop = Math.max(0, estimatedOffset + topPadding - 18);

        setViewport((prev) => ({ ...prev, scrollTop: approxTop }));
        smoothScrollTo(container, approxTop, {
          onStart: options?.onStart,
          onEnd: (interrupted) => {
            if (interrupted) {
              options?.onEnd?.(true);
              return;
            }
            // If virtualized target mounted slightly offset due to height estimation, settle cleanly once
            const c = scrollContainerRef.current;
            const mounted = c?.querySelector<HTMLElement>(`[data-seg-id="${escapeId}"]`);
            if (c && mounted) {
              const cRect = c.getBoundingClientRect();
              const mRect = mounted.getBoundingClientRect();
              const delta = mRect.top - cRect.top - 18;
              if (Math.abs(delta) > 12) {
                c.scrollTop = Math.max(0, c.scrollTop + delta);
              }
            }
            options?.onEnd?.(false);
          },
        });
        return true;
      },
    }),
    [items, scrollContainerRef]
  );

  if (!shouldVirtualize || !layout) {
    return (
      <>
        {items.map((item) => {
          const anchor = getTurnAnchor?.(item);
          return (
            <div
              key={item.id}
              className="virtual-row-slot"
              data-seg-id={item.id}
              data-turn-anchor={anchor || undefined}
            >
              {renderItem(item)}
            </div>
          );
        })}
      </>
    );
  }

  const slice = items.slice(layout.startIdx, layout.endIdx + 1);

  return (
    <>
      {layout.topSpacer > 0 && (
        <div
          className="virtual-spacer"
          style={{ height: layout.topSpacer }}
          aria-hidden="true"
        />
      )}
      {slice.map((item) => {
        const anchor = getTurnAnchor?.(item);
        return (
          <div
            key={item.id}
            className="virtual-row-slot"
            data-seg-id={item.id}
            data-turn-anchor={anchor || undefined}
            ref={(el) => attachMeasureRef(item.id, el)}
          >
            {renderItem(item)}
          </div>
        );
      })}
      {layout.bottomSpacer > 0 && (
        <div
          className="virtual-spacer"
          style={{ height: layout.bottomSpacer }}
          aria-hidden="true"
        />
      )}
    </>
  );
}

export const VirtualizedFeed = React.forwardRef(VirtualizedFeedInner) as <
  T extends { id: string },
>(
  props: VirtualizedFeedProps<T> & { ref?: React.Ref<VirtualizedFeedHandle> }
) => React.ReactElement;
