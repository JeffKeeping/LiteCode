import React, { useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, Circle, ListTodo } from 'lucide-react';
import { useI18n } from '../i18n';
import type { TodoItem } from '../types';
import { BrandTimerIcon } from './BrandIcons';

interface FloatingTodoBarProps {
  todos: TodoItem[];
}

export const FloatingTodoBar: React.FC<FloatingTodoBarProps> = React.memo(({ todos }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const summary = useMemo(() => {
    const total = todos.length;
    const done = todos.filter((item) => item.status === 'done').length;
    const active = todos.find((item) => item.status === 'in_progress') ??
      todos.find((item) => item.status === 'pending');
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { total, done, active, pct };
  }, [todos]);

  if (todos.length === 0) return null;

  return (
    <div className={`floating-todo-card ${expanded ? 'expanded' : ''}`}>
      <button
        type="button"
        className="floating-todo-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="floating-todo-left">
          <span className="floating-todo-icon">
            <ListTodo size={14} strokeWidth={1.75} />
          </span>
          <span className="floating-todo-title">{t('inspectorTodos')}</span>
          <span className="floating-todo-count">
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
              style={{ width: `${summary.pct}%` }}
            />
          </span>
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.7} />
          ) : (
            <ChevronUp size={14} strokeWidth={1.7} />
          )}
        </span>
      </button>

      {expanded && (
        <div className="floating-todo-list">
          {todos.map((item) => (
            <div className={`floating-todo-row ${item.status}`} key={item.id}>
              {item.status === 'done' ? (
                <CheckCircle2 size={14} color="var(--status-ok)" strokeWidth={1.8} />
              ) : item.status === 'in_progress' ? (
                <BrandTimerIcon size={14} color="var(--accent)" strokeWidth={1.7} />
              ) : (
                <Circle size={14} color="var(--text-muted)" strokeWidth={1.5} />
              )}
              <span className="floating-todo-text">{item.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
