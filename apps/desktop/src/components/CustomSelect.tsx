import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface CustomSelectOption {
  value: string;
  label: string;
}

interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  fullWidth?: boolean;
  ariaLabel?: string;
}

const CLOSE_ANIM_MS = 115;

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  fullWidth = false,
  ariaLabel,
}) => {
  const [open, setOpen] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [closing, setClosing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openMenu = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setClosing(false);
    setRendered(true);
    setOpen(true);
  };

  const closeMenu = () => {
    if (!open && !rendered) return;
    setOpen(false);
    setClosing(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setRendered(false);
      setClosing(false);
    }, CLOSE_ANIM_MS);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!rendered) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        closeMenu();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMenu();
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [rendered, open]);

  const activeOpt = options.find((o) => o.value === value) ?? options[0];

  return (
    <div
      ref={wrapRef}
      className={`custom-select-wrap ${fullWidth ? 'full-width' : ''}`}
    >
      <button
        type="button"
        className="custom-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => (open ? closeMenu() : openMenu())}
      >
        <span className="custom-select-value">{activeOpt?.label ?? value}</span>
        <ChevronDown
          size={13}
          strokeWidth={1.6}
          className={`caret-rotate ${open ? 'inverted' : ''}`}
        />
      </button>

      {rendered && (
        <div
          className="custom-select-popover"
          data-state={closing ? 'closing' : 'open'}
          data-align="down"
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`custom-select-option ${isSelected ? 'selected' : ''}`}
                onClick={() => {
                  onChange(opt.value);
                  closeMenu();
                }}
              >
                <span className="custom-select-value">{opt.label}</span>
                {isSelected && <Check size={13.5} strokeWidth={2} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
