import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

/**
 * Round-23 Section 6: Unified Presence Mount Controller
 * Keeps an overlay mounted while `data-state="closed"` plays its CSS exit @keyframes,
 * then unmounts immediately on `onAnimationEnd` (with a tight fallback timer for
 * `[data-reduce-motion="true"]` or interrupted animations).
 */
export function usePresence(open: boolean, fallbackExitMs = 150) {
  const [present, setPresent] = useState(open);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (open) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setPresent(true);
      return;
    }

    if (!present) return;

    const reduceMotion =
      typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-reduce-motion') === 'true';

    if (reduceMotion) {
      setPresent(false);
      return;
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setPresent(false);
    }, fallbackExitMs);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, present, fallbackExitMs]);

  const onAnimationEnd = useCallback(
    (e: React.AnimationEvent) => {
      if (e.target !== e.currentTarget) return;
      if (!open) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        setPresent(false);
      }
    },
    [open]
  );

  return {
    present: present || open,
    state: open ? ('open' as const) : ('closed' as const),
    onAnimationEnd,
  };
}

/**
 * Round-23 Section 9: Global Single-Active-Popover Coordinator
 * Guarantees mutual exclusion across all popovers (model, permission, context-usage,
 * session context menu, workspace add menu) so opening any new popover immediately
 * triggers the previous popover's crisp 100ms exit animation.
 */
interface ActivePopoverContextValue {
  activePopoverId: string | null;
  openPopover: (id: string) => void;
  closePopover: (id?: string) => void;
  togglePopover: (id: string) => void;
}

const ActivePopoverContext = createContext<ActivePopoverContextValue>({
  activePopoverId: null,
  openPopover: () => {},
  closePopover: () => {},
  togglePopover: () => {},
});

export const ActivePopoverProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activePopoverId, setActivePopoverId] = useState<string | null>(null);

  const openPopover = useCallback((id: string) => {
    setActivePopoverId(id);
  }, []);

  const closePopover = useCallback((id?: string) => {
    setActivePopoverId((cur) => (!id || cur === id ? null : cur));
  }, []);

  const togglePopover = useCallback((id: string) => {
    setActivePopoverId((cur) => (cur === id ? null : id));
  }, []);

  const value = useMemo(
    () => ({ activePopoverId, openPopover, closePopover, togglePopover }),
    [activePopoverId, openPopover, closePopover, togglePopover]
  );

  return (
    <ActivePopoverContext.Provider value={value}>{children}</ActivePopoverContext.Provider>
  );
};

export function useActivePopover(id: string) {
  const ctx = useContext(ActivePopoverContext);
  const open = ctx.activePopoverId === id;
  const setOpen = useCallback(
    (next: boolean) => {
      if (next) ctx.openPopover(id);
      else ctx.closePopover(id);
    },
    [ctx, id]
  );
  const toggle = useCallback(() => ctx.togglePopover(id), [ctx, id]);
  return {
    open,
    setOpen,
    toggle,
    activePopoverId: ctx.activePopoverId,
    closeAll: () => ctx.closePopover(),
  };
}
