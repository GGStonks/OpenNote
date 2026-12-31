import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * The tool strip scrolls when the screen is narrower than its tools (phones upright): its ends fade
 * where more tools lie beyond them, and the chosen tool is scrolled into view.
 */
export function useScrollStrip(vertical: boolean, activeKey: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [ends, setEnds] = useState({ start: false, end: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const pos = vertical ? el.scrollTop : el.scrollLeft;
    const max = vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    const next = { start: pos > 1, end: pos < max - 1 };
    setEnds((e) => (e.start === next.start && e.end === next.end ? e : next));
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [vertical]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = ref.current;
    const btn = el?.querySelector<HTMLElement>('[data-active]');
    if (!el || !btn) return;
    if (vertical) {
      const top = btn.offsetTop - el.offsetTop, bottom = top + btn.offsetHeight;
      if (top < el.scrollTop) el.scrollTop = top - 8;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight + 8;
    } else {
      const left = btn.offsetLeft - el.offsetLeft, right = left + btn.offsetWidth;
      if (left < el.scrollLeft) el.scrollLeft = left - 8;
      else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth + 8;
    }
    measure();
  }, [activeKey, vertical]); // eslint-disable-line react-hooks/exhaustive-deps
  const dir = vertical ? 'to bottom' : 'to right';
  const mask = ends.start || ends.end
    ? `linear-gradient(${dir}, ${ends.start ? 'transparent, #000 28px' : '#000, #000'}, ${ends.end ? '#000 calc(100% - 28px), transparent' : '#000'})`
    : undefined;
  return { ref, onScroll: measure, style: mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined };
}
