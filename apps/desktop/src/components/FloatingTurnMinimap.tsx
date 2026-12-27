import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TurnOutlineItem } from '../types';

interface FloatingTurnMinimapProps {
  turns: readonly TurnOutlineItem[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  isProgrammaticScrollingRef?: React.RefObject<boolean>;
  jumpingTurnId: string | null;
  onJumpToTurn: (turn: TurnOutlineItem) => void;
}

/**
 * Round-14 Item 2 + Round-20 Item 4: Floating Turn Minimap (Minimalist Right-Edge Tick Rail + Hover Outline Popover).
 * - Hidden when conversation has < 2 turns (zero clutter on empty or single-turn views)
 * - Tracks current viewport turn via IntersectionObserver and highlights active tick in Electric Purple
 * - Respects Programmatic Scroll Lock during anchor jumps so highlights & scroll NEVER fight or snap back
 */
export const FloatingTurnMinimap: React.FC<FloatingTurnMinimapProps> = React.memo(
  ({ turns, scrollContainerRef, isProgrammaticScrollingRef, jumpingTurnId, onJumpToTurn }) => {
    const { t } = useI18n();
    const [popoverOpen, setPopoverOpen] = useState(false);
    const [activeTurnId, setActiveTurnId] = useState<string | null>(
      () => turns[turns.length - 1]?.id ?? null
    );
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const optimisticLockUntilRef = useRef(0);
    const popoverListRef = useRef<HTMLDivElement | null>(null);

    // Keep default active turn aligned to the tail when switching sessions or receiving a new turn
    useEffect(() => {
      if (turns.length === 0) {
        setActiveTurnId(null);
        return;
      }
      setActiveTurnId((prev) =>
        prev && turns.some((item) => item.id === prev) ? prev : turns[turns.length - 1]!.id
      );
    }, [turns]);

    // IntersectionObserver + MutationObserver to accurately track the currently-read turn
    useEffect(() => {
      if (turns.length < 2) return;
      const container = scrollContainerRef.current;
      if (!container || typeof IntersectionObserver === 'undefined') return;

      const intersecting = new Map<Element, { turnId: string; top: number }>();
      let rescanRaf: number | null = null;

      const pickActiveTurn = () => {
        if (isProgrammaticScrollingRef?.current || Date.now() < optimisticLockUntilRef.current) return;
        const containerRect = container.getBoundingClientRect();
        const anchorLine = containerRect.top + Math.min(120, containerRect.height * 0.22);

        if (intersecting.size > 0) {
          let bestTurnId: string | null = null;
          let bestDist = Number.POSITIVE_INFINITY;
          for (const [el, info] of intersecting.entries()) {
            const rect = el.getBoundingClientRect();
            // Prefer segments crossing or just below the upper reading line
            const dist =
              rect.top <= anchorLine && rect.bottom >= anchorLine
                ? 0
                : Math.abs(rect.top - anchorLine);
            if (dist < bestDist) {
              bestDist = dist;
              bestTurnId = info.turnId;
            }
          }
          if (bestTurnId) {
            setActiveTurnId(bestTurnId);
            return;
          }
        }

        // Fallback when between virtualized bands or pinned near bottom/top
        const allNodes = container.querySelectorAll<HTMLElement>('[data-turn-anchor]');
        if (allNodes.length === 0) return;
        let lastAbove: string | null = null;
        for (const node of allNodes) {
          const rect = node.getBoundingClientRect();
          const tid = node.getAttribute('data-turn-anchor');
          if (!tid) continue;
          if (rect.top <= anchorLine + 24) {
            lastAbove = tid;
          } else {
            break;
          }
        }
        const resolved = lastAbove ?? allNodes[0]!.getAttribute('data-turn-anchor');
        if (resolved) setActiveTurnId(resolved);
      };

      const io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const tid = entry.target.getAttribute('data-turn-anchor');
            if (!tid) continue;
            if (entry.isIntersecting) {
              intersecting.set(entry.target, {
                turnId: tid,
                top: entry.boundingClientRect.top,
              });
            } else {
              intersecting.delete(entry.target);
            }
          }
          pickActiveTurn();
        },
        {
          root: container,
          rootMargin: '-6% 0px -58% 0px',
          threshold: [0, 0.05, 0.25],
        }
      );

      const observed = new Set<Element>();
      const syncObservedNodes = () => {
        rescanRaf = null;
        const currentNodes = container.querySelectorAll('[data-turn-anchor]');
        const nextSet = new Set<Element>();
        for (const node of currentNodes) {
          nextSet.add(node);
          if (!observed.has(node)) {
            observed.add(node);
            io.observe(node);
          }
        }
        for (const old of Array.from(observed)) {
          if (!nextSet.has(old)) {
            io.unobserve(old);
            observed.delete(old);
            intersecting.delete(old);
          }
        }
        pickActiveTurn();
      };

      const scheduleRescan = () => {
        if (rescanRaf !== null) return;
        rescanRaf = requestAnimationFrame(syncObservedNodes);
      };

      syncObservedNodes();

      const mo =
        typeof MutationObserver !== 'undefined'
          ? new MutationObserver(scheduleRescan)
          : null;
      mo?.observe(container, { childList: true, subtree: true });

      container.addEventListener('scroll', pickActiveTurn, { passive: true });
      return () => {
        container.removeEventListener('scroll', pickActiveTurn);
        mo?.disconnect();
        io.disconnect();
        if (rescanRaf !== null) cancelAnimationFrame(rescanRaf);
      };
    }, [isProgrammaticScrollingRef, scrollContainerRef, turns.length]);

    // When the hover popover opens, bring the active turn entry into view using local list scrollTop
    // (NEVER scrollIntoView, which can nudge ancestor containers and cause main-feed snap-back)
    useEffect(() => {
      if (!popoverOpen || !activeTurnId || !popoverListRef.current) return;
      const list = popoverListRef.current;
      const activeBtn = list.querySelector<HTMLElement>('.turn-minimap-item.active');
      if (!activeBtn) return;
      const top = activeBtn.offsetTop;
      const bottom = top + activeBtn.offsetHeight;
      if (top < list.scrollTop) {
        list.scrollTop = Math.max(0, top - 6);
      } else if (bottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = bottom - list.clientHeight + 6;
      }
    }, [popoverOpen, activeTurnId]);

    useEffect(() => {
      return () => {
        if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      };
    }, []);

    const handleMouseEnter = useCallback(() => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setPopoverOpen(true);
    }, []);

    const handleMouseLeave = useCallback(() => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        setPopoverOpen(false);
      }, 150);
    }, []);

    const handleSelectTurn = useCallback(
      (turn: TurnOutlineItem) => {
        setActiveTurnId(turn.id);
        optimisticLockUntilRef.current = Date.now() + 950;
        onJumpToTurn(turn);
      },
      [onJumpToTurn]
    );

    if (turns.length < 2) {
      return null;
    }

    const compactRail = turns.length > 26;

    return (
      <nav
        className={`turn-minimap-root ${popoverOpen ? 'open' : ''}`}
        aria-label={t('turnMinimapAria')}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        {/* Hover-triggered Floating Outline Card positioned cleanly to the left of the tick rail */}
        <div
          className={`turn-minimap-popover ${popoverOpen ? 'visible' : ''}`}
          role="region"
          aria-label={t('turnOutlineTitle')}
        >
          <div className="turn-minimap-popover-head">
            <span className="turn-minimap-popover-title">{t('turnOutlineTitle')}</span>
            <span className="turn-minimap-popover-count">
              {t('turnOutlineCount').replace('{count}', String(turns.length))}
            </span>
          </div>
          <div className="turn-minimap-popover-list" ref={popoverListRef}>
            {turns.map((turn) => {
              const isActive = turn.id === activeTurnId;
              const isJumping = jumpingTurnId === turn.id;
              return (
                <button
                  key={turn.id}
                  type="button"
                  className={`turn-minimap-item ${isActive ? 'active' : ''}`}
                  title={turn.summary}
                  onClick={() => handleSelectTurn(turn)}
                >
                  <span className="turn-minimap-item-bar" aria-hidden="true" />
                  <span className="turn-minimap-item-index">{turn.index}</span>
                  <span className="turn-minimap-item-text">{turn.summary}</span>
                  {isJumping && (
                    <Loader2 size={12} className="turn-minimap-item-spin" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Default Minimalist Horizontal Tick Rail */}
        <div className={`turn-minimap-rail ${compactRail ? 'compact' : ''}`}>
          {turns.map((turn) => {
            const isActive = turn.id === activeTurnId;
            return (
              <button
                key={turn.id}
                type="button"
                className={`turn-minimap-tick-btn ${isActive ? 'active' : ''}`}
                aria-label={`${turn.index}. ${turn.summary}`}
                onClick={() => handleSelectTurn(turn)}
              >
                <span className="turn-minimap-tick-line" />
              </button>
            );
          })}
        </div>
      </nav>
    );
  }
);
