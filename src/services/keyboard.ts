import { useSyncExternalStore } from 'react';

/**
 * How much of the bottom of the screen the on-screen keyboard covers (CSS px), 0 without one. The
 * Android shell tells it (`window.OpenNoteKeyboard`, MainActivity: its window goes under the
 * keyboard and its web view hears nothing); elsewhere it is what the visual viewport has lost.
 */
let told: number | null = null;
let height = 0;
const heard = new Set<() => void>();

/** Less than this is a bar of the browser's, not a keyboard. */
const LEAST = 100;

function measure(): void {
  const vv = window.visualViewport;
  const lost = told ?? (vv && vv.scale < 1.01 ? window.innerHeight - vv.height - vv.offsetTop : 0);
  const next = lost > LEAST ? Math.round(lost) : 0;
  if (next === height) return;
  height = next;
  heard.forEach((f) => f());
}

if (typeof window !== 'undefined') {
  (window as unknown as { OpenNoteKeyboard: (px: number) => void }).OpenNoteKeyboard = (px) => {
    told = px;
    measure();
  };
  window.visualViewport?.addEventListener('resize', measure);
  window.visualViewport?.addEventListener('scroll', measure);
}

export const keyboardHeight = () => height;

export function useKeyboard(): number {
  return useSyncExternalStore(
    (f) => {
      heard.add(f);
      return () => heard.delete(f);
    },
    keyboardHeight
  );
}
