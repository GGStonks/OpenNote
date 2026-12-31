import React, { RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { PALM_RADIUS } from '../editor/viewportMath';
import { haptic } from '../platform';
import { BOUNCY, Springs, useElastic } from './elastic';
import { BARS_MOVED, syncGlass, useGlass } from '../services/nativeGlass';

export type DockEdge = 'bottom' | 'left' | 'right';

/** Where the tool dock stands and what it shows, as the user left it (this device). */
export interface DockPrefs {
  edge: DockEdge;
  /** Its place along that edge: 0 one end, 0.5 the middle, 1 the other end. */
  along: number;
  /** A small circle with the tool in hand. */
  min: boolean;
  /** What the bar shows beside the main tools (the rest is under "…"). */
  extras: DockExtra[];
}
export type DockExtra = 'laser' | 'hand' | 'finger' | 'colors' | 'widths';

const KEY = 'opennote_dock_v1';
const DEFAULTS: DockPrefs = { edge: 'bottom', along: 0.5, min: false, extras: [] };

export function useDockPrefs(): [DockPrefs, (patch: Partial<DockPrefs>) => void] {
  const [prefs, setPrefs] = useState<DockPrefs>(() => {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
    } catch {
      return DEFAULTS;
    }
  });
  const set = useCallback((patch: Partial<DockPrefs>) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // full or unavailable: kept for this run
      }
      return next;
    });
  }, []);
  return [prefs, set];
}

/** A drag starts after this much movement (px): less is a tap on what lies under it. */
const DRAG_SLOP = 8;
/** Held still this long (ms) anywhere but on its grabber, the bar comes loose and can be dragged. */
const HOLD_MS = 250;
/** Pulled this far (px) away from its line of tools, it comes loose at once: no swipe goes that way. */
const PULL = 18;
/** Dropped this near an edge's middle, it goes to the middle. */
const MIDDLE = 0.1;

const baseTransform = (p: DockPrefs) => (p.edge === 'bottom' ? `translateX(${-p.along * 100}%)` : `translateY(${-p.along * 100}%)`);

/**
 * The tool dock's glass bar, moved as iPadOS's Pencil palette is: dragged, it goes to the nearest of
 * the bottom, left and right edges, at the place along it where it was let go. Its grabber and its rim
 * drag it at once, and so does a finger pulling it away from its line of tools; along the tools it must
 * be held first, so a hand resting on it or a swipe over them leaves it where it is.
 */
export const DockFrame: React.FC<{
  dockRef: RefObject<HTMLDivElement | null>;
  prefs: DockPrefs;
  onPrefs: (patch: Partial<DockPrefs>) => void;
  onDragStart: () => void;
  children: React.ReactNode;
}> = ({ dockRef, prefs, onPrefs, onDragStart, children }) => {
  const area = useRef<HTMLDivElement>(null);
  const from = useRef<DOMRect | null>(null);
  /** The finger's speed as it let go (px a second). */
  const thrown = useRef<number[]>([0, 0]);
  const drag = useRef<{ at: number; dx: number; dy: number; id: number; x: number; y: number; on: boolean; hold: boolean; pull: boolean; stop: () => void } | null>(null);
  useGlass(dockRef);
  useElastic(dockRef, baseTransform(prefs));

  // Let go: it glides from where the finger left it to its new place.
  useLayoutEffect(() => {
    const el = dockRef.current, a = from.current;
    from.current = null;
    const rest = () => {
      delete el?.dataset.gliding;
      delete el?.dataset.rest;
      syncGlass();
      window.dispatchEvent(new Event(BARS_MOVED));
    };
    if (!el || !a) return rest();
    const b = el.getBoundingClientRect(), base = baseTransform(prefs);
    const dx = a.left + a.width / 2 - b.left - b.width / 2, dy = a.top + a.height / 2 - b.top - b.height / 2;
    // Where it comes to rest: a menu opened meanwhile is placed for there (onScreen.tsx).
    el.dataset.rest = base;
    // It springs there from the finger's own speed, as glass let go does.
    const glide = new Springs([dx, dy], ([x, y]) => {
      el.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) ${base}`;
      syncGlass();
    }, rest, 0.2);
    glide.to([0, 0], BOUNCY, thrown.current);
    return () => {
      glide.stop();
      delete el.dataset.rest;
      el.style.transform = base;
    };
  }, [prefs, dockRef]);

  useLayoutEffect(() => () => drag.current?.stop(), []);

  // Heard on the window: a fast first step already leaves the bar, and capturing the pointer before
  // it is a drag would take the tap from the tool under it.
  const press = (e: React.PointerEvent) => {
    if (drag.current || (e.target as Element).closest('[data-ui-panel]') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.pointerType === 'touch' && Math.max(e.width, e.height) / 2 >= PALM_RADIUS) return;
    const grabber = e.target === e.currentTarget || !!(e.target as Element).closest('[data-dock-grabber]');
    const timer = grabber ? 0 : window.setTimeout(() => begin(), HOLD_MS);
    // Once it is loose the strip of tools must not scroll under the finger.
    const still = (ev: TouchEvent) => drag.current?.on && ev.cancelable && ev.preventDefault();
    window.addEventListener('touchmove', still, { passive: false });
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener('touchmove', still);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
    thrown.current = [0, 0];
    drag.current = { at: performance.now(), dx: 0, dy: 0, id: e.pointerId, x: e.clientX, y: e.clientY, on: false, hold: !grabber, pull: e.pointerType !== 'pen', stop };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };
  const begin = () => {
    const d = drag.current, el = dockRef.current;
    if (!d || !el) return;
    d.on = true;
    try {
      el.setPointerCapture(d.id);
    } catch {
      // the pointer is gone already: its end follows
    }
    el.dataset.loose = '';
    haptic('light');
    onDragStart();
  };
  const move = (e: PointerEvent) => {
    const d = drag.current, el = dockRef.current;
    if (!d || !el || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.on) {
      if (Math.hypot(dx, dy) < DRAG_SLOP) return;
      if (d.hold) {
        const across = Math.abs(prefs.edge === 'bottom' ? dy : dx), along = Math.abs(prefs.edge === 'bottom' ? dx : dy);
        if (!d.pull || across < along * 1.5) {
          // Moved before it was held: a swipe or a tap that slid, not a drag.
          d.stop();
          drag.current = null;
          return;
        }
        if (across < PULL) return;
      }
      begin();
    }
    // Its speed over the last tenth of a second or so.
    const now = performance.now(), dt = Math.max(1, now - d.at) / 1000, k = Math.min(1, dt / 0.06);
    const most = (v: number) => Math.max(-2400, Math.min(2400, v));
    thrown.current = [most(thrown.current[0] + ((dx - d.dx) / dt - thrown.current[0]) * k), most(thrown.current[1] + ((dy - d.dy) / dt - thrown.current[1]) * k)];
    Object.assign(d, { at: now, dx, dy });
    el.style.transform = `translate(${dx}px, ${dy}px) ${baseTransform(prefs)}`;
    syncGlass();
  };
  const end = (e: PointerEvent) => {
    const d = drag.current, el = dockRef.current;
    if (!d || e.pointerId !== d.id) return;
    d.stop();
    drag.current = null;
    if (!d.on || !el) return;
    if (performance.now() - d.at > 80) thrown.current = [0, 0];
    // Until it rests the bar's own give (useElastic) keeps off.
    delete el.dataset.loose;
    el.dataset.gliding = '';
    // The click that ends a drag is no tap on a tool.
    const eat = (ev: Event) => { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 60);
    const r = el.getBoundingClientRect(), a = area.current!.getBoundingClientRect();
    el.style.transform = baseTransform(prefs);
    from.current = r;
    if (e.type === 'pointercancel') return onPrefs({});
    const toEdge: [DockEdge, number][] = [['bottom', a.bottom - e.clientY], ['left', e.clientX - a.left], ['right', a.right - e.clientX]];
    const edge = toEdge.sort((x, y) => x[1] - y[1])[0][0];
    const long = Math.max(r.width, r.height), flat = edge === 'bottom';
    const room = (flat ? a.width : a.height) - long;
    const at = (flat ? r.left + r.width / 2 - a.left : r.top + r.height / 2 - a.top) - long / 2;
    const along = room > 1 ? Math.min(1, Math.max(0, at / room)) : 0.5;
    onPrefs({ edge, along: Math.abs(along - 0.5) < MIDDLE ? 0.5 : along });
  };

  const vertical = prefs.edge !== 'bottom';
  return (
    <div
      ref={area}
      className="fixed z-40 pointer-events-none top-[calc(4.5rem+var(--sa-top))] bottom-[calc(0.875rem+var(--sa-bottom))] left-[calc(0.75rem+var(--sa-left))] right-[calc(0.75rem+var(--sa-right)+var(--pages-w,0px))]"
    >
      <div
        ref={dockRef}
        data-tool-dock
        data-dock-edge={prefs.edge}
        data-glass
        data-cutout-clear
        data-no-pan
        data-viewport-hole
        onPointerDown={press}
        className={`glass-pill absolute rounded-full p-[5px] sm:p-1.5 flex pointer-events-auto touch-none select-none max-w-full max-h-full ${vertical ? 'flex-col' : ''}`}
        style={{
          transform: baseTransform(prefs),
          ...(prefs.edge === 'bottom'
            ? { bottom: 0, left: `${prefs.along * 100}%` }
            // The right edge's lower end is the zoom pill's.
            : { [prefs.edge]: 0, top: prefs.edge === 'right' ? `calc((100% - 3.25rem) * ${prefs.along})` : `${prefs.along * 100}%`, ...(prefs.edge === 'right' ? { maxHeight: 'calc(100% - 3.25rem)' } : {}) }),
        }}
      >
        {children}
      </div>
    </div>
  );
};

/** The dock's grabber: where it is held to be moved when its tools scroll, and tapped to shrink it. */
export const DockGrabber: React.FC<{ vertical: boolean; onMinimise: () => void }> = ({ vertical, onMinimise }) => (
  <button
    onClick={onMinimise}
    data-dock-grabber
    title="Drag to move the toolbar, tap to shrink it"
    aria-label="Shrink the toolbar"
    className={`flex-shrink-0 flex items-center justify-center rounded-full text-gray-500 dark:text-gray-400 ${vertical ? 'h-7 w-10 sm:h-9 sm:w-[52px]' : 'w-7 h-10 sm:w-9 sm:h-[52px]'}`}
  >
    <span className={`rounded-full bg-current opacity-60 ${vertical ? 'h-[5px] w-[22px]' : 'w-[5px] h-[22px]'}`} />
  </button>
);
