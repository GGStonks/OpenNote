import React, { useEffect, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';

export type ToastType = 'info' | 'success' | 'warning' | 'error';

export interface ToastMessage {
  id: string;
  msg: string;
  type: ToastType;
  durationMs: number;
}

type ToastListener = (toasts: ToastMessage[]) => void;

let activeToasts: ToastMessage[] = [];
const listeners = new Set<ToastListener>();

function notify() {
  listeners.forEach((l) => l([...activeToasts]));
}

export const toast = {
  show(msg: string, type: ToastType = 'info', durationMs = 3500) {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const item: ToastMessage = { id, msg, type, durationMs };
    activeToasts = [...activeToasts, item];
    notify();

    setTimeout(() => {
      activeToasts = activeToasts.filter((t) => t.id !== id);
      notify();
    }, durationMs);
  },
  success(msg: string, durationMs?: number) {
    this.show(msg, 'success', durationMs);
  },
  error(msg: string, durationMs = 5000) {
    this.show(msg, 'error', durationMs);
  },
  info(msg: string, durationMs?: number) {
    this.show(msg, 'info', durationMs);
  },
  warning(msg: string, durationMs?: number) {
    this.show(msg, 'warning', durationMs);
  },
  dismiss(id: string) {
    activeToasts = activeToasts.filter((t) => t.id !== id);
    notify();
  },
};

export const ToastContainer: React.FC = () => {
  const [toasts, setToasts] = useState<ToastMessage[]>(activeToasts);

  useEffect(() => {
    listeners.add(setToasts);
    return () => {
      listeners.delete(setToasts);
    };
  }, []);

  if (toasts.length === 0) return null;

  return (
    <div
      className="fixed top-4 left-1/2 -translate-x-1/2 z-[9999] flex flex-col items-center gap-2 pointer-events-none max-w-[94vw] w-full sm:w-auto"
      style={{ paddingTop: 'var(--sa-top)' }}
      data-no-pan
    >
      {toasts.map((t) => {
        const isError = t.type === 'error';
        const isSuccess = t.type === 'success';
        const isWarning = t.type === 'warning';

        return (
          <div
            key={t.id}
            onClick={() => toast.dismiss(t.id)}
            role={isError ? 'alert' : 'status'}
            className="pointer-events-auto glass-panel flex items-center gap-2.5 pl-4 pr-1.5 min-h-[48px] rounded-[24px] cursor-pointer select-none pop-enter text-[15px] text-gray-900 dark:text-gray-100"
          >
            {isError && <AlertCircle className="w-5 h-5 flex-shrink-0 text-red-600 dark:text-red-400" strokeWidth={1.75} />}
            {isSuccess && <CheckCircle2 className="w-5 h-5 flex-shrink-0 text-green-600 dark:text-green-400" strokeWidth={1.75} />}
            {isWarning && <AlertTriangle className="w-5 h-5 flex-shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />}
            {!isError && !isSuccess && !isWarning && <Info className="w-5 h-5 flex-shrink-0 text-blue-500" strokeWidth={1.75} />}
            <span className="min-w-0 max-w-[320px] sm:max-w-md py-3 leading-snug whitespace-pre-wrap break-words">{t.msg}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                toast.dismiss(t.id);
              }}
              title="Dismiss"
              aria-label="Dismiss"
              className="w-9 h-11 flex-shrink-0 flex items-center justify-center text-gray-500 dark:text-gray-400"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
