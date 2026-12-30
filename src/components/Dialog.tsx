import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { BTN_DESTRUCTIVE, BTN_PRIMARY, BTN_SECONDARY } from './look';

export interface DialogOptions {
  kind: 'alert' | 'confirm' | 'prompt';
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  defaultValue?: string;
  placeholder?: string;
  password?: boolean;
  resolve: (value: any) => void;
}

type DialogListener = (dialog: DialogOptions | null) => void;

let currentDialog: DialogOptions | null = null;
const listeners = new Set<DialogListener>();

function notify() {
  listeners.forEach((l) => l(currentDialog));
}

export const dialog = {
  alert(message: string, title?: string, confirmText = 'OK'): Promise<void> {
    return new Promise((resolve) => {
      currentDialog = {
        kind: 'alert',
        title,
        message,
        confirmText,
        resolve: () => {
          currentDialog = null;
          notify();
          resolve();
        },
      };
      notify();
    });
  },

  confirm(
    message: string,
    title = 'Confirm',
    opts?: { confirmText?: string; cancelText?: string; destructive?: boolean }
  ): Promise<boolean> {
    return new Promise((resolve) => {
      currentDialog = {
        kind: 'confirm',
        title,
        message,
        confirmText: opts?.confirmText ?? 'Confirm',
        cancelText: opts?.cancelText ?? 'Cancel',
        destructive: opts?.destructive ?? false,
        resolve: (val: boolean) => {
          currentDialog = null;
          notify();
          resolve(val);
        },
      };
      notify();
    });
  },

  prompt(
    message: string,
    defaultValue = '',
    opts?: { title?: string; placeholder?: string; password?: boolean; confirmText?: string; cancelText?: string }
  ): Promise<string | null> {
    return new Promise((resolve) => {
      currentDialog = {
        kind: 'prompt',
        title: opts?.title ?? 'Enter Input',
        message,
        defaultValue,
        placeholder: opts?.placeholder ?? '',
        password: opts?.password ?? false,
        confirmText: opts?.confirmText ?? 'OK',
        cancelText: opts?.cancelText ?? 'Cancel',
        resolve: (val: string | null) => {
          currentDialog = null;
          notify();
          resolve(val);
        },
      };
      notify();
    });
  },

  close() {
    if (currentDialog) {
      currentDialog.resolve(currentDialog.kind === 'confirm' ? false : null);
      currentDialog = null;
      notify();
    }
  },
};

export const DialogContainer: React.FC = () => {
  const [active, setActive] = useState<DialogOptions | null>(currentDialog);
  const [inputVal, setInputVal] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    listeners.add(setActive);
    return () => {
      listeners.delete(setActive);
    };
  }, []);

  useEffect(() => {
    if (active && active.kind === 'prompt') {
      setInputVal(active.defaultValue ?? '');
      setShowPassword(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dialog.close();
      } else if (e.key === 'Enter' && active.kind !== 'prompt') {
        e.preventDefault();
        active.resolve(true);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [active]);

  if (!active) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (active.kind === 'prompt') {
      active.resolve(inputVal);
    } else {
      active.resolve(true);
    }
  };

  const field = 'w-full h-12 px-4 rounded-[14px] bg-[rgba(118,118,128,0.12)] dark:bg-[rgba(118,118,128,0.24)] text-[17px] placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 select-text';
  return (
    <div
      data-viewport-hole
      className="fixed inset-0 z-[10000] bg-black/40 flex items-center justify-center p-4 select-none"
      onClick={() => dialog.close()}
      data-no-pan
    >
      <div
        role={active.kind === 'prompt' ? 'dialog' : 'alertdialog'}
        aria-modal="true"
        aria-label={active.title ?? active.message}
        className="glass-panel rounded-[34px] w-full max-w-[340px] p-4 pop-enter flex flex-col gap-4 text-gray-900 dark:text-gray-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-2 pt-2">
          {active.title && <h3 className="font-semibold text-[17px] leading-snug mb-1.5">{active.title}</h3>}
          <p className="text-[15px] text-gray-600 dark:text-gray-300 leading-snug whitespace-pre-wrap break-words">{active.message}</p>
        </div>

        {active.kind === 'prompt' && (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="relative">
              <input
                ref={inputRef}
                type={active.password && !showPassword ? 'password' : 'text'}
                value={inputVal}
                onChange={(e) => setInputVal(e.target.value)}
                placeholder={active.placeholder}
                aria-label={active.title ?? active.message}
                className={`${field} ${active.password ? 'pr-12' : ''}`}
              />
              {active.password && (
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-0.5 top-0.5 w-11 h-11 flex items-center justify-center text-gray-500 dark:text-gray-400"
                >
                  {showPassword ? <EyeOff className="w-5 h-5" strokeWidth={1.75} /> : <Eye className="w-5 h-5" strokeWidth={1.75} />}
                </button>
              )}
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => dialog.close()} className={`${BTN_SECONDARY} flex-1`}>
                {active.cancelText ?? 'Cancel'}
              </button>
              <button type="submit" className={`${BTN_PRIMARY} flex-1`}>
                {active.confirmText ?? 'OK'}
              </button>
            </div>
          </form>
        )}

        {active.kind === 'confirm' && (
          <div className="flex gap-2">
            <button onClick={() => active.resolve(false)} className={`${BTN_SECONDARY} flex-1`}>
              {active.cancelText ?? 'Cancel'}
            </button>
            <button onClick={() => active.resolve(true)} className={`${active.destructive ? BTN_DESTRUCTIVE : BTN_PRIMARY} flex-1`}>
              {active.confirmText ?? 'Confirm'}
            </button>
          </div>
        )}

        {active.kind === 'alert' && (
          <button onClick={() => active.resolve(undefined)} className={BTN_PRIMARY}>
            {active.confirmText ?? 'OK'}
          </button>
        )}
      </div>
    </div>
  );
};
