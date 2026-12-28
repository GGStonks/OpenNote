import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Eraser, Highlighter, Lasso, PenLine, Redo2, Spline, Undo2 } from 'lucide-react';
import { ToolType } from '../types';
import { ToolSettings } from './CanvasPage';
import { useBack } from '../services/backStack';
import { useGlass } from '../services/nativeGlass';

/** Room kept between the Pencil's tip and the palette, and between the palette and the screen (px). */
const ABOVE_TIP = 28;
const EDGE = 12;

const TOOLS: { id: ToolType; name: string; Icon: typeof PenLine }[] = [
  { id: 'pen', name: 'Pen', Icon: PenLine },
  { id: 'shape', name: 'Smart pen', Icon: Spline },
  { id: 'highlighter', name: 'Highlighter', Icon: Highlighter },
  { id: 'eraser', name: 'Eraser', Icon: Eraser },
  { id: 'lasso', name: 'Lasso', Icon: Lasso },
];
const INKS = ['#111827', '#FFFFFF', '#2563EB', '#DC2626', '#16A34A'];
const MARKERS = ['#FDE047', '#86EFAC', '#93C5FD', '#F9A8D4', '#FDBA74'];

/** The tool's colour and width, and the settings that hold them. */
const inkOf = (t: ToolSettings) =>
  t.tool === 'highlighter'
    ? { color: t.highlighterColor, width: t.highlighterWidth, key: 'highlighterColor' as const }
    : t.tool === 'shape'
      ? { color: t.shapeColor, width: t.shapeWidth, key: 'shapeColor' as const }
      : { color: t.penColor, width: t.penWidth, key: 'penColor' as const };

/**
 * The palette a squeeze (or a double tap, as chosen in the iPad's Settings > Apple Pencil) opens at
 * the Pencil's tip: the tools, the colours, undo. Writing beside it, or a choice, puts it away.
 */
export const PencilPalette: React.FC<{
  at: { x: number; y: number };
  tools: ToolSettings;
  setTools: (patch: Partial<ToolSettings>) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onClose: () => void;
}> = ({ at, tools, setTools, onUndo, onRedo, canUndo, canRedo, onClose }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useBack(true, onClose);
  useLayoutEffect(() => {
    const el = ref.current!;
    const w = el.offsetWidth, h = el.offsetHeight;
    const above = at.y - ABOVE_TIP - h;
    const top = above >= EDGE ? above : at.y + ABOVE_TIP;
    setPlace({
      left: Math.max(EDGE, Math.min(window.innerWidth - w - EDGE, at.x - w / 2)),
      top: Math.max(EDGE, Math.min(window.innerHeight - h - EDGE, top)),
    });
  }, [at]);
  useGlass(ref);
  useEffect(() => {
    // The touch goes on to the page: the pen writes at once.
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('pointerdown', away, true);
    return () => window.removeEventListener('pointerdown', away, true);
  }, [onClose]);

  const ink = inkOf(tools);
  const pick = (patch: Partial<ToolSettings>) => {
    setTools(patch);
    onClose();
  };
  const btn = 'w-10 h-10 flex-shrink-0 rounded-full flex items-center justify-center glass-press text-gray-700 dark:text-gray-200';
  const line = <span className="w-px h-5 mx-1 flex-shrink-0 bg-[rgba(128,128,128,0.3)]" />;
  return (
    <div
      ref={ref}
      data-pencil-palette
      data-glass
      data-no-pan
      data-viewport-hole
      role="toolbar"
      aria-label="Pencil palette"
      className="glass-pill fixed z-50 rounded-full p-[5px] flex items-center max-w-[calc(100vw-24px)] overflow-x-auto no-scrollbar select-none"
      style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}
    >
      {TOOLS.map(({ id, name, Icon }) => (
        <button key={id} title={name} aria-label={name} aria-pressed={tools.tool === id} onClick={() => pick({ tool: id })} className={`${btn} ${tools.tool === id ? 'glass-chosen' : ''}`}>
          <Icon className="w-5 h-5" strokeWidth={1.75} />
        </button>
      ))}
      {line}
      {(tools.tool === 'highlighter' ? MARKERS : INKS).map((c) => (
        <button
          key={c}
          aria-label={`Colour ${c}`}
          aria-pressed={ink.color.toLowerCase() === c.toLowerCase()}
          // With the eraser or the lasso in hand a colour means writing in it.
          onClick={() => pick(tools.tool === 'shape' || tools.tool === 'highlighter' ? { [ink.key]: c } : { tool: 'pen', penColor: c })}
          className="w-9 h-10 flex-shrink-0 flex items-center justify-center glass-press"
        >
          <span
            className={`w-6 h-6 rounded-full border border-black/20 dark:border-white/40 ${ink.color.toLowerCase() === c.toLowerCase() ? 'ring-2 ring-offset-2 ring-blue-500 ring-offset-transparent' : ''}`}
            style={{ backgroundColor: c }}
          />
        </button>
      ))}
      {line}
      <button title="Undo" aria-label="Undo" disabled={!canUndo} onClick={onUndo} className={`${btn} disabled:opacity-30`}>
        <Undo2 className="w-5 h-5" strokeWidth={1.75} />
      </button>
      <button title="Redo" aria-label="Redo" disabled={!canRedo} onClick={onRedo} className={`${btn} disabled:opacity-30`}>
        <Redo2 className="w-5 h-5" strokeWidth={1.75} />
      </button>
    </div>
  );
};

/**
 * Where a hovering Pencil will write, in the colour and width it will write with (the eraser shows
 * its own ring, CanvasPage). Only over the paper, never for a mouse, and not when the iPad's
 * Settings > Apple Pencil turn hover previews off (`pencilHover`).
 */
export const PencilTip: React.FC<{ tools: ToolSettings }> = ({ tools }) => {
  const ref = useRef<HTMLDivElement>(null);
  const shows = tools.tool === 'pen' || tools.tool === 'highlighter' || tools.tool === 'shape';
  const { color, width } = inkOf(tools);
  useEffect(() => {
    if (!shows || window.OpenNoteNative?.pencilHover === false) return;
    const el = ref.current!;
    const hide = () => {
      el.style.opacity = '0';
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType !== 'pen') return;
      const paper = (e.target as Element).closest?.<HTMLElement>('[data-ink-input]');
      if (e.buttons !== 0 || e.pressure > 0 || !paper) return hide();
      const d = Math.max(3, (width * paper.getBoundingClientRect().width) / Number(paper.dataset.inkInput));
      el.style.width = el.style.height = `${d}px`;
      el.style.transform = `translate(${e.clientX - d / 2}px, ${e.clientY - d / 2}px)`;
      el.style.opacity = tools.tool === 'highlighter' ? '0.45' : '0.8';
    };
    // The Pencil taken away sends no more moves: WebKit then reports it leaving the page.
    const all: [string, EventListener][] = [['pointermove', move as EventListener], ['pointerdown', hide], ['pointerout', ((e: PointerEvent) => !e.relatedTarget && hide()) as EventListener], ['blur', hide]];
    all.forEach(([n, f]) => window.addEventListener(n, f, true));
    return () => {
      hide();
      all.forEach(([n, f]) => window.removeEventListener(n, f, true));
    };
  }, [shows, tools.tool, width]);
  return (
    <div
      ref={ref}
      data-pencil-tip
      aria-hidden
      className="fixed left-0 top-0 z-20 rounded-full pointer-events-none opacity-0 shadow-[0_0_0_0.5px_rgba(128,128,128,0.7)]"
      style={{ backgroundColor: color }}
    />
  );
};
