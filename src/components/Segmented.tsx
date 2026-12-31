import React, { useLayoutEffect, useRef } from 'react';
import { haptic } from '../platform';
import { BOUNCY, SNAPPY, Springs } from './elastic';

/**
 * One choice of a few (iOS's segmented control): the chosen one under a capsule of glass, which slides
 * to the one tapped, or is held and dragged to it, a clear lens meanwhile.
 */
export function Segmented<T extends string>({ value, options, onChange, label, className = '' }: {
  value: T | null;
  options: readonly (readonly [T, React.ReactNode, string?])[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
}): React.ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const held = useRef<{ id: number; x: number; left: number; dragged: boolean } | null>(null);
  const passing = useRef(0);
  const chosen = options.findIndex(([id]) => id === value);
  const now = useRef(chosen);
  now.current = chosen;
  const drawn = useRef(-2);
  /** The capsule's left end and width (px), and how far it is glass. */
  const springs = useRef<Springs | null>(null);
  springs.current ??= new Springs([0, 0, 0], ([x, w, grip]) => {
    const t = thumb.current;
    if (!t) return;
    t.style.width = `${w.toFixed(2)}px`;
    t.style.transform = `translateX(${x.toFixed(2)}px) scale(${(1 + (6 * grip) / Math.max(20, w)).toFixed(4)}, ${(1 + 0.16 * grip).toFixed(4)})`;
    t.style.setProperty('--grip', Math.max(0, Math.min(1, grip)).toFixed(3));
  }, undefined, 0.01);
  const buttons = () => [...(root.current?.querySelectorAll<HTMLElement>('[role=radio]') ?? [])];
  const place = (i: number): [number, number] => {
    const b = buttons()[i];
    return b ? [b.offsetLeft, b.offsetWidth] : [0, 0];
  };
  const put = () => {
    if (held.current?.dragged) return;
    const [x, w] = place(now.current);
    springs.current!.set([x, w, 0]);
    if (thumb.current) Object.assign(thumb.current.style, { width: `${w}px`, transform: `translateX(${x}px)` });
  };
  useLayoutEffect(() => {
    if (drawn.current === chosen) return;
    const first = drawn.current < 0;
    drawn.current = chosen;
    if (first || chosen < 0) return put();
    if (held.current) return;
    springs.current!.to([...place(chosen), 1], BOUNCY);
    clearTimeout(passing.current);
    passing.current = window.setTimeout(() => !held.current && springs.current!.to([...place(now.current), 0], BOUNCY), 170);
  }, [chosen]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    let width = root.current!.clientWidth;
    const ro = new ResizeObserver(() => {
      if (root.current && root.current.clientWidth !== width) {
        width = root.current.clientWidth;
        put();
      }
    });
    ro.observe(root.current!);
    return () => {
      ro.disconnect();
      clearTimeout(passing.current);
      springs.current!.stop();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const down = (e: React.PointerEvent) => {
    if (held.current || chosen < 0 || (e.pointerType === 'mouse' && e.button !== 0)) return;
    // Only the capsule itself is held: elsewhere a tap brings it.
    if ((e.target as Element).closest('[role=radio]') !== buttons()[chosen]) return;
    const [x, w] = place(chosen);
    held.current = { id: e.pointerId, x: e.clientX, left: x, dragged: false };
    springs.current!.to([x, w, 1], SNAPPY);
  };
  /** Where a drag has the capsule, and the choice under its middle. */
  const under = (d: number): [number, number, number] => {
    const all = buttons(), last = all[all.length - 1], w = all[chosen].offsetWidth;
    const x = Math.max(all[0].offsetLeft, Math.min(last.offsetLeft + last.offsetWidth - w, held.current!.left + d));
    const i = all.findIndex((b) => x + w / 2 <= b.offsetLeft + b.offsetWidth);
    return [x, w, i < 0 ? all.length - 1 : i];
  };
  const move = (e: React.PointerEvent) => {
    const h = held.current;
    if (h?.id !== e.pointerId) return;
    const d = e.clientX - h.x;
    if (!h.dragged && Math.abs(d) < 6) return;
    if (!h.dragged) {
      h.dragged = true;
      root.current!.setPointerCapture(e.pointerId);
    }
    const [x, , i] = under(d);
    springs.current!.to([x, place(i)[1], 1], { response: 0.12, damping: 1 });
  };
  const up = (e: React.PointerEvent, cancelled = false) => {
    const h = held.current;
    if (h?.id !== e.pointerId) return;
    const to = h.dragged && !cancelled ? under(e.clientX - h.x)[2] : chosen;
    held.current = null;
    drawn.current = to;
    springs.current!.to([...place(to), 0], BOUNCY);
    if (to === chosen) return;
    haptic('light');
    onChange(options[to][0]);
  };
  return (
    <div
      ref={root}
      role="radiogroup"
      aria-label={label}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={(e) => up(e)}
      onPointerCancel={(e) => up(e, true)}
      className={`glass-segments relative isolate flex p-[3px] rounded-full bg-[rgba(118,118,128,0.14)] dark:bg-[rgba(118,118,128,0.26)] [touch-action:pan-y] ${className}`}
    >
      <span ref={thumb} aria-hidden="true" className={`glass-knob glass-thumb absolute -z-10 left-0 top-[3px] bottom-[3px] ${chosen < 0 ? 'opacity-0' : ''}`} />
      {options.map(([id, text, title]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          aria-label={title}
          title={title}
          onClick={() => onChange(id)}
          className={`flex-1 min-w-0 min-h-[38px] px-2.5 rounded-full flex items-center justify-center text-[14px] whitespace-nowrap transition-colors ${
            value === id ? 'font-semibold text-gray-900 dark:text-white' : 'font-medium text-gray-600 dark:text-gray-300'
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
