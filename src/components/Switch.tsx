import React, { useLayoutEffect, useRef } from 'react';
import { haptic } from '../platform';
import { BOUNCY, SNAPPY, Springs } from './elastic';

const WIDTH = 64, KNOB = 39, INSET = 2;
/** The knob's way from off to on (px). */
const WAY = WIDTH - KNOB - 2 * INSET;
/** A tap's knob is a lens this long (ms) of its way across. */
const PASSING = 170;

/**
 * An on/off switch as iOS 26 draws it: its knob a lens of glass while it is held or on its way, dragged
 * across or tapped over, on the glass's springs. A real checkbox lies over it (keyboard, screen readers).
 */
export const Switch: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label?: string }> = ({ checked, onChange, label }) => {
  const knob = useRef<HTMLSpanElement>(null);
  const on = useRef<HTMLSpanElement>(null);
  const held = useRef<{ id: number; x: number; from: number; dragged: boolean } | null>(null);
  const passing = useRef(0);
  const at = checked ? 1 : 0;
  const shown = useRef(at);
  /** Its place (0 off, 1 on) and how far it is glass. */
  const springs = useRef<Springs | null>(null);
  springs.current ??= new Springs([at, 0], ([x, grip]) => {
    const k = knob.current;
    if (!k || !on.current) return;
    k.style.transform = `translateX(${(x * WAY).toFixed(2)}px) scale(${(1 + 0.26 * grip).toFixed(3)}, ${(1 + 0.36 * grip).toFixed(3)})`;
    k.style.setProperty('--grip', Math.max(0, Math.min(1, grip)).toFixed(3));
    on.current.style.opacity = Math.max(0, Math.min(1, x)).toFixed(3);
  });
  useLayoutEffect(() => () => {
    clearTimeout(passing.current);
    springs.current!.stop();
  }, []);
  useLayoutEffect(() => {
    if (shown.current === at) return;
    shown.current = at;
    if (held.current) return;
    springs.current!.to([at, 1], BOUNCY);
    clearTimeout(passing.current);
    passing.current = window.setTimeout(() => !held.current && springs.current!.to([shown.current, 0], BOUNCY), PASSING);
  }, [at]);

  const end = (e: React.PointerEvent, cancelled = false) => {
    const h = held.current;
    if (h?.id !== e.pointerId) return;
    held.current = null;
    const place = Math.max(0, Math.min(1, h.from + (e.clientX - h.x) / WAY)), to = h.dragged && !cancelled ? Number(place > 0.5) : at;
    springs.current!.to([to, 0], BOUNCY);
    if (!h.dragged) return;
    // The click that ends a drag would turn it over again.
    const eat = (ev: Event) => { ev.preventDefault(); ev.stopPropagation(); };
    window.addEventListener('click', eat, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', eat, { capture: true }), 60);
    if (to === at) return;
    shown.current = to;
    haptic('light');
    onChange(to === 1);
  };
  return (
    <span className="glass-switch relative inline-flex flex-shrink-0 h-7" style={{ width: WIDTH }}>
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        onPointerDown={(e) => {
          if (held.current || (e.pointerType === 'mouse' && e.button !== 0)) return;
          clearTimeout(passing.current);
          held.current = { id: e.pointerId, x: e.clientX, from: at, dragged: false };
          springs.current!.to([at, 1], SNAPPY);
        }}
        onPointerMove={(e) => {
          const h = held.current;
          if (h?.id !== e.pointerId) return;
          const d = e.clientX - h.x;
          if (!h.dragged && Math.abs(d) < 5) return;
          if (!h.dragged) {
            h.dragged = true;
            e.currentTarget.setPointerCapture(e.pointerId);
          }
          springs.current!.to([Math.max(-0.12, Math.min(1.12, h.from + d / WAY)), 1], { response: 0.1, damping: 1 });
        }}
        onPointerUp={(e) => end(e)}
        onPointerCancel={(e) => end(e, true)}
        className="peer absolute -inset-y-2 inset-x-0 w-full h-11 opacity-0 cursor-pointer z-10 [touch-action:pan-y]"
      />
      <span className="absolute inset-0 rounded-full bg-[rgba(120,120,128,0.24)] dark:bg-[rgba(120,120,128,0.42)] peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 dark:peer-focus-visible:ring-offset-0" />
      <span ref={on} className="absolute inset-0 rounded-full bg-[#34C759] dark:bg-[#30D158]" style={{ opacity: shown.current }} />
      <span ref={knob} className="glass-knob absolute" style={{ left: INSET, top: INSET, width: KNOB, height: 24, transform: `translateX(${shown.current * WAY}px)` }} />
    </span>
  );
};
