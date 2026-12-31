import { useEffect, useState } from 'react';

/** How long a panel or sheet takes to slide away (index.css `.panel-leave`, `.sheet-leave`). */
export const PANEL_MS = 260;

/** Keeps something in the page while it leaves: `shown` until `ms` after `open` ends, `leaving` then. */
export function usePresence(open: boolean, ms: number): { shown: boolean; leaving: boolean } {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) return setShown(true);
    const id = setTimeout(() => setShown(false), ms);
    return () => clearTimeout(id);
  }, [open, ms]);
  return { shown: open || shown, leaving: !open && shown };
}
