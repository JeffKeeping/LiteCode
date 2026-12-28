import React from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';

export interface ToastItem {
  id: string;
  tone: 'success' | 'info' | 'error';
  message: string;
  closing?: boolean;
}

interface ToastHostProps {
  toasts: ToastItem[];
}

export const ToastHost: React.FC<ToastHostProps> = React.memo(({ toasts }) => {
  if (toasts.length === 0) return null;

  return (
    <div className="toast-host" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`floating-pill-toast ${toast.tone}`}
          data-state={toast.closing ? 'closing' : 'open'}
        >
          <span className={`toast-icon ${toast.tone}`} aria-hidden="true">
            {toast.tone === 'success' ? (
              <CheckCircle2 size={14.5} strokeWidth={2.1} />
            ) : toast.tone === 'error' ? (
              <AlertCircle size={14.5} strokeWidth={2.1} />
            ) : (
              <Info size={14.5} strokeWidth={2.1} />
            )}
          </span>
          <span className="toast-message">{toast.message}</span>
        </div>
      ))}
    </div>
  );
});
