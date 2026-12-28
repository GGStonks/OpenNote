/**
 * The editor's floating bars as glass. In the apps the native canvas draws the ink under the
 * see-through web view, where a CSS backdrop filter cannot see it: the ink showed sharp through the
 * bars. The canvas itself draws the glass there (crates/canvas glass.rs) at the places of the bars
 * marked with `useGlass`, and the page's bar is a faint tint over it. Where the canvas cannot (a
 * GLES surface) the bars keep a denser fill; where the page draws the ink, CSS glass does it.
 */
import { RefObject, useLayoutEffect } from 'react';
import { canvasGlass } from './rustCore';

/**
 * A bar has come to rest somewhere else (window event): the Rust camera is told again which places
 * are a control's (`data-viewport-hole`, useViewport). Measured as a dropped dock began to glide,
 * its old place stayed one, and a finger on the dock scrolled the page behind it.
 */
export const BARS_MOVED = 'opennote:barsMoved';

const bars = new Set<HTMLElement>();
let behind = false;
let queued = false;
let sent = '';
let retry = 0;

function send(): void {
  queued = false;
  const root = document.documentElement;
  const rects = behind
    ? [...bars].filter((e) => !e.closest('[data-bars-hidden]')).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 100) / 100))
    : [];
  const dark = root.classList.contains('dark');
  const key = JSON.stringify([rects, dark]);
  if (key === sent) return;
  sent = key;
  void canvasGlass(rects, dark).then(
    (ok) => {
      root.classList.toggle('canvas-glass', ok && behind);
      if (ok || !rects.length || retry++ > 20) return;
      // The canvas has no surface yet (a note opened at start), or never will read one back.
      setTimeout(() => {
        sent = '';
        syncGlass();
      }, 250);
    },
    () => root.classList.remove('canvas-glass'),
  );
}

/** The bars' places to the canvas, once a frame at most (after a drag's step, a resize…). */
export function syncGlass(): void {
  if (queued || (!behind && !sent)) return;
  queued = true;
  requestAnimationFrame(send);
}

/** Whether the native canvas draws under the page now. */
export function setCanvasBehind(on: boolean): void {
  behind = on;
  retry = 0;
  const c = document.documentElement.classList;
  c.toggle('canvas-behind', on);
  if (!on) c.remove('canvas-glass');
  syncGlass();
}

let watching = false;
/** Marks a bar: glass lies under it wherever it goes (measured after each render and resize). */
export function useGlass(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(syncGlass);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!watching) {
      watching = true;
      window.addEventListener('resize', syncGlass);
      new MutationObserver(syncGlass).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    }
    bars.add(el);
    const ro = new ResizeObserver(syncGlass);
    ro.observe(el);
    syncGlass();
    return () => {
      ro.disconnect();
      bars.delete(el);
      syncGlass();
    };
  }, [ref]);
}
