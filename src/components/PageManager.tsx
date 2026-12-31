import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CloseButton } from './CloseButton';
import { BTN_SECONDARY, GLASS } from './look';
import { Bookmark, CheckCircle2, Circle, ClipboardCopy, ClipboardPaste, CopyPlus, GripVertical, MoreHorizontal, Palette, Plus, Scissors, Trash2 } from 'lucide-react';
import { NoteDocument, NotePage } from '../types';
import { SetupPatch, hasOwnSetup } from '../editor/pageSetup';
import { SheetBox, SurfaceLayout, sheetSlice } from '../editor/sheets';
import { useBack } from '../services/backStack';
import { PageThumb } from './NoteThumb';
import { PaperPicker, PaperValues } from './PaperPicker';

interface PageManagerProps {
  doc: NoteDocument;
  layout: SurfaceLayout;
  currentPage: number;
  selected: ReadonlySet<string>;
  setSelected: (s: ReadonlySet<string>) => void;
  onJump: (index: number) => void;
  onMove: (ids: ReadonlySet<string>, to: number) => void;
  onDelete: (ids: ReadonlySet<string>) => void;
  onDuplicate: (ids: ReadonlySet<string>) => void;
  onCopy: (ids: ReadonlySet<string>) => void;
  onCut: (ids: ReadonlySet<string>) => void;
  onPaste: () => void;
  canPaste: boolean;
  onSetup: (ids: ReadonlySet<string>, patch: SetupPatch | 'reset') => void;
  onBookmark: (ids: ReadonlySet<string>, on: boolean) => void;
  onAddPage: () => void;
  onClose: () => void;
  /** Closed, on its way off the screen. */
  leaving: boolean;
}

const THUMB_W = 176;
const THUMB_MAX_H = 228;
/** Under a page's picture: its number. Between rows. */
const LABEL_H = 24;
const ROW_GAP = 14;
/** The list's padding. */
const LIST_PAD = 14;
/** Rows kept ready beyond the list's edges (px): a flick shows pages, not blanks. */
const AHEAD = 320;
const THUMB_THROTTLE_MS = 350;

function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const lastAt = useRef(0);
  useEffect(() => {
    const wait = lastAt.current + ms - performance.now();
    if (wait <= 0) {
      lastAt.current = performance.now();
      setShown(value);
      return;
    }
    const id = setTimeout(() => {
      lastAt.current = performance.now();
      setShown(value);
    }, wait);
    return () => clearTimeout(id);
  }, [value, ms]);
  return shown;
}

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 768 : false));
  useEffect(() => {
    const onResize = () => setMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return mobile;
}

/** The page's scale in the panel. */
const thumbScale = (box: SheetBox, maxW: number) => Math.min(maxW / box.width, THUMB_MAX_H / box.height);

const same = <T,>(a: readonly T[] | undefined, b: readonly T[] | undefined) => a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * One page of the open note. `near`: what the note holds around the rows shown. The page is the one
 * drawn before while nothing on it changed: a stroke elsewhere draws nothing here again.
 */
const LiveThumb: React.FC<{ near: NotePage; box: SheetBox; root: Element | null; maxW: number }> = ({ near, box, root, maxW }) => {
  const held = useRef<NotePage | null>(null);
  const page = useMemo(() => {
    const now = sheetSlice(near, box), was = held.current;
    if (was && same(was.strokes, now.strokes) && same(was.latexBlocks, now.latexBlocks) && same(was.textBlocks, now.textBlocks) && same(was.imageBlocks, now.imageBlocks)) return was;
    return (held.current = now);
  }, [near, box]);
  const offset = useMemo(() => ({ x: -box.left, y: -box.top }), [box.left, box.top]);
  return (
    <PageThumb
      page={page}
      offset={offset}
      width={box.width}
      height={box.height}
      paperStyle={box.paperStyle}
      paperColor={box.paperColor}
      patternColor={box.patternColor}
      pdf={box.pdf}
      scale={thumbScale(box, maxW)}
      root={root}
    />
  );
};

const BAR_BTN = 'flex-1 min-w-0 h-[52px] flex flex-col items-center justify-center gap-0.5 rounded-[14px] text-[11px] font-medium transition active:scale-95 disabled:opacity-35 disabled:active:scale-100 hover:bg-black/5 dark:hover:bg-white/10';
const MENU_ROW = 'w-full h-11 px-4 flex items-center justify-between gap-3 text-[15px] text-left disabled:opacity-35 active:bg-black/5 dark:active:bg-white/10';

export const PageManager: React.FC<PageManagerProps> = (p) => {
  const { doc, layout, selected, setSelected } = p;
  const pages = doc.sheets;
  const isMobile = useIsMobile();
  const surface = useThrottled(doc.pages[0], THUMB_THROTTLE_MS);
  const [selectMode, setSelectMode] = useState(false);
  const [onlyMarked, setOnlyMarked] = useState(false);
  const [paperOpen, setPaperOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useBack(moreOpen, () => setMoreOpen(false));
  const listRef = useRef<HTMLDivElement>(null);
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const anchor = useRef<string | null>(null);

  const setups = layout.sheets;
  const count = selected.size;

  // Where each page's row is, worked out rather than laid out: only the rows near the list's window
  // are in the DOM. A long note's pages all there made each stroke and each scroll the browser's
  // work for every one of them.
  const maxW = isMobile ? 150 : THUMB_W;
  const cols = isMobile ? 2 : 1;
  const rows = useMemo(() => {
    const at: { i: number; top: number; h: number; col: number }[] = [];
    let y = 0, line: number[] = [];
    const flush = () => {
      if (!line.length) return;
      const h = Math.max(...line.map((i) => setups[i].height * thumbScale(setups[i], maxW))) + LABEL_H;
      line.forEach((i, col) => at.push({ i, top: y, h, col }));
      y += h + ROW_GAP;
      line = [];
    };
    pages.forEach((pg, i) => {
      if (!setups[i] || (onlyMarked && !pg.bookmarked)) return;
      line.push(i);
      if (line.length === cols) flush();
    });
    flush();
    return { at, height: y };
  }, [pages, setups, onlyMarked, maxW, cols]);
  /** The rows shown: from, to (indices in `rows.at`). */
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const measure = () => {
    const list = listRef.current;
    if (!list) return;
    const y0 = list.scrollTop - AHEAD, y1 = list.scrollTop + list.clientHeight + AHEAD;
    // The first row ending below the window's top; rows go down the list in order.
    let a = 0, b = rows.at.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (rows.at[m].top + rows.at[m].h < y0) a = m + 1;
      else b = m;
    }
    let end = a;
    while (end < rows.at.length && rows.at[end].top <= y1) end++;
    setRange((r) => (r[0] === a && r[1] === end ? r : [a, end]));
  };
  useLayoutEffect(() => {
    const row = rows.at.find((r) => r.i === p.currentPage), list = listRef.current;
    if (row && list && (row.top < list.scrollTop || row.top + row.h > list.scrollTop + list.clientHeight)) list.scrollTop = row.top - (list.clientHeight - row.h) / 2;
    measure();
  }, [p.currentPage]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(measure, [rows, listEl]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!listEl) return;
    const ro = new ResizeObserver(() => measureRef.current());
    ro.observe(listEl);
    return () => ro.disconnect();
  }, [listEl]);
  const measureRef = useRef(measure);
  measureRef.current = measure;
  const shown = rows.at.slice(range[0], range[1]);
  const near = useMemo(() => {
    const boxes = shown.map((r) => setups[r.i]);
    if (!boxes.length) return null;
    const top = Math.min(...boxes.map((b) => b.top)), bottom = Math.max(...boxes.map((b) => b.top + b.height));
    return sheetSlice(surface, { ...boxes[0], top, height: bottom - top });
  }, [surface, rows, range]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!count) setPaperOpen(false);
  }, [count]);

  const onTap = (e: React.MouseEvent, index: number) => {
    const id = pages[index].id;
    if (e.shiftKey && anchor.current) {
      const a = pages.findIndex((pg) => pg.id === anchor.current);
      if (a >= 0) {
        const [lo, hi] = a < index ? [a, index] : [index, a];
        setSelected(new Set(pages.slice(lo, hi + 1).map((pg) => pg.id)));
        return;
      }
    }
    anchor.current = id;
    if (selectMode || e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setSelected(next);
      return;
    }
    setSelected(new Set([id]));
    p.onJump(index);
    if (isMobile) p.onClose();
  };

  // ---------------------------------------------------------------------------- drag & drop
  const [drag, setDrag] = useState<{ ids: ReadonlySet<string>; x: number; y: number; to: number } | null>(null);
  const dragRef = useRef<{ id: string; ids: ReadonlySet<string>; pointerId: number; startY: number; started: boolean; to: number; x: number; y: number } | null>(null);
  const autoScroll = useRef<number | null>(null);
  const autoScrollAt = useRef<number | null>(null);

  const dropIndex = (clientY: number) => {
    const list = listRef.current;
    if (!list) return pages.length;
    const y = clientY - list.getBoundingClientRect().top + list.scrollTop - LIST_PAD;
    return rows.at.find((r) => y < r.top + r.h / 2)?.i ?? pages.length;
  };

  const stopAutoScroll = () => {
    if (autoScroll.current !== null) cancelAnimationFrame(autoScroll.current);
    autoScroll.current = null;
    autoScrollAt.current = null;
  };

  const runAutoScroll = (now: number) => {
    const list = listRef.current, d = dragRef.current;
    autoScroll.current = null;
    if (!list || !d?.started) return;
    const frames = autoScrollAt.current === null ? 1 : Math.min(2, (now - autoScrollAt.current) / (1000 / 60));
    autoScrollAt.current = now;
    const r = list.getBoundingClientRect();
    const edge = 48;
    const v = (d.y < r.top + edge ? -(r.top + edge - d.y) / 3 : d.y > r.bottom - edge ? (d.y - (r.bottom - edge)) / 3 : 0) * frames;
    if (v) {
      list.scrollTop += v;
      d.to = dropIndex(d.y);
      setDrag({ ids: d.ids, x: d.x, y: d.y, to: d.to });
    }
    autoScroll.current = requestAnimationFrame(runAutoScroll);
  };

  const beginDrag = (e: React.PointerEvent, id: string, immediate: boolean) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const ids = selected.has(id) ? selected : new Set([id]);
    dragRef.current = { id, ids, pointerId: e.pointerId, startY: e.clientY, started: false, to: -1, x: e.clientX, y: e.clientY };
    if (immediate) {
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      dragRef.current.started = true;
      dragRef.current.to = dropIndex(e.clientY);
      setDrag({ ids, x: e.clientX, y: e.clientY, to: dragRef.current.to });
      runAutoScroll(performance.now());
    }
  };

  const suppressClick = useRef(false);

  const moveDrag = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    d.x = e.clientX;
    d.y = e.clientY;
    if (!d.started) {
      if (Math.abs(e.clientY - d.startY) < 6) return;
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      d.started = true;
      suppressClick.current = true;
      runAutoScroll(performance.now());
    }
    d.to = dropIndex(e.clientY);
    setDrag({ ids: d.ids, x: d.x, y: d.y, to: d.to });
  };

  const endDrag = (e: React.PointerEvent, cancel = false) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    stopAutoScroll();
    dragRef.current = null;
    const was = d.started;
    setDrag(null);
    if (was && !cancel && d.to >= 0) p.onMove(d.ids, d.to);
    setTimeout(() => {
      suppressClick.current = false;
    }, 50);
  };

  const allMarked = count > 0 && pages.every((pg) => !selected.has(pg.id) || pg.bookmarked);
  const anyOwn = (doc.sheets ?? []).some((s) => selected.has(s.id) && hasOwnSetup(s));
  const paperValue: PaperValues = {
    paperStyle: setups.find((s) => selected.has(s.id))?.paperStyle ?? doc.paperStyle,
    paperColor: setups.find((s) => selected.has(s.id))?.paperColor ?? doc.paperColor,
    patternColor: setups.find((s) => selected.has(s.id))?.patternColor ?? doc.patternColor ?? null,
    size: setups.find((s) => selected.has(s.id))?.size ?? 'letter',
    orientation: setups.find((s) => selected.has(s.id))?.orientation ?? 'portrait',
  };

  const dragLabel = drag ? (drag.ids.size > 1 ? `${drag.ids.size} pages` : `Page ${pages.findIndex((pg) => drag.ids.has(pg.id)) + 1}`) : '';

  const containerClasses = isMobile
    ? 'fixed bottom-0 left-0 right-0 max-h-[72vh] glass-panel rounded-t-[34px] shadow-2xl z-50 flex flex-col overflow-hidden text-gray-900 dark:text-gray-100'
    : 'h-[calc(100%-24px)] my-3 mr-3 w-72 glass-panel rounded-[28px] overflow-hidden flex flex-col select-none text-gray-900 dark:text-gray-100';

  return (
    <aside data-cutout-clear className={`${containerClasses} ${isMobile ? 'sheet' : 'panel'}-${p.leaving ? 'leave' : 'enter'}`} data-no-pan data-viewport-hole>
      {/* Mobile top pill drag handle */}
      {isMobile && (
        <div className="w-9 h-[5px] bg-gray-300 dark:bg-white/25 rounded-full mx-auto mt-2 flex-shrink-0" />
      )}

      {/* Header */}
      <div className="flex-shrink-0 flex items-center gap-1 pl-4 pr-4 h-14">
        <div data-pages-count className="font-semibold text-[17px] truncate flex-1">
          {count > 1 ? `${count} selected` : `${pages.length} page${pages.length === 1 ? '' : 's'}`}
        </div>
        {selectMode && (
          <button
            onClick={() => setSelected(count === pages.length ? new Set() : new Set(pages.map((pg) => pg.id)))}
            className={`${GLASS} h-10 px-3 text-[15px] font-medium !text-blue-600 dark:!text-blue-400`}
          >
            {count === pages.length ? 'None' : 'All'}
          </button>
        )}
        <button
          onClick={() => {
            if (selectMode && count > 1) setSelected(new Set([pages[p.currentPage]?.id].filter(Boolean) as string[]));
            setSelectMode(!selectMode);
          }}
          className={`${GLASS} h-10 px-3 text-[15px] !text-blue-600 dark:!text-blue-400 ${selectMode ? 'font-semibold' : 'font-medium'}`}
        >
          {selectMode ? 'Done' : 'Select'}
        </button>
        {/* While choosing pages the count needs its room: the filter stays only where it is on. */}
        {(!selectMode || onlyMarked) && <button
          onClick={() => setOnlyMarked(!onlyMarked)}
          aria-pressed={onlyMarked}
          className={`${GLASS} w-10 h-10 ${onlyMarked ? '!text-red-600 dark:!text-red-400' : ''}`}
          title={onlyMarked ? 'Show all pages' : 'Show bookmarked pages only'}
        >
          <Bookmark className="w-5 h-5" strokeWidth={1.75} fill={onlyMarked ? 'currentColor' : 'none'} />
        </button>}
        <CloseButton onClick={p.onClose} />
      </div>

      {onlyMarked && !pages.some((pg) => pg.bookmarked) && (
        <div className="px-4 py-8 text-[13px] text-gray-500 dark:text-gray-400 text-center leading-snug">
          No bookmarked pages in this note.
        </div>
      )}

      {/* The pages: only the rows near the list's window are in the DOM (`rows`). */}
      <div
        ref={(el) => {
          listRef.current = el;
          if (el !== listEl) setListEl(el);
        }}
        onScroll={measure}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain no-scrollbar"
        style={{ touchAction: drag ? 'none' : 'pan-y', padding: LIST_PAD }}
      >
        <div className="relative" style={{ height: rows.height }}>
          {drag && (
            <div
              className="absolute inset-x-2 h-1 rounded-full bg-blue-500 z-10"
              style={{ top: (rows.at.find((r) => r.i >= drag.to)?.top ?? rows.height) - ROW_GAP / 2 - 2 }}
            />
          )}
          {/* The row held by a drag stays: it has the pointer. */}
          {rows.at.map((r, k) => {
            const pg = pages[r.i];
            if ((k < range[0] || k >= range[1]) && dragRef.current?.id !== pg.id) return null;
            const i = r.i, setup = setups[i];
            const isSel = selected.has(pg.id), isCur = i === p.currentPage;
            return (
              <div
                key={pg.id}
                data-page-row={i}
                className={`absolute flex flex-col items-center ${drag?.ids.has(pg.id) ? 'opacity-40' : ''}`}
                style={{ top: r.top, height: r.h, width: `${100 / cols}%`, left: `${(100 * r.col) / cols}%` }}
                onPointerDown={(e) => e.pointerType === 'mouse' && beginDrag(e, pg.id, false)}
                onPointerMove={moveDrag}
                onPointerUp={(e) => endDrag(e)}
                onPointerCancel={(e) => endDrag(e, true)}
                onClick={(e) => !suppressClick.current && onTap(e, i)}
              >
                <div
                  className={`relative rounded-[10px] overflow-hidden cursor-pointer ${
                    isSel ? 'ring-[3px] ring-blue-500' : isCur ? 'ring-2 ring-blue-400 dark:ring-blue-600' : 'ring-1 ring-black/10 dark:ring-white/10'
                  }`}
                >
                  {near && <LiveThumb near={near} box={setup} root={listEl} maxW={maxW} />}
                  {pg.bookmarked && (
                    <svg className="absolute right-2 top-0 pointer-events-none" width="12" height="18" viewBox="0 0 22 34">
                      <path d="M0 0h22v34l-11-8-11 8z" fill="#E5484D" />
                    </svg>
                  )}
                  {(selectMode || count > 1) && (
                    <span className="absolute right-1.5 bottom-1.5 text-blue-600 bg-white rounded-full">
                      {isSel ? <CheckCircle2 className="w-6 h-6" strokeWidth={1.75} /> : <Circle className="w-6 h-6 text-gray-400" strokeWidth={1.75} />}
                    </span>
                  )}
                  <span
                    className="absolute left-0 top-0 p-2.5 text-[#636366] bg-white/90 rounded-br-[14px] cursor-grab active:cursor-grabbing"
                    style={{ touchAction: 'none' }}
                    title="Drag to reorder page"
                    onPointerDown={(e) => beginDrag(e, pg.id, true)}
                    onPointerMove={moveDrag}
                    onPointerUp={(e) => endDrag(e)}
                    onPointerCancel={(e) => endDrag(e, true)}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <GripVertical className="w-4 h-4" strokeWidth={1.75} />
                  </span>
                </div>
                <div className={`text-[13px] leading-[18px] mt-1.5 tabular-nums whitespace-nowrap ${isCur ? 'font-semibold text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400'}`}>
                  {i + 1}
                  {setup.orientation === 'landscape' || setup.size !== 'letter' ? (
                    <span className="font-normal opacity-70"> · {setup.size.toUpperCase()}{setup.orientation === 'landscape' ? ' ↔' : ''}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <button onClick={p.onAddPage} className={`${BTN_SECONDARY} w-full !text-blue-600 dark:!text-blue-400`}>
          <Plus className="w-5 h-5" strokeWidth={1.75} /> Add page
        </button>
      </div>

      {/* Paper Inspector Drawer inside Page Manager */}
      {paperOpen && count > 0 && (
        <div className="max-h-[50%] overflow-y-auto border-t border-gray-200/60 dark:border-white/10 bg-ui-panel p-3 no-scrollbar pop-enter">
          <div className="flex items-center mb-2">
            <div className="text-[15px] font-semibold flex-1">
              Paper of {count > 1 ? `${count} pages` : `page ${pages.findIndex((pg) => selected.has(pg.id)) + 1}`}
            </div>
            <CloseButton onClick={() => setPaperOpen(false)} />
          </div>
          <PaperPicker value={paperValue} onChange={(patch) => p.onSetup(selected, patch)} />
          <button
            disabled={!anyOwn}
            onClick={() => p.onSetup(selected, 'reset')}
            className={`${BTN_SECONDARY} mt-3 w-full`}
          >
            Reset to the note's paper
          </button>
        </div>
      )}

      {/* What to do with the chosen pages: said in words, the clipboard behind More. */}
      <div className="relative flex items-stretch px-2 pt-1.5 border-t border-gray-200/60 dark:border-white/10 pb-[calc(8px+var(--sa-bottom))]">
        <button disabled={!count} onClick={() => setPaperOpen(!paperOpen)} className={`${BAR_BTN} ${paperOpen ? 'glass-chosen' : ''}`} title="Paper of selected pages">
          <Palette className="w-[22px] h-[22px]" strokeWidth={1.75} />
          Paper
        </button>
        <button disabled={!count} onClick={() => p.onBookmark(selected, !allMarked)} className={BAR_BTN} title={allMarked ? 'Remove bookmark' : 'Bookmark'}>
          <Bookmark className="w-[22px] h-[22px]" strokeWidth={1.75} fill={allMarked ? 'currentColor' : 'none'} />
          Bookmark
        </button>
        <button disabled={!count} onClick={() => p.onDelete(selected)} className={`${BAR_BTN} text-red-600 dark:text-red-400`} title="Delete pages">
          <Trash2 className="w-[22px] h-[22px]" strokeWidth={1.75} />
          Delete
        </button>
        <button onClick={() => setMoreOpen(!moreOpen)} aria-expanded={moreOpen} className={`${BAR_BTN} ${moreOpen ? 'glass-chosen' : ''}`} title="More">
          <MoreHorizontal className="w-[22px] h-[22px]" strokeWidth={1.75} />
          More
        </button>
        {moreOpen && (
          <>
            <div className="fixed inset-0 z-10" onClick={() => setMoreOpen(false)} />
            <div className="absolute z-20 right-2 bottom-full mb-2 w-52 glass-panel rounded-[22px] py-1.5 pop-enter origin-bottom-right" onClick={() => setMoreOpen(false)}>
              <button disabled={!count} onClick={() => p.onDuplicate(selected)} className={MENU_ROW}>
                Duplicate <CopyPlus className="w-5 h-5" strokeWidth={1.75} />
              </button>
              <button disabled={!count} onClick={() => p.onCopy(selected)} className={MENU_ROW}>
                Copy <ClipboardCopy className="w-5 h-5" strokeWidth={1.75} />
              </button>
              <button disabled={!count} onClick={() => p.onCut(selected)} className={MENU_ROW}>
                Cut <Scissors className="w-5 h-5" strokeWidth={1.75} />
              </button>
              <button disabled={!p.canPaste} onClick={p.onPaste} className={MENU_ROW}>
                Paste after <ClipboardPaste className="w-5 h-5" strokeWidth={1.75} />
              </button>
            </div>
          </>
        )}
      </div>

      {drag && (
        <div className="fixed z-[80] pointer-events-none px-3 py-1.5 rounded-full bg-blue-600 text-white text-xs font-semibold shadow-xl" style={{ left: drag.x + 16, top: drag.y - 12 }}>
          {dragLabel}
        </div>
      )}
    </aside>
  );
};
