import React, { useEffect, useRef } from 'react';
import { haptic } from '../platform';
import { useBack } from '../services/backStack';
import { BARS_MOVED } from '../services/nativeGlass';
import { rustViewportHold } from '../services/rustCore';
import { reducedMotion } from './elastic';

/**
 * The ruler, as PencilKit's: a strip of glass lying on the screen (the note moves under it). One
 * finger moves it, two turn it, a mouse's wheel turns it, a tap on its angle turns it by 45°. A pen
 * that lands by one of its edges draws a straight line along that edge (CanvasPage `ruled`).
 */

/** Across the strip, CSS px. */
const THICK = 92;
/** The rim inside each edge where a pen or a mouse still draws along it; a finger there moves the ruler. */
const RIM = 15;
/** How far outside an edge the pen may land and still draw along it. */
const REACH = 26;
/** Angles worth stopping at (every 45°), and how near one must come, in degrees. */
const STOP = 45, STOP_WITHIN = 1.6;
/** A finger that moved less than this tapped. */
const TAP = 6;
/** The squares that keep the note's camera off the strip: their side, and one every so many px along it. */
const HOLE = 84, HOLE_STEP = 42;

interface Place { x: number; y: number; deg: number }

/** Where it was left, for as long as the app runs; null until it was first taken out. */
let place: Place | null = null;
let shown = false;

const rad = (deg: number) => (deg * Math.PI) / 180;
/** An angle as read on the ruler: counterclockwise, in [0°, 180°). */
const readAngle = (deg: number) => ((Math.round(-deg) % 180) + 180) % 180;

/** The nearest angle worth stopping at, or `deg` itself. */
export function settle(deg: number): number {
  const stop = Math.round(deg / STOP) * STOP;
  return Math.abs(deg - stop) <= STOP_WITHIN ? stop : deg;
}

/** An edge in screen px: a point on it and its direction (a unit vector). */
export interface RulerEdge { x: number; y: number; ux: number; uy: number }

/** The edge a pen landing at a place of the screen draws along; null when it is by neither. */
export function rulerEdgeAt(clientX: number, clientY: number): RulerEdge | null {
  if (!shown || !place) return null;
  const a = rad(place.deg), ux = Math.cos(a), uy = Math.sin(a);
  // Across the strip from its middle, positive on the lower edge's side.
  const across = (clientX - place.x) * -uy + (clientY - place.y) * ux;
  const off = Math.abs(across) - THICK / 2;
  if (off > REACH || off < -RIM) return null;
  const side = Math.sign(across) * (THICK / 2);
  return { x: place.x - uy * side, y: place.y + ux * side, ux, uy };
}

export const Ruler = React.memo(function Ruler({ active, onClose }: { active: boolean; onClose: () => void }) {
  useBack(active, onClose);
  return active ? <Strip /> : null;
});

function Strip() {
  const strip = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  const holes = useRef<HTMLDivElement>(null);
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  /** The angle the fingers ask for, before it stops at a round one. */
  const free = useRef(0);
  const press = useRef<{ x: number; y: number; moved: boolean; angle: boolean } | null>(null);
  const glide = useRef(0);

  const draw = () => {
    if (!place) return;
    if (strip.current) strip.current.style.transform = `translate(${place.x}px, ${place.y}px) rotate(${place.deg}deg) translate(-50%, -50%)`;
    if (readout.current) {
      readout.current.textContent = `${readAngle(place.deg)}°`;
      readout.current.setAttribute('aria-valuenow', String(readAngle(place.deg)));
      // Never upside down.
      const turn = ((place.deg % 360) + 360) % 360;
      readout.current.style.transform = turn > 90 && turn <= 270 ? 'rotate(180deg)' : '';
    }
  };

  /** Squares along the strip where fingers are not the note's camera's, once the ruler rests. */
  const rest = () => {
    const el = holes.current;
    if (!el || !place) return;
    const a = rad(place.deg), ux = Math.cos(a), uy = Math.sin(a), out: string[] = [];
    const reach = Math.hypot(window.innerWidth, window.innerHeight);
    for (let s = -reach; s <= reach; s += HOLE_STEP) {
      const x = place.x + ux * s, y = place.y + uy * s;
      if (x < -HOLE || y < -HOLE || x > window.innerWidth + HOLE || y > window.innerHeight + HOLE) continue;
      out.push(`<i data-viewport-hole style="position:absolute;left:${x - HOLE / 2}px;top:${y - HOLE / 2}px;width:${HOLE}px;height:${HOLE}px"></i>`);
    }
    el.innerHTML = out.join('');
    window.dispatchEvent(new Event(BARS_MOVED));
  };

  const inside = () => {
    if (!place) return;
    place.x = Math.min(window.innerWidth - 24, Math.max(24, place.x));
    place.y = Math.min(window.innerHeight - 24, Math.max(24, place.y));
  };

  const turnTo = (deg: number) => {
    if (!place) return;
    const was = place.deg;
    place.deg = settle(deg);
    if (place.deg !== was && place.deg % STOP === 0) haptic('snap');
  };

  /** Turns to an angle by itself (a tap on the readout, a key). */
  const ease = (to: number) => {
    cancelAnimationFrame(glide.current);
    if (!place) return;
    const from = place.deg, t0 = performance.now(), ms = reducedMotion() ? 0 : 260;
    const step = () => {
      if (!place) return;
      const t = ms ? Math.min(1, (performance.now() - t0) / ms) : 1;
      place.deg = from + (to - from) * (1 - (1 - t) ** 3);
      free.current = place.deg;
      draw();
      if (t < 1) glide.current = requestAnimationFrame(step);
      else {
        haptic('snap');
        rest();
      }
    };
    step();
  };
  const next = () => place && ease((Math.floor(place.deg / STOP + 1e-6) + 1) * STOP);

  useEffect(() => {
    place ??= { x: window.innerWidth / 2, y: window.innerHeight * 0.45, deg: 0 };
    shown = true;
    free.current = place.deg;
    const fit = () => { inside(); draw(); rest(); };
    fit();
    window.addEventListener('resize', fit);
    const held = fingers.current;
    return () => {
      shown = false;
      cancelAnimationFrame(glide.current);
      window.removeEventListener('resize', fit);
      if (held.size) rustViewportHold(false);
      // Its squares are gone from the page: the camera learns it after this commit.
      requestAnimationFrame(() => window.dispatchEvent(new Event(BARS_MOVED)));
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const down = (e: React.PointerEvent) => {
    if (e.button > 0 || fingers.current.size >= 2) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.pointerType !== 'touch' && !fingers.current.size && rulerEdgeAt(e.clientX, e.clientY)) {
      // By the edge the pen draws: the note under the strip gets the touch, and captures its moves.
      const body = e.currentTarget;
      document.elementsFromPoint(e.clientX, e.clientY).find((el) => !body.contains(el))?.dispatchEvent(new PointerEvent('pointerdown', e.nativeEvent));
      return;
    }
    cancelAnimationFrame(glide.current);
    try { strip.current?.setPointerCapture(e.pointerId); } catch { /* gone already */ }
    if (!fingers.current.size) {
      rustViewportHold(true);
      press.current = { x: e.clientX, y: e.clientY, moved: false, angle: !!(e.target as HTMLElement).closest('[data-ruler-angle]') };
    } else if (press.current) press.current.moved = true;
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (place) free.current = place.deg;
  };

  const move = (e: React.PointerEvent) => {
    const was = fingers.current.get(e.pointerId), p = press.current;
    if (!was || !p || !place) return;
    e.stopPropagation();
    if (!p.moved) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < TAP) return;
      p.moved = true;
    }
    const other = [...fingers.current].find(([id]) => id !== e.pointerId)?.[1];
    if (other) {
      // The finger that stays is the point it turns about; what moves is taken half from each.
      const before = Math.atan2(was.y - other.y, was.x - other.x), after = Math.atan2(e.clientY - other.y, e.clientX - other.x);
      let by = ((after - before) * 180) / Math.PI;
      by -= Math.round(by / 360) * 360;
      free.current += by;
      const deg = place.deg;
      turnTo(free.current);
      const t = rad(place.deg - deg), mx = (was.x + other.x) / 2, my = (was.y + other.y) / 2;
      const dx = place.x - mx, dy = place.y - my;
      place.x = (e.clientX + other.x) / 2 + dx * Math.cos(t) - dy * Math.sin(t);
      place.y = (e.clientY + other.y) / 2 + dx * Math.sin(t) + dy * Math.cos(t);
    } else {
      place.x += e.clientX - was.x;
      place.y += e.clientY - was.y;
    }
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    inside();
    draw();
  };

  const up = (e: React.PointerEvent) => {
    if (!fingers.current.delete(e.pointerId)) return;
    e.stopPropagation();
    if (fingers.current.size) return;
    rustViewportHold(false);
    const p = press.current;
    press.current = null;
    if (p && !p.moved && p.angle && e.type === 'pointerup') next();
    else rest();
  };

  const wheel = (e: React.WheelEvent) => {
    if (!place) return;
    free.current += Math.sign(e.deltaY || e.deltaX) * (e.shiftKey ? 5 : 1);
    place.deg = free.current;
    draw();
    rest();
  };

  const key = (e: React.KeyboardEvent) => {
    if (!place) return;
    if (e.key === 'Enter' || e.key === ' ') next();
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      place.deg = free.current = Math.round(place.deg) + (e.key === 'ArrowRight' ? 1 : -1);
      draw();
      rest();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div data-ruler className="fixed inset-0 z-30 overflow-hidden pointer-events-none" data-no-pan>
      <div ref={holes} aria-hidden="true" />
      <div ref={strip} className="ruler" style={{ height: THICK }} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onLostPointerCapture={up} onWheel={wheel}>
        <div
          ref={readout}
          role="slider"
          tabIndex={0}
          data-ruler-angle
          aria-label="Ruler angle"
          aria-valuemin={0}
          aria-valuemax={179}
          onKeyDown={key}
          className="ruler-angle"
        />
      </div>
    </div>
  );
}
