import React, { RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { PALM_RADIUS } from '../editor/viewportMath';
import { haptic } from '../platform';
import { Springs, SpringLook, give, useElastic } from './elastic';
import { BARS_MOVED, syncGlass, useGlass } from '../services/nativeGlass';
import { rustViewportHold } from '../services/rustCore';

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

/** Let go it glides to its place; in the hand it turns as it comes near another side. */
const LAND: SpringLook = { response: 0.46, damping: 0.68 };
const TURN: SpringLook = { response: 0.4, damping: 0.7 };
/** Thrown, it goes to the edge it would have been at this long (s) after. */
const AHEAD = 0.1;
/** Another edge must be this much nearer (px) before the bar in the hand turns for it. */
const KEEP_EDGE = 24;
/** How far off the screen (px) the bar in the hand can be pulled. */
const OVER = 60;

const upright = (e: DockEdge) => e !== 'bottom';
const middle = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
/** `v` between two bounds, given a little past them as something elastic does. */
const within = (v: number, lo: number, hi: number) => {
  if (lo > hi) lo = hi = (lo + hi) / 2;
  return v < lo ? lo + give(v - lo, OVER) : v > hi ? hi + give(v - hi, OVER) : v;
};

/** The bar as it was before it changes: where its middle was, how long it was, which way it lay. */
interface Before {
  x: number;
  y: number;
  long: number;
  turn: number;
  prefs: DockPrefs;
}
interface Drag {
  at: number;
  dx: number;
  dy: number;
  id: number;
  x: number;
  y: number;
  on: boolean;
  hold: boolean;
  pull: boolean;
  stop: () => void;
  /** Once loose: the finger's place on the bar from its middle, the bar's middle at rest, its length. */
  grip: { x: number; y: number };
  rest: { x: number; y: number };
  long: number;
  short: number;
  /** The edge it would go to now. */
  edge: DockEdge;
}

/**
 * The tool dock's glass bar, moved as iPadOS's Pencil palette is: dragged, it goes to the nearest of
 * the bottom, left and right edges, at the place along it where it was let go. Its grabber and its rim
 * drag it at once, and so does a finger pulling it away from its line of tools; along the tools it must
 * be held first, so a hand resting on it or a swipe over them leaves it where it is.
 *
 * It turns in the hand, its icons upright, as it comes near an edge it stands along the other way, and
 * glides from exactly there to its place. While it moves it wears a veil of its own (index.css): the
 * canvas's glass follows the page a frame or two late, and shook around the tools.
 */
export const DockFrame: React.FC<{
  dockRef: RefObject<HTMLDivElement | null>;
  prefs: DockPrefs;
  onPrefs: (patch: Partial<DockPrefs>) => void;
  onDragStart: () => void;
  children: React.ReactNode;
}> = ({ dockRef, prefs, onPrefs, onDragStart, children }) => {
  const area = useRef<HTMLDivElement>(null);
  const from = useRef<Before | null>(null);
  /** The finger's speed as it let go (px a second). */
  const thrown = useRef<number[]>([0, 0]);
  const drag = useRef<Drag | null>(null);
  /** How the bar is drawn off its rest: its middle moved (px), turned (degrees, clockwise). */
  const pose = useRef({ x: 0, y: 0, turn: 0 });
  const glide = useRef<Springs | null>(null);
  const turning = useRef<Springs | null>(null);
  useGlass(dockRef);
  useElastic(dockRef, baseTransform(prefs));

  const paint = (x: number, y: number, turn: number) => {
    const el = dockRef.current;
    pose.current = { x, y, turn };
    if (!el) return;
    el.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) ${baseTransform(prefs)} rotate(${turn.toFixed(2)}deg)`;
    el.style.setProperty('--turn', `${turn.toFixed(2)}deg`);
  };
  const settled = () => {
    const el = dockRef.current;
    pose.current = { x: 0, y: 0, turn: 0 };
    if (!el) return;
    for (const k of ['width', 'height', 'overflow', 'justify-content', '--turn']) el.style.removeProperty(k);
    el.style.transform = baseTransform(prefs);
    delete el.dataset.gliding;
    delete el.dataset.rest;
    syncGlass();
    window.dispatchEvent(new Event(BARS_MOVED));
  };
  /** The bar as it stands now, for what comes next to start from. */
  const asItIs = (): Before | null => {
    const el = dockRef.current;
    return el && { ...middle(el.getBoundingClientRect()), long: Math.max(el.offsetWidth, el.offsetHeight), turn: pose.current.turn, prefs };
  };

  // Its place, its side or its size changed: it glides there from how it stood (as the finger left it,
  // or as it was when touched), turning and growing on the way.
  useLayoutEffect(() => {
    const el = dockRef.current, a = from.current;
    from.current = null;
    if (!el || !a) return settled();
    const base = baseTransform(prefs), up = upright(prefs.edge);
    el.dataset.gliding = '';
    // Where it comes to rest: a menu opened meanwhile is placed for there (onScreen.tsx).
    el.dataset.rest = base;
    el.style.transform = base;
    const long = Math.max(el.offsetWidth, el.offsetHeight), grows = Math.abs(a.long - long) > 4;
    const size = (v: number) => el.style.setProperty(up ? 'height' : 'width', `${v.toFixed(1)}px`);
    if (grows) {
      el.style.overflow = 'hidden';
      el.style.justifyContent = 'center';
      size(a.long);
      if (a.prefs.min !== prefs.min) for (const c of el.children) c.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
    }
    const b = middle(el.getBoundingClientRect());
    const turn = prefs.min || a.prefs.min ? 0 : a.turn + 90 * (Number(upright(a.prefs.edge)) - Number(up));
    const g = new Springs([a.x - b.x, a.y - b.y, turn, a.long], ([x, y, t, l]) => {
      paint(x, y, t);
      if (grows) size(Math.min(l, Math.max(long, a.long)));
    }, settled, 0.2);
    glide.current = g;
    paint(a.x - b.x, a.y - b.y, turn);
    syncGlass();
    // From the finger's own speed, as glass let go does.
    g.to([0, 0, 0, long], LAND, [...thrown.current, turning.current?.speed[0] ?? 0, 0]);
    thrown.current = [0, 0];
    turning.current = null;
    return () => g.stop();
  }, [prefs, dockRef]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => () => {
    if (drag.current?.on) rustViewportHold(false);
    drag.current?.stop();
    turning.current?.stop();
  }, []);

  // Heard on the window: a fast first step already leaves the bar, and capturing the pointer before
  // it is a drag would take the tap from the tool under it.
  const press = (e: React.PointerEvent) => {
    // A tap may shrink it, open it or send it to another edge (its menu): from how it stands now.
    if (!drag.current) {
      const now = (from.current = asItIs());
      window.addEventListener('pointerdown', () => from.current === now && (from.current = null), { capture: true, once: true });
    }
    if (drag.current || (e.target as Element).closest('[data-ui-panel]') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.pointerType === 'touch' && Math.max(e.width, e.height) / 2 >= PALM_RADIUS) return;
    const grabber = e.target === e.currentTarget || !!(e.target as Element).closest('[data-dock-grabber], [data-dock-rim]');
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
    drag.current = { at: performance.now(), dx: 0, dy: 0, id: e.pointerId, x: e.clientX, y: e.clientY, on: false, hold: !grabber, pull: e.pointerType !== 'pen', stop, grip: { x: 0, y: 0 }, rest: { x: 0, y: 0 }, long: 0, short: 0, edge: prefs.edge };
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
    // Taken where it is, still gliding or leaning after the finger too.
    glide.current?.stop();
    const c = middle(el.getBoundingClientRect()), a = (-pose.current.turn * Math.PI) / 180, turn = pose.current.turn;
    const gx = d.x + d.dx - c.x, gy = d.y + d.dy - c.y;
    d.grip = { x: gx * Math.cos(a) - gy * Math.sin(a), y: gx * Math.sin(a) + gy * Math.cos(a) };
    for (const k of ['width', 'height', 'overflow', 'justify-content']) el.style.removeProperty(k);
    el.style.transform = baseTransform(prefs);
    d.rest = middle(el.getBoundingClientRect());
    d.long = Math.max(el.offsetWidth, el.offsetHeight);
    d.short = Math.min(el.offsetWidth, el.offsetHeight);
    delete el.dataset.gliding;
    el.dataset.loose = '';
    turning.current = new Springs([turn], ([t]) => follow(t), undefined, 0.1);
    turning.current.to([0], TURN);
    follow(turn);
    syncGlass();
    rustViewportHold(true);
    haptic('light');
    onDragStart();
  };
  /** The bar where the finger has it, turned by `turn` about it, kept on the screen. */
  const follow = (turn: number) => {
    const d = drag.current, box = area.current?.getBoundingClientRect();
    if (!d?.on || !box) return;
    const a = (turn * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const [w, h] = upright(prefs.edge) ? [d.short, d.long] : [d.long, d.short];
    const hw = (w * Math.abs(c) + h * Math.abs(s)) / 2, hh = (w * Math.abs(s) + h * Math.abs(c)) / 2;
    const x = within(d.x + d.dx - d.grip.x * c + d.grip.y * s, box.left + hw, box.right - hw);
    const y = within(d.y + d.dy - d.grip.x * s - d.grip.y * c, box.top + hh, box.bottom - hh);
    paint(x - d.rest.x, y - d.rest.y, turn);
  };
  /** The nearest edge to the finger, or where it was thrown; the one it is for unless clearly nearer. */
  const nearest = (d: Drag, ahead = 0): DockEdge => {
    const a = area.current!.getBoundingClientRect(), x = d.x + d.dx + thrown.current[0] * ahead, y = d.y + d.dy + thrown.current[1] * ahead;
    const far = (e: DockEdge) => (e === 'bottom' ? a.bottom - y : e === 'left' ? x - a.left : a.right - x) - (e === d.edge ? KEEP_EDGE : 0);
    return (['bottom', 'left', 'right'] as DockEdge[]).sort((p, q) => far(p) - far(q))[0];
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
      Object.assign(d, { dx, dy });
      begin();
    }
    // Its speed over the last tenth of a second or so.
    const now = performance.now(), dt = Math.max(1, now - d.at) / 1000, k = Math.min(1, dt / 0.06);
    const most = (v: number) => Math.max(-2400, Math.min(2400, v));
    thrown.current = [most(thrown.current[0] + ((dx - d.dx) / dt - thrown.current[0]) * k), most(thrown.current[1] + ((dy - d.dy) / dt - thrown.current[1]) * k)];
    Object.assign(d, { at: now, dx, dy });
    const edge = nearest(d);
    if (upright(edge) !== upright(d.edge) && !prefs.min) {
      haptic('light');
      turning.current?.to([90 * (Number(upright(edge)) - Number(upright(prefs.edge)))], TURN);
    }
    d.edge = edge;
    follow(pose.current.turn);
  };
  const end = (e: PointerEvent) => {
    const d = drag.current, el = dockRef.current;
    if (!d || e.pointerId !== d.id) return;
    d.stop();
    drag.current = null;
    if (d.on) rustViewportHold(false);
    if (!d.on || !el) return;
    if (performance.now() - d.at > 80) thrown.current = [0, 0];
    // Until it rests the bar's own give (useElastic) keeps off.
    delete el.dataset.loose;
    el.dataset.gliding = '';
    // The click that ends a drag is no tap on a tool.
    const eat = (ev: Event) => { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 60);
    turning.current?.stop();
    from.current = asItIs();
    if (e.type === 'pointercancel') return onPrefs({});
    const edge = nearest(d, AHEAD), flat = !upright(edge);
    const a = area.current!.getBoundingClientRect(), c = from.current!;
    const room = (flat ? a.width : a.height) - d.long;
    const at = (flat ? c.x - a.left : c.y - a.top) - d.long / 2;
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
        className={`glass-pill isolate absolute rounded-full p-[5px] sm:p-1.5 flex pointer-events-auto touch-none select-none max-w-full max-h-full ${vertical ? 'flex-col' : ''}`}
        style={{
          transform: baseTransform(prefs),
          ...(prefs.edge === 'bottom'
            ? { bottom: 0, left: `${prefs.along * 100}%` }
            // The right edge's lower end is the zoom pill's.
            : { [prefs.edge]: 0, top: prefs.edge === 'right' ? `calc((100% - 3.25rem) * ${prefs.along})` : `${prefs.along * 100}%`, ...(prefs.edge === 'right' ? { maxHeight: 'calc(100% - 3.25rem)' } : {}) }),
        }}
      >
        {/* Its reach: a finger landing just off the bar has the bar, never the page under it. */}
        <div data-dock-rim data-viewport-hole className="absolute -inset-3 -z-10 rounded-full" />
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
    className={`flex-shrink-0 flex items-center justify-center rounded-full text-gray-500 dark:text-gray-400 ${vertical ? 'h-10 w-11 sm:h-12 sm:w-[52px]' : 'w-10 h-[52px] sm:w-12 sm:h-[60px]'}`}
  >
    <span className={`rounded-full bg-current opacity-60 ${vertical ? 'h-1.5 w-8 sm:w-9' : 'w-1.5 h-8 sm:h-9'}`} />
  </button>
);
