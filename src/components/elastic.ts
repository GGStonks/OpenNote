import { RefObject, useEffect, useRef } from 'react';
import { PALM_RADIUS } from '../editor/viewportMath';
import { syncGlass } from '../services/nativeGlass';

/**
 * How the glass moves, as iOS's Liquid Glass does: it gives a little under the finger, leans and
 * stretches towards where the finger goes, and springs back when let go, barely past its place. One damped spring (SwiftUI's terms: `response`, the period in s; `damping`, 1 no overshoot)
 * worked out from the time, so it moves alike at 60 and 120 Hz and after a dropped frame.
 */
export interface SpringLook {
  response: number;
  damping: number;
}
/** Let go: a bar, a knob. */
export const BOUNCY: SpringLook = { response: 0.38, damping: 0.78 };
/** Under the finger: quick, hardly past its place. */
export const SNAPPY: SpringLook = { response: 0.24, damping: 0.92 };

/** The glass's own body, stretched by speed: back in shape as it stops, with one soft give. */
export const JELLY: SpringLook = { response: 0.3, damping: 0.66 };

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Where a spring let go at `x` (from its rest) at `v` per s is after `t` s, and its speed. */
export function springAt(x: number, v: number, t: number, { response, damping }: SpringLook): [number, number] {
  const w = (2 * Math.PI) / response, d = Math.min(damping, 0.999);
  const wd = w * Math.sqrt(1 - d * d), b = (v + d * w * x) / wd;
  const e = Math.exp(-d * w * t), c = Math.cos(wd * t), s = Math.sin(wd * t);
  return [e * (x * c + b * s), e * ((b * wd - d * w * x) * c - (x * wd + d * w * b) * s)];
}

/**
 * Several values on one spring: `to` changes where they go, keeping their place and speed; `frame`
 * is called every frame until they rest (`rest`), and no frame is asked for while they do.
 */
export class Springs {
  private x: number[];
  private v: number[];
  private goal: number[];
  private at = 0;
  private raf = 0;
  private look: SpringLook = SNAPPY;

  constructor(start: number[], private frame: (x: number[]) => void, private rest: () => void = () => undefined, private near = 0.002) {
    this.x = [...start];
    this.v = start.map(() => 0);
    this.goal = [...start];
  }

  to(goal: number[], look: SpringLook, speed?: number[]): void {
    this.step(performance.now());
    if (speed) this.v = [...speed];
    this.goal = [...goal];
    this.look = look;
    if (reducedMotion()) {
      this.x = [...goal];
      this.v = goal.map(() => 0);
    }
    if (!this.raf) {
      this.at = performance.now();
      this.raf = requestAnimationFrame(this.run);
    }
  }

  /** Put there at once, still. */
  set(x: number[]): void {
    this.x = [...x];
    this.goal = [...x];
    this.v = x.map(() => 0);
  }

  /** How fast each goes now, per s. */
  get speed(): readonly number[] {
    return this.v;
  }

  stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private step(now: number): void {
    // An event's time is later than the time of the frame it is handled in: never back, or the time
    // between them counted twice and the glass ran unevenly under a finger.
    const t = this.raf ? Math.min(0.064, Math.max(0, (now - this.at) / 1000)) : 0;
    this.at = Math.max(this.at, now);
    if (!t) return;
    for (let i = 0; i < this.x.length; i++) {
      const [x, v] = springAt(this.x[i] - this.goal[i], this.v[i], t, this.look);
      this.x[i] = this.goal[i] + x;
      this.v[i] = v;
    }
  }

  private run = (now: number): void => {
    this.step(now);
    const still = this.x.every((x, i) => Math.abs(x - this.goal[i]) < this.near && Math.abs(this.v[i]) < this.near * 10);
    if (still) this.x = [...this.goal];
    this.raf = still ? 0 : requestAnimationFrame(this.run);
    this.frame(this.x);
    if (still) this.rest();
  };
}

/** A pull of `d` px as far as something held gives: all of it at first, never more than `most`. */
export const give = (d: number, most: number) => (d * most) / (Math.abs(d) + most);

/** How long it is stretched by a pull of `d` px: smooth through none (`Math.abs` turned at once there). */
const stretch = (d: number) => Math.hypot(d, 4) - 4;

/** How far a bar leans after the finger, and grows under it (px on each side). */
const LEAN = 9;
const GROW = 3;

/** The movement of one piece of glass (`useElastic`): what its pointerdown does, and its end. */
function elastic(el: HTMLElement, base: () => string): { down: (e: PointerEvent) => void; end: () => void } {
  let size = { w: 1, h: 1 }, held: { id: number; x: number; y: number } | null = null;
  const moved = () => 'loose' in el.dataset || 'gliding' in el.dataset;
  const spring = new Springs(
    [0, 0, 0],
    ([x, y, g]) => {
      if (moved()) return;
      // Longer the way it is pulled, thinner across: the glass keeps its volume.
      const px = stretch(x), py = stretch(y);
      const sx = 1 + (2 * GROW * g + px - py / 2) / size.w;
      const sy = 1 + (2 * GROW * g + py - px / 2) / size.h;
      el.style.transform = `${base()} translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      syncGlass();
    },
    () => {
      if (moved()) return;
      el.style.transform = base();
      syncGlass();
    },
    0.01
  );
  const down = (e: PointerEvent) => {
    if (held || (e.target as Element).closest('[data-ui-panel], .glass-panel, input')) return;
    if (e.pointerType === 'touch' && Math.max(e.width, e.height) / 2 >= PALM_RADIUS) return;
    size = { w: el.offsetWidth || 1, h: el.offsetHeight || 1 };
    held = { id: e.pointerId, x: e.clientX, y: e.clientY };
    spring.to([0, 0, 1], SNAPPY);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  const move = (e: PointerEvent) => {
    if (e.pointerId === held?.id) spring.to([give((e.clientX - held.x) * 0.35, LEAN), give((e.clientY - held.y) * 0.35, LEAN), 1], SNAPPY);
  };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== held?.id) return;
    off();
    spring.to([0, 0, 0], BOUNCY);
  };
  const off = () => {
    held = null;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
  return {
    down,
    end: () => {
      off();
      spring.stop();
    },
  };
}

/**
 * A glass bar answers the finger: it grows slightly as it is touched, leans and stretches towards
 * a finger that slides, and springs back. `base`: the transform it has at rest. Not while
 * `data-loose` or `data-gliding` (the dock dragged, or let go, moves itself). The canvas's glass goes with it.
 */
export function useElastic(ref: RefObject<HTMLElement | null>, base = ''): void {
  const baseRef = useRef(base);
  baseRef.current = base;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { down, end } = elastic(el, () => baseRef.current);
    el.addEventListener('pointerdown', down);
    return () => {
      end();
      el.removeEventListener('pointerdown', down);
    };
  }, [ref]);
}

/** Every button of glass (index.css `.glass-button`) answers the finger so, wherever it is made. */
export function startGlassButtons(): void {
  const made = new WeakMap<HTMLElement, (e: PointerEvent) => void>();
  window.addEventListener('pointerdown', (e) => {
    const el = (e.target as Element).closest?.<HTMLElement>('.glass-button');
    if (!el || (el as HTMLButtonElement).disabled) return;
    let down = made.get(el);
    if (!down) made.set(el, (down = elastic(el, () => '').down));
    down(e);
  }, { capture: true, passive: true });
}
