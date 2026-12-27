import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronUp, Circle, ListTodo } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TodoItem } from '../types';
import { BrandTimerIcon } from './BrandIcons';

interface FloatingTodoBarProps {
  todos: TodoItem[];
  running: boolean;
}

function normalizeStatus(status: string): 'pending' | 'in_progress' | 'done' {
  const s = String(status ?? '').toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') return 'done';
  if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') {
    return 'in_progress';
  }
  return 'pending';
}

export const FloatingTodoBar: React.FC<FloatingTodoBarProps> = React.memo(({ todos, running }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const normalized = useMemo(
    () =>
      todos.map((item) => ({
        ...item,
        status: normalizeStatus(item.status),
      })),
    [todos]
  );

  const summary = useMemo(() => {
    const total = normalized.length;
    const done = normalized.filter((item) => item.status === 'done').length;
    const active =
      normalized.find((item) => item.status === 'in_progress') ??
      normalized.find((item) => item.status === 'pending');
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const allDone = total > 0 && done === total;
    return { total, done, active, pct, allDone };
  }, [normalized]);

  // Round-8 Item 4: Auto-dismiss smoothly once the task finishes with all items done.
  // If mounted on an already-completed historical session (!running && allDone), stay hidden immediately.
  const [phase, setPhase] = useState<'visible' | 'fading' | 'hidden'>(() =>
    !running && summary.allDone ? 'hidden' : 'visible'
  );
  const wasActiveRef = useRef<boolean>(running || !summary.allDone);

  useEffect(() => {
    if (normalized.length === 0) {
      wasActiveRef.current = false;
      setPhase('hidden');
      setExpanded(false);
      return;
    }

    if (running || !summary.allDone) {
      wasActiveRef.current = true;
      setPhase('visible');
      return;
    }

    // !running && summary.allDone
    if (!wasActiveRef.current) {
      setPhase('hidden');
      return;
    }

    const fadeTimer = setTimeout(() => {
      setPhase('fading');
    }, 850);
    const hideTimer = setTimeout(() => {
      wasActiveRef.current = false;
      setPhase('hidden');
      setExpanded(false);
    }, 1200);

    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(hideTimer);
    };
  }, [normalized.length, running, summary.allDone]);

  if (normalized.length === 0 || phase === 'hidden') return null;

  return (
    <div
      className={`floating-todo-card ${expanded ? 'expanded' : ''} ${phase === 'fading' ? 'dismissing' : ''} ${summary.allDone ? 'all-done' : ''}`}
    >
      <button
        type="button"
        className="floating-todo-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="floating-todo-left">
          <span className="floating-todo-icon">
            {summary.allDone ? (
              <CheckCircle2 size={14} color="var(--status-ok)" strokeWidth={1.85} />
            ) : (
              <ListTodo size={14} strokeWidth={1.75} />
            )}
          </span>
          <span className="floating-todo-title">{t('inspectorTodos')}</span>
          <span className={`floating-todo-count ${summary.allDone ? 'done' : ''}`}>
            {summary.done}/{summary.total}
          </span>
          {!expanded && summary.active && (
            <span className="floating-todo-active-preview">
              · {summary.active.text}
            </span>
          )}
        </span>

        <span className="floating-todo-right">
          <span className="floating-todo-mini-bar" aria-hidden="true">
            <span
              className="floating-todo-mini-fill"
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, summary.pct / 100))})` }}
            />
          </span>
          <ChevronUp
            size={14}
            strokeWidth={1.7}
            className={`floating-todo-chevron ${expanded ? 'open' : ''}`}
          />
        </span>
      </button>

      <div className={`accordion-grid ${expanded ? 'open' : 'closed'}`}>
        <div className="accordion-grid-inner">
          <div className="floating-todo-list">
            {normalized.map((item) => (
              <div className={`floating-todo-row ${item.status}`} key={item.id}>
                <span className={`floating-todo-check-icon ${item.status}`} aria-hidden="true">
                  {item.status === 'done' ? (
                    <CheckCircle2 size={14} color="var(--status-ok)" strokeWidth={1.8} />
                  ) : item.status === 'in_progress' ? (
                    <BrandTimerIcon size={14} color="var(--accent)" strokeWidth={1.7} />
                  ) : (
                    <Circle size={14} color="var(--text-muted)" strokeWidth={1.5} />
                  )}
                </span>
                <span className="floating-todo-text">{item.text}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});
