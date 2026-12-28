import React, { useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useI18n } from '../i18n';

interface SessionFindBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  activeMatchIndex: number;
  onChangeQuery: (q: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

/**
 * Round-28 (OpenCode-inspired In-Session Find Bar, Ctrl+F):
 * Lightweight floating search bar pinned top-right of the conversation canvas.
 */
export const SessionFindBar: React.FC<SessionFindBarProps> = React.memo(
  ({ open, query, matchCount, activeMatchIndex, onChangeQuery, onNext, onPrev, onClose }) => {
    const { locale } = useI18n();
    const isEn = locale === 'en-US';
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
      if (!open) return;
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }, [open]);

    if (!open) return null;

    const countLabel = !query.trim()
      ? ''
      : matchCount === 0
        ? isEn
          ? '0 results'
          : '0 项'
        : `${activeMatchIndex + 1} / ${matchCount}`;

    return (
      <div className="session-find-bar" role="search" aria-label={isEn ? 'Find in conversation' : '在当前对话中查找'}>
        <Search size={13.5} strokeWidth={1.7} className="session-find-icon" />
        <input
          ref={inputRef}
          type="text"
          className="session-find-input"
          value={query}
          placeholder={isEn ? 'Find in conversation…' : '在当前对话中查找…'}
          onChange={(e) => onChangeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            }
          }}
        />
        {countLabel && <span className="session-find-count">{countLabel}</span>}
        <button
          type="button"
          className="session-find-btn"
          disabled={matchCount === 0}
          title={isEn ? 'Previous match (Shift+Enter)' : '上一处 (Shift+Enter)'}
          onClick={onPrev}
        >
          <ChevronUp size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="session-find-btn"
          disabled={matchCount === 0}
          title={isEn ? 'Next match (Enter)' : '下一处 (Enter)'}
          onClick={onNext}
        >
          <ChevronDown size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="session-find-btn"
          title={isEn ? 'Close (Esc)' : '关闭 (Esc)'}
          onClick={onClose}
        >
          <X size={13.5} strokeWidth={1.8} />
        </button>
      </div>
    );
  }
);
