/**
 * The zoom shown now, for the figure in the zoom pill (ZoomFigure.tsx): useViewport's own zoom is the
 * one the note is laid out at, which stands still while two fingers zoom. Apart from React's state, so
 * that a changing figure renders nothing but itself.
 */
let shown = 1;
const listeners = new Set<() => void>();

export const zoomFigure = {
  get: () => Math.round(shown * 100),
  set(zoom: number) {
    const before = zoomFigure.get();
    shown = zoom;
    if (zoomFigure.get() !== before) listeners.forEach((l) => l());
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
};
