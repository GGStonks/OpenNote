import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Switch } from './Switch';
import {
  Undo2, Redo2, PenLine, Highlighter, Eraser, Lasso, Type, Hand, Share, Settings, ChevronLeft, Plus,
  LayoutTemplate, Sparkles, Image as ImageIcon, Sigma, Shapes, Trash2, Copy, MoreHorizontal,
  Spline, Slash, Square, Circle, Dot, Pointer, PointerOff, ClipboardPaste, PanelLeft, FileText,
  Bookmark, Cast, Eye, Search, MoveUpRight, Sliders, Check, Wand2
} from 'lucide-react';
import { EraserMode, FillType, PenStyle, ShapeMode, ToolType, LineStyle } from '../types';
import { LINE_STYLES, LineStylePicker } from './LineStyles';
import { SetupPatch } from '../editor/pageSetup';
import { PaperPicker, PaperValues } from './PaperPicker';
import { ToolSettings } from './CanvasPage';
import { ColorPicker } from './ColorPicker';
import { OnScreen } from './onScreen';
import { useBack } from '../services/backStack';
import { MirrorPopover } from './MirrorPopover';
import { DockEdge, DockExtra, DockFrame, DockGrabber, DockPrefs } from './ToolDock';
import { useGlass } from '../services/nativeGlass';

const PEN_COLORS = ['#111827', '#2563EB', '#DC2626', '#16A34A', '#EA580C', '#9333EA', '#4B5563', '#0D9488', '#FFFFFF'];
const HIGHLIGHTER_COLORS = ['#FDE047', '#86EFAC', '#93C5FD', '#F9A8D4', '#C4B5FD', '#FDBA74'];

export const FILL_OPTIONS: { id: FillType; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'solid', label: 'Solid' },
  { id: 'northEast', label: '////' },
  { id: 'northWest', label: '\\\\' },
  { id: 'crosshatch', label: 'Cross' },
  { id: 'hole', label: 'Hole' },
];

const SHAPE_MODES: { id: ShapeMode; label: string; icon: React.ReactNode }[] = [
  { id: 'curve', label: 'Curve', icon: <Spline className="w-5 h-5" strokeWidth={1.75} /> },
  { id: 'line', label: 'Line', icon: <Slash className="w-5 h-5" strokeWidth={1.75} /> },
  { id: 'rectangle', label: 'Rectangle', icon: <Square className="w-5 h-5" strokeWidth={1.75} /> },
  { id: 'ellipse', label: 'Ellipse', icon: <Circle className="w-5 h-5" strokeWidth={1.75} /> },
  { id: 'point', label: 'Point', icon: <Dot className="w-5 h-5" strokeWidth={1.75} /> },
];

/** Live interactive nib preview */
export const NibPreview: React.FC<{
  color: string;
  width: number;
  opacity?: number;
  style?: LineStyle;
}> = ({ color, width, opacity = 1, style = 'solid' }) => {
  const dashArray =
    style === 'dashed' ? '10 6' :
    style === 'dotted' ? '3 5' :
    style === 'dashdot' ? '12 5 3 5' :
    style === 'longdash' ? '20 7' : undefined;

  return (
    <div className="w-full h-11 rounded-2xl bg-gray-100/80 dark:bg-white/5 border border-gray-200/50 dark:border-white/5 flex items-center justify-center px-4 overflow-hidden mb-3">
      <svg className="w-full h-8 overflow-visible" viewBox="0 0 240 32">
        <path
          d="M 20 16 Q 80 4, 120 16 T 220 16"
          fill="none"
          stroke={color.toUpperCase() === '#FFFFFF' ? '#9CA3AF' : color}
          strokeWidth={Math.max(1, Math.min(24, width))}
          strokeOpacity={opacity}
          strokeLinecap="round"
          strokeDasharray={dashArray}
        />
      </svg>
    </div>
  );
};

export const FillSwatch: React.FC<{ fill: FillType; color: string }> = ({ fill, color }) => {
  const id = `sw-${fill}`;
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" className="flex-shrink-0">
      <defs>
        <clipPath id={id}>
          <rect x="2" y="2" width="16" height="16" rx="4" />
        </clipPath>
      </defs>
      {fill === 'solid' && <rect x="2" y="2" width="16" height="16" rx="4" fill={color} fillOpacity="0.35" />}
      {(fill === 'northEast' || fill === 'northWest' || fill === 'crosshatch') && (
        <g clipPath={`url(#${id})`} stroke={color} strokeWidth="1.2" strokeOpacity="0.8">
          {[-16, -10, -4, 2, 8, 14, 20].map((x) => (
            <g key={x}>
              {fill !== 'northWest' && <line x1={x} y1="20" x2={x + 20} y2="0" />}
              {fill !== 'northEast' && <line x1={x} y1="0" x2={x + 20} y2="20" />}
            </g>
          ))}
        </g>
      )}
      <rect x="2" y="2" width="16" height="16" rx="4" fill="none" stroke={color} strokeWidth="1.4" strokeDasharray={fill === 'hole' ? '2.5 2' : undefined} />
      {fill === 'none' && <line x1="5" y1="15" x2="15" y2="5" stroke={color} strokeWidth="1.2" />}
    </svg>
  );
};

export interface ToolbarProps {
  tools: ToolSettings;
  setTools: (patch: Partial<ToolSettings>) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  title: string;
  setTitle: (t: string) => void;
  paper: PaperValues;
  setPaper: (patch: SetupPatch) => void;
  pagesOpen: boolean;
  onTogglePages: () => void;
  onBack: () => void;
  onConvertPage: () => void;
  onExport: () => void;
  onSettings: () => void;
  onDuplicatePage: () => void;
  pageBookmarked: boolean;
  onToggleBookmark: () => void;
  onDeletePage: () => void;
  onInsertLatex: () => void;
  onInsertImage: (file: File) => void;
  onInsertPdf: (file: File) => void;
  onPaste?: () => void;
  currentPage: number;
  totalPages: number;
  audioSlot: React.ReactNode;
  onOpenMirror?: () => void;
  isMirrorActive?: boolean;
  onOpenCommandPalette?: () => void;
  zenMode?: boolean;
  onToggleZen?: () => void;
  dock: DockPrefs;
  onDock: (patch: Partial<DockPrefs>) => void;
  cleanPresentation?: boolean;
  onToggleCleanPresentation?: (clean: boolean) => void;
  adaptDarkPaper?: boolean;
  onToggleAdaptDarkPaper?: (adapt: boolean) => void;
  /** Changes when something else (the command palette) asks for the paper panel. */
  openPaperSignal?: number;
}

/**
 * The tool strip scrolls when the screen is narrower than its tools (phones upright): its ends fade
 * where more tools lie beyond them, and the chosen tool is scrolled into view.
 */
function useScrollStrip(vertical: boolean, activeKey: string) {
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

function usePopover() {
  const [open, setOpen] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useBack(!!open, () => setOpen(null));
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [open]);
  return { open, setOpen, ref };
}

const ToolDockButton: React.FC<{
  active: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ active, title, onClick, children }) => (
  <button
    onClick={onClick}
    title={title}
    aria-label={title}
    aria-pressed={active}
    data-active={active || undefined}
    className={`flex-shrink-0 min-w-[40px] min-h-[40px] h-10 w-10 sm:h-[46px] sm:w-[46px] sm:[&>svg]:w-[22px] sm:[&>svg]:h-[22px] rounded-full flex items-center justify-center relative glass-press ${
      active ? 'glass-chosen' : 'text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10'
    }`}
  >
    {children}
  </button>
);

const DockPopover: React.FC<{
  position?: DockEdge;
  children: React.ReactNode;
}> = ({ position = 'bottom', children }) => {
  const positionClass =
    position === 'left'
      ? 'left-full top-0 ml-3'
      : position === 'right'
      ? 'right-full top-0 mr-3'
      : 'bottom-full left-1/2 -translate-x-1/2 mb-3';

  return (
    <OnScreen
      data-ui-panel
      data-no-pan
      data-viewport-hole
      className={`absolute z-50 glass-panel rounded-[20px] p-4 w-80 max-w-[calc(100vw-24px)] max-h-[calc(100dvh-120px)] overscroll-contain overflow-y-auto no-scrollbar pop-enter text-gray-900 dark:text-gray-100 ${positionClass}`}
    >
      {children}
    </OnScreen>
  );
};

const HeaderPopover: React.FC<{
  align?: 'left' | 'right';
  children: React.ReactNode;
}> = ({ align = 'right', children }) => (
  <OnScreen
    data-ui-panel
    data-no-pan
    data-viewport-hole
    className={`absolute top-full mt-2 z-50 glass-panel rounded-[20px] p-4 w-80 max-w-[calc(100vw-24px)] max-h-[calc(100dvh-90px)] overscroll-contain overflow-y-auto no-scrollbar pop-enter text-gray-900 dark:text-gray-100 ${
      align === 'right' ? 'right-0' : 'left-0'
    }`}
  >
    {children}
  </OnScreen>
);

const Label: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="text-[13px] font-semibold text-gray-500 dark:text-gray-400 mb-2 mt-1.5">{children}</div>
);

const LevelControl: React.FC<{
  value: number;
  min: number;
  max: number;
  log?: boolean;
  onChange: (v: number) => void;
  label: string;
}> = ({ value, min, max, log = true, onChange, label }) => {
  const toLevel = (v: number) =>
    Math.round(1 + 99 * (log ? Math.log(Math.max(min, Math.min(max, v)) / min) / Math.log(max / min) : (Math.max(min, Math.min(max, v)) - min) / (max - min)));
  const fromLevel = (l: number) => (log ? min * Math.pow(max / min, (l - 1) / 99) : min + ((l - 1) / 99) * (max - min));
  const level = toLevel(value);
  const [draft, setDraft] = useState(String(level));
  useEffect(() => setDraft(String(level)), [level]);
  const set = (l: number) => onChange(fromLevel(Math.max(1, Math.min(100, Math.round(l)))));

  return (
    <div className="flex items-center gap-3 mb-2">
      <input
        type="range"
        min={1}
        max={100}
        step={1}
        value={level}
        onChange={(e) => set(+e.target.value)}
        className="flex-1 accent-blue-600"
        aria-label={label}
      />
      <input
        type="number"
        inputMode="numeric"
        min={1}
        max={100}
        value={draft}
        aria-label={`${label} (1-100)`}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== '' && Number.isFinite(n) && n >= 1 && n <= 100) set(n);
        }}
        onBlur={() => setDraft(String(level))}
        className="w-16 text-center text-sm rounded-xl border border-gray-200 dark:border-white/10 bg-white/80 dark:bg-ui-high py-1.5 tabular-nums text-gray-900 dark:text-gray-100"
      />
    </div>
  );
};

const PEN_WIDTH_RANGE = { min: 0.5, max: 24 };
const HIGHLIGHTER_WIDTH_RANGE = { min: 1, max: 20 };
const ERASER_SIZE_RANGE = { min: 2, max: 100 };

export const Toolbar: React.FC<ToolbarProps> = (p) => {
  const { tools, setTools } = p;
  const dockPop = usePopover();
  const headerPop = usePopover();
  const fileRef = useRef<HTMLInputElement>(null);
  const pdfRef = useRef<HTMLInputElement>(null);

  const [smartPenTab, setSmartPenTab] = useState<'shape' | 'style'>('shape');
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const dockPos = p.dock.edge;
  const titleIsland = useRef<HTMLDivElement>(null);
  useGlass(titleIsland);
  useGlass(headerPop.ref);
  useEffect(() => {
    if (p.openPaperSignal) headerPop.setOpen('paper');
  }, [p.openPaperSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectTool = (tool: ToolType, menu?: string) => {
    if (tools.tool === tool && menu) {
      dockPop.setOpen(dockPop.open === menu ? null : menu);
    } else {
      setTools({ tool });
      dockPop.setOpen(null);
    }
  };

  const currentStrokeColor =
    tools.tool === 'highlighter' ? tools.highlighterColor :
    tools.tool === 'shape' ? tools.shapeColor : tools.penColor;

  const currentStrokeWidth =
    tools.tool === 'highlighter' ? tools.highlighterWidth :
    tools.tool === 'shape' ? tools.shapeWidth : tools.penWidth;

  const currentLineStyle =
    tools.tool === 'shape' ? tools.shapeLineStyle : tools.penLineStyle;

  // 1-tap width presets
  const widthPresets =
    tools.tool === 'highlighter'
      ? [3, 8, 16]
      : [2, 5, 12];

  const setWidthPreset = (w: number) => {
    if (tools.tool === 'highlighter') setTools({ highlighterWidth: w });
    else if (tools.tool === 'shape') setTools({ shapeWidth: w });
    else setTools({ penWidth: w });
  };

  // 1-tap favorite swatches
  const quickColors =
    tools.tool === 'highlighter'
      ? HIGHLIGHTER_COLORS.slice(0, 4)
      : ['#111827', '#2563EB', '#DC2626', '#16A34A'];

  const setQuickColor = (c: string) => {
    if (tools.tool === 'highlighter') setTools({ highlighterColor: c });
    else if (tools.tool === 'shape') setTools({ shapeColor: c });
    else setTools({ penColor: c });
  };

  const vertical = dockPos !== 'bottom';
  /** In the bar: chosen under "…", or the tool in hand. */
  const inBar = (x: DockExtra) => p.dock.extras.includes(x) || (x !== 'finger' && tools.tool === x);
  const colorMenu = tools.tool === 'highlighter' ? 'hl' : tools.tool === 'shape' ? 'shape' : 'pen';
  const colored = tools.tool === 'pen' || tools.tool === 'shape' || tools.tool === 'highlighter';
  const EXTRA_TOOLS: { id: DockExtra; label: string; title: string; icon: React.ReactNode; active: boolean; press: () => void }[] = [
    { id: 'laser', label: 'Laser', title: 'Laser pointer: a red dot and a fading trail where the pen is, nothing saved (shown on the PC when casting)', icon: <Pointer className="w-5 h-5 text-red-500" strokeWidth={1.75} />, active: tools.tool === 'laser', press: () => selectTool('laser') },
    { id: 'hand', label: 'Hand', title: 'Hand (Pan / Scroll)', icon: <Hand className="w-5 h-5" strokeWidth={1.75} />, active: tools.tool === 'hand', press: () => selectTool('hand') },
    {
      id: 'finger', label: 'Finger ink', active: !tools.stylusOnly, press: () => setTools({ stylusOnly: !tools.stylusOnly }),
      title: tools.stylusOnly ? 'Stylus only (fingers scroll). Tap to allow finger ink.' : 'Finger ink allowed. Tap for stylus only.',
      icon: tools.stylusOnly ? <PointerOff className="w-5 h-5" strokeWidth={1.75} /> : <Pointer className="w-5 h-5" strokeWidth={1.75} />,
    },
  ];
  const TOOL_ICON: Partial<Record<ToolType, React.ReactNode>> = {
    highlighter: <Highlighter className="w-5 h-5" strokeWidth={1.75} />,
    eraser: <Eraser className="w-5 h-5" strokeWidth={1.75} />,
    lasso: <Lasso className="w-5 h-5" strokeWidth={1.75} />,
    text: <Type className="w-5 h-5" strokeWidth={1.75} />,
    laser: EXTRA_TOOLS[0].icon,
    hand: EXTRA_TOOLS[1].icon,
    shape: SHAPE_MODES.find((m) => m.id === tools.shapeMode)?.icon,
  };
  const strip = useScrollStrip(vertical, tools.tool);

  const barBtn = 'min-w-[40px] min-h-[40px] h-10 w-10 flex flex-shrink-0 items-center justify-center rounded-full glass-press';

  return (
    <>
      {/* =========================================================================
          TOP FLOATING GLASS ISLANDS (Zero Full-Width Opaque Header!)
          ========================================================================= */}
      <div data-editor-bar className="fixed top-[calc(0.75rem+var(--sa-top))] left-[calc(0.75rem+var(--sa-left)+var(--pages-w,0px))] right-[calc(0.75rem+var(--sa-right))] z-30 pointer-events-none flex items-center justify-between gap-2 sm:gap-3 select-none">
        {/* Top-Left Island: shrinks first (the title gives up its room). */}
        <div ref={titleIsland} data-glass data-no-pan data-viewport-hole className="glass-pill rounded-full px-1.5 py-1 flex items-center gap-1 sm:gap-1.5 pointer-events-auto min-w-0 flex-1 sm:flex-initial sm:max-w-md">
          <button
            onClick={p.onBack}
            className={`${barBtn} text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20`}
            title="Back to notes"
            aria-label="Back to notes"
          >
            <ChevronLeft className="w-5 h-5" strokeWidth={1.75} />
          </button>

          <button
            onClick={p.onTogglePages}
            className={`${barBtn} !hidden sm:!flex ${
              p.pagesOpen ? 'glass-chosen' : 'text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10'
            }`}
            title="Pages"
            aria-label="Pages"
            aria-pressed={p.pagesOpen}
          >
            <PanelLeft className="w-5 h-5" strokeWidth={1.75} />
          </button>

          <input
            value={p.title}
            onChange={(e) => p.setTitle(e.target.value)}
            className="hidden min-[300px]:block font-semibold text-sm sm:text-base bg-transparent rounded-full px-2 h-10 min-w-0 flex-1 sm:flex-[0_1_12rem] lg:basis-72 text-gray-900 dark:text-gray-100 truncate focus:outline-none focus:ring-1 focus:ring-blue-500 hover:bg-black/5 dark:hover:bg-white/5 transition select-text"
            title="Rename note"
            aria-label="Note title"
          />

          <button
            onClick={p.onTogglePages}
            className={`h-10 px-2.5 rounded-full text-xs font-semibold tabular-nums flex-shrink-0 whitespace-nowrap transition ${
              p.pagesOpen ? 'bg-blue-600 text-white sm:bg-transparent sm:text-gray-500 sm:dark:text-gray-400' : 'text-gray-500 dark:text-gray-400 hover:bg-black/5 dark:hover:bg-white/10'
            }`}
            title="Pages"
            aria-label={`Page ${p.currentPage} of ${p.totalPages}: show pages`}
          >
            {p.currentPage} / {p.totalPages}
          </button>
        </div>

        {/* Top-Right Island */}
        <div ref={headerPop.ref} data-glass data-no-pan data-viewport-hole className="glass-pill rounded-full px-1.5 py-1 flex items-center gap-0.5 sm:gap-1 pointer-events-auto relative flex-shrink-0">
          <button
            onClick={p.onUndo}
            disabled={!p.canUndo}
            className={`${barBtn} text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30`}
            title="Undo"
            aria-label="Undo"
          >
            <Undo2 className="w-5 h-5" strokeWidth={1.75} />
          </button>

          <button
            onClick={p.onRedo}
            disabled={!p.canRedo}
            className={`${barBtn} !hidden min-[340px]:!flex text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30`}
            title="Redo"
            aria-label="Redo"
          >
            <Redo2 className="w-5 h-5" strokeWidth={1.75} />
          </button>

          <div className="h-5 w-px bg-[rgba(128,128,128,0.22)] mx-0.5 hidden sm:block" />

          {/* Audio slot */}
          <div className="flex items-center">
            {p.audioSlot}
          </div>

          {/* AI Assist button */}
          <button
            onClick={() => headerPop.setOpen(headerPop.open === 'ai' ? null : 'ai')}
            className={`min-w-[40px] min-h-[40px] h-10 px-3 rounded-full hidden sm:flex items-center gap-1.5 text-xs font-semibold glass-press ${
              headerPop.open === 'ai'
                ? 'glass-chosen'
                : 'text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20'
            }`}
            title="AI Assist (Qwen4)"
          >
            <Sparkles className="w-4 h-4" strokeWidth={1.75} />
            <span className={`hidden ${p.pagesOpen ? 'lg:inline' : 'md:inline'}`}>AI Assist</span>
          </button>

          {/* Cast button with live indicator */}
          <button
            onClick={() => headerPop.setOpen(headerPop.open === 'mirror' ? null : 'mirror')}
            className={`min-w-[40px] min-h-[40px] h-10 w-10 hidden sm:flex items-center justify-center rounded-full relative glass-press ${
              headerPop.open === 'mirror' || p.isMirrorActive
                ? 'glass-chosen'
                : 'text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10'
            }`}
            title="Cast to PC"
          >
            <Cast className="w-5 h-5" strokeWidth={1.75} />
            {p.isMirrorActive && (
              <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-white dark:ring-black" />
            )}
          </button>

          {/* More menu */}
          <button
            onClick={() => headerPop.setOpen(headerPop.open === 'more' ? null : 'more')}
            className={`${barBtn} relative ${headerPop.open === 'more' ? 'bg-black/5 dark:bg-white/10' : ''} text-gray-700 dark:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10`}
            title="More actions"
            aria-label="More actions"
            aria-expanded={headerPop.open === 'more'}
          >
            <MoreHorizontal className="w-5 h-5" strokeWidth={1.75} />
            {p.isMirrorActive && (
              <span className="sm:hidden absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-white dark:ring-black" />
            )}
          </button>

          {/* AI Assist Popover */}
          {headerPop.open === 'ai' && (
            <HeaderPopover align="right">
              <div className="flex flex-col gap-1 text-sm">
                <div className="px-2 py-1 text-[13px] font-semibold text-gray-500 dark:text-gray-400">
                  Qwen4 Multimodal Assist
                </div>
                <button
                  onClick={() => { headerPop.setOpen(null); p.onConvertPage(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left font-medium"
                >
                  <Sparkles className="w-5 h-5 text-blue-500" strokeWidth={1.75} />
                  <div>
                    <div className="text-gray-900 dark:text-gray-100">Transcribe page → LaTeX</div>
                    <div className="text-[11px] text-gray-400">Transcribe handwriting and equations</div>
                  </div>
                </button>
                <button
                  onClick={() => { headerPop.setOpen(null); p.onInsertLatex(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left font-medium"
                >
                  <Sigma className="w-5 h-5 text-indigo-500" strokeWidth={1.75} />
                  <div>
                    <div className="text-gray-900 dark:text-gray-100">Insert LaTeX / TikZ block</div>
                    <div className="text-[11px] text-gray-400">Manual equation or vector diagram</div>
                  </div>
                </button>
              </div>
            </HeaderPopover>
          )}

          {/* Mirror Popover */}
          {headerPop.open === 'mirror' && (
            <HeaderPopover align="right">
              <MirrorPopover
                onClose={() => headerPop.setOpen(null)}
                cleanPresentation={p.cleanPresentation ?? false}
                onToggleCleanPresentation={p.onToggleCleanPresentation ?? (() => undefined)}
              />
            </HeaderPopover>
          )}

          {/* More Actions Popover */}
          {headerPop.open === 'more' && (
            <HeaderPopover align="right">
              <div className="flex flex-col text-sm text-gray-800 dark:text-gray-200">
                {/* Phones: the bar's AI and Cast buttons are here (and Redo on the narrowest). */}
                <div className="sm:hidden flex flex-col">
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onRedo(); }}
                    disabled={!p.canRedo}
                    className="min-[340px]:hidden flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left disabled:opacity-40"
                  >
                    <Redo2 className="w-5 h-5" strokeWidth={1.75} /> Redo
                  </button>
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onConvertPage(); }}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <Sparkles className="w-5 h-5 text-blue-500" strokeWidth={1.75} /> Transcribe page → LaTeX
                  </button>
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onInsertLatex(); }}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <Sigma className="w-5 h-5 text-indigo-500" strokeWidth={1.75} /> Insert LaTeX / TikZ block
                  </button>
                  <button
                    onClick={() => headerPop.setOpen('mirror')}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <Cast className="w-5 h-5" strokeWidth={1.75} />
                    <span className="flex-1">Cast to PC</span>
                    {p.isMirrorActive && <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">Live</span>}
                  </button>
                  <div className="h-px bg-gray-200 dark:bg-white/10 my-1" />
                </div>
                <button
                  onClick={() => headerPop.setOpen('paper')}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <LayoutTemplate className="w-5 h-5" strokeWidth={1.75} /> Paper template & pattern
                </button>
                <button
                  onClick={() => { headerPop.setOpen(null); p.onExport(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <Share className="w-5 h-5" strokeWidth={1.75} /> Export note (PDF / Note)
                </button>
                {p.onOpenCommandPalette && (
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onOpenCommandPalette?.(); }}
                    className="flex items-center justify-between px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-3">
                      <Search className="w-5 h-5" strokeWidth={1.75} /> Command palette
                    </span>
                    <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-black/5 dark:bg-white/10 text-gray-400">⌘K</kbd>
                  </button>
                )}
                {p.onToggleZen && (
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onToggleZen?.(); }}
                    className="flex items-center justify-between px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-3">
                      <Eye className="w-5 h-5" strokeWidth={1.75} /> {p.zenMode ? 'Exit Zen Mode' : 'Zen focus mode'}
                    </span>
                    <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-black/5 dark:bg-white/10 text-gray-400">Tab</kbd>
                  </button>
                )}
                <div className="h-px bg-gray-200 dark:bg-white/10 my-1" />
                <button
                  onClick={() => fileRef.current?.click()}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <ImageIcon className="w-5 h-5" strokeWidth={1.75} /> Insert image
                </button>
                <button
                  onClick={() => pdfRef.current?.click()}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <FileText className="w-5 h-5" strokeWidth={1.75} /> Insert PDF after current page
                </button>
                {p.onPaste && (
                  <button
                    onClick={() => { headerPop.setOpen(null); p.onPaste?.(); }}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                  >
                    <ClipboardPaste className="w-5 h-5" strokeWidth={1.75} /> Paste Copied Items
                  </button>
                )}
                <button
                  onClick={() => { headerPop.setOpen(null); p.onToggleBookmark(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <Bookmark className="w-5 h-5" strokeWidth={1.75} fill={p.pageBookmarked ? 'currentColor' : 'none'} />
                  {p.pageBookmarked ? 'Remove Bookmark' : 'Bookmark page'}
                </button>
                <button
                  onClick={() => { headerPop.setOpen(null); p.onDuplicatePage(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <Copy className="w-5 h-5" strokeWidth={1.75} /> Duplicate page
                </button>
                <button
                  onClick={() => { headerPop.setOpen(null); p.onDeletePage(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-red-50 dark:hover:bg-red-900/20 text-red-600 text-left"
                >
                  <Trash2 className="w-5 h-5" strokeWidth={1.75} /> Delete page
                </button>
                <div className="h-px bg-gray-200 dark:bg-white/10 my-1" />
                <button
                  onClick={() => { headerPop.setOpen(null); p.onSettings(); }}
                  className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-black/5 dark:hover:bg-white/10 text-left"
                >
                  <Settings className="w-5 h-5" strokeWidth={1.75} /> App settings
                </button>
              </div>
            </HeaderPopover>
          )}

          {/* Paper Picker Popover */}
          {headerPop.open === 'paper' && (
            <HeaderPopover align="right">
              <div className="text-xs text-gray-500 dark:text-gray-400 mb-3 leading-snug">
                Note paper template used for new pages and default sheets.
              </div>
              <PaperPicker value={p.paper} onChange={p.setPaper} adaptDarkPaper={p.adaptDarkPaper} onToggleAdaptDarkPaper={p.onToggleAdaptDarkPaper} />
            </HeaderPopover>
          )}
        </div>
      </div>

      {/* =========================================================================
          FLOATING GLASS TOOL DOCK (Bottom-Center or Docked Left / Right)
          ========================================================================= */}
      <DockFrame dockRef={dockPop.ref} prefs={p.dock} onPrefs={p.onDock} onDragStart={() => dockPop.setOpen(null)}>
        {p.dock.min ? (
          <button onClick={() => p.onDock({ min: false })} title="Show the toolbar" aria-label="Show the toolbar" data-dock-grabber className="relative w-11 h-11 sm:w-[46px] sm:h-[46px] sm:[&>svg]:w-6 sm:[&>svg]:h-6 rounded-full flex items-center justify-center text-gray-800 dark:text-gray-100">
            {TOOL_ICON[tools.tool] ?? <PenLine className="w-5 h-5" strokeWidth={1.75} />}
            {colored && <span className="absolute bottom-1.5 right-1.5 w-2.5 h-2.5 rounded-full ring-1 ring-white/90 dark:ring-white/50" style={{ backgroundColor: currentStrokeColor }} />}
          </button>
        ) : (
        <>
        <DockGrabber vertical={vertical} onMinimise={() => { dockPop.setOpen(null); p.onDock({ min: true }); }} />
        <div
          ref={strip.ref}
          onScroll={strip.onScroll}
          style={strip.style}
          className={`flex items-center gap-1 no-scrollbar overscroll-contain ${vertical ? 'flex-col overflow-y-auto' : 'flex-row overflow-x-auto'} ${strip.style ? (vertical ? '[touch-action:pan-y]' : '[touch-action:pan-x]') : ''}`}
        >
        {/* Pen Button */}
        <div>
          <ToolDockButton
            active={tools.tool === 'pen'}
            title="Pen (tap again for options)"
            onClick={() => selectTool('pen', 'pen')}
          >
            <PenLine className="w-5 h-5" strokeWidth={1.75} />
            <span
              className="absolute bottom-1.5 right-1.5 w-2 h-2 rounded-full ring-1 ring-white/90 dark:ring-white/50"
              style={{ backgroundColor: tools.penColor }}
            />
          </ToolDockButton>

          {dockPop.open === 'pen' && (
            <DockPopover position={dockPos}>
              <NibPreview color={tools.penColor} width={tools.penWidth} style={tools.penLineStyle} />
              <Label>Pen type</Label>
              <div className="flex gap-1.5 mb-2.5">
                {(['fountain', 'ballpoint'] as PenStyle[]).map((s) => (
                  <button
                    key={s}
                    onClick={() => setTools({ penStyle: s })}
                    className={`flex-1 text-xs font-semibold py-2 rounded-xl border transition-all ${
                      tools.penStyle === s
                        ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                        : 'border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'
                    }`}
                  >
                    {s === 'fountain' ? 'Fountain (Pressure)' : 'Ballpoint'}
                  </button>
                ))}
              </div>
              <Label>Line pattern</Label>
              <LineStylePicker value={tools.penLineStyle} onChange={(ls) => setTools({ penLineStyle: ls })} />
              <Label>Thickness</Label>
              <LevelControl label="Pen width" value={tools.penWidth} {...PEN_WIDTH_RANGE} onChange={(v) => setTools({ penWidth: v })} />
              <Label>Ink colour</Label>
              <ColorPicker value={tools.penColor} onChange={(c) => setTools({ penColor: c })} presets={PEN_COLORS} />
            </DockPopover>
          )}
        </div>

        {/* Smart Pen Button */}
        <div>
          <ToolDockButton
            active={tools.tool === 'shape'}
            title="Smart pen: smooth curves, lines, rectangles, ellipses, fills (tap again for options)"
            onClick={() => selectTool('shape', 'shape')}
          >
            {SHAPE_MODES.find((m) => m.id === tools.shapeMode)?.icon ?? <Spline className="w-5 h-5" strokeWidth={1.75} />}
            <span
              className="absolute bottom-1.5 right-1.5 w-2 h-2 rounded-full ring-1 ring-white/90 dark:ring-white/50"
              style={{ backgroundColor: tools.shapeColor }}
            />
          </ToolDockButton>

          {dockPop.open === 'shape' && (
            <DockPopover position={dockPos}>
              <NibPreview color={tools.shapeColor} width={tools.shapeWidth} style={tools.shapeLineStyle} />
              {/* 2-Tab Segmented Control */}
              <div className="flex bg-black/5 dark:bg-white/10 p-0.5 rounded-xl mb-3">
                <button
                  onClick={() => setSmartPenTab('shape')}
                  className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                    smartPenTab === 'shape' ? 'bg-white dark:bg-ui-raised text-blue-600 dark:text-blue-400 shadow-sm' : 'text-gray-500'
                  }`}
                >
                  Shape
                </button>
                <button
                  onClick={() => setSmartPenTab('style')}
                  className={`flex-1 py-1.5 text-xs font-semibold rounded-lg transition ${
                    smartPenTab === 'style' ? 'bg-white dark:bg-ui-raised text-blue-600 dark:text-blue-400 shadow-sm' : 'text-gray-500'
                  }`}
                >
                  Style & fill
                </button>
              </div>

              {smartPenTab === 'shape' ? (
                <>
                  <Label>Mode</Label>
                  <div className="grid grid-cols-5 gap-1.5 mb-3">
                    {SHAPE_MODES.map((m) => (
                      <button
                        key={m.id}
                        onClick={() => setTools({ shapeMode: m.id })}
                        title={m.label}
                        className={`h-11 rounded-xl border flex flex-col items-center justify-center gap-1 transition ${
                          tools.shapeMode === m.id
                            ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                            : 'border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'
                        }`}
                      >
                        {m.icon}
                        <span className="text-[10px] leading-none">{m.label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="space-y-2 pt-1 border-t border-gray-200/50 dark:border-white/10 text-xs">
                    <label className="flex items-center justify-between cursor-pointer py-1">
                      <span>Arrowhead on lines</span>
                      <Switch checked={tools.shapeArrow} onChange={(v) => setTools({ shapeArrow: v })} />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer py-1">
                      <span>Snap to shapes & intersections</span>
                      <Switch checked={tools.shapeSnap} onChange={(v) => setTools({ shapeSnap: v })} />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer py-1">
                      <span>Snap to grid / dots</span>
                      <Switch checked={tools.shapeGridSnap} onChange={(v) => setTools({ shapeGridSnap: v })} />
                    </label>
                  </div>
                </>
              ) : (
                <>
                  <Label>Closed shape fill</Label>
                  <div className="grid grid-cols-6 gap-1 mb-2.5">
                    {FILL_OPTIONS.map((f) => (
                      <button
                        key={f.id}
                        onClick={() => setTools({ shapeFill: f.id })}
                        title={f.label}
                        className={`h-10 rounded-xl border flex items-center justify-center transition ${
                          tools.shapeFill === f.id ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30' : 'border-gray-200 dark:border-white/10'
                        }`}
                      >
                        <FillSwatch fill={f.id} color={tools.shapeColor.toUpperCase() === '#FFFFFF' ? '#9CA3AF' : tools.shapeColor} />
                      </button>
                    ))}
                  </div>
                  <Label>Line pattern</Label>
                  <LineStylePicker value={tools.shapeLineStyle} onChange={(ls) => setTools({ shapeLineStyle: ls })} />
                  <Label>Stroke width</Label>
                  <LevelControl label="Draw width" value={tools.shapeWidth} {...PEN_WIDTH_RANGE} onChange={(v) => setTools({ shapeWidth: v })} />
                  <Label>Colour</Label>
                  <ColorPicker value={tools.shapeColor} onChange={(c) => setTools({ shapeColor: c })} presets={PEN_COLORS} size="sm" />
                </>
              )}
            </DockPopover>
          )}
        </div>

        {/* Highlighter Button */}
        <div>
          <ToolDockButton
            active={tools.tool === 'highlighter'}
            title="Highlighter (tap again for options)"
            onClick={() => selectTool('highlighter', 'hl')}
          >
            <Highlighter className="w-5 h-5" strokeWidth={1.75} />
            <span
              className="absolute bottom-1.5 right-1.5 w-2 h-2 rounded-full ring-1 ring-white/90 dark:ring-white/50"
              style={{ backgroundColor: tools.highlighterColor }}
            />
          </ToolDockButton>

          {dockPop.open === 'hl' && (
            <DockPopover position={dockPos}>
              <NibPreview color={tools.highlighterColor} width={tools.highlighterWidth} opacity={tools.highlighterOpacity} />
              <Label>Colour</Label>
              <div className="mb-2">
                <ColorPicker value={tools.highlighterColor} onChange={(c) => setTools({ highlighterColor: c })} presets={HIGHLIGHTER_COLORS} />
              </div>
              <Label>Width</Label>
              <LevelControl label="Highlighter width" value={tools.highlighterWidth} {...HIGHLIGHTER_WIDTH_RANGE} onChange={(v) => setTools({ highlighterWidth: v })} />
              <Label>Opacity</Label>
              <LevelControl label="Highlighter opacity" value={tools.highlighterOpacity} min={0.01} max={1} log={false} onChange={(v) => setTools({ highlighterOpacity: v })} />
            </DockPopover>
          )}
        </div>

        {/* Eraser Button */}
        <div>
          <ToolDockButton
            active={tools.tool === 'eraser'}
            title="Eraser (tap again for options)"
            onClick={() => selectTool('eraser', 'eraser')}
          >
            <Eraser className="w-5 h-5" strokeWidth={1.75} />
          </ToolDockButton>

          {dockPop.open === 'eraser' && (
            <DockPopover position={dockPos}>
              <Label>Mode</Label>
              <div className="flex gap-1.5 mb-2.5">
                {(['stroke', 'partial'] as EraserMode[]).map((m) => (
                  <button
                    key={m}
                    onClick={() => setTools({ eraserMode: m })}
                    className={`flex-1 text-xs font-semibold py-2 rounded-xl border transition ${
                      tools.eraserMode === m
                        ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                        : 'border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'
                    }`}
                  >
                    {m === 'stroke' ? 'Whole Stroke' : 'Precision (Pixel)'}
                  </button>
                ))}
              </div>
              <Label>Size</Label>
              <LevelControl label="Eraser size" value={tools.eraserSize} {...ERASER_SIZE_RANGE} onChange={(v) => setTools({ eraserSize: v })} />
            </DockPopover>
          )}
        </div>

        {/* Lasso Button */}
        <div>
          <ToolDockButton
            active={tools.tool === 'lasso'}
            title="Lasso: select, move, recolor, convert to LaTeX/TikZ"
            onClick={() => selectTool('lasso', 'lasso')}
          >
            <Lasso className="w-5 h-5" strokeWidth={1.75} />
          </ToolDockButton>

          {dockPop.open === 'lasso' && (
            <DockPopover position={dockPos}>
              <Label>Selection shape</Label>
              <div className="flex gap-1.5 mb-1">
                {(['freeform', 'rect'] as const).map((m) => (
                  <button
                    key={m}
                    onClick={() => setTools({ lassoMode: m })}
                    className={`flex-1 text-xs font-semibold py-2 rounded-xl border transition ${
                      (tools.lassoMode ?? 'freeform') === m
                        ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                        : 'border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'
                    }`}
                  >
                    {m === 'freeform' ? 'Freeform Lasso' : 'Rectangle'}
                  </button>
                ))}
              </div>
            </DockPopover>
          )}
        </div>

        {/* Text Button */}
        <ToolDockButton
          active={tools.tool === 'text'}
          title="Text Box"
          onClick={() => selectTool('text')}
        >
          <Type className="w-5 h-5" strokeWidth={1.75} />
        </ToolDockButton>

        {EXTRA_TOOLS.filter((x) => inBar(x.id)).map((x) => (
          <ToolDockButton key={x.id} active={x.active} title={x.title} onClick={x.press}>{x.icon}</ToolDockButton>
        ))}

        {/* =====================================================================
            1-TAP FAVORITE COLOR DOTS
            ===================================================================== */}
        {inBar('colors') && <div className={`bg-[rgba(128,128,128,0.22)] flex-shrink-0 ${vertical ? 'w-5 h-px my-0.5' : 'h-5 w-px mx-0.5'}`} />}
        {inBar('colors') && <div className={`flex items-center gap-1 ${vertical ? 'flex-col' : ''}`}>
          {quickColors.map((color) => {
            const isSelected = currentStrokeColor.toLowerCase() === color.toLowerCase();
            return (
              <button
                key={color}
                onClick={() => setQuickColor(color)}
                className={`min-w-[28px] min-h-[28px] w-7 h-7 sm:w-8 sm:h-8 rounded-full transition-all active:scale-90 flex items-center justify-center ${
                  isSelected ? 'ring-2 ring-blue-500 ring-offset-2 ring-offset-white dark:ring-offset-ui-raised scale-105 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.35)]' : 'hover:scale-105 ring-1 ring-black/10 dark:ring-white/35'
                }`}
                style={{ backgroundColor: color }}
                title={`Select color ${color}`}
              >
                {isSelected && <Check className="w-3.5 h-3.5 text-white" strokeWidth={2.5} />}
              </button>
            );
          })}
        </div>}

        {/* =====================================================================
            1-TAP WIDTH PRESET DOTS
            ===================================================================== */}
        {inBar('widths') && <div className={`bg-[rgba(128,128,128,0.22)] flex-shrink-0 ${vertical ? 'w-5 h-px my-0.5' : 'h-5 w-px mx-0.5'}`} />}
        {inBar('widths') && <div className={`flex items-center gap-1 px-0.5 ${vertical ? 'flex-col' : ''}`}>
          {widthPresets.map((w, idx) => {
            const isSelected = Math.abs(currentStrokeWidth - w) < 0.8;
            const dotSize = idx === 0 ? 'w-2 h-2' : idx === 1 ? 'w-3 h-3' : 'w-4 h-4';
            return (
              <button
                key={w}
                onClick={() => setWidthPreset(w)}
                className={`min-w-[28px] min-h-[28px] w-7 h-7 sm:w-8 sm:h-8 rounded-xl flex items-center justify-center transition-all active:scale-90 ${
                  isSelected ? 'bg-blue-500/20 text-blue-600 dark:text-blue-400 ring-1 ring-blue-500/50' : 'hover:bg-black/5 dark:hover:bg-white/10 text-gray-700 dark:text-gray-300'
                }`}
                title={`Width preset: ${w}px`}
              >
                <span className={`rounded-full bg-current ${dotSize}`} />
              </button>
            );
          })}
        </div>}

        {/* The colour in hand (its picker: the tool's own popover). */}
        {!inBar('colors') && (
          <button
            onClick={() => dockPop.setOpen(dockPop.open === colorMenu ? null : colorMenu)}
            disabled={!colored}
            className="hidden min-[430px]:flex flex-shrink-0 w-10 h-10 sm:w-[46px] sm:h-[46px] items-center justify-center rounded-full glass-press disabled:opacity-30"
            title="Colour and width"
          >
            <span className="w-6 h-6 sm:w-7 sm:h-7 rounded-full ring-2 ring-white/90 dark:ring-white/40 shadow-[0_0_0_2.5px_rgba(0,0,0,0.12)]" style={{ backgroundColor: currentStrokeColor }} />
          </button>
        )}

        {/* The rest of the tools, and the bar's own options. */}
        <div>
          <ToolDockButton active={dockPop.open === 'dock'} title="More tools and toolbar options" onClick={() => dockPop.setOpen(dockPop.open === 'dock' ? null : 'dock')}>
            <MoreHorizontal className="w-5 h-5" strokeWidth={1.75} />
          </ToolDockButton>
          {dockPop.open === 'dock' && (
            // Keyed by what moves the bar under it: placed on the screen again each time.
            <DockPopover key={`${dockPos}${p.dock.extras}`} position={dockPos}>
              <div className="grid grid-cols-3 gap-2 mb-3">
                {EXTRA_TOOLS.map((x) => (
                  <button
                    key={x.id}
                    onClick={x.press}
                    title={x.title}
                    aria-pressed={x.active}
                    className={`h-16 rounded-2xl flex flex-col items-center justify-center gap-1 text-xs font-medium ${x.active ? 'glass-chosen' : 'bg-ui-raised text-gray-700 dark:text-gray-200'}`}
                  >
                    {x.icon}
                    {x.label}
                  </button>
                ))}
              </div>
              <Label>Place</Label>
              <div className="flex p-0.5 rounded-xl bg-ui-raised mb-1" role="group" aria-label="Where the toolbar stands">
                {(['left', 'bottom', 'right'] as DockEdge[]).map((e) => (
                  <button
                    key={e}
                    onClick={() => p.onDock({ edge: e, along: 0.5 })}
                    aria-pressed={dockPos === e}
                    className={`flex-1 h-9 rounded-[10px] text-[13px] font-medium ${dockPos === e ? 'bg-white dark:bg-ui-high shadow-sm text-gray-900 dark:text-white' : 'text-gray-600 dark:text-gray-300'}`}
                  >
                    {e === 'left' ? 'Left' : e === 'right' ? 'Right' : 'Bottom'}
                  </button>
                ))}
              </div>
              <p className="text-xs leading-snug text-gray-500 dark:text-gray-400 mb-2">Or drag the bar by its handle, or pull it away from its edge. Tap the handle to shrink it.</p>
              <Label>Also in the bar</Label>
              {([['colors', 'Favourite colours'], ['widths', 'Line widths'], ['laser', 'Laser pointer'], ['hand', 'Hand'], ['finger', 'Finger ink']] as [DockExtra, string][]).map(([id, label]) => (
                <label key={id} className="flex items-center justify-between min-h-[40px] text-sm cursor-pointer">
                  {label}
                  <Switch checked={p.dock.extras.includes(id)} onChange={(on) => p.onDock({ extras: on ? [...p.dock.extras, id] : p.dock.extras.filter((x) => x !== id) })} />
                </label>
              ))}
            </DockPopover>
          )}
        </div>
        </div>
        </>
        )}
      </DockFrame>

      {/* Hidden file inputs */}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) p.onInsertImage(f);
          e.target.value = '';
        }}
      />
      <input
        ref={pdfRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) p.onInsertPdf(f);
          e.target.value = '';
        }}
      />
    </>
  );
};
