import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Sparkles, FileText, Share2, Wand2, Shapes, Palette, ClipboardCopy, CopyPlus, Trash2, MoreHorizontal, Scissors, Share, X, MoveUpRight,
} from 'lucide-react';
import { FillType, LineStyle } from '../types';
import { LINE_STYLES, LineStyleIcon } from './LineStyles';
import { FILL_OPTIONS, FillSwatch } from './Toolbar';
import { useElastic } from './elastic';
import { OnScreen, SCREEN_MARGIN, safeInsets } from './onScreen';
import { useBack } from '../services/backStack';
import { GestureBus } from '../editor/gestures';
import { tileWork } from '../editor/tileWork';
import type { ConversionMode } from '../services/vlmService';

/**
 * The lasso's action bar: a compact glass pill floating by the selection.
 *
 * Six buttons at most (convert, style, copy, duplicate, delete, more); the rest are in their
 * menus. It is placed from the selection's frame as laid out on screen (`[data-selection-box]`
 * and its rotate handle, getBoundingClientRect, measured when the view rests, never cached):
 * centred `GAP` above it, below it when there is no room above, kept clear of the top bars and the
 * dock and inside the safe area. While the view moves (a pan, a pinch, a glide: useViewport's
 * `tileWork.moved`, the scroll view's scrolls) or the selection is dragged, it fades out and takes
 * no touches; `SETTLE_MS` after the last movement it is measured again and fades in at its new
 * place. It is moved by `transform` only (no layout per frame).
 */

const GAP = 12;
const SETTLE_MS = 140;
const COLOURS = ['#111827', '#1A73E8', '#D93025', '#188038', '#9B51E0'];

export interface SelectionActions {
  convert: (mode: ConversionMode) => void;
  vectorize: () => void;
  snap: () => void;
  recolor: (c: string) => void;
  restyle: (ls: LineStyle) => void;
  fill: (f: FillType) => void;
  toggleArrow: () => void;
  cut: () => void;
  copy: () => void;
  exportSvg: () => void;
  duplicate: () => void;
  remove: () => void;
  done: () => void;
}

type Menu = 'convert' | 'style' | 'more' | null;

interface Place {
  x: number;
  y: number;
  /** The menus open away from the selection. */
  below: boolean;
}

/** The room the bar may use (CSS px): the screen less the safe area, the top bars and the dock. */
function room(): { x0: number; x1: number; y0: number; y1: number } {
  const vv = window.visualViewport;
  const W = vv ? vv.width : window.innerWidth, H = vv ? vv.height : window.innerHeight;
  const ox = vv ? vv.offsetLeft : 0, oy = vv ? vv.offsetTop : 0;
  const safe = safeInsets();
  let x0 = ox + safe.left + GAP, x1 = ox + W - safe.right - GAP;
  let y0 = oy + safe.top + SCREEN_MARGIN, y1 = oy + H - safe.bottom - SCREEN_MARGIN;
  document.querySelectorAll<HTMLElement>('[data-editor-bar] > *').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.bottom < oy + H / 2) y0 = Math.max(y0, r.bottom + SCREEN_MARGIN);
  });
  const dock = document.querySelector<HTMLElement>('[data-tool-dock]');
  const d = dock?.getBoundingClientRect();
  if (d && d.width > 0 && d.height > 0) {
    if (d.width >= d.height) y1 = Math.min(y1, d.top - SCREEN_MARGIN);
    else if (d.right < ox + W / 2) x0 = Math.max(x0, d.right + SCREEN_MARGIN);
    else x1 = Math.min(x1, d.left - SCREEN_MARGIN);
  }
  return { x0, x1, y0, y1 };
}

/** The selection's frame on screen with its rotate and shape handles, or null when none is laid out. */
function selectionRect(): DOMRect | null {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  document.querySelectorAll<HTMLElement>('[data-selection-box], [data-selection-rotate], [data-shape-handle]').forEach((el) => {
    const q = el.getBoundingClientRect();
    if (q.width <= 0 && q.height <= 0) return;
    l = Math.min(l, q.left);
    t = Math.min(t, q.top);
    r = Math.max(r, q.right);
    b = Math.max(b, q.bottom);
  });
  return l < r ? new DOMRect(l, t, r - l, b - t) : null;
}

/** Where a bar of `w` x `h` goes by the selection (screen CSS px). */
function placeBar(w: number, h: number): Place {
  const { x0, x1, y0, y1 } = room();
  const sel = selectionRect();
  const clampX = (x: number) => Math.max(x0, Math.min(x1 - w, x));
  if (!sel) return { x: clampX((x0 + x1 - w) / 2), y: y1 - h, below: false };
  const x = clampX(sel.left + sel.width / 2 - w / 2);
  const above = sel.top - GAP - h;
  if (above >= y0 && above + h <= y1) return { x, y: above, below: false };
  const below = sel.bottom + GAP;
  if (below >= y0 && below + h <= y1) return { x, y: below, below: true };
  // The selection fills the room (or lies outside it): at the bottom of the room, over it.
  return { x, y: Math.max(y0, y1 - h), below: false };
}

const BTN = 'w-11 h-11 [&>svg]:w-5 [&>svg]:h-5 flex flex-shrink-0 items-center justify-center rounded-full glass-press';
const IDLE = 'text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10';
const ROW = 'w-full flex items-center gap-2.5 px-3 h-10 rounded-full text-sm font-medium text-left glass-press hover:bg-black/5 dark:hover:bg-white/10';

export const SelectionBar: React.FC<{
  hasInk: boolean;
  gestures: GestureBus;
  /** The note's scroll view (its scrolls move the selection). */
  scroller: HTMLElement | null;
  /** Changes whenever the selection does (re-measured after its layout). */
  selectionKey: unknown;
  actions: SelectionActions;
}> = ({ hasInk, gestures, scroller, selectionKey, actions }) => {
  const pillRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [below, setBelow] = useState(false);
  const shown = useRef(false);
  useBack(menu !== null, () => setMenu(null));

  const show = useCallback(() => {
    const el = barRef.current;
    if (!el) return;
    const p = placeBar(el.offsetWidth, el.offsetHeight);
    el.style.setProperty('--bar-x', `${Math.round(p.x)}px`);
    el.style.setProperty('--bar-y', `${Math.round(p.y)}px`);
    // Placed first without a transition, so it fades in where it is, not gliding from elsewhere.
    if (!shown.current) {
      el.style.transition = 'none';
      el.style.transform = `translate3d(${Math.round(p.x)}px, ${Math.round(p.y)}px, 0) scale(0.96)`;
      void el.offsetWidth;
      el.style.transition = '';
    }
    el.style.transform = `translate3d(${Math.round(p.x)}px, ${Math.round(p.y)}px, 0) scale(1)`;
    el.dataset.state = 'shown';
    shown.current = true;
    setBelow(p.below);
  }, []);

  const hide = useCallback(() => {
    const el = barRef.current;
    if (!el || !shown.current) return;
    shown.current = false;
    el.dataset.state = 'hidden';
    const x = el.style.getPropertyValue('--bar-x') || '0px', y = el.style.getPropertyValue('--bar-y') || '0px';
    el.style.transform = `translate3d(${x}, ${y}, 0) scale(0.96)`;
    setMenu(null);
  }, []);

  // Hidden while the view moves or the selection is dragged; shown again once it rests.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = () => {
      timer = null;
      if (!gestures.dragging) show();
    };
    const moved = () => {
      hide();
      if (timer) clearTimeout(timer);
      timer = setTimeout(settle, SETTLE_MS);
    };
    tileWork.moved.add(moved);
    const offDrag = gestures.onDragging(moved);
    scroller?.addEventListener('scroll', moved, { passive: true });
    window.addEventListener('resize', moved);
    window.visualViewport?.addEventListener('resize', moved);
    return () => {
      if (timer) clearTimeout(timer);
      tileWork.moved.delete(moved);
      offDrag();
      scroller?.removeEventListener('scroll', moved);
      window.removeEventListener('resize', moved);
      window.visualViewport?.removeEventListener('resize', moved);
    };
  }, [gestures, scroller, show, hide]);

  // A new or changed selection (drawn, moved, resized, rotated): placed after its layout.
  useLayoutEffect(() => {
    if (!gestures.dragging) show();
  }, [selectionKey, hasInk, show, gestures]);

  const run = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };
  const toggle = (m: Menu) => () => setMenu((cur) => (cur === m ? null : m));
  // It gives under the finger as the other bars do (elastic.ts).
  useElastic(pillRef);

  const menuSide = below ? 'top-full mt-2' : 'bottom-full mb-2';

  return (
    <div
      ref={barRef}
      data-selection-bar
      data-state="hidden"
      data-no-pan
      data-viewport-hole
      className="selection-bar fixed left-0 top-0 z-40"
      style={{ transform: 'translate3d(-9999px, 0, 0)' }}
    >
      <div ref={pillRef} className="relative glass-pill rounded-full h-[52px] px-1 flex items-center gap-0.5 text-gray-900 dark:text-gray-100">
        {hasInk && (
          <button onClick={toggle('convert')} className={`${BTN} ${menu === 'convert' ? 'glass-chosen' : IDLE}`} title="Convert" aria-label="Convert" aria-expanded={menu === 'convert'}>
            <Sparkles className="w-5 h-5" strokeWidth={1.75} />
          </button>
        )}
        {hasInk && (
          <button onClick={toggle('style')} className={`${BTN} ${menu === 'style' ? 'glass-chosen' : IDLE}`} title="Colour and style" aria-label="Colour and style" aria-expanded={menu === 'style'}>
            <Palette className="w-5 h-5" strokeWidth={1.75} />
          </button>
        )}
        <button onClick={run(actions.copy)} className={`${BTN} ${IDLE}`} title="Copy (paste it later, on any page)" aria-label="Copy">
          <ClipboardCopy className="w-5 h-5" strokeWidth={1.75} />
        </button>
        <button onClick={run(actions.duplicate)} className={`${BTN} ${IDLE}`} title="Duplicate" aria-label="Duplicate">
          <CopyPlus className="w-5 h-5" strokeWidth={1.75} />
        </button>
        <button onClick={run(actions.remove)} className={`${BTN} text-red-600 dark:text-red-400 hover:bg-red-500/10`} title="Delete" aria-label="Delete">
          <Trash2 className="w-5 h-5" strokeWidth={1.75} />
        </button>
        <div className="h-5 w-px bg-[rgba(128,128,128,0.22)] flex-shrink-0" />
        <button onClick={toggle('more')} className={`${BTN} ${menu === 'more' ? 'glass-chosen' : IDLE}`} title="More" aria-label="More" aria-expanded={menu === 'more'}>
          <MoreHorizontal className="w-5 h-5" strokeWidth={1.75} />
        </button>

        {menu === 'convert' && (
          <OnScreen data-ui-panel data-no-pan data-viewport-hole className={`absolute ${menuSide} left-1/2 -translate-x-1/2 z-50 glass-panel rounded-[20px] p-1.5 w-56 pop-enter text-gray-900 dark:text-gray-100`}>
            <button onClick={run(() => actions.convert('math'))} className={ROW} title="Transcribe handwriting to LaTeX math (Qwen4)">
              <Sparkles className="w-5 h-5" strokeWidth={1.75} /> LaTeX
            </button>
            <button onClick={run(() => actions.convert('text'))} className={ROW} title="Transcribe notes (text + math)">
              <FileText className="w-5 h-5" strokeWidth={1.75} /> Notes
            </button>
            <button onClick={run(() => actions.convert('tikz'))} className={ROW} title="Diagram → TikZ (Qwen4)">
              <Share2 className="w-5 h-5" strokeWidth={1.75} /> TikZ
            </button>
            <button onClick={run(actions.vectorize)} className={ROW} title="Convert ink geometry to TikZ offline (no AI)">
              <Wand2 className="w-4 h-4" strokeWidth={1.75} /> Vector (offline)
            </button>
            <button onClick={run(actions.snap)} className={ROW} title="Snap to shapes">
              <Shapes className="w-4 h-4" strokeWidth={1.75} /> Snap to shapes
            </button>
          </OnScreen>
        )}

        {menu === 'style' && (
          <OnScreen data-ui-panel data-no-pan data-viewport-hole className={`absolute ${menuSide} left-1/2 -translate-x-1/2 z-50 glass-panel rounded-[20px] p-3 w-64 pop-enter text-gray-900 dark:text-gray-100`}>
            <div className="flex items-center justify-between gap-1 mb-2">
              {COLOURS.map((c) => (
                <button key={c} onClick={() => actions.recolor(c)} className="w-9 h-9 rounded-full flex items-center justify-center glass-press" title="Recolour" aria-label={`Recolour ${c}`}>
                  <span className="w-7 h-7 rounded-full ring-2 ring-black/10 dark:ring-white/20" style={{ backgroundColor: c }} />
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between gap-1 mb-2">
              {LINE_STYLES.map((ls) => (
                <button key={ls.id} onClick={() => actions.restyle(ls.id)} className={`${BTN} ${IDLE}`} title={ls.label} aria-label={ls.label}>
                  <LineStyleIcon style={ls.id} width={20} />
                </button>
              ))}
            </div>
            <div className="text-[13px] font-semibold text-gray-500 dark:text-gray-400 mb-1 px-1">Fill closed shapes</div>
            <div className="flex items-center justify-between gap-1 mb-1">
              {FILL_OPTIONS.map((f) => (
                <button key={f.id} onClick={() => actions.fill(f.id)} className={`${BTN} ${IDLE}`} title={f.label} aria-label={f.label}>
                  <FillSwatch fill={f.id} color="#3B82F6" />
                </button>
              ))}
            </div>
            <button onClick={() => actions.toggleArrow()} className={ROW} title="Arrowhead on/off">
              <MoveUpRight className="w-4 h-4" strokeWidth={1.75} /> Arrowhead on/off
            </button>
          </OnScreen>
        )}

        {menu === 'more' && (
          <OnScreen data-ui-panel data-no-pan data-viewport-hole className={`absolute ${menuSide} right-0 z-50 glass-panel rounded-[20px] p-1.5 w-52 pop-enter text-gray-900 dark:text-gray-100`}>
            <button onClick={run(actions.cut)} className={ROW} title="Cut">
              <Scissors className="w-4 h-4" strokeWidth={1.75} /> Cut
            </button>
            <button onClick={run(actions.exportSvg)} className={ROW} title="Export as SVG">
              <Share className="w-4 h-4" strokeWidth={1.75} /> Export as SVG
            </button>
            <button onClick={run(actions.done)} className={ROW} title="Done">
              <X className="w-4 h-4" strokeWidth={1.75} /> Done
            </button>
          </OnScreen>
        )}
      </div>
    </div>
  );
};
