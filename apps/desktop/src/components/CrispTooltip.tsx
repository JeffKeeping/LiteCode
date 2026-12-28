import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePresence } from './Presence';

interface CrispTooltipProps {
  label: string;
  sublabel?: string;
  placement?: 'top' | 'right';
  delayMs?: number;
  disabled?: boolean;
  children: React.ReactElement;
}

export const CrispTooltip: React.FC<CrispTooltipProps> = ({
  label,
  sublabel,
  placement = 'top',
  delayMs = 200,
  disabled = false,
  children,
}) => {
  const [visible, setVisible] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const presence = usePresence(visible && !disabled, 110);

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setVisible(false);
  }, [clearTimer]);

  const show = useCallback(() => {
    if (disabled || !label) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const el = anchorRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      if (placement === 'right') {
        setCoords({
          top: rect.top + rect.height / 2,
          left: rect.right + 10,
        });
      } else {
        setCoords({
          top: rect.top - 8,
          left: rect.left + rect.width / 2,
        });
      }
      setVisible(true);
    }, delayMs);
  }, [clearTimer, delayMs, disabled, label, placement]);

  useEffect(() => {
    if (disabled) hide();
  }, [disabled, hide]);

  useEffect(() => {
    return () => clearTimer();
  }, [clearTimer]);

  return (
    <span
      ref={anchorRef}
      className="crisp-tooltip-anchor"
      onMouseEnter={show}
      onMouseLeave={hide}
      onPointerDown={hide}
      onClick={hide}
      onBlur={hide}
    >
      {children}
      {presence.present &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={`crisp-tooltip-bubble ${placement}`}
            data-state={presence.state}
            onAnimationEnd={presence.onAnimationEnd}
            role="tooltip"
            style={{ top: coords.top, left: coords.left }}
          >
            <span className="crisp-tooltip-label">{label}</span>
            {sublabel && <span className="crisp-tooltip-sub">{sublabel}</span>}
          </div>,
          document.body
        )}
    </span>
  );
};
