import React, { useEffect, useRef } from 'react';
import { haptic } from '../platform';
import { useBack } from '../services/backStack';
import { rustViewportRuler } from '../services/rustCore';
import { onRulerUnit, RULER_UNITS, rulerLength, rulerScale, rulerUnit, setRulerUnit } from '../editor/rulerScale';
import { PALM_RADIUS } from '../editor/viewportMath';
import { zoomFigure } from '../editor/zoomFigure';
import { reducedMotion } from './elastic';

/**
 * The ruler, as PencilKit's: a strip of glass lying on the screen (the note moves under it). One
 * finger moves it, two turn it, a mouse's wheel turns it, a tap on its angle turns it by 45°, a tap
 * on its unit changes it. A pen that lands by one of its edges draws a straight line along that edge
 * (CanvasPage `ruled`). Its scale is the page's at the zoom shown (rulerScale.ts).
 */

/** Across the strip, CSS px. */
const THICK = 108;
/** The rim inside each edge where a pen or a mouse still draws along it; a finger there moves the ruler. */
const RIM = 15;
/** How far outside an edge the pen may land and still draw along it. */
const REACH = 26;
/** Angles worth stopping at (every 45°), and how near one must come, in degrees. */
const STOP = 45, STOP_WITHIN = 0.8;
/** A finger that moved less than this tapped. */
const TAP = 6;
/** The zero of its scale, from the end of the shorter side of the screen (the ruler in its middle). */
const ZERO = 44;
/** Fingers landing this close together are a pinch, though one of them landed on the ruler (viewport_service.rs too). */
const TOGETHER_MS = 150;
/** How long the length of a line drawn along it stays shown after the pen's last move (ms). */
const LENGTH_MS = 2600;

interface Place { x: number; y: number; deg: number }

/** Where it was left, for as long as the app runs; null until it was first taken out. */
let place: Place | null = null;
let shown = false;

const rad = (deg: number) => (deg * Math.PI) / 180;
/** An angle as read on the ruler: counterclockwise, in [0°, 180°), to a tenth of a degree. */
const readAngle = (deg: number) => (((Math.round(-deg * 10) % 1800) + 1800) % 1800) / 10;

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

/** Hands a finger to the note's viewport (useViewport hears its moves on the window). */
const toNote = (note: Element, pointerId: number, at: { x: number; y: number }) =>
  note.dispatchEvent(new PointerEvent('pointerdown', { pointerId, pointerType: 'touch', clientX: at.x, clientY: at.y, width: 1, height: 1 }));

let showLength: ((px: number) => void) | null = null;
/** The line being drawn along it is so long (page px). */
export const rulerDrawn = (px: number) => showLength?.(px);

/** `fingersNavigate`: whether a finger on the note moves the note (else it draws). */
export const Ruler = React.memo(function Ruler({ active, onClose, fingersNavigate }: { active: boolean; onClose: () => void; fingersNavigate: () => boolean }) {
  useBack(active, onClose);
  return active ? <Strip fingersNavigate={fingersNavigate} /> : null;
});

function Strip({ fingersNavigate }: { fingersNavigate: () => boolean }) {
  const strip = useRef<HTMLDivElement>(null);
  const middle = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  const unit = useRef<HTMLDivElement>(null);
  const length = useRef<HTMLDivElement>(null);
  const scale = useRef<SVGSVGElement>(null);
  const flipped = useRef(false);
  /** The fingers that came down on the note. */
  const onNote = useRef(new Set<number>());
  const noteAt = useRef(0);
  const fingersNavigateRef = useRef(fingersNavigate);
  fingersNavigateRef.current = fingersNavigate;
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  /** The angle the fingers ask for, before it stops at a round one. */
  const free = useRef(0);
  const press = useRef<{ x: number; y: number; moved: boolean; on: 'angle' | 'unit' | null; from: Place; at: number } | null>(null);
  const glide = useRef(0);

  const draw = () => {
    if (!place) return;
    if (strip.current) strip.current.style.transform = `translate(${place.x}px, ${place.y}px) rotate(${place.deg}deg) translate(-50%, -50%)`;
    rustViewportRuler([place.x, place.y, place.deg, THICK]);
    if (readout.current) {
      const a = readAngle(place.deg);
      readout.current.textContent = `${a.toFixed(1)}°`;
      readout.current.setAttribute('aria-valuenow', String(a));
    }
    // Never upside down.
    const turn = ((place.deg % 360) + 360) % 360, flip = turn > 90 && turn <= 270;
    if (flip === flipped.current) return;
    flipped.current = flip;
    if (middle.current) middle.current.style.transform = flip ? 'rotate(180deg)' : '';
    drawScale();
  };

  /** The ticks and numbers, as far as any screen shows them. */
  const drawScale = () => {
    const svg = scale.current, el = strip.current;
    if (!svg || !el) return;
    const w = window.innerWidth, h = window.innerHeight, half = Math.ceil(Math.hypot(w, h)), zero = half - Math.min(w, h) / 2 + ZERO;
    el.style.width = `${half * 2}px`;
    svg.setAttribute('viewBox', `0 0 ${half * 2} ${THICK}`);
    const u = rulerUnit(), { ticks, numbers } = rulerScale(u, zoomFigure.zoom(), -zero, half * 2 - zero);
    if (unit.current) unit.current.textContent = u;
    const at = (v: number) => (zero + v).toFixed(2);
    svg.innerHTML = `<path d="${ticks.map((t) => `M${at(t.at)} 0v${t.long}M${at(t.at)} ${THICK}v${-t.long}`).join('')}"/>` + numbers.map((n) => [27, THICK - 27].map((y) =>
      `<text x="${at(n.at)}" y="${y}" dy="0.36em"${flipped.current ? ` transform="rotate(180 ${at(n.at)} ${y})"` : ''}>${n.text}</text>`).join('')).join('');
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
      else haptic('snap');
    };
    step();
  };
  const nextUnit = () => {
    setRulerUnit(RULER_UNITS[(RULER_UNITS.indexOf(rulerUnit()) + 1) % RULER_UNITS.length]);
    haptic('light');
  };
  const next = () => place && ease((Math.floor(place.deg / STOP + 1e-6) + 1) * STOP);

  useEffect(() => {
    place ??= { x: window.innerWidth / 2, y: window.innerHeight * 0.45, deg: 0 };
    shown = true;
    free.current = place.deg;
    const fit = () => { inside(); drawScale(); draw(); };
    fit();
    window.addEventListener('resize', fit);
    const offZoom = zoomFigure.onZoom(drawScale), offUnit = onRulerUnit(drawScale);
    let fade = 0;
    showLength = (px) => {
      const el = length.current;
      if (!el) return;
      el.textContent = rulerLength(rulerUnit(), px);
      el.style.opacity = '1';
      clearTimeout(fade);
      fade = window.setTimeout(() => { el.style.opacity = ''; }, LENGTH_MS);
    };
    // A finger on the note moves the note: the ruler goes back to where it was taken from. One that
    // draws there, or the hand resting beside the pen, leaves it as it lies.
    let pen = -1;
    const elsewhere = (e: PointerEvent) => {
      if (e.pointerType === 'pen') pen = e.pointerId;
      const note = (e.target as HTMLElement).closest?.('.note-scroll');
      if (e.pointerType !== 'touch' || pen >= 0 || !note || !e.isTrusted || e.width / 2 >= PALM_RADIUS) return;
      if (!onNote.current.size) noteAt.current = performance.now();
      onNote.current.add(e.pointerId);
      const p = press.current, held = fingers.current;
      if (!p || !held.size) return;
      const pinch = performance.now() - p.at <= TOGETHER_MS;
      if (!pinch && !fingersNavigateRef.current()) return;
      if (pinch) for (const [id, at] of held) toNote(note, id, at);
      held.clear();
      press.current = null;
      place = p.from;
      free.current = place.deg;
      draw();
    };
    const lifted = (e: PointerEvent) => {
      if (e.pointerId === pen) pen = -1;
      onNote.current.delete(e.pointerId);
    };
    window.addEventListener('pointerdown', elsewhere, true);
    window.addEventListener('pointerup', lifted, true);
    window.addEventListener('pointercancel', lifted, true);
    return () => {
      shown = false;
      showLength = null;
      clearTimeout(fade);
      cancelAnimationFrame(glide.current);
      window.removeEventListener('resize', fit);
      window.removeEventListener('pointerdown', elsewhere, true);
      window.removeEventListener('pointerup', lifted, true);
      window.removeEventListener('pointercancel', lifted, true);
      offZoom();
      offUnit();
      rustViewportRuler(null);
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
    const note = document.querySelector('.note-scroll');
    if (e.pointerType === 'touch' && note && !fingers.current.size && onNote.current.size && (fingersNavigate() || onNote.current.size > 1 || performance.now() - noteAt.current <= TOGETHER_MS)) {
      // The note is being moved: this finger is its pinch's other one, wherever it lands.
      toNote(note, e.pointerId, { x: e.clientX, y: e.clientY });
      return;
    }
    cancelAnimationFrame(glide.current);
    try { strip.current?.setPointerCapture(e.pointerId); } catch { /* gone already */ }
    if (!fingers.current.size && place) {
      const on = (q: string) => !!(e.target as HTMLElement).closest(q);
      press.current = { x: e.clientX, y: e.clientY, moved: false, on: on('[data-ruler-angle]') ? 'angle' : on('[data-ruler-unit]') ? 'unit' : null, from: { ...place }, at: performance.now() };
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
    const p = press.current;
    press.current = null;
    if (!p || p.moved || e.type !== 'pointerup') return;
    if (p.on === 'angle') next();
    else if (p.on === 'unit') nextUnit();
  };

  const wheel = (e: React.WheelEvent) => {
    if (!place) return;
    free.current += Math.sign(e.deltaY || e.deltaX) * (e.shiftKey ? 5 : e.altKey ? 0.1 : 1);
    place.deg = free.current;
    draw();
  };

  const key = (e: React.KeyboardEvent) => {
    if (!place) return;
    if (e.key === 'Enter' || e.key === ' ') next();
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const by = e.altKey ? 0.1 : 1;
      place.deg = free.current = (Math.round(place.deg / by) + (e.key === 'ArrowRight' ? 1 : -1)) * by;
      draw();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div data-ruler className="fixed inset-0 z-30 overflow-hidden pointer-events-none" data-no-pan>
      <div ref={strip} className="ruler" style={{ height: THICK }} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onLostPointerCapture={up} onWheel={wheel}>
        <svg ref={scale} className="ruler-scale" aria-hidden="true" />
        <div ref={middle} data-ruler-middle className="ruler-middle">
          <div ref={length} data-ruler-length className="ruler-length" aria-live="polite" />
          <div
            ref={readout}
            role="slider"
            tabIndex={0}
            data-ruler-angle
            aria-label="Ruler angle"
            aria-valuemin={0}
            aria-valuemax={179.9}
            onKeyDown={key}
            className="ruler-angle"
          />
          <div
            ref={unit}
            role="button"
            tabIndex={0}
            data-ruler-unit
            title="Centimetres, millimetres or inches"
            aria-label="Ruler unit"
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              nextUnit();
            }}
            className="ruler-unit"
          />
        </div>
      </div>
    </div>
  );
}
