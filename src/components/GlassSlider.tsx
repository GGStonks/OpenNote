import React, { useLayoutEffect, useRef } from 'react';
import { haptic } from '../platform';
import { BOUNCY, JELLY, SNAPPY, Springs, give, reducedMotion } from './elastic';

const KNOB = 40;
/** The track gives this much (px) when the finger pulls on past its end. */
const PAST = 14;

/**
 * A slider as iOS 26 draws it: a thin track filled up to a white capsule. Held, the capsule grows
 * into a clear lens the track shows through; it stretches with its speed and wobbles as it stops or
 * is let go. Pulled past an end, the track stretches and springs back. The knob keeps its place under the finger; a touch elsewhere on
 * the track brings it there. `takesFocus` false: a text being edited keeps the keyboard.
 */
export const GlassSlider: React.FC<{
  value: number;
  min: number;
  max: number;
  /** Values are whole steps from `min` (1 by default). */
  step?: number;
  onChange: (v: number) => void;
  label: string;
  takesFocus?: boolean;
  className?: string;
}> = ({ value, min, max, step = 1, onChange, label, takesFocus = true, className = '' }) => {
  const root = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  /** The last value drawn or given, so a value of our own coming back moves nothing. */
  const shown = useRef(value);
  const held = useRef<{ id: number; dx: number } | null>(null);
  const share = (v: number) => Math.max(0, Math.min(1, (v - min) / (max - min)));

  // Its place (0..1), how far it is held (0..1), the pull past an end (px); and its body's stretch.
  const springs = useRef<Springs | null>(null);
  const jelly = useRef<Springs | null>(null);
  const now = useRef([share(value), 0, 0, 0]);
  springs.current ??= new Springs(
    [share(value), 0, 0],
    (x) => {
      const w = (root.current?.clientWidth ?? KNOB) - KNOB;
      const fast = reducedMotion() ? 0 : Math.min(1, (Math.abs(springs.current!.speed[0]) * w) / 900);
      jelly.current!.to([fast], JELLY);
      drawRef.current([...x, now.current[3]]);
    },
    () => jelly.current!.to([0], JELLY),
    0.0005
  );
  jelly.current ??= new Springs([0], ([j]) => drawRef.current([...now.current.slice(0, 3), j]), undefined, 0.004);
  const draw = (x4: number[]) => {
    const [at, grip, pull, j] = (now.current = x4);
    const w = root.current?.clientWidth ?? 0;
    if (!w || !knob.current || !fill.current || !track.current) return;
    const x = at * (w - KNOB) + pull;
    knob.current.style.transform = `translateX(${x.toFixed(2)}px) scale(${(1 + 0.34 * grip + 0.32 * j).toFixed(3)}, ${(1 + 0.42 * grip - 0.24 * j).toFixed(3)})`;
    knob.current.style.setProperty('--grip', grip.toFixed(3));
    // The fill ends under the knob's middle; the track is pulled along past its end.
    fill.current.style.transform = `scaleX(${Math.max(0, (at * (w - KNOB) + KNOB / 2) / w).toFixed(4)})`;
    track.current.style.transformOrigin = pull < 0 ? '100% 50%' : '0 50%';
    track.current.style.transform = `scale(${(1 + Math.abs(pull) / w).toFixed(4)}, ${(1 - Math.abs(pull) / (PAST * 3)).toFixed(3)})`;
  };
  const drawRef = useRef(draw);
  drawRef.current = draw;

  useLayoutEffect(() => {
    if (held.current || value === shown.current) return;
    shown.current = value;
    springs.current!.to([share(value), 0, 0], SNAPPY);
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const again = () => drawRef.current([share(shown.current), held.current ? 1 : 0, 0, 0]);
    again();
    const ro = new ResizeObserver(again);
    ro.observe(root.current!);
    const s = springs.current!, body = jelly.current!;
    return () => {
      ro.disconnect();
      s.stop();
      body.stop();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const give_ = (v: number) => {
    const next = Math.max(min, Math.min(max, min + Math.round((v - min) / step) * step));
    if (next === shown.current) return;
    if (next === min || next === max) haptic('light');
    shown.current = next;
    onChange(next);
  };
  const at = (e: React.PointerEvent) => {
    const r = root.current!.getBoundingClientRect();
    return (e.clientX - (held.current?.dx ?? 0) - r.left - KNOB / 2) / (r.width - KNOB);
  };
  const follow = (e: React.PointerEvent) => {
    const u = at(e), in01 = Math.max(0, Math.min(1, u)), w = root.current!.clientWidth - KNOB;
    springs.current!.to([in01, 1, give((u - in01) * w, PAST)], { response: 0.1, damping: 1 });
    give_(min + in01 * (max - min));
  };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (held.current || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (!takesFocus) e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const k = knob.current!.getBoundingClientRect(), dx = e.clientX - (k.left + k.width / 2);
    held.current = { id: e.pointerId, dx: Math.abs(dx) <= KNOB / 2 + 6 ? dx : 0 };
    follow(e);
  };
  const up = (e: React.PointerEvent) => {
    if (held.current?.id !== e.pointerId) return;
    held.current = null;
    springs.current!.to([share(shown.current), 0, 0], BOUNCY);
    // Let go, it squashes before it takes its shape again.
    if (!reducedMotion()) jelly.current!.to([0], JELLY, [jelly.current!.speed[0] - 13]);
  };
  const key = (e: React.KeyboardEvent) => {
    const by = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step, PageDown: (min - max) / 10, PageUp: (max - min) / 10, Home: min - max, End: max - min }[e.key];
    if (by === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    give_(shown.current + by);
    springs.current!.to([share(shown.current), 0, 0], SNAPPY);
  };

  return (
    <div
      ref={root}
      role="slider"
      tabIndex={takesFocus ? 0 : -1}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value * 100) / 100}
      className={`relative h-11 min-w-0 cursor-pointer touch-none select-none rounded-full ${className}`}
      onPointerDown={down}
      onPointerMove={(e) => held.current?.id === e.pointerId && follow(e)}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    >
      <div ref={track} className="absolute inset-x-0 top-1/2 -mt-[3px] h-1.5 rounded-full overflow-hidden bg-[rgba(120,120,128,0.24)] dark:bg-[rgba(120,120,128,0.4)]">
        <div ref={fill} className="h-full w-full bg-blue-500" style={{ transformOrigin: '0 50%' }} />
      </div>
      <div ref={knob} className="glass-knob slider-knob absolute left-0 top-1/2 -mt-3 h-6" style={{ width: KNOB }}>
        <span className="slider-lens" />
      </div>
    </div>
  );
};
