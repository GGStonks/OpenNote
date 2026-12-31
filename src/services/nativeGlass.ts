/**
 * The editor's floating bars as glass. In the apps the native canvas draws the ink under the
 * see-through web view, where a CSS backdrop filter cannot see it: the ink showed sharp through the
 * bars. The canvas itself draws the glass there (crates/canvas glass.rs) at the places of the bars
 * marked with `useGlass`: clear, so each label takes the shade that reads on what lies under it,
 * light paper or dark, whatever the theme (`data-shade`: tailwind.config.js `dark:`). The canvas tells
 * what that is, with the camera: while the note moves the page's own sheets are somewhere else. Until it does
 * (no surface yet) the bars keep a dense fill; where the page draws the ink, CSS glass does it.
 */
import { RefObject, useLayoutEffect } from 'react';
import { canvasGlass, onGlassUnder, type GlassUnder } from './rustCore';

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

/** The list of bars the canvas was sent last, each with its labels and where they lie (client px). */
let listed: { bar: HTMLElement; r: DOMRect; items: { e: HTMLElement; r: DOMRect }[] }[] = [];
let listId = 0;
/** What lies under each bar, as the canvas last told (`GlassUnder`), and of which list. */
let under: { id: number; under: GlassUnder[] } = { id: -1, under: [] };

/**
 * The labels' shades: each button's by the paper or desk the canvas drew under it, dark on light. One
 * an edge of the page crosses has the shade of its larger part; its text is cut in two shades there
 * (index.css `data-split`), its icon gets a halo. The bar's own (`data-labels`) is for what is in no
 * button.
 */
function shade(): void {
  if (under.id !== listId) return;
  listed.forEach(({ bar, r, items }, i) => {
    const u = under.under[i];
    if (!u) return;
    const [left, top, right, bottom, light, beside] = u;
    const on = (q: DOMRect) => {
      const w = Math.min(q.right, right) - Math.max(q.left, left), h = Math.min(q.bottom, bottom) - Math.max(q.top, top);
      return w > 0 && h > 0 && q.width > 0 ? (w * h) / (q.width * q.height) : 0;
    };
    const labels = (share: number) => ((share >= 0.5 ? light : beside) ? 'dark' : 'light');
    set(bar, 'labels', labels(on(r)));
    for (const { e, r: q } of items) {
      const share = on(q);
      set(e, 'shade', labels(share));
      // An edge down through it, further in than its padding.
      const at = left > q.left + 4 && left < q.right - 4 ? left : right > q.left + 4 && right < q.right - 4 ? right : null;
      const cut = light !== beside && share > 0 && share < 1 && at !== null;
      set(e, 'split', cut ? (at === left ? beside : light) ? 'dark-light' : 'light-dark' : undefined);
      if (cut) e.style.setProperty('--split', `${at! - q.left}px`);
    }
  });
}
function set(e: HTMLElement, key: 'labels' | 'shade' | 'split', v: string | undefined): void {
  if (e.dataset[key] === v) return;
  if (v) e.dataset[key] = v;
  else delete e.dataset[key];
}
onGlassUnder((u) => {
  under = u;
  shade();
});

/** The dock dragged or gliding wears a veil of its own, in the theme's shade (index.css). */
const moving = (e: HTMLElement) => 'loose' in e.dataset || 'gliding' in e.dataset;

function send(): void {
  queued = false;
  const root = document.documentElement;
  listed = behind
    ? [...bars].filter((e) => !e.closest('[data-bars-hidden]') && !moving(e)).map((bar) => ({ bar, r: bar.getBoundingClientRect(), items: [] as { e: HTMLElement; r: DOMRect }[] })).filter(({ r }) => r.width > 0 && r.height > 0)
    : [];
  for (const l of listed) {
    l.items = [...l.bar.querySelectorAll<HTMLElement>('button, input')].filter((e) => !e.closest('.glass-panel')).map((e) => ({ e, r: e.getBoundingClientRect() }));
  }
  for (const e of bars) {
    if (listed.some((l) => l.bar === e)) continue;
    set(e, 'labels', undefined);
    if (moving(e)) e.querySelectorAll<HTMLElement>('[data-shade]').forEach((b) => (set(b, 'shade', undefined), set(b, 'split', undefined)));
  }
  const rects = listed.map(({ r }) => [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 100) / 100));
  const key = JSON.stringify(rects);
  if (key === sent) {
    shade();
    return;
  }
  sent = key;
  void canvasGlass(rects, ++listId).then(
    (ok) => {
      root.classList.toggle('canvas-glass', ok && behind);
      if (ok || !rects.length || retry++ > 20) return;
      // The canvas has no surface yet (a note opened at start).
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
    // Its buttons come, go and scroll (the dock's strip).
    const mo = new MutationObserver(syncGlass);
    mo.observe(el, { childList: true, subtree: true });
    el.addEventListener('scroll', syncGlass, true);
    syncGlass();
    return () => {
      ro.disconnect();
      mo.disconnect();
      el.removeEventListener('scroll', syncGlass, true);
      bars.delete(el);
      syncGlass();
    };
  }, [ref]);
}
