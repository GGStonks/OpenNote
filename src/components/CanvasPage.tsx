import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import {
  EraserMode, FillType, ImageBlock, LatexBlock, LineStyle, NotePage, PaperColor, PaperColorName, PaperStyle, PenStyle, Point, ShapeMode, Stroke,
  TextBlock, ToolType, newId,
} from '../types';
import {
  drawLiveStroke, drawStroke, drawStrokes, eraseStrokesPartial, isVariableWidth, paintStrokeFill, paintStrokeInk, strokeHitTest, strokePaintBounds,
  strokeWidth, handDash, InkStyle, strokeToSvg, styleOf, prepareStroke, strokeBuilt, inkGeometry, strokeSvgParts, strokeGeometry,
} from '../ink/strokeRenderer';
import { vectorInkEnabled } from '../ink/vectorInk';
import { SmoothLiveStroke, SmoothLiveStyle, pixelAligned } from '../ink/smoothLiveStroke';
import { crashLog } from '../services/crashLog';
import { SampleDensifier } from '../ink/densify';
import { RecordedSample, penRecorder } from '../ink/penRecorder';
import { PencilListener, PencilSample, nativePencil } from '../ink/nativePencil';
import { InkTransform, LaserLook, NativeInk, ShellLine, nativeInkUnit, onShellErase, shellComputesLine, shellDrawsLaser, shellEraseBegin, shellErases, shellLaserBegin, shellLaserEnd } from '../ink/nativeInk';
import { loadSettings } from '../settings';
import { record } from '../ink/inkRecorder';
import { tileWork } from '../editor/tileWork';
import { CONTENT_PLACED, FIT_MARGIN, GRIPS_MOVED } from '../editor/useViewport';
import { detectShape } from '../services/shapeRecognition';
import { PageOps } from '../state/useNoteEditor';
import {
  SmartPenOptions, SmartPenState, SnapCache, beginSmartPen, findSnapKind, moveSmartPen, smartPenMeasure, smartPenShape, smartPenStroke, snapCacheFor,
} from '../editor/smartPen';
import { prewarmTools } from '../editor/prewarm';
import { ShapeHandle, SnapAdjust, adjustSnappedShape, closesAt, dragHandle, handlesOnly, shapeHandles } from '../editor/shapeEdit';
import { XY } from '../ink/spline';
import { haptic } from '../platform';
import { rulerDrawn, rulerEdgeAt } from './Ruler';
import { cameraFeed, canvasFellBack, canvasHealth, rustDrawsText, textTrusted, textWasChecked, deskRgba, documentErase, documentEraseCheck, documentDraw, documentDrawCheck, documentHandle, documentInStep, documentNative, documentPen, documentSnap, documentSelect, documentSnapCheck, documentTransform, documentTransformCheck, documentStart, documentStop, fallBackFromNativeCanvas, forgetImage, imageKey, mirrorLaser, rustCanvasImageStatus, rustGetCanvasStats, rustHas, rustSetCanvasFrame, rustSetCanvasOverlay, rustSetCanvasScene, rustSetCanvasSelection } from '../services/rustCore';
import { useCanvasPageStream, useSheetWindow } from '../services/canvasPages';
import { GestureBus } from '../editor/gestures';
import {
  Selection, computeBounds, normDeg, resetRotation, shownDeg, selectInLasso, selectionRotation, singleBlockSelection, textHeight, transformSelection,
  shapeAt,
} from '../editor/selection';
import { TAP_MAX_MS } from '../editor/viewportMath';
import { HANDLE_DOT, ImageBlockView, LatexBlockView, RESIZE_HANDLES, TextBlockView, handleBox, layoutZoom } from './Blocks';
import { checkboxAt, compactParas, paragraphsOf, parasOf } from '../editor/richText';
import { SheetBox, SurfaceLayout, sheetIndexAt } from '../editor/sheets';
import { itemTime, ZLayer, zLayers } from '../editor/zorder';
import { useDragInk, usePinchInk } from '../editor/usePinchInk';
import { frameRate } from '../services/frameRate';
import { PdfBackground, PdfPicture } from './PdfBackground';
import { usePdfBases } from './pdfBases';
import { BlockLayer, BlockPicture, blockBox, blockScale, checkBlock, drawBlock, pictureInk, rustBlock } from '../services/blockPictures';

const NO_IDS: ReadonlySet<string> = new Set();
/** Lasso selections computed by both Rust and the page, any difference logged (`doc-check`). */
const DOC_CHECK = (() => {
  try {
    return localStorage.getItem('opennote_doc_check') === '1';
  } catch {
    return false;
  }
})();
/** A text box may be this much taller than `textHeight` guesses: whether it is near the view allows for it. */
const TEXT_REACH = 3;

const NO_BLOCKS: ReadonlySet<ImageBlock> = new Set();
/** Text boxes Rust draws given to the canvas at once, the nearest first (each a line in its scene). */
const TEXT_PICTURES = 1200;

export interface ToolSettings {
  tool: ToolType;
  penColor: string;
  /** Colour of the Draw tool (smart pen), independent of the pen's. */
  shapeColor: string;
  penWidth: number;
  /** Width of the Draw tool (smart pen), independent of the pen's. */
  shapeWidth: number;
  penStyle: PenStyle;
  /** The pen's line: solid, dashed, dotted… (handwriting keeps its fountain-pen width in the dashes). */
  penLineStyle: LineStyle;
  highlighterColor: string;
  highlighterWidth: number;
  /** How opaque highlighter ink is (0-1). */
  highlighterOpacity: number;
  eraserMode: EraserMode;
  eraserSize: number;
  lassoMode?: 'freeform' | 'rect';
  stylusOnly: boolean;
  holdToSnap: boolean;
  /** Smart pen (PDEDraw engine). Uses the pen colour and width. */
  shapeMode: ShapeMode;
  shapeFill: FillType;
  shapeArrow: boolean;
  shapeLineStyle: LineStyle;
  shapeSnap: boolean;
  /** Snap the smart pen to the lattice of grid / dot paper. */
  shapeGridSnap: boolean;
  /** The ruler lies on the note (Ruler.tsx). */
  ruler?: boolean;
}

interface CanvasPageProps {
  /** The note's surface (all of its content). */
  page: NotePage;
  tools: ToolSettings;
  zoom: number;
  editor: PageOps;
  gestures: GestureBus;
  selection: Selection | null;
  setSelection: (s: Selection | null) => void;
  selectedBlockId: string | null;
  setSelectedBlockId: (id: string | null) => void;
  editingTextId: string | null;
  setEditingTextId: (id: string | null) => void;
  onEditLatex: (pageId: string, block: LatexBlock) => void;
  printMode: boolean;
  /** The native canvas draws this page's ink and paper (services/rustCore.ts nativeCanvasFor). */
  nativeCanvas?: boolean;
  /**
   * Whether the canvas draws every text box, formula and TikZ near the view (services/
   * blockPictures.ts): the page then need not follow the camera (Layout `follow`).
   */
  onBlocksNative?: (all: boolean) => void;
  /** White paper is shown dark (Settings: "Auto-adapt paper to dark mode", only under a dark UI theme). */
  adaptDarkPaper?: boolean;
  /**
   * Print layout for the PDF export: pages showing a PDF are printed without it and without their
   * paper (the export lays the original PDF page under them, pdfExport.ts).
   */
  printBare?: boolean;
  /** Print layout of one page: only that page's paper (each printed page mounts the whole layout). */
  printSheet?: string;
  scrollRoot: HTMLElement | null;
  /** The surface's size and the pages it is cut into (editor/sheets.ts). */
  layout: SurfaceLayout;
}

export const PAPER_COLORS: Record<PaperColorName, string> = {
  white: '#FFFFFF',
  cream: '#FBF7EE',
  yellow: '#FEF9C3',
  ochre: '#F1DFAE',
  blue: '#E6F0FB',
  green: '#E8F4E5',
  pink: '#FBE7EE',
  gray: '#EDEDED',
  dark: '#1C1C1F',
};

const rgbOf = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1, 7), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** `pts` with points at most `step` apart between them (crates/native eraser.rs `along`). */
function along(pts: XY[], step: number): XY[] {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const m = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
    for (let k = 1; k <= m; k++) out.push({ x: a.x + ((b.x - a.x) * k) / m, y: a.y + ((b.y - a.y) * k) / m });
  }
  return out;
}

/** Ink too dark to read on darkened paper (the pen's own near-black, and anything about as dark). */
const isDarkInk = (hex: string | undefined): boolean => {
  if (!hex || !/^#[0-9a-f]{6}/i.test(hex)) return false;
  const [r, g, b] = rgbOf(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 72;
};

/**
 * Whether a note reads on white paper turned dark: most of its ink is light, or, while nothing is
 * written, the pen is. Handwriting in the pen's near-black on it was all but invisible (1.1:1).
 */
export function readsOnDark(pages: NotePage[], pen: string): boolean {
  let dark = 0, light = 0;
  for (const p of pages) {
    for (const s of p.strokes) isDarkInk(s.color) ? dark++ : light++;
    for (const t of p.textBlocks ?? []) isDarkInk(t.color) ? dark++ : light++;
  }
  return dark + light ? light > dark : !isDarkInk(pen);
}

/** The paper's colour as #RRGGBB (named colours or any colour). */
export function paperHex(c: PaperColor | undefined, adaptDark = false): string {
  if (adaptDark && (!c || c === 'white' || c.toUpperCase() === '#FFFFFF')) {
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
      const theme = document.documentElement.getAttribute('data-theme');
      if (theme === 'midnight') return '#12192B';
      if (theme === 'oled') return '#0A0A0C';
      return '#16181E';
    }
  }
  if (c && /^#[0-9a-f]{6}$/i.test(c)) return c;
  return PAPER_COLORS[c as PaperColorName] ?? PAPER_COLORS.white;
}

/** Dark paper (light ink and lines on it): 'dark', or any colour of low luminance. */
export function paperIsDark(c: PaperColor | undefined, adaptDark = false): boolean {
  if (c === 'dark') return true;
  if (adaptDark && (!c || c === 'white' || c.toUpperCase() === '#FFFFFF')) {
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('dark')) {
      return true;
    }
  }
  if (!c || c[0] !== '#') return false;
  const [r, g, b] = rgbOf(paperHex(c, adaptDark));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110;
}

function paperPalette(style: PaperStyle, color: PaperColor, scale = 1, pattern: string | null = null, adaptDark = false) {
  const dark = paperIsDark(color, adaptDark);
  const base = paperHex(color, adaptDark);
  const small = scale < 0.6;
  const lw = small ? Math.max(1, 0.9 / scale) : 1;
  const boost = (a: number) => (small ? Math.min(1, a * 1.5) : a);
  const pc = pattern && /^#[0-9a-f]{6}$/i.test(pattern) ? rgbOf(pattern).join(',') : null;
  const ink = (a: number, light: string, onDark: string) =>
    pc ? `rgba(${pc},${boost(Math.min(1, a * 3))})` : dark ? `rgba(${onDark},${boost(a)})` : `rgba(${light},${boost(a)})`;
  return {
    dark,
    base,
    small,
    lw,
    pc,
    ink,
    line: pc ? ink(0.22, '', '') : dark ? `rgba(255,255,255,${boost(0.13)})` : `rgba(59,130,246,${boost(0.22)})`,
    grid: ink(dark ? 0.09 : 0.08, '0,0,0', '255,255,255'),
    margin: dark ? 'rgba(239,68,68,0.35)' : 'rgba(239,68,68,0.4)',
    lined: style === 'ruled' || style === 'narrow' || style === 'lines' || style === 'narrowLines',
    gap: style === 'narrow' || style === 'narrowLines' ? 24 : 32,
  };
}

/**
 * Paper patterns as CSS backgrounds (no canvas memory, prints as vectors). `origin`: where the
 * paper sits on the surface, so grid and dot lattices of every page line up with the surface's
 * lattice (the one the Draw tool snaps to).
 */
/**
 * The paper's pattern as CSS backgrounds. `scale`: how much the page is shrunk where it is shown
 * (thumbnails, ~0.2-0.3): lines and dots are then drawn thicker and stronger in page px so they
 * stay at least about one screen pixel, and graph paper keeps only its major lines. At full size
 * the 1 px grid lines fell below a pixel in the thumbnails and grid / graph pages looked blank.
 */
export function paperBackground(
  style: PaperStyle,
  color: PaperColor,
  origin = { x: 0, y: 0 },
  scale = 1,
  swatch = false,
  pattern: string | null = null,
  adaptDark = false
): React.CSSProperties {
  const { dark, base, small, lw, pc, ink, line, grid, margin, lined } = paperPalette(style, color, scale, pattern, adaptDark);
  const css: React.CSSProperties = { backgroundColor: base };
  // Lines and narrow lines: as ruled paper without its margin.
  const marginLine = style === 'ruled' || style === 'narrow' ? margin : 'transparent';
  if (lined && swatch) {
    // A small sample of the pattern (paper picker): lines and the margin, without the blank band a
    // page keeps at its top (taller than the sample, which then looked blank).
    const gap = style === 'narrow' || style === 'narrowLines' ? 6 : 9;
    css.backgroundImage = [
      `linear-gradient(to right, transparent 9px, ${marginLine} 9px, ${marginLine} 10px, transparent 10px)`,
      `linear-gradient(to bottom, transparent ${gap - 1}px, ${line} ${gap - 1}px, ${line} ${gap}px)`,
    ].join(',');
    css.backgroundSize = `100% 100%, 100% ${gap}px`;
    css.backgroundRepeat = 'no-repeat, repeat';
  } else if (lined) {
    const gap = style === 'narrow' || style === 'narrowLines' ? 24 : 32;
    css.backgroundImage = [
      `linear-gradient(to right, transparent 79px, ${marginLine} 79px, ${marginLine} ${79 + lw}px, transparent ${79 + lw}px)`,
      `linear-gradient(${base}, ${base})`,
      `linear-gradient(to bottom, transparent ${gap - lw}px, ${line} ${gap - lw}px, ${line} ${gap}px)`,
    ].join(',');
    css.backgroundSize = `100% 100%, 100% 79px, 100% ${gap}px`;
    css.backgroundPosition = `0 0, 0 0, 0 ${80 - gap}px`;
    css.backgroundRepeat = 'no-repeat, no-repeat, repeat';
  } else if (style === 'grid') {
    css.backgroundImage = `linear-gradient(to right, ${grid} ${lw}px, transparent ${lw}px), linear-gradient(to bottom, ${grid} ${lw}px, transparent ${lw}px)`;
    css.backgroundSize = '24px 24px';
    css.backgroundPosition = `${-origin.x}px ${-origin.y}px`;
  } else if (style === 'graph') {
    // Millimetre-style graph paper: fine lines every 12 px, stronger ones every 60 px (only those
    // when shrunk: the fine ones would fill the thumbnail).
    const major = ink(dark ? 0.16 : 0.13, '0,0,0', '255,255,255');
    const minor = pc ? `rgba(${pc},0.15)` : dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)';
    const layers = [
      `linear-gradient(to right, ${major} ${lw}px, transparent ${lw}px)`,
      `linear-gradient(to bottom, ${major} ${lw}px, transparent ${lw}px)`,
    ];
    if (!small) layers.push(`linear-gradient(to right, ${minor} 1px, transparent 1px)`, `linear-gradient(to bottom, ${minor} 1px, transparent 1px)`);
    css.backgroundImage = layers.join(',');
    css.backgroundSize = small ? '60px 60px, 60px 60px' : '60px 60px, 60px 60px, 12px 12px, 12px 12px';
    css.backgroundPosition = `${-origin.x}px ${-origin.y}px`;
  } else if (style === 'dots') {
    const r = small ? Math.min(6, 1.3 / Math.max(scale, 0.25)) : 1.3;
    css.backgroundImage = `radial-gradient(circle, ${pc ? `rgba(${pc},0.7)` : dark ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.22)'} ${r}px, transparent ${r + 0.4}px)`;
    css.backgroundSize = '24px 24px';
    css.backgroundPosition = `${12 - origin.x}px ${12 - origin.y}px`;
  }
  return css;
}

/**
 * Paper colour and pattern as foreground vector SVG primitives (shared by PDF print layout and
 * vector SVG export so colour and lines never depend on CSS background printing).
 */
export function paperSvg(
  style: PaperStyle,
  color: PaperColor,
  origin: { x: number; y: number },
  width: number,
  height: number,
  dy = 0,
  pattern: string | null = null,
  adaptDark = false
): string {
  const { dark, base, pc, ink, line, grid, margin, lined, gap } = paperPalette(style, color, 1, pattern, adaptDark);
  const f = (n: number) => Math.round(n * 100) / 100;
  const mod = (v: number, m: number) => ((v % m) + m) % m;
  const out = [`<rect x="0" y="${f(dy)}" width="${f(width)}" height="${f(height)}" fill="${base}"/>`];
  const gridLines = (step: number, stroke: string) => {
    let v = '';
    for (let x = mod(-origin.x, step); x < width; x += step) v += `M${f(x + 0.5)} ${f(dy)}v${f(height)}`;
    let h = '';
    for (let y = mod(-origin.y, step); y < height; y += step) h += `M0 ${f(dy + y + 0.5)}h${f(width)}`;
    if (v) out.push(`<path d="${v}" stroke="${stroke}" stroke-width="1" fill="none"/>`);
    if (h) out.push(`<path d="${h}" stroke="${stroke}" stroke-width="1" fill="none"/>`);
  };
  if (lined) {
    let h = '';
    for (let y = 79; y < height; y += gap) h += `M0 ${f(dy + y + 0.5)}h${f(width)}`;
    if (h) out.push(`<path d="${h}" stroke="${line}" stroke-width="1" fill="none"/>`);
    if ((style === 'ruled' || style === 'narrow') && width > 79) {
      out.push(`<line x1="79.5" y1="${f(dy)}" x2="79.5" y2="${f(dy + height)}" stroke="${margin}" stroke-width="1"/>`);
    }
  } else if (style === 'grid') {
    gridLines(24, grid);
  } else if (style === 'graph') {
    const major = ink(dark ? 0.16 : 0.13, '0,0,0', '255,255,255');
    const minor = pc ? `rgba(${pc},0.15)` : dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)';
    gridLines(12, minor);
    gridLines(60, major);
  } else if (style === 'dots') {
    const fill = pc ? `rgba(${pc},0.7)` : dark ? 'rgba(255,255,255,0.28)' : 'rgba(0,0,0,0.22)';
    const r = 1.3;
    const x0 = mod(-origin.x, 24);
    const y0 = mod(-origin.y, 24);
    let d = '';
    for (let y = y0 > 24 - r ? y0 - 24 : y0; y <= height + r; y += 24) {
      for (let x = x0 > 24 - r ? x0 - 24 : x0; x <= width + r; x += 24) {
        if (x + r < 0 || x - r > width || y + r < 0 || y - r > height) continue;
        d += `M${f(x - r)} ${f(dy + y)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
      }
    }
    if (d) out.push(`<path d="${d}" fill="${fill}"/>`);
  }
  return out.join('\n');
}

/** Lattice spacing of grid and dot paper (see paperBackground), or null for other papers. */
export function paperGrid(style: PaperStyle): number | null {
  return style === 'grid' || style === 'dots' ? 24 : style === 'graph' ? 12 : null;
}

/**
 * Largest canvas backing store (px). Just under WebKit's limit for a GPU-backed canvas (5120x2880):
 * a larger one is drawn without the GPU, and a 4 GB iPad runs short of GPU memory sooner.
 */
const MAX_CANVAS_PIXELS = 14_500_000;

/**
 * The page canvases' zoom is the zoom that fits the page's width on this screen (100% with an
 * iPad upright, about 150% sideways; at most this), whatever the user zooms to; above it committed
 * ink is drawn by SharpInk (screen resolution at any zoom) over them. The page canvases are
 * page-sized: following the zoom cost tens of MB per page and per ink layer, reallocated (and
 * briefly doubled while repainting) at every zoom; a quick pinch on a 4 GB iPad, after a LaTeX
 * conversion added a second ink layer, ran the GPU out of memory: a black screen. Here zooming
 * in costs memory for the screen, not for the zoom, and never repaints the
 * pages; the usual reading view (and scrolling it) stays on the page canvases.
 */
const PAGE_CANVAS_MAX_ZOOM = 1.5;
/**
 * From this zoom page canvases draw handwriting as the smooth line (strokeRenderer.smoothGeometry):
 * the engine's line is straight between Pencil samples, which shows as faint corners when zoomed in.
 * Below it the ink is the engine's line, exactly as drawn live.
 */
const SMOOTH_ZOOM = 1.5;
/** Whether ink at `zoom` is drawn as the smooth line. */
function smoothAt(zoom: number): boolean {
  // Zoomed in only: at ordinary zoom the finished stroke must be exactly the line drawn live, or
  // it visibly shifted when the pen lifted (a retrace). v2.0.10 smoothed by screen density, so on
  // Android every stroke shifted a little at lift.
  return zoom >= SMOOTH_ZOOM;
}
/** The selection box's frame (screen px): line width, corner radius, dash and gap. */
const SEL_BORDER = 2;
/** How far (CSS px) from a shape's line a finger's tap, and the Draw tool's, still picks it. */
const FINGER_REACH = 16;
const PEN_REACH = 6;
/** The hand resting beside the pen taps nothing for this long after it. */
const PALM_AFTER_PEN_MS = 600;
/** A pen held still this long on a shape's line picks the shape up (a dot takes far less). */
const PICK_HOLD_MS = 420;
/** How long a shape just made offers its handles, and how near one the pen must then land to take it. */
const FRESH_MS = 5000, FRESH_REACH = 11;
const SEL_RADIUS = 5;
const SEL_DASH = [6, 4];

/** Hold-to-snap: how long the Draw tool / the pen must be held still at the end of a stroke (ms). */
const SHAPE_HOLD_MS = 450;
const PEN_HOLD_MS = 1000;
/** The hold is counted in steps of this, so a stuck page does not count as a still pen. */
const HOLD_TICK_MS = 100;

/** A rotation within this many degrees of a multiple of 15° (0° included) snaps to it. */
const ROTATE_SNAP = 3;

/**
 * Backing-store scale of a canvas covering `area` page px². Quantised in half-zoom steps so that
 * zooming does not reallocate and repaint the canvases for every small zoom change; `exact` for a
 * zoom that does not follow the gesture (the page canvases' fit-width zoom).
 */
function canvasRatio(zoom: number, area: number, exact = false): number {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const z = exact ? Math.max(1, Math.min(zoom, 5)) : Math.ceil(Math.max(1, Math.min(zoom, 5)) * 2) / 2;
  const maxByBudget = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, area));
  return Math.max(1, Math.min(dpr * z, maxByBudget));
}

let inkGridAt = 0;
/**
 * Crash report, after a stroke the shell drew natively is handed to the page (at most every 10 s):
 * how the page's ink canvases on screen map to device pixels. `scale` 1 = drawn 1:1; `off`: how
 * far (device px) their corner is from the pixel grid. Anything else is resampled, softer than the
 * shell's native line was while writing.
 */
function logInkGrid(zoom: number) {
  const now = Date.now();
  if (now - inkGridAt < 10_000) return;
  inkGridAt = now;
  const dpr = window.devicePixelRatio || 1;
  const frac = (v: number) => Math.round(Math.abs(v * dpr - Math.round(v * dpr)) * 1000) / 1000;
  const shown = [...document.querySelectorAll<HTMLCanvasElement>('[data-ink-layer] canvas')].filter((c) => {
    const r = c.getBoundingClientRect();
    return c.width > 0 && r.bottom > 0 && r.top < window.innerHeight && getComputedStyle(c).visibility !== 'hidden';
  });
  // Page canvases first (sharp tiles, SharpInk's, are many and all alike).
  const kind = (c: HTMLCanvasElement) => (c.closest('[data-ink-key]') ? 'page' : 'tile');
  const ordered = [...shown.filter((c) => kind(c) === 'page'), ...shown.filter((c) => kind(c) === 'tile')];
  const canvases = ordered.slice(0, 4).map((c) => {
    const r = c.getBoundingClientRect();
    return { kind: kind(c), scale: Math.round(((r.width * dpr) / c.width) * 10000) / 10000, off: [frac(r.left), frac(r.top)] };
  });
  // Pages drawn as vectors (vectorInk.ts) on screen, and how much each is scaled on the way there:
  // 1 means its layer is laid out at its size on screen and drawn at the screen's resolution;
  // more means WebKit may stretch a bitmap of it (the 2.4.11-2.8.1 ink, pixelated zoomed in).
  const shownVectors = [...document.querySelectorAll<SVGSVGElement>('[data-ink-layer] svg')].filter((v) => {
    const r = v.getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight;
  });
  const vectorScale = shownVectors.slice(0, 4).map((v) => {
    const laidOut = v.width.baseVal.value;
    return laidOut > 0 ? Math.round((v.getBoundingClientRect().width / laidOut) * 10000) / 10000 : 0;
  });
  crashLog.event('ink-grid', { zoom: Math.round(zoom * 10000) / 10000, dpr, shown: shown.length, canvases, vectors: shownVectors.length, vectorScale });
}

/** Committed ink as SVG markup (cached per stroke): high zoom and printing. `paperOf`: for "hole" fills. */
const svgCache = new WeakMap<Stroke, { paper: string; svg: string }>();
function strokesSvg(strokes: Stroke[], paperOf: (s: Stroke) => string): string {
  const one = (s: Stroke) => {
    const paper = paperOf(s);
    const c = svgCache.get(s);
    if (c && c.paper === paper) return c.svg;
    const svg = strokeToSvg(s, 0, paper);
    svgCache.set(s, { paper, svg });
    return svg;
  };
  return [...strokes.filter((s) => s.tool === 'highlighter'), ...strokes.filter((s) => s.tool !== 'highlighter')].map(one).join('');
}

/** Painting a tile that is not on screen yet is spread over frames, this many ms per frame (a third of one, frameRate.ts). */
const TILE_SLICE_MS = () => frameRate.frameMs * 0.36;
/** A change covering more than this share of a tile repaints the whole tile. */
const TILE_FULL_REPAINT = 0.5;

type TilePaint = { strokes: Stroke[]; ratio: number; complete: boolean };

const strokeBoxes = new WeakMap<Stroke, { minY: number; maxY: number }>();
const strokeAreas = new WeakMap<Stroke, DirtyRect>();

/**
 * Where a stroke may paint, from its points with a margin for its width and an arrowhead: cheap,
 * unlike strokePaintBounds, which builds the stroke (runs the ink engine) to know.
 */
function strokeArea(s: Stroke): DirtyRect {
  let r = strokeAreas.get(s);
  if (!r) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of s.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const pad = (s.tool === 'highlighter' ? s.width * 3 : Math.max(9, s.width * 4.6)) + 12;
    r = { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
    strokeAreas.set(s, r);
  }
  return r;
}

function strokeYRange(s: Stroke) {
  let r = strokeBoxes.get(s);
  if (!r) {
    let minY = Infinity, maxY = -Infinity;
    for (const p of s.points) {
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const pad = (s.tool === 'highlighter' ? s.width * 3 : s.width * 2) + 12;
    r = { minY: minY - pad, maxY: maxY + pad };
    strokeBoxes.set(s, r);
  }
  return r;
}

/**
 * Committed ink of one page of the surface (its height, the surface's whole width: ink may go
 * beside a narrower page). Tiles exist only near the viewport (a canvas
 * is up to 14.5 Mpx and WebKit has a tight total canvas budget), and each one is the cached bitmap of
 * its band: it is painted once and then only where something changed.
 *
 *  - Strokes appended on top (the common case while writing) are painted on top.
 *  - Any other change (erasing, undo, moving, restyling) repaints only the area of the strokes that
 *    were removed or added, clipped to it, instead of the whole page: the precision eraser on a
 *    full page repainted hundreds of strokes for every eraser sample.
 *  - A tile is created when it comes within a screen of the viewport and kept until it is more
 *    than 2.5 screens away (scrolling back and forth does not repaint), and a tile that is still
 *    off screen is painted a few ms per frame, so scrolling a dense note does not stall on it.
 *
 * Strokes crossing a page line are painted by both tiles.
 */
/**
 * Paints `job` on ctx a few ms per frame (not at all while two fingers zoom), in the order
 * drawStrokes uses (highlighters, then fills, then ink), then calls done. Returns a cancel.
 */
function paintSliced(ctx: CanvasRenderingContext2D, job: Stroke[], opts: { smooth: boolean }, done: () => void): () => void {
  const passes: ((s: Stroke) => boolean)[] = [
    (s) => s.tool === 'highlighter',
    (s) => s.tool !== 'highlighter' && !!s.fill && s.fill !== 'none',
    (s) => s.tool !== 'highlighter',
  ];
  let pass = 0, i = 0;
  let frame: number | null = null;
  const step = () => {
    frame = null;
    if (tileWork.paused) {
      frame = requestAnimationFrame(step);
      return;
    }
    const until = performance.now() + TILE_SLICE_MS();
    while (pass < passes.length) {
      for (; i < job.length; i++) {
        if (performance.now() > until) {
          frame = requestAnimationFrame(step);
          return;
        }
        const s = job[i];
        if (!passes[pass](s) || !s.points.length) continue;
        if (pass === 0) drawStrokes(ctx, [s], opts);
        else if (pass === 1) paintStrokeFill(ctx, s, opts);
        else paintStrokeInk(ctx, s, opts);
      }
      pass++;
      i = 0;
    }
    done();
  };
  step();
  return () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
}

/** Side of a sharp tile in backing pixels (a tile is 1 MB: always GPU backed, cheap to keep). */
const SHARP_TILE = 512;
/** Most sharp tiles kept per ink layer (the view and its margin; farthest dropped first). */
const SHARP_MAX_TILES = 48;
/** Share of the view added on each side, painted ahead for scrolling. */
const SHARP_MARGIN = 0.25;
/** The view has rested this long (ms) after scrolling: the tiles it needs are painted. */
const SHARP_IDLE_MS = 120;
/** Painting tiles takes at most this long (ms) per frame (half of one at this device's rate); the rest follow on the next frames. */
const SHARP_FRAME_MS = () => frameRate.frameMs / 2;
/**
 * The same for the tiles in view after a zoom: they are painted hidden, the previous zoom's tiles
 * staying on screen, and shown all at once when done (no softer picture first). All in one frame
 * froze a slower tablet for hundreds of ms at the end of every pinch. One frame's time each frame.
 */
const SHARP_VISIBLE_FRAME_MS = () => frameRate.frameMs;
/** The margin's tiles (only needed for the next scroll) wait until the view has rested this long (ms). */
const SHARP_MARGIN_DELAY_MS = 300;

/** A part of the surface (surface px). */
type SurfRect = { x0: number; y0: number; x1: number; y1: number };
/** rect: the surface the tile covers (surface px). */
type SharpTile = { i: number; j: number; rect: SurfRect; canvas: HTMLCanvasElement; painted: Stroke[] | null };

/**
 * Committed ink of one layer where the page is zoomed in past what the page canvases hold sharp
 * (their pixel budget; from about 2x on an iPad), drawn at exactly the screen's resolution.
 *
 * It is a grid of small tiles (SHARP_TILE backing px each, at zoom x
 * devicePixelRatio): only the tiles over the view and a margin exist, each holding the strokes
 * that reach into it. Tiles are painted nearest first a few per frame, so the view sharpens
 * progressively and never allocates one large canvas (WebKit gives a canvas a GPU backing only up
 * to 5120x2880 px, and a 4 GB iPad runs short of GPU memory sooner); scrolling paints only the
 * tiles coming into view, and an edit repaints only the tiles it touches.
 *
 * The tiles are INSIDE the scaled content like the page canvases, so they move and scale with the
 * paper by construction; while two fingers zoom they are scaled as they are, and once the view
 * rests they are painted again for the new scale. The page canvases stay under them, hidden while
 * the painted tiles cover the view (their softer ink would show around the edges) and shown again
 * when a scroll reaches unpainted tiles or a pinch starts, so the ink is never missing.
 *
 * SVG used to do this, but WebKit rasterises a composited SVG inside a CSS-scaled element at its
 * unscaled size and stretches it: on the iPad, ink at 500% was a 1x bitmap magnified five times.
 * A canvas's resolution is the one it is given.
 */
const SharpInk = React.memo(function SharpInk(props: { strokes: Stroke[]; sheets: SheetBox[]; layerKey: string; width: number; height: number; zoom: number; scrollRoot: HTMLElement | null }) {
  const { strokes, layerKey, width: W, height: H, zoom, scrollRoot } = props;
  const holderRef = useRef<HTMLDivElement>(null);
  const tiles = useRef(new Map<string, SharpTile>());
  /** Backing px per surface px of the tiles there are. */
  const scale = useRef(0);
  /**
   * Where the tile grid starts (surface px, within half a backing px of the page's corner): on a
   * whole screen pixel, so every tile is composited at whole pixels (at a fraction its edges
   * were blended with the transparent outside: a faint seam every SHARP_TILE px).
   */
  const origin = useRef({ x: 0, y: 0 });
  const frame = useRef<number | null>(null);
  const marginTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const opts = { smooth: smoothAt(zoom) };

  /** The page's content element (the holder's parent), kept for the cleanup at unmount. */
  const containerRef = useRef<HTMLElement | null>(null);
  /** Hides or shows this layer's page canvases (every page's, also ones added since). */
  const tilesHidden = useRef(false);
  const hidePages = (hide: boolean) => {
    const container = containerRef.current;
    if (!container || tilesHidden.current === hide) return;
    tilesHidden.current = hide;
    for (const sh of latest.current.sheets) {
      const el = container.querySelector<HTMLElement>(`[data-ink-key="${layerKey}:${sh.id}"]`);
      if (el) el.style.visibility = hide ? 'hidden' : '';
    }
    clipPages();
  };

  /** Page canvases with a part cut out (see clipPages). */
  const clipped = useRef(new Set<HTMLElement>());
  /**
   * While the page canvases show under the tiles (zooming out past them, scrolling onto tiles not
   * painted yet, a new zoom), they show only where no tile does: the squares of the visible tiles
   * are cut out of them. Under the tiles as well, translucent ink (highlighters, fills) was drawn
   * twice there: darker until the tiles alone were left, a flash at the end of a zoom.
   */
  const clipPages = () => {
    const container = containerRef.current;
    if (!container) return;
    const shown: SurfRect[] = [];
    if (!tilesHidden.current && holderRef.current?.style.visibility !== 'hidden')
      for (const map of [tiles.current, retiring.current])
        if (map) for (const t of map.values()) if (t.canvas.width > 0 && t.canvas.style.visibility !== 'hidden') shown.push(t.rect);
    const now = new Set<HTMLElement>();
    const { width: W } = latest.current;
    const n = (v: number) => Math.round(v * 100) / 100;
    for (const sh of latest.current.sheets) {
      const mine = shown.filter((b) => b.y1 > sh.top && b.y0 < sh.top + sh.height);
      if (!mine.length) continue;
      const el = container.querySelector<HTMLElement>(`[data-ink-key="${layerKey}:${sh.id}"]`);
      if (!el) continue;
      // The page, less each tile (even-odd: tiles never overlap one another), in the canvas's own px.
      const d = [`M-8 -8H${n(W + 8)}V${n(sh.height + 8)}H-8Z`, ...mine.map((b) => `M${n(b.x0)} ${n(b.y0 - sh.top)}H${n(b.x1)}V${n(b.y1 - sh.top)}H${n(b.x0)}Z`)].join('');
      el.style.clipPath = `path(evenodd, '${d}')`;
      now.add(el);
    }
    for (const el of clipped.current) if (!now.has(el)) el.style.clipPath = '';
    clipped.current = now;
  };

  /** The visible part of the surface, the scale for it and the page's corner on screen (device px); null when off the page. */
  const viewNow = (): { visible: SurfRect; r: number; corner: { x: number; y: number } } | null => {
    const container = containerRef.current;
    if (!container) return null;
    const { width: w, height: h, scrollRoot: root } = latest.current;
    const c = container.getBoundingClientRect();
    const rr = root?.getBoundingClientRect() ?? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const s = c.width / w;
    if (!(s > 0)) return null;
    const visible = { x0: Math.max(0, (rr.left - c.left) / s), x1: Math.min(w, (rr.right - c.left) / s), y0: Math.max(0, (rr.top - c.top) / s), y1: Math.min(h, (rr.bottom - c.top) / s) };
    if (visible.x1 <= visible.x0 || visible.y1 <= visible.y0) return null;
    // Scale and corner as the tiles' own holder (exactly the surface's width) is drawn: the
    // content element's box and the zoom value both differ from it a little, enough to put every
    // tile off whole pixels.
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const o = holderRef.current?.getBoundingClientRect();
    const hs = o && o.width > 0 ? o.width / w : s;
    return { visible, r: hs * dpr, corner: { x: (o ?? c).left * dpr, y: (o ?? c).top * dpr } };
  };

  /** Tile index ranges over `v` at scale r. */
  const tileRange = (v: SurfRect, r: number) => {
    const t = SHARP_TILE / r, o = origin.current;
    const { width: w, height: h } = latest.current;
    return {
      i0: Math.max(Math.floor(-o.x / t), Math.floor((v.x0 - o.x) / t)),
      i1: Math.min(Math.ceil((w - o.x) / t) - 1, Math.floor((v.x1 - o.x - 1e-6) / t)),
      j0: Math.max(Math.floor(-o.y / t), Math.floor((v.y0 - o.y) / t)),
      j1: Math.min(Math.ceil((h - o.y) / t) - 1, Math.floor((v.y1 - o.y - 1e-6) / t)),
    };
  };
  const tileRect = (i: number, j: number, r: number): SurfRect => {
    const t = SHARP_TILE / r, o = origin.current;
    return { x0: o.x + i * t, y0: o.y + j * t, x1: o.x + (i + 1) * t, y1: o.y + (j + 1) * t };
  };

  const inRect = (list: Stroke[], v: SurfRect) =>
    list.filter((st) => {
      const b = strokeArea(st);
      return b.maxX >= v.x0 && b.minX <= v.x1 && b.maxY >= v.y0 && b.minY <= v.y1;
    });

  /** Whether any stroke reaches into tile (i, j): a tile without ink gets no canvas at all. */
  const inkCache = useRef<{ list: Stroke[] | null; r: number; has: Map<string, boolean> }>({ list: null, r: 0, has: new Map() });
  const hasInk = (i: number, j: number) => {
    const list = latest.current.strokes, r = scale.current, c = inkCache.current;
    if (c.list !== list || c.r !== r) inkCache.current = { list, r, has: new Map() };
    const key = `${i},${j}`;
    let v = inkCache.current.has.get(key);
    if (v === undefined) {
      const rect = tileRect(i, j, r);
      v = list.some((st) => {
        const b = strokeArea(st);
        return b.maxX >= rect.x0 && b.minX <= rect.x1 && b.maxY >= rect.y0 && b.minY <= rect.y1;
      });
      inkCache.current.has.set(key, v);
    }
    return v;
  };

  /** The previous zoom's tiles, kept on screen (scaled) until the new zoom's visible tiles are painted. */
  const retiring = useRef<Map<string, SharpTile> | null>(null);
  /** This layer in tileWork.painting while tiles in view are still to be painted. */
  const paintToken = useRef({}).current;
  const dropTiles = (map: Map<string, SharpTile>) => {
    for (const t of map.values()) {
      t.canvas.width = t.canvas.height = 0;
      t.canvas.remove();
    }
    map.clear();
  };
  const dropAll = () => {
    dropTiles(tiles.current);
    if (retiring.current) dropTiles(retiring.current);
    retiring.current = null;
  };

  const paintTile = (t: SharpTile, list: Stroke[]) => {
    const r = scale.current;
    const rect = tileRect(t.i, t.j, r);
    const ctx = t.canvas.getContext('2d');
    if (!ctx) return;
    if (t.canvas.width !== SHARP_TILE) {
      t.canvas.width = t.canvas.height = SHARP_TILE;
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, SHARP_TILE, SHARP_TILE);
    }
    ctx.setTransform(r, 0, 0, r, -rect.x0 * r, -rect.y0 * r);
    drawStrokes(ctx, inRect(list, rect), opts);
    t.painted = list;
    // While the previous zoom's tiles are still shown, new ones wait to be shown together.
    if (!retiring.current) t.canvas.style.visibility = '';
  };

  /** Whether every tile over the visible part is painted with the current strokes. */
  const covered = (visible: SurfRect) => {
    const r = scale.current;
    const g = tileRange(visible, r);
    for (let j = g.j0; j <= g.j1; j++)
      for (let i = g.i0; i <= g.i1; i++) {
        const t = tiles.current.get(`${i},${j}`);
        if (t ? t.painted !== latest.current.strokes : hasInk(i, j)) return false;
      }
    return true;
  };

  /** Paints the tiles the view needs, visible ones first and nearest first, SHARP_FRAME_MS per frame. */
  const paintNeeded = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    if (marginTimer.current !== null) clearTimeout(marginTimer.current);
    frame.current = marginTimer.current = null;
    if (tileWork.paused) {
      tileWork.resume.add(paintNeeded);
      return;
    }
    if (holderRef.current) holderRef.current.style.visibility = '';
    const now = viewNow();
    if (!now) return;
    if (Math.abs(scale.current - now.r) > 1e-3 * now.r) {
      // A new zoom: the old tiles stay on screen, scaled, until this zoom's visible tiles are all
      // painted (in this frame, below), then they go; the page canvases show what they miss.
      hidePages(false);
      if (retiring.current) dropTiles(retiring.current);
      // Only the old tiles on screen are kept (the transition costs little memory).
      const old = new Map<string, SharpTile>();
      for (const [key, tile] of tiles.current) {
        const b = tileRect(tile.i, tile.j, scale.current), vis = now.visible;
        if (b.x1 > vis.x0 && b.x0 < vis.x1 && b.y1 > vis.y0 && b.y0 < vis.y1) {
          old.set(key, tile);
          tiles.current.delete(key);
        }
      }
      dropTiles(tiles.current);
      retiring.current = old;
      tiles.current = new Map();
      scale.current = now.r;
      origin.current = { x: (Math.round(now.corner.x) - now.corner.x) / now.r, y: (Math.round(now.corner.y) - now.corner.y) / now.r };
    }
    const r = scale.current, v = now.visible;
    const mx = (v.x1 - v.x0) * SHARP_MARGIN, my = (v.y1 - v.y0) * SHARP_MARGIN;
    const want = tileRange({ x0: v.x0 - mx, y0: v.y0 - my, x1: v.x1 + mx, y1: v.y1 + my }, r);
    const cx = (v.x0 + v.x1) / 2, cy = (v.y0 + v.y1) / 2, t = SHARP_TILE / r;
    const dist = (i: number, j: number) => Math.hypot((i + 0.5) * t - cx, (j + 0.5) * t - cy);
    // Tiles away from the view go, then the farthest while there are too many (memory stays
    // bounded however far the view travels).
    const drop = (key: string, tile: SharpTile) => {
      tile.canvas.width = tile.canvas.height = 0;
      tile.canvas.remove();
      tiles.current.delete(key);
    };
    for (const [key, tile] of [...tiles.current]) if (tile.i < want.i0 || tile.i > want.i1 || tile.j < want.j0 || tile.j > want.j1) drop(key, tile);
    const byDistance = [...tiles.current].sort((a, b) => dist(b[1].i, b[1].j) - dist(a[1].i, a[1].j));
    while (tiles.current.size > SHARP_MAX_TILES) drop(...byDistance.shift()!);
    const list = latest.current.strokes;
    const seen = tileRange(v, r);
    const todo: { i: number; j: number; d: number; margin: boolean }[] = [];
    for (let j = want.j0; j <= want.j1; j++)
      for (let i = want.i0; i <= want.i1; i++)
        if (tiles.current.get(`${i},${j}`)?.painted !== list && hasInk(i, j)) todo.push({ i, j, d: dist(i, j), margin: i < seen.i0 || i > seen.i1 || j < seen.j0 || j > seen.j1 });
    todo.sort((a, b) => Number(a.margin) - Number(b.margin) || a.d - b.d).splice(SHARP_MAX_TILES);
    if (todo.length && !todo[0].margin) tileWork.painting.add(paintToken);
    else tileWork.painting.delete(paintToken);
    const holder = holderRef.current;
    let rested = false;
    const step = () => {
      frame.current = null;
      if (!holder || latest.current.strokes !== list || Math.abs(scale.current - r) > 1e-9) {
        tileWork.painting.delete(paintToken);
        return;
      }
      if (retiring.current && (!todo.length || todo[0].margin)) {
        // This zoom's visible tiles are all painted: shown, and the old ones gone, in one frame.
        dropTiles(retiring.current);
        retiring.current = null;
        for (const t of tiles.current.values()) if (t.painted) t.canvas.style.visibility = '';
      }
      if (!rested && todo[0]?.margin) {
        rested = true;
        marginTimer.current = setTimeout(() => {
          marginTimer.current = null;
          frame.current = requestAnimationFrame(step);
        }, SHARP_MARGIN_DELAY_MS);
        return;
      }
      // The visible tiles first (SHARP_VISIBLE_FRAME_MS a frame), the margin's after a rest.
      const until = performance.now() + (todo[0]?.margin ? SHARP_FRAME_MS() : SHARP_VISIBLE_FRAME_MS());
      while (todo.length && (rested || !todo[0].margin) && performance.now() < until) {
        const { i, j } = todo.shift()!;
        const key = `${i},${j}`;
        let tile = tiles.current.get(key);
        if (!tile) {
          const canvas = document.createElement('canvas');
          const rect = tileRect(i, j, r);
          // Placed by a transform, not left / width: layout rounds those to 1/64 px before the zoom
          // scales them, which put the tiles off whole screen pixels again (a seam at each edge).
          Object.assign(canvas.style, {
            position: 'absolute', left: '0', top: '0', width: `${SHARP_TILE}px`, height: `${SHARP_TILE}px`,
            transformOrigin: '0 0', transform: `matrix(${1 / r}, 0, 0, ${1 / r}, ${rect.x0}, ${rect.y0})`, visibility: 'hidden',
          });
          holder.appendChild(canvas);
          tile = { i, j, rect, canvas, painted: null };
          tiles.current.set(key, tile);
        }
        paintTile(tile, list);
      }
      if (!todo.length || todo[0].margin) tileWork.painting.delete(paintToken);
      if (retiring.current && (!todo.length || todo[0].margin)) {
        // This zoom's visible tiles are all painted: shown, and the old ones gone, in one frame.
        dropTiles(retiring.current);
        retiring.current = null;
        for (const t of tiles.current.values()) if (t.painted) t.canvas.style.visibility = '';
      }
      const cur = viewNow();
      if (cur && Math.abs(cur.r - r) <= 1e-3 * r) hidePages(!tileWork.paused && covered(cur.visible));
      clipPages();
      if (todo.length) frame.current = requestAnimationFrame(step);
    };
    step();
  };

  // Declared before the effects that use containerRef, so it is set when they run.
  useLayoutEffect(() => {
    containerRef.current = holderRef.current?.parentElement ?? null;
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      if (marginTimer.current !== null) clearTimeout(marginTimer.current);
      tileWork.resume.delete(paintNeeded);
      tileWork.painting.delete(paintToken);
      tilesHidden.current = true;
      hidePages(false);
      // WebKit's canvas memory is tight: give the pixels back now.
      dropAll();
      clipPages();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The view: after a zoom (and its pinch), and once scrolling rests. A new zoom shows the page
  // canvases at once and is painted on the next frame, once the viewport has put the scroll
  // position right for it.
  useLayoutEffect(() => {
    hidePages(false);
    let first: number | null = requestAnimationFrame(() => {
      first = null;
      paintNeeded();
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const later = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(paintNeeded, SHARP_IDLE_MS);
    };
    // Scrolling onto tiles not painted yet: the page canvases show the ink there at once (painting
    // tiles while it scrolls cost frames: they are painted once it rests).
    const scrolled = () => {
      if (tilesHidden.current) {
        const now = viewNow();
        if (!now || Math.abs(now.r - scale.current) > 1e-3 * now.r || !covered(now.visible)) hidePages(false);
      }
      later();
    };
    // While two fingers zoom, only the tiles are on screen as long as they cover the view (the
    // page canvases under them as well were twice the layers to composite on every frame of the
    // pinch); once zooming out or moving shows more than the painted tiles, the page canvases
    // come back under them.
    const pinching = () => {
      if (!tilesHidden.current) return;
      const now = viewNow();
      if (!now || !covered(now.visible)) hidePages(false);
    };
    const target: HTMLElement | Window = scrollRoot ?? window;
    target.addEventListener('scroll', scrolled, { passive: true });
    window.addEventListener('resize', later);
    tileWork.pause.add(pinching);
    tileWork.moved.add(pinching);
    return () => {
      if (first !== null) cancelAnimationFrame(first);
      if (timer) clearTimeout(timer);
      tileWork.resume.delete(paintNeeded);
      tileWork.pause.delete(pinching);
      tileWork.moved.delete(pinching);
      target.removeEventListener('scroll', scrolled);
      window.removeEventListener('resize', later);
    };
  }, [zoom, W, H, scrollRoot]); // eslint-disable-line react-hooks/exhaustive-deps

  // The strokes: like the page canvases, appended strokes are painted on top of the tiles they
  // reach and any other change repaints the tiles of what changed, in the same frame as the edit.
  const prevStrokes = useRef(strokes);
  useLayoutEffect(() => {
    const before = prevStrokes.current;
    prevStrokes.current = strokes;
    // Also without a single tile (zoomed in over empty paper: none were needed): the page canvases are
    // hidden then, so returning here left a stroke written there invisible once the shell's native
    // line cleared, until something else repainted.
    if (before === strokes) return;
    const r = scale.current;
    const n = before.length;
    const appended = strokes.length > n && before.every((st, i) => strokes[i] === st) && strokes.slice(n).every((st) => st.tool !== 'highlighter' && (!st.fill || st.fill === 'none'));
    let area: DirtyRect | null = null;
    if (!appended) {
      const was = new Set(before), now = new Set(strokes);
      for (const st of before) if (!now.has(st)) area = unionRect(area, strokePaintBounds(st));
      for (const st of strokes) if (!was.has(st)) area = unionRect(area, strokePaintBounds(st));
    }
    const added = appended ? strokes.slice(n) : [];
    for (const tile of tiles.current.values()) {
      if (tile.painted !== before && tile.painted !== strokes) {
        paintTile(tile, strokes);
        continue;
      }
      if (tile.painted !== before) continue;
      const rect = tileRect(tile.i, tile.j, r);
      if (appended) {
        const mine = inRect(added, rect);
        if (mine.length) {
          const ctx = tile.canvas.getContext('2d');
          if (ctx) for (const st of mine) drawStroke(ctx, st, opts);
        }
        tile.painted = strokes;
      } else if (!area || (area.maxX >= rect.x0 && area.minX <= rect.x1 && area.maxY >= rect.y0 && area.minY <= rect.y1)) {
        paintTile(tile, strokes);
      } else {
        tile.painted = strokes;
      }
    }
    clipPages();
    // Tiles still being painted for the old strokes, or ink where there was none (no tile yet):
    // the tiles the view still needs.
    if (frame.current !== null || marginTimer.current !== null || added.length || area) paintNeeded();
  }, [strokes]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={holderRef} data-ink-layer className="absolute left-0 top-0 pointer-events-none" style={{ width: W, height: 0 }} />;
});

/** What a tile's canvas shows: its strokes, at what resolution, and whether as the smooth line. */
type TileShown = { strokes: Stroke[]; ratio: number; smooth: boolean };

/** One stroke's fill or ink as SVG (strokeSvgParts): the same object, nothing re-rendered. */
const StrokeSvg = React.memo(function StrokeSvg({ s, part }: { s: Stroke; part: 'fill' | 'ink' }) {
  return <g dangerouslySetInnerHTML={{ __html: strokeSvgParts(s)[part] }} />;
});

/**
 * A page's finished ink as vectors (vectorInk.ts), in drawStrokes' order: highlighters, then the
 * fills, then the ink. Each stroke is an element of its own, so a new stroke adds one and only its
 * area is painted.
 *
 * The SVG is laid out at its size on screen (`zoom` times the page) and scaled back by 1/zoom, as a
 * compositing layer of its own (Blocks.tsx `ScreenScaled`, the same for formulas). The page's zoom
 * is a CSS scale, and WebKit rasterises a composited layer inside it at the scale it first had and
 * stretches that bitmap: laid out at page size (2.4.11-2.8.1), the iPad's ink was a 1x bitmap
 * magnified by the zoom, pixelated zoomed in (headless Chromium re-rasterises, so the bench never
 * showed it). This layer's scale on screen is always 1: WebKit draws the vectors at exactly the
 * screen's resolution at any zoom, laid out again when the zoom changes. A layer over about 2000
 * px a side is tiled by the browser, so zoomed far in only the tiles near the screen hold pixels.
 * `ink-grid` in the crash log records each page's scale on screen (`vectorScale`, 1 = native).
 */
const VectorInk = React.memo(
  React.forwardRef<SVGSVGElement, { strokes: Stroke[]; top: number; width: number; height: number; zoom: number }>(function VectorInk({ strokes, top, width, height, zoom }, ref) {
    const hl = strokes.filter((st) => st.tool === 'highlighter');
    const ink = strokes.filter((st) => st.tool !== 'highlighter');
    const lz = layoutZoom(zoom, width, height);
    return (
      <div style={{ width: width * lz, height: height * lz, transform: `scale(${1 / lz})`, transformOrigin: '0 0', willChange: 'transform' }}>
        <svg ref={ref} width={width * lz} height={height * lz} viewBox={`0 ${top} ${width} ${height}`} style={{ display: 'block' }}>
          <g>{hl.map((st) => <StrokeSvg key={st.id} s={st} part="ink" />)}</g>
          <g>{ink.filter((st) => st.fill && st.fill !== 'none').map((st) => <StrokeSvg key={st.id} s={st} part="fill" />)}</g>
          <g>{ink.map((st) => <StrokeSvg key={st.id} s={st} part="ink" />)}</g>
        </svg>
      </div>
    );
  })
);

const InkTile = React.memo(function InkTile(props: { eager: boolean; top: number; width: number; height: number; strokes: Stroke[]; ratio: number; smooth: boolean; scrollRoot: HTMLElement | null; inkKey: string; vector: boolean; zoom: number }) {
  const { eager, top, width: W, height: H, strokes, ratio, smooth, scrollRoot, inkKey, vector, zoom } = props;
  const mine = useMemo(() => strokes.filter((s) => {
    const r = strokeYRange(s);
    return r.maxY >= top && r.minY <= top + H;
  }), [strokes, top, H]);
  const holderRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [alive, setAlive] = useState(eager);
  const onScreen = useRef(eager);
  /** Within half a screen of the view: the canvas is displayed (see `shown` below). */
  const shown = useRef(true);
  /** The canvas's nudge onto whole screen pixels (page px, see `align`). */
  const nudge = useRef({ x: 0, y: 0, el: null as HTMLCanvasElement | null });
  /**
   * Puts the canvas's corner on a whole screen pixel. The page tops are at zoom x page height, a
   * fraction of a device px at most zooms (at 126%, the iPad Pro's full width, 0.16-0.39 px): the
   * compositor then resampled the whole canvas, and every finished stroke went soft beside the
   * shell's crisp live line. The nudge is under half a device px (SharpInk's tiles do the same
   * with their origin). Scrolling moves by whole device px, so only a new zoom or layout needs it.
   */
  const align = () => {
    const c = canvasRef.current;
    if (!c || !shown.current || !c.isConnected) return;
    const r = c.getBoundingClientRect();
    const s = r.width / W;
    if (!(s > 0)) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const off = (v: number) => (Math.round(v * dpr) - v * dpr) / (dpr * s);
    const dx = off(r.left), dy = off(r.top);
    if (Math.abs(dx) * s * dpr < 0.002 && Math.abs(dy) * s * dpr < 0.002) return;
    const n = nudge.current;
    if (n.el !== c) Object.assign(n, { x: 0, y: 0, el: c });
    n.x += dx;
    n.y += dy;
    // Back within half a device px (the content may have moved by more since the last nudge).
    const half = 0.5 / (dpr * s);
    if (Math.abs(n.x) > half) n.x -= Math.round(n.x / (2 * half)) * 2 * half;
    if (Math.abs(n.y) > half) n.y -= Math.round(n.y / (2 * half)) * 2 * half;
    c.style.transform = `translate(${n.x}px, ${n.y}px)`;
  };
  const applyShown = () => {
    // Vectors: their screen-sized layer (VectorInk's wrapper), not just the SVG in it.
    const c = canvasRef.current ?? svgRef.current?.parentElement;
    if (c) c.style.display = shown.current ? '' : 'none';
    if (shown.current) align();
  };
  // Again after the zoom places the content (a sub-pixel translate, useViewport) and on resizing.
  useEffect(() => {
    let raf: number | null = null;
    const later = () => {
      if (raf !== null) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = null;
        align();
      });
    };
    window.addEventListener(CONTENT_PLACED, later);
    window.addEventListener('resize', later);
    later();
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      window.removeEventListener(CONTENT_PLACED, later);
      window.removeEventListener('resize', later);
    };
  }, [ratio, alive, top, W, H]);
  useEffect(() => {
    const el = holderRef.current;
    if (!el) return;
    // A page coming near while two fingers zoom (zooming out) is made once they lift: painting it
    // in the middle of the pinch (a whole page at once) stalled the gesture on slower tablets.
    const wake = () => setAlive(true);
    const near = new IntersectionObserver((en) => {
      if (!en.some((e) => e.isIntersecting)) return;
      if (tileWork.paused) tileWork.resume.add(wake);
      else wake();
    }, { root: scrollRoot, rootMargin: '100% 0px' });
    const far = new IntersectionObserver((en) => !en.some((e) => e.isIntersecting) && setAlive(false), { root: scrollRoot, rootMargin: '250% 0px' });
    const view = new IntersectionObserver((en) => (onScreen.current = en.some((e) => e.isIntersecting)), { root: scrollRoot, rootMargin: '0px' });
    // A painted tile that is off screen keeps its pixels but leaves the rendering (display: none):
    // every displayed canvas was handed to the compositor again on each frame, so with all the
    // tiles kept around the view, writing on a long note got slower with every page (measured:
    // 8 pages took 3x the frame work of 1 and dropped frames on a slower tablet). It is shown
    // again, without repainting, before it scrolls into view.
    const show = new IntersectionObserver((en) => {
      shown.current = en.some((e) => e.isIntersecting);
      applyShown();
    }, { root: scrollRoot, rootMargin: '50% 0px' });
    near.observe(el);
    far.observe(el);
    view.observe(el);
    show.observe(el);
    return () => {
      tileWork.resume.delete(wake);
      near.disconnect();
      far.disconnect();
      view.disconnect();
      show.disconnect();
    };
  }, [scrollRoot]);
  /** What the canvas shows now (complete); null when it shows nothing usable. */
  const painted = useRef<TileShown | null>(null);
  const cancelSlices = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelSlices.current?.(), []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    cancelSlices.current?.();
    cancelSlices.current = null;
    if (!canvas || !alive) {
      painted.current = null;
      return;
    }
    applyShown();
    const w = Math.round(W * ratio), h = Math.round(H * ratio);
    const prev = painted.current;

    // A new resolution or line (the zoom changed): the canvas keeps showing its picture, stretched
    // in place, while the new one is painted off screen a few ms per frame; then it is copied in
    // at once. Repainting the canvas itself left it blank or half painted, or froze the page while
    // every tile on screen was painted in one go.
    if (prev && (prev.ratio !== ratio || prev.smooth !== smooth) && canvas.width > 0) {
      const off = document.createElement('canvas');
      off.width = w;
      off.height = h;
      const octx = off.getContext('2d');
      if (!octx) return;
      octx.setTransform(ratio, 0, 0, ratio, 0, -top * ratio);
      const job = mine;
      cancelSlices.current = paintSliced(octx, job, { smooth }, () => {
        cancelSlices.current = null;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(off, 0, 0);
        ctx.setTransform(ratio, 0, 0, ratio, 0, -top * ratio);
        painted.current = { strokes: job, ratio, smooth };
        off.width = off.height = 0;
      });
      return;
    }

    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      painted.current = null;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, -top * ratio);
    const opts = { smooth };
    const same = painted.current;
    painted.current = { strokes: mine, ratio, smooth };
    if (same && same.strokes === mine) return;
    // Every edit gives every tile a new list; a tile whose strokes are the same ones in the same
    // order has nothing to paint. (It used to fall through to "same strokes in another order" and
    // repaint completely: each finished stroke repainted every page kept around the view.)
    if (same && same.strokes.length === mine.length && same.strokes.every((s, i) => mine[i] === s)) return;

    if (same) {
      // Appended pen strokes: painted on top.
      const n = same.strokes.length;
      if (mine.length > n && same.strokes.every((s, i) => mine[i] === s) && mine.slice(n).every((s) => s.tool !== 'highlighter' && (!s.fill || s.fill === 'none'))) {
        for (const s of mine.slice(n)) drawStroke(ctx, s, opts);
        return;
      }
      // Anything else: repaint the area of what changed.
      const before = new Set(same.strokes), after = new Set(mine);
      let area: DirtyRect | null = null;
      for (const s of same.strokes) if (!after.has(s)) area = unionRect(area, strokePaintBounds(s));
      for (const s of mine) if (!before.has(s)) area = unionRect(area, strokePaintBounds(s));
      if (!area) {
        // Same strokes in another order: repaint all of them.
        area = { minX: 0, minY: top, maxX: W, maxY: top + H };
      }
      // Whole pixels of this canvas (its own origin is the page's top, not the surface's).
      const px = pixelAligned(ctx, area);
      const x0 = Math.max(0, px.minX), y0 = Math.max(top, px.minY);
      const x1 = Math.min(W, px.maxX), y1 = Math.min(top + H, px.maxY);
      if (x1 <= x0 || y1 <= y0) return;
      if ((x1 - x0) * (y1 - y0) < TILE_FULL_REPAINT * W * H) {
        const hit = mine.filter((s) => {
          const b = strokePaintBounds(s);
          return b.maxX >= x0 && b.minX <= x1 && b.maxY >= y0 && b.minY <= y1;
        });
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, y0, x1 - x0, y1 - y0);
        ctx.clip();
        ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
        drawStrokes(ctx, hit, opts);
        ctx.restore();
        return;
      }
    }

    ctx.clearRect(0, top, W, H);
    // A tile with nothing to show yet: on screen it is painted at once, off screen (scrolling
    // towards it) in slices, taken as painted only at the end.
    if (onScreen.current || mine.length < 40) {
      drawStrokes(ctx, mine, opts);
      return;
    }
    painted.current = null;
    const job = mine;
    cancelSlices.current = paintSliced(ctx, job, { smooth }, () => {
      cancelSlices.current = null;
      painted.current = { strokes: job, ratio, smooth };
    });
  }, [mine, ratio, smooth, alive, top, W, H]);
  return (
    <div ref={holderRef} data-ink-key={inkKey} data-ink-layer className="absolute left-0 pointer-events-none" style={{ top, width: W, height: H }}>
      {alive && mine.length > 0 && (vector ? <VectorInk ref={svgRef} strokes={mine} top={top} width={W} height={H} zoom={zoom} /> : <canvas ref={canvasRef} style={{ width: W, height: H }} />)}
    </div>
  );
});

/** A shell sample as Rust's live session reads it (documentPen): x, y, force, page time, altitude, azimuth. */
function shellSample(q: PencilSample): number[] {
  return [q.clientX, q.clientY, q.pressure, q.timeStamp, q.altitudeAngle, q.azimuthAngle];
}

function stylusAngles(e: PointerEvent): { alt?: number; az?: number } {
  const anyE = e as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
  if (e.pointerType !== 'pen') return {};
  if (typeof anyE.altitudeAngle === 'number') return { alt: anyE.altitudeAngle, az: anyE.azimuthAngle };
  if (e.tiltX || e.tiltY) {
    const tx = (e.tiltX * Math.PI) / 180, ty = (e.tiltY * Math.PI) / 180;
    return { alt: Math.PI / 2 - Math.atan(Math.hypot(Math.tan(tx), Math.tan(ty))), az: Math.atan2(Math.tan(ty), Math.tan(tx)) };
  }
  return {};
}

type DirtyRect = { minX: number; minY: number; maxX: number; maxY: number };


/** Snap indicator: orange for shapes (PDEDraw), a small blue dot for grid points. */
function drawSnapDot(ctx: CanvasRenderingContext2D, dot: { x: number; y: number }, grid: boolean, k: number): DirtyRect {
  const r = (grid ? 4 : 6) * k;
  ctx.save();
  ctx.fillStyle = grid ? '#3B82F6' : '#F97316';
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 2 * k;
  ctx.beginPath();
  ctx.arc(dot.x, dot.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
  return { minX: dot.x - r - 2 * k, minY: dot.y - r - 2 * k, maxX: dot.x + r + 2 * k, maxY: dot.y + r + 2 * k };
}

/** Dimension label (length / angle / size) drawn next to the pen, constant size on screen. */
function drawMeasure(ctx: CanvasRenderingContext2D, text: string, at: { x: number; y: number }, k: number, pageWidth: number): DirtyRect {
  ctx.save();
  ctx.font = `600 ${12 * k}px -apple-system, system-ui, sans-serif`;
  const w = ctx.measureText(text).width + 12 * k;
  const h = 20 * k;
  // Above-right of the pen tip, kept on the page.
  const x = Math.min(pageWidth - w - 2, Math.max(2, at.x + 14 * k));
  const y = Math.max(2, at.y - 14 * k - h);
  ctx.fillStyle = 'rgba(17,24,39,0.82)';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, 6 * k);
  else ctx.rect(x, y, w, h);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 6 * k, y + h / 2);
  ctx.restore();
  return { minX: x - 1, minY: y - 1, maxX: x + w + 1, maxY: y + h + 1 };
}

function unionRect(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b;
  if (!b) return a;
  return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
}


/** Time to wait for the iOS shell's first Pencil samples before using the web events. */
const NATIVE_GRACE_MS = 120;
/** Web samples closer together in time than this (ms) have unreliable timestamps (retimeWebSamples). */
const MIN_SAMPLE_DT = 1;
/** The shell's samples stopped while web pointer events keep coming: switch to the web events. */
const NATIVE_STALL_MS = 60;
/** ... and only once the web events show the pen this far (px) from the last native sample. */
const NATIVE_STALL_PX = 2;
/** Longest wait for the shell's final samples after the web pointerup. */
const NATIVE_END_WAIT_MS = 80;

/** A raw sample for the pen recorder; `arrival` is when the app got it, on the stroke's clock. */
function recSample(pt: Point, force: number, start: number): RecordedSample {
  const r = (v: number, k = 100) => Math.round(v * k) / k;
  return [r(pt.x), r(pt.y), pt.t ?? 0, r(force > 0 ? force : 0, 10000), r(performance.now() - start, 10), r(pt.alt ?? 0, 1000), r(pt.az ?? 0, 1000)];
}

/** Event time on the performance.now() clock (coalesced samples carry their own time). */
function eventTime(e: { timeStamp?: number }): number {
  const now = performance.now();
  const ts = e.timeStamp;
  return typeof ts === 'number' && ts > 0 && Math.abs(now - ts) < 1000 ? ts : now;
}

/**
 * The Pencil's predicted sample, used to hide a frame of latency, only while the pen is not
 * slowing down and only half way: full predictions shot past the end of every stroke and were
 * then pulled back. Disabled to eliminate prediction overshoot and snap-back on liftoff.
 */
function dampedPrediction(_points: Point[], _q: Point | null): Point[] {
  return [];
}

const CanvasPageImpl: React.FC<CanvasPageProps> = (props) => {
  const {
    page, tools, zoom, editor, gestures, selection, setSelection,
    selectedBlockId, setSelectedBlockId, editingTextId, setEditingTextId, onEditLatex, printMode, printBare, printSheet, scrollRoot, layout,
  } = props;
  const pageIndex = 0;
  const PAGE_W = layout.width, PAGE_H = layout.height;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  /** The page (sheet) at surface height y. */
  const sheetAt = (y: number): SheetBox => layoutRef.current.sheets[sheetIndexAt(layoutRef.current, y)];
  const sizeRef = useRef({ w: PAGE_W, h: PAGE_H });
  sizeRef.current = { w: PAGE_W, h: PAGE_H };
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLDivElement>(null);
  const activeCanvasRef = useRef<HTMLCanvasElement>(null);
  const visible = true;
  const adaptDark = !printMode && !!props.adaptDarkPaper;
  /** Blocks: the default ink follows the paper of the page they are on. */
  const darkAt = (y: number) => paperIsDark(sheetAt(y).paperColor, adaptDark);
  const inkAt = (y: number) => (darkAt(y) ? '#F3F4F6' : '#111827');
  const pageRef = useRef(page);
  pageRef.current = page;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  /** Paper under the pen (the Draw tool snaps to its lattice). */
  const paperStyleRef = useRef(layout.sheets[0].paperStyle);
  /**
   * The native canvas (opt-in, Settings > Diagnostics; docs/rust-native-canvas.md N2) draws this
   * page's ink and paper under the see-through web view; the page keeps all input and logic and
   * hides only its own committed ink. Not for print pages, nor for pages whose blocks it cannot
   * draw yet: a PDF page or a picture in the web view would cover the native ink (N4).
   */
  const isNative = !!props.nativeCanvas && !printMode;
  // PDF pages, text boxes, formulas and TikZ are pictures of the canvas too (PdfBackground
  // `native`, services/blockPictures.ts): the scene with pictures.
  const hasImages =
    isNative && ((page.imageBlocks?.length ?? 0) > 0 || layout.sheets.some((sh) => sh.pdf) || (page.textBlocks?.length ?? 0) > 0 || page.latexBlocks.length > 0);
  // Exactly the zoom fitting the width uses (useViewport's fitWidthZoom), not a rounder one: the
  // canvases are then 1:1 with the screen at fit width. Rounded to a quarter, a note view 816 px
  // wide fit at 1.02 with canvases drawn for 1.00 and stretched 2%: every finished stroke came out
  // soft next to the native live ink, crisp while writing and blurry at lift. Any resampling
  // softens the ink (a canvas 3% too large and shrunk did too).
  const fitZoom = () => Math.max(1, Math.min(PAGE_CANVAS_MAX_ZOOM, ((scrollRoot?.clientWidth || window.innerWidth) - 2 * FIT_MARGIN) / PAGE_W));
  const [pageZoom, setPageZoom] = useState(fitZoom);
  useEffect(() => {
    const onResize = () => setPageZoom(fitZoom());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [scrollRoot, PAGE_W]); // eslint-disable-line react-hooks/exhaustive-deps
  /**
   * The PDF pages' drawings for the canvas (by `pdf:sheet:part`, in sheet px): placed from the
   * layout as pictures under all of the page's ink, the whole page first, the sharp part in view
   * over it.
   */
  const [pdfPictures, setPdfPictures] = useState<ReadonlyMap<string, { sheet: string; pic: PdfPicture }>>(() => new Map());
  /** Every PDF page whole, the ones far from the view too (Rust draws them as they come near). */
  const pdfBases = usePdfBases(isNative && !printMode, layout.sheets, pageZoom);
  const pdfPictureSetters = useRef(new Map<string, (part: 'base' | 'sharp', pic: PdfPicture | null) => void>());
  const pdfNative = (sheet: string) => {
    let f = pdfPictureSetters.current.get(sheet);
    if (!f) {
      f = (part, pic) =>
        setPdfPictures((prev) => {
          const id = `pdf:${sheet}:${part}`;
          const old = prev.get(id);
          if (!pic && !old) return prev;
          if (old && old.pic.dataUrl !== pic?.dataUrl) forgetImage(old.pic.dataUrl);
          const next = new Map(prev);
          if (pic) next.set(id, { sheet, pic });
          else next.delete(id);
          return next;
        });
      pdfPictureSetters.current.set(sheet, f);
    }
    return f;
  };
  /** When the page sent the canvas its first frame (performance.now()): the health checks wait for it. */
  const firstFrameAt = useRef(0);

  // Where the canvas draws them: read from the page's own box in the animation frame after anything
  // that may move it (scroll, resize, the visual viewport, a placed zoom, each pinch frame's
  // transform: tileWork.moved, a theme change), never every frame at rest (3.1.0), so scrolling,
  // zooming, a pinch's CSS transform and the sub-pixel placement are all followed (device px; the
  // shell's view covers the web view from its origin). Sent only when it changes. The sheets go
  // compact (crates/canvas FrameSpec: the note's distinct papers, each sheet's box and paper, its
  // ink the scene `page:sheet`), once per layout; afterwards only the surface's place, and that
  // only while the page places it (while Rust owns the camera it places it itself, ADR-008).
  useEffect(() => {
    if (!isNative) return;
    const styleCode: Record<string, number> = { ruled: 1, narrow: 2, lines: 3, narrowLines: 4, grid: 5, graph: 6, dots: 7 };
    const rgb01 = (hex: string): [number, number, number] => {
      const n = parseInt(hex.slice(1, 7), 16) || 0;
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    };
    // The sheets and their papers: once per layout (ADR-007: never per frame for the note's length).
    const papers: { style: number; base: [number, number, number, number]; dark: boolean; pattern: [number, number, number] | null }[] = [];
    const paperIx = new Map<string, number>();
    const sheets = layout.sheets.map((sh) => {
      const paper = {
        style: styleCode[sh.paperStyle] ?? 0,
        base: [...rgb01(paperHex(sh.paperColor, adaptDark)), 1] as [number, number, number, number],
        dark: paperIsDark(sh.paperColor, adaptDark),
        pattern: sh.patternColor && /^#[0-9a-f]{6}$/i.test(sh.patternColor) ? rgb01(sh.patternColor) : null,
      };
      const key = JSON.stringify(paper);
      let p = paperIx.get(key);
      if (p === undefined) {
        paperIx.set(key, (p = papers.length));
        papers.push(paper);
      }
      return { id: sh.id, b: [sh.left, sh.top, sh.width, sh.height] as [number, number, number, number], p };
    });
    let raf = 0;
    let alive = true;
    let sentDesk = '';
    let lastCheap = '';
    const tick = () => {
      raf = 0;
      if (!alive) return;
      const el = containerRef.current;
      if (!el || !layout.width) return;
      const r = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      // Client px to the shell's view (it covers the web view from its origin): the visual
      // viewport's offset and scale (iOS scrolls the web view under the keyboard).
      const vv = window.visualViewport;
      const vs = vv?.scale ?? 1, vx = vv?.offsetLeft ?? 0, vy = vv?.offsetTop ?? 0;
      const k = (r.width / layout.width) * dpr * vs;
      const x0 = (r.left - vx) * dpr * vs, y0 = (r.top - vy) * dpr * vs;
      const desk = deskRgba();
      const owned = !!cameraFeed.latest?.owned;
      const deskKey = desk.join();
      const cheap = owned ? `${deskKey}|own` : `${deskKey}|${k}|${x0}|${y0}`;
      if (cheap === lastCheap) return;
      lastCheap = cheap;
      // Where this surface was (device px): the canvas puts every placement at one transform from
      // it (or, while the Rust camera moves the note, from the camera's).
      const surface = [k, x0, y0] as [number, number, number];
      if (!firstFrameAt.current) firstFrameAt.current = performance.now();
      if (deskKey !== sentDesk) {
        sentDesk = deskKey;
        const pages = hasImages ? [{ page: page.id, tf: [k, 0, 0, k, x0, y0] as [number, number, number, number, number, number], paper: null }] : [];
        const ink = hasImages ? '' : page.id;
        void rustSetCanvasFrame({ clear: desk, papers, sheets, ink, pages, surface });
      } else if (!owned) void rustSetCanvasFrame({ surface, keep: true });
    };
    const schedule = () => {
      if (!alive || raf) return;
      raf = requestAnimationFrame(tick);
    };
    const target: HTMLElement | Window = scrollRoot ?? window;
    target.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);
    window.addEventListener(CONTENT_PLACED, schedule);
    tileWork.moved.add(schedule);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    if (ro && containerRef.current) ro.observe(containerRef.current);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    schedule();
    // What the canvas did with it, for the crash report (Send to PC): attached, frames drawn, GPU, errors.
    const status = setTimeout(() => {
      void rustGetCanvasStats().then((st) => crashLog.event('canvas-status', st ?? { bridge: 'no reply' }));
    }, 2000);
    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      clearTimeout(status);
      target.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('scroll', schedule);
      window.removeEventListener(CONTENT_PLACED, schedule);
      tileWork.moved.delete(schedule);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [isNative, page.id, layout, hasImages, adaptDark, scrollRoot]);

  // Never a black page: once a second, whether the canvas really draws; if not, the page draws
  // the note itself for the rest of the run (rustCore `fallBackFromNativeCanvas`). Its own effect:
  // the frame's is made again with every layout.
  useEffect(() => {
    if (!isNative) return;
    let prev: Record<string, unknown> | null = null;
    let silent = 0, bad = 0;
    // In the background the app has no surface, and gets one a moment after it is back: judged then
    // (until 2026-12-28), a note left open came back drawn by the page for the rest of the run.
    let since = performance.now();
    const hidden = () => document.visibilityState === 'hidden';
    const again = () => {
      since = performance.now();
      prev = null;
      silent = bad = 0;
    };
    document.addEventListener('visibilitychange', again);
    const health = setInterval(() => {
      if (!firstFrameAt.current || canvasFellBack() || hidden()) return;
      const asked = since;
      void rustGetCanvasStats().then((st) => {
        if (canvasFellBack() || hidden() || asked !== since) return;
        silent = st ? 0 : silent + 1;
        const why = canvasHealth(prev, st, Math.max(since, firstFrameAt.current), performance.now());
        bad = why ? bad + 1 : 0;
        if (why && (st ? bad >= 2 : silent >= 3)) fallBackFromNativeCanvas(why, st);
        prev = st;
      });
    }, 1000);
    return () => {
      clearInterval(health);
      document.removeEventListener('visibilitychange', again);
    };
  }, [isNative]);

  // Strokes being moved / reshaped are drawn on a floating or live layer instead of the page canvas.
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string> | null>(null);
  const shownStrokes = useMemo(() => (hiddenIds ? page.strokes.filter((s) => !hiddenIds.has(s.id)) : page.strokes), [page.strokes, hiddenIds]);

  // The page's strokes for the native canvas: each sheet's as a scene of its own, streamed as the
  // sheets come near the view (services/canvasPages.ts, ADR-007), without those being moved or
  // reshaped (the floating and live layers draw them). `sceneSent` counts the sends made for a
  // change and `sceneIn` is their arrival: a finished stroke's live copy (the shell's) stays until
  // the canvas has it (finishStroke). The note closed: its scenes and the strokes' geometry go.
  const { sent: streamSent, arrived: streamIn } = useCanvasPageStream({
    enabled: isNative && !hasImages,
    surfaceId: page.id,
    strokes: page.strokes,
    hidden: hiddenIds,
    sheets: layout.sheets,
    surfaceWidth: layout.width,
    container: containerRef,
    scrollRoot: scrollRoot ?? null,
  });

  const imgSceneSent = useRef(0);
  const imgSceneIn = useRef<Promise<unknown>>(Promise.resolve());
  const sceneSent = hasImages ? imgSceneSent : streamSent;
  const sceneIn = hasImages ? imgSceneIn : streamIn;

  // While the native canvas draws the note, the page keeps in its DOM only the sheets near the
  // view (their page lines and numbers, their blocks; ADR-007): the rest is the content's size
  // alone (Editor's box), so opening and zooming a note of thousands of pages costs what is near.
  const sheetWin = useSheetWindow(isNative && !printMode, layout.sheets, layout.width, containerRef, scrollRoot ?? null);
  const inSheetWin = (i: number) => !sheetWin || (i >= sheetWin[0] && i <= sheetWin[1]);
  const winTop = sheetWin ? layout.sheets[sheetWin[0]].top : -Infinity;
  const winBottom = sheetWin ? layout.sheets[sheetWin[1]].top + layout.sheets[sheetWin[1]].height : Infinity;
  /** A block outside the sheets in the DOM is left out (never one selected or being edited). */
  const blockShown = (y0: number, y1: number, id: string) =>
    !sheetWin || (y1 >= winTop - 200 && y0 <= winBottom + 200) || selectedBlockId === id || editingTextId === id || !!selection?.latexIds.includes(id) || !!selection?.textIds.includes(id) || !!selection?.imageIds.includes(id);

  // The canvas's scene when pictures are present: the page's z-layers (editor/zorder.ts) as stored,
  // pictures among them, so ink and pictures stack as the page stacks them. From `page`, not the
  // dragged copy: a dragged picture is the page's own `<img>` while it moves (`nativeHidden`), as
  // dragged ink is the floating canvas's (hiddenIds).
  const nativeLayersRef = useRef<ZLayer[] | undefined>(undefined);

  /**
   * Text boxes, formulas and TikZ as pictures of the canvas (services/blockPictures.ts), by block
   * id: drawn near the view at the zoom it rests at, each standing in for its block in the scene
   * while it shows that block as it is (same block, same ink colour).
   */
  const [blockPics, setBlockPics] = useState<ReadonlyMap<string, BlockPicture>>(() => new Map());
  /** The same as drawn so far: the state follows it a few times a second (drawBlocks). */
  const blockPicsRef = useRef(new Map<string, BlockPicture>());
  /** Each picture's stand-in in the scene, one object per picture (the canvas's ready set is by object). */
  const blockImages = useRef(new WeakMap<BlockPicture, ImageBlock>());
  const blockInk = (l: BlockLayer) =>
    l.kind === 'text' ? (darkAt(l.block.y) && l.block.color === '#111827' ? '#F3F4F6' : l.block.color) : (l.block.color ?? inkAt(l.block.y + l.block.height / 2));
  /** What the canvas can draw: not a box being edited, a TikZ drawing only once rendered by TeX. */
  const blockDrawable = (l: BlockLayer) =>
    l.kind === 'text' ? l.block.id !== editingTextId : !l.block.isTikz || (!!l.block.tikzSvg && l.block.tikzSvgSource === l.block.latexCode);
  /** TikZ on dark paper: the page inverts it with a filter, its picture is darkened the same way. */
  const darkTikz = (l: BlockLayer) => l.kind !== 'text' && !!l.block.isTikz && darkAt(l.block.y + l.block.height / 2);
  const picInk = (l: BlockLayer) => pictureInk(blockInk(l), darkTikz(l));
  const blockSpan = (l: BlockLayer): [number, number] => [l.block.y, l.block.y + (l.kind === 'text' ? textHeight(l.block) * TEXT_REACH : l.block.height)];
  const blockNear = (l: BlockLayer) => {
    const [y0, y1] = blockSpan(l);
    return !sheetWin || (y1 >= winTop - 200 && y0 <= winBottom + 200);
  };
  const blockPicFor = (l: BlockLayer) => {
    const p = blockPics.get(l.block.id);
    return p && p.src === l.block && p.ink === picInk(l) && blockDrawable(l) ? p : null;
  };

  const blockLayersRef = useRef<ZLayer[] | null>(null);
  const nativeLayers = useMemo(() => {
    if (!hasImages) return null;
    nativeLayersRef.current = zLayers({ ...page, strokes: shownStrokes }, nativeLayersRef.current);
    const imageOf = (p: BlockPicture, block: LatexBlock | TextBlock): ZLayer => {
      let im = blockImages.current.get(p);
      if (!im) {
        im = { id: `blk:${p.src.id}`, x: p.x, y: p.y, width: p.w, height: p.h, dataUrl: p.dataUrl, rotation: block.rotation, createdAt: itemTime(block) };
        blockImages.current.set(p, im);
      }
      return { kind: 'image', key: `${im.id}:${p.scale}`, block: im };
    };
    const mapped = blockPics.size
      ? nativeLayersRef.current.flatMap((l): ZLayer[] => {
          if (l.kind !== 'text' && l.kind !== 'latex') return [l];
          const p = blockPicFor(l);
          if (!p) return [l];
          // The picture it replaces under it until it is decoded (never a blank block meanwhile).
          return p.prev ? [imageOf(p.prev, l.block), imageOf(p, l.block)] : [imageOf(p, l.block)];
        })
      : nativeLayersRef.current;
    // The same layers as last time keep their array: the scene is sent again only on a change.
    const prev = blockLayersRef.current;
    const same = (a: ZLayer, b: ZLayer) => a === b || (a.kind === 'image' && b.kind === 'image' && a.block === b.block);
    const layers = prev && prev.length === mapped.length && mapped.every((l, i) => same(l, prev[i])) ? prev : mapped;
    blockLayersRef.current = layers;
    if (!pdfPictures.size && !pdfBases.size) return layers;
    const pdf: ZLayer[] = [];
    for (const part of ['base', 'sharp'])
      for (const sh of layout.sheets) {
        if (!sh.pdf) continue;
        const id = `pdf:${sh.id}:${part}`;
        const pic = pdfPictures.get(id)?.pic ?? (part === 'base' ? pdfBases.get(sh.id) : undefined);
        if (!pic) continue;
        pdf.push({ kind: 'image', key: id, block: { id, x: sh.left + pic.x, y: sh.top + pic.y, width: pic.w, height: pic.h, dataUrl: pic.dataUrl, createdAt: 0 } });
      }
    return [...pdf, ...layers];
  }, [hasImages, page, shownStrokes, pdfPictures, pdfBases, layout.sheets, blockPics, editingTextId, adaptDark]); // eslint-disable-line react-hooks/exhaustive-deps
  const [nativeHidden, setNativeHidden] = useState<ReadonlySet<string>>(NO_IDS);
  /** Pictures the canvas draws (its scene has them and their files are decoded): the page hides its own. */
  const [nativeImages, setNativeImages] = useState<ReadonlySet<ImageBlock>>(NO_BLOCKS);
  /** Pictures in its scene whose files it cannot read: the page's. */
  const [failedImages, setFailedImages] = useState<ReadonlySet<ImageBlock>>(NO_BLOCKS);

  useEffect(() => {
    if (!hasImages || !nativeLayers) return;
    imgSceneSent.current++;
    const sent = rustSetCanvasScene(page.id, nativeLayers, nativeHidden);
    imgSceneIn.current = sent;
    // (Not the PDF's pages, which the page never draws itself here: one far away is not decoded.)
    const blocks = nativeLayers.flatMap((l) => (l.kind === 'image' && !nativeHidden.has(l.block.id) && !l.block.id.startsWith('pdf:') ? [l.block] : []));
    // Until a picture's file is decoded by the canvas the page keeps drawing it (no blank picture
    // while it decodes; a file the canvas cannot read stays the page's). The canvas decodes what
    // comes near the view, so one further off is asked for again as the view moves: asked only for
    // a while after the scene, a formula scrolled to later was drawn by both.
    let live = true, asking = false, round = 0;
    const waiting = new Set(blocks.map((b) => imageKey(b.dataUrl)));
    const ready = new Set<number>();
    const failed = new Set<number>();
    const ask = async () => {
      if (asking) round = Math.min(round, 20); // The view moves: asked on, four times a second.
      if (asking || !waiting.size) return;
      round = 0;
      asking = true;
      const ok = await sent;
      if (!ok) waiting.clear();
      if (live && !ok) setNativeImages(NO_BLOCKS);
      for (; live && waiting.size && round < 100; round++) {
        const st = await rustCanvasImageStatus([...waiting]);
        if (!st || !live) break;
        for (const k of st.ready) ready.add(k);
        for (const k of st.failed) failed.add(k);
        for (const k of [...st.ready, ...st.failed]) waiting.delete(k);
        if (st.ready.length) setNativeImages(new Set(blocks.filter((b) => ready.has(imageKey(b.dataUrl)))));
        if (st.failed.length) setFailedImages(new Set(blocks.filter((b) => failed.has(imageKey(b.dataUrl)))));
        if (waiting.size) await new Promise((r) => setTimeout(r, round < 20 ? 50 : 250));
      }
      asking = false;
    };
    void ask();
    const again = () => void ask();
    tileWork.moved.add(again);
    window.addEventListener('scroll', again, { capture: true, passive: true });
    return () => {
      live = false;
      tileWork.moved.delete(again);
      window.removeEventListener('scroll', again, { capture: true });
    };
  }, [hasImages, page.id, nativeLayers, nativeHidden]);

  /** Blocks the canvas draws now (its picture in the scene and decoded): the page hides its own. */
  const nativeBlocks = useMemo(() => {
    const ids = new Set<string>();
    for (const l of nativeLayers ?? []) if (l.kind === 'image' && l.block.id.startsWith('blk:') && nativeImages.has(l.block)) ids.add(l.block.id.slice(4));
    return ids;
  }, [nativeLayers, nativeImages]);
  /** Blocks whose picture the canvas has, decoded or once it comes near the view. */
  const givenBlocks = useMemo(() => {
    const ids = new Set<string>();
    for (const l of nativeLayers ?? []) if (l.kind === 'image' && l.block.id.startsWith('blk:') && !failedImages.has(l.block)) ids.add(l.block.id.slice(4));
    return ids;
  }, [nativeLayers, failedImages]);

  // The blocks drawn for the canvas, again when one changes or the view rests at another zoom (a
  // tenth off), the nearest to the view first. Text boxes Rust draws (no bitmap, the canvas makes
  // each as it comes near) wherever they are in the note, the others some screens ahead; those far
  // from the view let go. One list, worked through whatever the view does: until 3.2.7 each page that
  // came by while the note moved put the drawing off again, so text showed only once it rested.
  const blockWork = useRef<{ todo: BlockLayer[]; near: number; want: number; page: NotePage; busy: boolean; alive: boolean }>({ todo: [], near: 0, want: 1, page, busy: false, alive: true }).current;
  const lastZoom = useRef(zoom);
  const [textTrust, setTextTrust] = useState(textTrusted);
  useEffect(() => {
    blockWork.alive = true;
    return () => {
      blockWork.alive = false;
    };
  }, [blockWork]);
  /** A text box's height as the page laid it out (its element, unturned and unscaled). */
  const shownHeight = (l: BlockLayer) =>
    l.kind === 'text' ? (containerRef.current?.querySelector<HTMLElement>(`[data-text-id="${CSS.escape(l.block.id)}"]`)?.offsetHeight ?? undefined) : undefined;
  const drawBlocks = async () => {
    if (blockWork.busy) return;
    blockWork.busy = true;
    const t0 = performance.now();
    let flushed = t0, drawn = 0, slowest = 0, changed = false;
    const of = blockWork.todo.length;
    const flush = () => {
      if (changed) setBlockPics(new Map(blockPicsRef.current));
      changed = false;
      flushed = performance.now();
    };
    for (let l = blockWork.todo.shift(); l && blockWork.alive; l = blockWork.todo.shift()) {
      const t1 = performance.now(), { page: on, want } = blockWork, height = shownHeight(l), inkNow = picInk(l);
      const have = blockPicsRef.current.get(l.block.id);
      if (l.kind === 'text' && have?.anyZoom && have.src === l.block && have.ink === inkNow) {
        // Drawn while it was far from the view: checked now that the page has its element.
        await checkBlock(l, on);
        if (rustDrawsText(l.block)) continue;
      }
      // A text box Rust draws itself where it can (sharp at every zoom), else the web view's bitmap.
      const pic = (l.kind === 'text' ? await rustBlock(l, blockInk(l), on, height) : null) ?? (await drawBlock(l, blockInk(l), want, height, darkTikz(l)));
      slowest = Math.max(slowest, performance.now() - t1);
      drawn++;
      if (!pic) crashLog.event('block-picture-failed', { kind: l.kind, tikz: l.kind === 'latex' && !!l.block.isTikz, box: blockBox(l).map(Math.round) });
      else {
        const pics = blockPicsRef.current, old = pics.get(l.block.id);
        if (old?.prev) forgetImage(old.prev.dataUrl);
        // The same block at another zoom: the old picture shows until the new one is decoded.
        if (old && old.src === pic.src && old.ink === pic.ink && inkNow === pic.ink) {
          old.prev = undefined;
          pic.prev = old;
        } else if (old) forgetImage(old.dataUrl);
        pics.set(l.block.id, pic);
        changed = true;
      }
      // Those near the view at once, the rest a few times a second.
      if (performance.now() - flushed > 150 || !blockWork.todo.length || (blockWork.near > 0 && --blockWork.near === 0)) flush();
    }
    blockWork.busy = false;
    if (!blockWork.alive) return;
    flush();
    // The checks told whom to trust with the boxes further off: they are asked for now.
    setTextTrust(textTrusted());
    // What drawing the blocks costs the page on the device (each one on its main thread).
    if (drawn) crashLog.event('block-pictures', { drawn, of, ms: Math.round(performance.now() - t0), slowestMs: Math.round(slowest), zoom: Math.round(zoom * 100) / 100 });
  };
  const drawBlocksRef = useRef(drawBlocks);
  drawBlocksRef.current = drawBlocks;
  useEffect(() => {
    if (!isNative || printMode) return;
    const want = zoom * (window.devicePixelRatio || 1);
    const ahead = Math.max(1200, winBottom - winTop);
    /** How far a block lies from the sheets near the view (surface px). */
    const away = (l: BlockLayer) => {
      const [y0, y1] = blockSpan(l);
      return sheetWin ? Math.max(0, winTop - y1, y0 - winBottom) : 0;
    };
    const pics = blockPicsRef.current;
    const layers = zLayers(page).filter((l): l is BlockLayer => l.kind === 'text' || l.kind === 'latex');
    const at = new Map(layers.map((l) => [l.block.id, away(l)]));
    // (Rust's pictures of text hold no pixels until the canvas comes near them.)
    const fast = new Set(layers.filter((l) => l.kind === 'text' && rustDrawsText(l.block)).sort((a, b) => at.get(a.block.id)! - at.get(b.block.id)!).slice(0, TEXT_PICTURES).map((l) => l.block.id));
    const todo = layers.filter((l) => {
      if (!blockDrawable(l) || (at.get(l.block.id)! > ahead && !fast.has(l.block.id))) return false;
      const p = pics.get(l.block.id);
      if (l.kind === 'text' && p?.anyZoom && !textWasChecked(l.block) && !l.block.rotation && at.get(l.block.id) === 0) return true;
      return !(p && p.src === l.block && p.ink === picInk(l) && (p.anyZoom || Math.abs(Math.log(p.scale / blockScale(l, want, shownHeight(l)))) < 0.1));
    });
    blockWork.todo = todo.sort((a, b) => at.get(a.block.id)! - at.get(b.block.id)!);
    blockWork.near = todo.filter((l) => at.get(l.block.id) === 0).length;
    blockWork.want = want;
    blockWork.page = page;
    let gone = false;
    for (const [id, p] of pics)
      if (!at.has(id) || (at.get(id)! > 2 * ahead && !fast.has(id))) {
        if (p.prev) forgetImage(p.prev.dataUrl);
        forgetImage(p.dataUrl);
        pics.delete(id);
        gone = true;
      }
    if (gone) setBlockPics(new Map(pics));
    if (!todo.length) return;
    // A new zoom waits until the view rests at it, as every bitmap is drawn again for it.
    const zoomed = lastZoom.current !== zoom;
    lastZoom.current = zoom;
    const timer = setTimeout(() => void drawBlocksRef.current(), zoomed ? 150 : 0);
    return () => clearTimeout(timer);
  }, [isNative, printMode, page, zoom, winTop, winBottom, editingTextId, adaptDark, layout.sheets, textTrust]); // eslint-disable-line react-hooks/exhaustive-deps

  // A picture decoded by the canvas: the one it replaced goes (same objects: still ready).
  useEffect(() => {
    const done = [...blockPics.values()].filter((p) => p.prev && nativeImages.has(blockImages.current.get(p)!));
    if (!done.length) return;
    for (const p of done) {
      forgetImage(p.prev!.dataUrl);
      p.prev = undefined;
    }
    setBlockPics((m) => new Map(m));
  }, [blockPics, nativeImages]);

  // Whether every block near the view is the canvas's (Editor: the page then need not follow).
  const onBlocksNative = props.onBlocksNative;
  useEffect(() => {
    if (!onBlocksNative || !isNative || printMode) return;
    const near = zLayers(page).filter((l): l is BlockLayer => (l.kind === 'text' || l.kind === 'latex') && blockNear(l));
    // Those on the screen now must be decoded too: only then does the page's own stop showing.
    const box = containerRef.current?.getBoundingClientRect();
    const seen = (l: BlockLayer) => {
      if (!box) return true;
      const [y0, y1] = blockSpan(l), k = box.width / layout.width;
      return box.top + y1 * k > 0 && box.top + y0 * k < window.innerHeight;
    };
    onBlocksNative(near.every((l) => nativeBlocks.has(l.block.id) || (givenBlocks.has(l.block.id) && !seen(l))));
  }, [onBlocksNative, isNative, printMode, page, givenBlocks, nativeBlocks, winTop, winBottom]); // eslint-disable-line react-hooks/exhaustive-deps

  // Rust's copy of the open note (services/rustCore.ts documentStart): the page as it is when the
  // note opens in the native canvas, then every change the editor makes (useNoteEditor).
  const startPage = useRef(page);
  startPage.current = page;
  useEffect(() => {
    if (!isNative) return;
    documentStart([startPage.current], DOC_CHECK);
    return () => documentStop();
  }, [isNative, page.id]);

  // The note closed: its scene, the strokes' geometry and the pictures' files the canvas kept go.
  useEffect(() => {
    if (!hasImages) return;
    const id = page.id;
    return () => void rustSetCanvasScene(id, []);
  }, [hasImages, page.id]);
  // While two fingers zoom, the ink is drawn by the GPU from its vectors (sharp at every frame).

  const ratio = canvasRatio(zoom, PAGE_W * PAGE_H);
  /** High zoom: the committed ink is drawn sharp over the view (SharpInk) where page canvases hit their budget. */
  // Above the page canvases' zoom, and also wherever a page canvas would be held below the screen's resolution
  // by its pixel budget (MAX_CANVAS_PIXELS; from about 2x on an iPad, 1.4x on a 3x Android screen):
  // those canvases were drawn soft and then stretched. Printing draws SVG.
  const tileArea = Math.max(1, ...layout.sheets.map((sh) => PAGE_W * sh.height));
  // Above the page canvases' zoom they would be stretched: the sharp ink takes over at once.
  const sharp = !printMode && (zoom > pageZoom * 1.001 || canvasRatio(zoom, tileArea) + 1e-6 < (Math.min(window.devicePixelRatio || 1, 3) * Math.ceil(Math.max(1, Math.min(zoom, 5)) * 2)) / 2);
  // The page canvases' zoom: never above the fitting zoom (zooming further in never reallocates them).
  const inkZoom = Math.min(zoom, pageZoom);
  useEffect(() => {
    if (printMode) return;
    crashLog.set('zoom', Math.round(zoom * 100) / 100);
    crashLog.event('zoom', { zoom: Math.round(zoom * 100) / 100, sharp });
  }, [zoom]); // eslint-disable-line react-hooks/exhaustive-deps
  // Their line (smoothAt) as it was before the sharp ink took over: a pinch crossing SMOOTH_ZOOM
  // repainted every page canvas under the sharp ink for nothing.
  const pageSmooth = useRef(smoothAt(inkZoom));
  if (!sharp) pageSmooth.current = smoothAt(inkZoom);
  /** Paper under a stroke ("hole" fills in SVG). */
  const svgPaperOf = (st: Stroke) => paperHex(sheetAt(strokeYRange(st).minY + 12).paperColor);
  /** SVG of each ink layer, made again only when the layer's strokes (or the pages) change. */
  const layerSvgs = useMemo(() => new WeakMap<Stroke[], string>(), [layout, printMode]);
  const layerSvg = (strokes: Stroke[]) => {
    let svg = layerSvgs.get(strokes);
    if (svg === undefined) layerSvgs.set(strokes, (svg = strokesSvg(strokes, svgPaperOf)));
    return svg;
  };

  // ------------------------------------------------------------------ live layer
  const dirty = useRef<DirtyRect | null>(null);
  /** Part of the surface the live canvas covers (surface px) and its backing scale. */
  const live = useRef<{ left: number; top: number; width: number; height: number; ratio: number } | null>(null);

  /**
   * The live canvas covers the visible part of the surface plus a margin (not whole page bands,
   * nor the whole width when zoomed in), so it stays small, and it is placed ahead of time, when
   * scrolling stops (see below): a stroke starting after a scroll used to allocate and clear a
   * canvas of up to 16 Mpx on pen-down. When the view moved but the size did not, the canvas is
   * only moved and cleared. Ink drawn on it uses surface coordinates.
   */
  const claimLive = useCallback((): CanvasRenderingContext2D | null => {
    const canvas = activeCanvasRef.current, cont = containerRef.current;
    if (!canvas || !cont) return null;
    const { w: W, h: H } = sizeRef.current;
    const c = cont.getBoundingClientRect();
    const root = scrollRoot?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
    const scale = c.height / H || 1;
    const v0 = Math.max(0, (root.top - c.top) / scale), v1 = Math.min(H, (root.bottom - c.top) / scale);
    const u0 = Math.max(0, (root.left - c.left) / scale), u1 = Math.min(W, (root.right - c.left) / scale);
    const visH = Math.max(1, v1 - v0);
    const visW = Math.max(1, u1 - u0);
    const r = Math.max(1, zoomRef.current * Math.min(window.devicePixelRatio || 1, 3));
    const screenPx = Math.max(1, (window.innerWidth || 800) * (window.innerHeight || 600) * (window.devicePixelRatio || 1));
    const maxArea = Math.min(MAX_CANVAS_PIXELS, screenPx * 2) / (r * r);
    const margin = Math.min(1.2, Math.sqrt(Math.max(1, maxArea / (visW * visH))));
    const height = Math.min(H, Math.ceil(visH * margin));
    const width = Math.min(W, Math.ceil(visW * margin));
    const cur = live.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    if (
      cur && canvas.width > 0 && cur.top <= v0 && cur.top + cur.height >= v1 && cur.left <= u0 && cur.left + cur.width >= u1 &&
      cur.height === height && cur.width === width && Math.abs(cur.ratio - r) < 1e-6 && canvas.width === Math.round(width * r)
    ) {
      if (canvas.style.width !== `${width}px`) canvas.style.width = `${width}px`;
      if (canvas.style.height !== `${height}px`) canvas.style.height = `${height}px`;
      if (canvas.style.top !== `${cur.top}px`) canvas.style.top = `${cur.top}px`;
      if (canvas.style.left !== `${cur.left}px`) canvas.style.left = `${cur.left}px`;
      return ctx;
    }
    const top = Math.max(0, Math.min(H - height, (v0 + v1) / 2 - height / 2));
    const left = Math.max(0, Math.min(W - width, (u0 + u1) / 2 - width / 2));
    const w = Math.round(width * r), h = Math.round(height * r);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.style.top = `${top}px`;
    canvas.style.left = `${left}px`;
    ctx.setTransform(r, 0, 0, r, -left * r, -top * r);
    ctx.clearRect(left, top, width, height);
    live.current = { left, top, width, height, ratio: r };
    dirty.current = null;
    return ctx;
  }, [scrollRoot]);

  // Zoom changed (rotation): the live canvas is re-created.
  useLayoutEffect(() => {
    const c = activeCanvasRef.current;
    if (c && !drawing.current) {
      c.width = 0;
      c.height = 0;
      live.current = null;
      dirty.current = null;
    }
  }, [ratio]);

  // The pen's page position is measured once per stroke (getBoundingClientRect forces a layout):
  // only scrolling, zooming or resizing moves the page under the pen. When scrolling stops the live
  // canvas is placed for the next stroke.
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | null = null;
    const place = () => {
      idle = null;
      // In the apps pen strokes are drawn by the shell or native Rust wgpu: no live canvas is held for them.
      if (!drawing.current && !handleDrag.current && !NativeInk.available && !isNative) claimLive();
    };
    const onMove = () => {
      rectCache.current = null;
      if (idle) clearTimeout(idle);
      idle = setTimeout(place, 140);
    };
    const target: HTMLElement | Window = scrollRoot ?? window;
    target.addEventListener('scroll', onMove, { passive: true });
    window.addEventListener('resize', onMove);
    onMove();
    return () => {
      if (idle) clearTimeout(idle);
      target.removeEventListener('scroll', onMove);
      window.removeEventListener('resize', onMove);
    };
  }, [scrollRoot, claimLive, ratio, PAGE_W, PAGE_H]);

  // First-stroke lag: every tool's code is run once in idle time after the note opens (prewarm.ts).
  // The rect is re-measured after a zoom.
  useEffect(() => {
    if (!printMode) prewarmTools();
  }, [printMode]);
  useEffect(() => {
    rectCache.current = null;
    const onInvalidate = () => {
      rectCache.current = null;
    };
    tileWork.moved.add(onInvalidate);
    window.addEventListener(CONTENT_PLACED, onInvalidate);
    return () => {
      tileWork.moved.delete(onInvalidate);
      window.removeEventListener(CONTENT_PLACED, onInvalidate);
    };
  }, [zoom]);
  // Scrolling a long note: every stroke's geometry (the ink engine's model of the line) is built
  // the first time its page is painted, which on a slower tablet stalled scrolling into pages not
  // seen yet. After the note opens or changes, it is built in the background a few ms at a time,
  // nearest to the view first, and paused while a pen, finger or gesture is down. Not over the
  // native canvas, whose lines are Rust's: it cost seconds of the main thread on a slow tablet, and
  // made an object of every point of the note. The page builds the few strokes a tool needs then.
  useEffect(() => {
    if (printMode || isNative) return;
    const strokes = page.strokes;
    let order: Stroke[] | null = null;
    let i = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const slice = () => {
      timer = null;
      if (drawing.current || gestures.inking || gestures.touches > 0) {
        timer = setTimeout(slice, 200);
        return;
      }
      if (!order) {
        const cont = containerRef.current;
        const c = cont?.getBoundingClientRect();
        const root = scrollRoot?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
        const scale = c && sizeRef.current.h ? c.height / sizeRef.current.h : 1;
        const mid = c ? ((root.top + root.bottom) / 2 - c.top) / (scale || 1) : 0;
        const dist = new Map(strokes.map((s) => {
          const r = strokeYRange(s);
          return [s, Math.max(0, r.minY - mid, mid - r.maxY)];
        }));
        order = strokes.slice().sort((a, b) => dist.get(a)! - dist.get(b)!);
      }
      const until = performance.now() + 4;
      while (i < order.length && performance.now() < until) prepareStroke(order[i++]);
      if (i < order.length) timer = setTimeout(slice, 16);
    };
    timer = setTimeout(slice, 300);
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [printMode, isNative, page.strokes, scrollRoot]);
  // Shape tool: the page's snap targets are built ahead of the first shape, and again after edits.
  useEffect(() => {
    if (printMode || tools.tool !== 'shape') return;
    const grid = tools.shapeGridSnap ? paperGrid(paperStyleRef.current) : null;
    const strokes = page.strokes;
    const id = setTimeout(() => snapCacheFor(strokes, tools.shapeSnap, grid), 50);
    return () => clearTimeout(id);
  }, [printMode, tools.tool, tools.shapeSnap, tools.shapeGridSnap, page.strokes]);

  // iPadOS Scribble / system gestures: Pencil strokes on the canvas must never be interpreted as
  // handwriting input or scrolling, which delays and drops strokes. Fingers that do not draw are let
  // through: they scroll the note natively (useViewport.ts decides which touches may).
  useEffect(() => {
    const c = inputRef.current;
    if (!c) return;
    const block = (e: TouchEvent) => {
      const stylus = [...e.touches].some((t) => (t as Touch & { touchType?: string }).touchType === 'stylus');
      if (toolsRef.current.stylusOnly && !stylus && !gestures.inking) return;
      if (e.cancelable) e.preventDefault();
    };
    c.addEventListener('touchstart', block, { passive: false });
    c.addEventListener('touchmove', block, { passive: false });
    return () => {
      c.removeEventListener('touchstart', block);
      c.removeEventListener('touchmove', block);
    };
  }, [visible, printMode]);

  // ------------------------------------------------------------------ input state
  const drawing = useRef<{
    pointerId: number;
    pointerType: string;
    tool: ToolType;
    isRectLasso?: boolean;
    points: Point[];
    predicted: Point[];
    start: number;
    /** `width`: a pen stroke's snapped shape keeps its handwriting's width (snapWidth). */
    snapped: { points: Point[]; closed: boolean; kind: Stroke['shapeKind']; width?: number } | null;
    /** Drawn along the ruler's edge (page px, a unit vector): `snapped` runs from `lo` to `hi` along it. */
    ruled?: { x: number; y: number; ux: number; uy: number; lo: number; hi: number };
    /** After a hold-snap the pen keeps sizing the shape until it lifts. */
    adjust: SnapAdjust | null;
    /** For Rust's check of a snapped pen stroke: the points the hold snapped, the pen's last sizing. */
    snapN?: number;
    snapPen?: { x: number; y: number };
    /** The points the hold found the shape in, and where the pen was then (Rust makes the shape again: documentSnap). */
    snapSource?: Point[];
    snapPen0?: { x: number; y: number };
    /** For Rust's check of a Draw tool stroke: every sample its tool was fed, and the zoom it began at. */
    smartLog?: Point[];
    smartZoom?: number;
    /**
     * A pen or highlighter stroke made of the shell's samples from its first: the placement they
     * were read with (canvas rect, page size, the stroke's start) and each sample as the shell sent
     * it (x, y, force, page time, altitude, azimuth). Rust makes the stored points from them
     * (documentPen, docs/native-editor.md S2 step 2).
     */
    shell?: { at: number[]; samples: number[][] };
    holdTimer: ReturnType<typeof setTimeout> | null;
    /** A snapped eraser's erasing along its shape is waiting for the next frame. */
    eraseQueued?: boolean;
    lastMove: { x: number; y: number };
    /** Last contact point with stable pressure (>= 0.05) before liftoff jitter. */
    lastStable: { x: number; y: number } | null;
    smart: SmartPenState | null;
    pressure: number;
    /** Raw Pencil force of each sample (lift-off trimming). */
    force: number[];
    /** Pen tool: the stroke being written (Nib model + live painter, src/ink/engine). */
    model: SmoothLiveStroke | null;
    /** Pen tool: fills wide gaps between samples (fast strokes, slow digitisers) before the engine. */
    dense: SampleDensifier | null;
    realPressure: boolean;
    /** iOS app: 240 Hz samples from the shell replace the web events' positions. */
    native: PencilListener | null;
    nativeSeen: boolean;
    /** The shell delivered this touch's final samples. */
    nativeEnded: boolean;
    /** performance.now() of the last delivery from the shell (stall detection). */
    lastNativeAt: number;
    /** Web samples held back while waiting for the shell's first samples (replayed on fallback). */
    webBuffer: PointerEvent[];
    /** Raw input of the stroke for the pen recorder (Settings > Diagnostics); null when off. */
    rec: RecordedSample[] | null;
    recFrames: number[];
    /** Pen tool in the app: the shell draws the live stroke natively too (src/ink/nativeInk.ts). */
    ink: NativeInk | null;
    /** Highlighter while casting: the page draws it itself, and its line goes to the cast's viewers. */
    castInk: NativeInk | null;
    inkTf: InkTransform | null;
    /** The pen lifted before the shell's last samples arrived: finish when they do. */
    finishPending: { cancelled: boolean; pointerType: string; timer: ReturnType<typeof setTimeout> } | null;
    /** Where the shell's native ink reaches past the modelled line (nativePencil.lead), page px. */
    lead: Point | null;
  } | null>(null);
  const raf = useRef<number | null>(null);
  const eraserPos = useRef<{ x: number; y: number } | null>(null);
  const toolsRef = useRef(tools);
  toolsRef.current = tools;

  const liveStyle = (tool: ToolType): InkStyle => {
    const t = toolsRef.current;
    return tool === 'highlighter'
      ? { tool: 'highlighter', color: t.highlighterColor, width: t.highlighterWidth, penStyle: 'ballpoint', highlightAlpha: t.highlighterOpacity }
      : { tool: 'pen', color: t.penColor, width: t.penWidth, penStyle: t.penStyle, lineStyle: t.penLineStyle ?? 'solid' };
  };

  const smartOptions = (): SmartPenOptions => {
    const t = toolsRef.current;
    return {
      mode: t.shapeMode, color: t.shapeColor, width: t.shapeWidth, fill: t.shapeFill, arrow: t.shapeArrow, lineStyle: t.shapeLineStyle, snap: t.shapeSnap,
      grid: t.shapeGridSnap ? paperGrid(paperStyleRef.current) : null,
    };
  };

  /**
   * The lasso being drawn: dashed, its inside tinted. Drawn again only when the pen moves (3.0.7
   * animated its dashes, redrawing a big loop's whole outline and fill on a screen-sized canvas
   * every frame); in the apps on the shell's native ink layer (syncInk), not the page's canvas.
   */
  function paintLasso(ctx: CanvasRenderingContext2D, d: NonNullable<typeof drawing.current>, k: number, coarse = false): DirtyRect {
    ctx.save();
    ctx.strokeStyle = '#3B82F6';
    ctx.lineWidth = 1.5 * k;
    ctx.setLineDash([6 * k, 5 * k]);
    ctx.lineJoin = d.isRectLasso ? 'miter' : 'round';
    ctx.fillStyle = 'rgba(59,130,246,0.07)';
    if (d.isRectLasso) {
      const p0 = d.points[0], p1 = d.points[d.points.length - 1];
      const x = Math.min(p0.x, p1.x);
      const y = Math.min(p0.y, p1.y);
      const w = Math.abs(p1.x - p0.x);
      const h = Math.abs(p1.y - p0.y);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
      return { minX: x - 2 * k, minY: y - 2 * k, maxX: x + w + 2 * k, maxY: y + h + 2 * k };
    }
    ctx.beginPath();
    // Held still and snapped: the clean shape, its corners sharp. Drawn, a loop is thinned to
    // points 1.5 screen px apart (a big one held thousands, all drawn again on every move); for
    // the shell (`coarse`) 4 px apart, straight between them (a big loop's drawing was 48 kB).
    const all = d.snapped ? d.snapped.points : d.points;
    const pts: { x: number; y: number }[] = [];
    const gap = (coarse ? 4 : 1.5) * k;
    for (const p of all) {
      const l = pts[pts.length - 1];
      if (!l || Math.hypot(p.x - l.x, p.y - l.y) >= gap || p === all[all.length - 1]) pts.push(p);
    }
    {
      ctx.moveTo(pts[0].x, pts[0].y);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      if (d.snapped || coarse) for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      else {
        // A smooth curve through the midpoints (the points themselves as control points).
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1], b = pts[i];
          ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
        }
        ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
      }
      for (const p of pts) {
        minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
      }
      ctx.closePath();
      // The shell's copy is the outline alone (its path would go twice, the drawing's length).
      if (!coarse) ctx.fill();
      ctx.stroke();
      ctx.restore();
      return { minX: minX - 2 * k, minY: minY - 2 * k, maxX: maxX + 2 * k, maxY: maxY + 2 * k };
    }
  }

  const lassoQueued = useRef(new WeakSet<object>()).current;
  const renderActive = () => {
    raf.current = null;
    const canvas = activeCanvasRef.current;
    if (!canvas || canvas.width === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const prev = unionRect(dirty.current, staleInk.current);
    staleInk.current = null;
    if (prev) {
      const c = pixelAligned(ctx, { minX: prev.minX - 3, minY: prev.minY - 3, maxX: prev.maxX + 3, maxY: prev.maxY + 3 });
      ctx.clearRect(c.minX, c.minY, c.maxX - c.minX, c.maxY - c.minY);
    }
    let next: DirtyRect | null = null;
    const d = drawing.current;
    liveLook(canvas, d && d.tool === 'highlighter' && d.model && !d.snapped ? d : null);
    const k = 1 / Math.max(0.3, zoomRef.current);
    const edit = handleDrag.current;
    if (edit && !isNative) {
      // Handwriting is drawn as its stored stroke is (its smoothed line, its pen end); shapes from points.
      if (!edit.last.isShape) {
        drawStroke(ctx, edit.last);
        next = unionRect(next, strokePaintBounds(edit.last));
      } else next = unionRect(next, drawLiveStroke(ctx, edit.last.points, styleOf(edit.last)));
      if (edit.snapDot) next = unionRect(next, drawSnapDot(ctx, edit.snapDot, false, k));
      if (edit.guideLine) {
        ctx.save();
        ctx.strokeStyle = '#3B82F6';
        ctx.lineWidth = 1.5 * k;
        ctx.setLineDash([5 * k, 4 * k]);
        ctx.beginPath();
        ctx.moveTo(edit.guideLine[0].x, edit.guideLine[0].y);
        ctx.lineTo(edit.guideLine[1].x, edit.guideLine[1].y);
        ctx.stroke();
        ctx.restore();
        next = unionRect(next, {
          minX: Math.min(edit.guideLine[0].x, edit.guideLine[1].x) - 4 * k,
          minY: Math.min(edit.guideLine[0].y, edit.guideLine[1].y) - 4 * k,
          maxX: Math.max(edit.guideLine[0].x, edit.guideLine[1].x) + 4 * k,
          maxY: Math.max(edit.guideLine[0].y, edit.guideLine[1].y) + 4 * k,
        });
      }
    }
    // In the apps the shell's native layer draws the stroke or shape being made (d.ink, above the
    // web view, as vectors at the screen's resolution): it is not drawn here as well. Two copies of
    // the same line from two rasterisers, a fraction of a pixel and a frame apart, made the ink
    // look blurry while the pen was down (and cost the page a canvas repaint every frame).
    if (d && d.smart) {
      next = d.ink ? null : paintSmart(ctx, d, k);
      const m = smartPenMeasure(d.smart);
      if (m) next = unionRect(next, drawMeasure(ctx, m.text, m.at, k, sizeRef.current.w));
    } else if (d && d.model && !d.snapped) {
      if (d.rec) d.recFrames.push(Math.round((performance.now() - d.start) * 10) / 10);
      const hl = d.tool === 'highlighter';
      const style = liveStyle(hl ? 'highlighter' : 'pen');
      // The highlighter opaque: the canvas takes its transparency (liveLook).
      if (!d.ink) d.model.paint(ctx, livePenStyle(style, hl, d.realPressure));
    } else if (d && (d.tool === 'pen' || d.tool === 'highlighter')) {
      if (d.snapped) {
        next = d.ink ? null : paintSnapped(ctx, d);
      } else {
        next = drawLiveStroke(ctx, d.predicted.length ? [...d.points, ...d.predicted] : d.points, liveStyle(d.tool));
      }
    } else if (d && d.tool === 'lasso' && d.points.length > 1) {
      next = paintLasso(ctx, d, k);
    }
    if (d && d.tool === 'eraser' && d.snapped) {
      // The band a snapped eraser erases along its shape.
      const r = toolsRef.current.eraserSize;
      const pts = d.snapped.points;
      ctx.save();
      ctx.strokeStyle = 'rgba(148,163,184,0.35)';
      ctx.lineWidth = 2 * r;
      ctx.lineCap = ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      if (d.snapped.closed) ctx.closePath();
      ctx.stroke();
      ctx.restore();
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of pts) {
        minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
      }
      next = unionRect(next, { minX: minX - r - 2, minY: minY - r - 2, maxX: maxX + r + 2, maxY: maxY + r + 2 });
    }
    const ep = eraserPos.current;
    if (ep && (d?.tool === 'eraser' || !d)) {
      const r = toolsRef.current.eraserSize;
      ctx.save();
      ctx.strokeStyle = '#2563EB';
      ctx.fillStyle = 'rgba(37, 99, 235, 0.12)';
      ctx.lineWidth = 1.5 * k;
      ctx.beginPath();
      ctx.arc(ep.x, ep.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      next = unionRect(next, { minX: ep.x - r - 2, minY: ep.y - r - 2, maxX: ep.x + r + 2, maxY: ep.y + r + 2 });
    }
    dirty.current = next;
  };
  /**
   * A highlighter stroke being drawn is painted opaque and the live canvas made see-through (CSS
   * opacity): painted see-through, every place it was painted twice was darker (round spots where
   * its pieces met, on some devices). On light paper it also multiplies, so it lies under the ink
   * as the finished stroke does (over it, ink showed tinted until the pen lifted). Kept until the
   * canvas is cleared of it.
   */
  function liveLook(canvas: HTMLCanvasElement, d: NonNullable<typeof drawing.current> | null) {
    const opacity = d ? String(liveStyle('highlighter').highlightAlpha ?? 0.35) : '';
    const blend = d && !darkAt(d.points[0].y) ? 'multiply' : '';
    if (canvas.style.opacity !== opacity) canvas.style.opacity = opacity;
    if (canvas.style.mixBlendMode !== blend) canvas.style.mixBlendMode = blend;
  }

  /** The Draw tool's shape in progress and its snap dot (the measure label is drawn by renderActive). */
  function paintSmart(ctx: CanvasRenderingContext2D, d: NonNullable<typeof drawing.current>, k: number): DirtyRect | null {
    let next: DirtyRect | null = null;
    const opts = smartOptions();
    const shape = d.snapped ?? (d.smart ? smartPenShape(d.smart, false) : null);
    if (shape) {
      next = drawLiveStroke(ctx, shape.points, {
        tool: 'pen', color: opts.color, width: opts.width, penStyle: 'ballpoint', isShape: true, closed: shape.closed, shapeKind: shape.kind,
        lineStyle: shape.kind === 'point' ? 'solid' : opts.lineStyle,
        fill: shape.closed ? opts.fill : undefined,
        arrow: !shape.closed && opts.arrow,
      });
    }
    const dot = d.snapped ? null : d.smart?.snapDot;
    if (dot) next = unionRect(next, drawSnapDot(ctx, dot, d.smart?.snapKind === 'grid', k));
    return next;
  }

  /** A pen or highlighter stroke snapped to a shape (hold to snap). */
  function paintSnapped(ctx: CanvasRenderingContext2D, d: NonNullable<typeof drawing.current>): DirtyRect | null {
    if (!d.snapped) return null;
    const style = liveStyle(d.tool as 'pen' | 'highlighter');
    return drawLiveStroke(ctx, d.snapped.points, { ...style, width: d.snapped.width ?? style.width, isShape: true, closed: d.snapped.closed, shapeKind: d.snapped.kind });
  }

  /**
   * The width (Stroke.width) of a pen stroke's snapped shape: the handwriting's own drawn width (its
   * median along the line), so the line keeps the weight it was written with. At the pen's plain
   * width a shape is drawn as with medium pressure: written with a firmer hand, a fraction bar
   * snapped to a visibly thinner line.
   */
  const snapWidth = (points: Point[]): number => {
    const style = liveStyle('pen');
    const g = inkGeometry(points, style);
    const ws = g.widths ? [...g.widths].sort((a, b) => a - b) : [];
    const drawn = ws.length ? ws[ws.length >> 1] : g.width;
    return (drawn / strokeWidth({ ...style, isShape: true })) * style.width;
  };

  /**
   * The straight line a stroke by the ruler's edge makes: from the least to the furthest place the
   * pen was along it, wherever the pen strays.
   */
  const drawAlongRuler = (d: NonNullable<typeof drawing.current>, from = 0) => {
    const r = d.ruled;
    if (!r) return;
    for (let i = from; i < d.points.length; i++) {
      const s = (d.points[i].x - r.x) * r.ux + (d.points[i].y - r.y) * r.uy;
      r.lo = Math.min(r.lo, s);
      r.hi = Math.max(r.hi, s);
    }
    const end = (s: number): Point => ({ x: r.x + r.ux * s, y: r.y + r.uy * s, pressure: 0.5 });
    d.snapped = { points: [end(r.lo), end(r.hi)], closed: false, kind: 'line' };
    if (r.hi > r.lo) rulerDrawn(r.hi - r.lo);
  };

  /** Settled live ink of a finished/cancelled stroke, cleared on the next frame. */
  const staleInk = useRef<DirtyRect | null>(null);

  const retireInk = (d: NonNullable<typeof drawing.current>) => {
    staleInk.current = unionRect(staleInk.current, d.model?.bounds ?? null);
  };

  const renderRef = useRef(renderActive);
  renderRef.current = renderActive;

  const requestRender = useCallback(() => {
    if (raf.current === null) raf.current = requestAnimationFrame(() => renderRef.current());
  }, []);

  /**
   * In the apps the live canvas serves one gesture at a time (lasso, highlighter, eraser): its
   * memory goes back once the frame showing the result is drawn: the gesture finished, a second
   * finger cancelled it, or the pen hovering with the eraser (its ring) went away.
   */
  const releaseLive = useCallback(() => {
    if (!NativeInk.available && !isNative) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const c = activeCanvasRef.current;
      if (c && !drawing.current && !handleDrag.current) {
        c.width = 0;
        c.height = 0;
        live.current = null;
        dirty.current = null;
      }
    }));
  }, [isNative]);

  // Free any hover/idle live canvas when leaving the eraser tool or backgrounding the app.
  useEffect(() => {
    if (tools.tool !== 'eraser' && eraserPos.current) {
      eraserPos.current = null;
      requestRender();
      releaseLive();
    }
  }, [tools.tool, releaseLive, requestRender]);
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'hidden' || drawing.current || handleDrag.current) return;
      eraserPos.current = null;
      const c = activeCanvasRef.current;
      if (c && (NativeInk.available || isNative)) {
        c.width = 0;
        c.height = 0;
        live.current = null;
        dirty.current = null;
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [isNative]);

  const clearActive = useCallback(() => {
    if (drawing.current) retireInk(drawing.current);
    (drawing.current?.ink ?? drawing.current?.castInk)?.cancel();
    drawing.current = null;
    gestures.inking = false;
    eraserPos.current = null;
    requestRender();
    releaseLive();
  }, [requestRender, releaseLive]);

  // A second finger (pinch / two-finger scroll) cancels what the first finger started, leaving no
  // trace: the stroke in progress is dropped, what it erased comes back, a text box it was about to
  // place is not placed.
  useEffect(
    () =>
      gestures.onCancel(() => {
        pendingText.current = null;
        const d = drawing.current;
        if (d && d.pointerType === 'touch') {
          if (d.holdTimer) clearTimeout(d.holdTimer);
          if (d.tool === 'eraser') editor.cancelGesture();
          clearActive();
        }
      }),
    [gestures, clearActive, editor]
  );
  /** Text tool, finger: the text box is placed when the finger lifts (a second finger may make it a pinch). */
  const pendingText = useRef<{ pointerId: number; pt: Point } | null>(null);

  // getBoundingClientRect forces a layout: measured at pen-down and again only after the page moved.
  const rectCache = useRef<DOMRect | null>(null);
  const canvasRect = () => (rectCache.current ??= inputRef.current!.getBoundingClientRect());

  const toPoint = (e: { clientX: number; clientY: number; pressure: number; pointerType: string; timeStamp?: number }, start: number, angles = {}): Point => {
    const rect = canvasRect();
    return {
      x: ((e.clientX - rect.left) * sizeRef.current.w) / rect.width,
      y: ((e.clientY - rect.top) * sizeRef.current.h) / rect.height,
      pressure: e.pointerType === 'pen' ? (e.pressure > 0 ? e.pressure : 0.5) : 0.5,
      t: Math.round((eventTime(e) - start) * 10) / 10,
      ...angles,
    };
  };

  /** Strokes the precision eraser made in the current gesture (the fill it leaves of a shape stays). */
  const eraseMade = useRef(new Set<string>());
  /** The gesture's erase calls (their places, in order), its mode and size: Rust redoes it (documentEraseCheck). */
  const eraseLog = useRef<{ mode: string; r: number; at: { x: number; y: number }[][]; hits: number } | null>(null);
  const eraseAt = (x: number, y: number) => eraseAlong([{ x, y }]);
  /** From one sample to the next: a fast eraser's, or a slow device's, lie further apart than it is wide, and nothing between them stays (crates/native eraser.rs `moved`). */
  const eraseTo = (from: XY, to: XY) => eraseAlong(along([from, to], Math.max(1, toolsRef.current.eraserSize * 0.45)).slice(1));
  /** Erases at each of these points (one change of the page). */
  const eraseAlong = (at: { x: number; y: number }[]) => {
    const r = toolsRef.current.eraserSize;
    const log = (eraseLog.current ??= { mode: toolsRef.current.eraserMode, r, at: [], hits: 0 });
    log.at.push(at.map((q) => ({ x: q.x, y: q.y })));
    if (toolsRef.current.eraserMode === 'partial') {
      const made = eraseMade.current;
      const makeId = () => {
        const id = newId('stroke');
        made.add(id);
        return id;
      };
      editor.previewPage(page.id, (p) => {
        let strokes = p.strokes, changed = false;
        for (const q of at) {
          const res = eraseStrokesPartial(strokes, q.x, q.y, r, makeId, made);
          if (res.changed) [strokes, changed] = [res.strokes, true];
        }
        if (changed) log.hits++;
        return changed ? { ...p, strokes } : p;
      });
    } else {
      editor.previewPage(page.id, (p) => {
        const keep = p.strokes.filter((s) => !at.some((q) => strokeHitTest(s, q.x, q.y, r)));
        if (keep.length === p.strokes.length) return p;
        log.hits++;
        return { ...p, strokes: keep };
      });
    }
  };

  /** The eraser gesture ends: one undo step. */
  const endErase = () => {
    const log = eraseLog.current;
    eraseLog.current = null;
    // The gesture's result as Rust makes it, applied when it is the page's own (S2 step 3).
    const pid = page.id;
    editor.endGesture(
      log ? (own) => documentErase(pid, log.mode, log.r, log.at, own) : undefined,
      log
        ? () => {
            // Each gesture: how many of its erase calls changed the page (0: it erased nothing).
            crashLog.event('erase', { mode: log.mode, calls: log.at.length, hits: log.hits, zoom: +zoomRef.current.toFixed(3) });
            documentEraseCheck(pid, log.mode, log.r, log.at);
          }
        : undefined
    );
  };

  /**
   * Eraser gestures given to Rust whole (nativeInk.ts `E`, docs/native-editor.md S3 step 9), until
   * the shell has answered for each: where the page saw the pen, to erase there itself should Rust
   * refuse one.
   */
  const shellErase = useRef<{ pointerId: number; at: { x: number; y: number }[]; down: boolean; refused: boolean }[]>([]);
  /** The newest of them while its pen is down. */
  const shellErasing = () => {
    const g = shellErase.current[shellErase.current.length - 1];
    return g?.down ? g : null;
  };
  /** A refused one whose pen has lifted: erased by the page after all. */
  const eraseRefused = () => {
    const g = shellErase.current[0];
    if (!g?.refused || g.down) return;
    shellErase.current.shift();
    editor.beginGesture();
    eraseMade.current = new Set();
    eraseLog.current = null;
    eraseAlong(along(g.at, Math.max(1, toolsRef.current.eraserSize * 0.45)));
    endErase();
  };
  const shellEraseAnswer = useRef<Parameters<typeof onShellErase>[0]>(() => {});
  shellEraseAnswer.current = (what, samples, hits) => {
    if (what === 'snapped') haptic('snap');
    else if (what === 'refused') {
      if (shellErase.current[0]) shellErase.current[0].refused = true;
      crashLog.event('erase', { shell: 'refused' });
      eraseRefused();
    } else {
      // The page may hear of the lift only after this.
      if (shellErase.current.shift()?.down) gestures.inking = false;
      crashLog.event('erase', { shell: true, mode: toolsRef.current.eraserMode, calls: samples, hits, zoom: +zoomRef.current.toFixed(3) });
      void documentNative();
    }
  };
  useEffect(() => (isNative ? onShellErase((...a) => shellEraseAnswer.current(...a)) : undefined), [isNative]);

  /**
   * An eraser held still and snapped erases along the clean shape instead of the line drawn: what
   * the drawn line erased comes back and the shape's outline is erased, again (once a frame) each
   * time the pen sizes the shape.
   */
  const eraseAlongSnapped = (d: NonNullable<typeof drawing.current>) => {
    if (d.eraseQueued) return;
    d.eraseQueued = true;
    requestAnimationFrame(() => {
      d.eraseQueued = false;
      if (drawing.current !== d || !d.snapped) return;
      editor.cancelGesture();
      editor.beginGesture();
      eraseMade.current = new Set();
      eraseLog.current = null;
      const pts = d.snapped.closed ? [...d.snapped.points, d.snapped.points[0]] : d.snapped.points;
      eraseAlong(along(pts, Math.max(1, toolsRef.current.eraserSize * 0.5)));
      requestRender();
    });
  };

  /**
   * Draw & hold: the pen held still at the end of a stroke turns it into the clean shape (circle,
   * polygon, line...), which the pen then sizes until it lifts. Pen and Draw tool (smart curve):
   * for the Draw tool the line as drawn is used, already closed when it came back to its start.
   * The pen waits longer (PEN_HOLD_MS): resting it at the end of a stroke for half a second, as one
   * does writing, snapped fraction bars into straight lines that jumped. The highlighter, the
   * eraser (it then erases along the shape) and the lasso (it selects with the shape) snap too.
   */
  const armHoldToSnap = () => {
    const d = drawing.current;
    const smartCurve = d?.tool === 'shape' && d.smart?.mode === 'curve';
    const snaps = d && (d.tool === 'pen' || d.tool === 'highlighter' || d.tool === 'eraser' || d.tool === 'lasso');
    if (!d || (!snaps && !smartCurve) || !toolsRef.current.holdToSnap || d.snapped) return;
    if (d.holdTimer) clearTimeout(d.holdTimer);
    const snap = () => {
      const cur = drawing.current;
      if (!cur || cur !== d || cur.points.length < 6) return;
      let source: Point[] = cur.points;
      if (cur.smart) {
        const line = smartPenShape(cur.smart, false);
        if (!line || line.points.length < 3) return;
        source = line.closed ? [...line.points, line.points[0]] : line.points;
      }
      const shape = detectShape(source);
      if (shape) {
        cur.snapped = { points: shape.points, closed: shape.closed, kind: shape.kind, ...(cur.smart || cur.tool !== 'pen' ? {} : { width: snapWidth(cur.points) }) };
        const pen = cur.points[cur.points.length - 1];
        cur.adjust = { kind: shape.kind, base: shape.points, closed: shape.closed, pen0: { x: pen.x, y: pen.y }, regular: shape.regular };
        cur.snapN = cur.points.length;
        cur.snapSource = source;
        cur.snapPen0 = { x: pen.x, y: pen.y };
        retireInk(cur);
        syncInk(cur);
        if (cur.tool === 'eraser') eraseAlongSnapped(cur);
        haptic('snap');
        requestRender();
      }
    };
    // Time the page was stuck is no stillness: the moves and the lift made meanwhile are still on
    // their way (touches come one at a time, each once the last was answered). Counted whole, a fast
    // erase over a slow moment (the first one after a start) was taken for a line held still.
    let left = smartCurve ? SHAPE_HOLD_MS : PEN_HOLD_MS, at = performance.now();
    const tick = () => {
      const now = performance.now(), took = now - at;
      at = now;
      left -= Math.min(took, HOLD_TICK_MS * 1.2);
      if (took > HOLD_TICK_MS * 1.5) left = Math.max(left, HOLD_TICK_MS * 2);
      if (left <= 1) snap();
      else d.holdTimer = setTimeout(tick, Math.min(left, HOLD_TICK_MS));
    };
    d.holdTimer = setTimeout(tick, Math.min(left, HOLD_TICK_MS));
  };

  const placeText = (pt: { x: number; y: number }) => {
    const block: TextBlock = {
      id: newId('text'),
      x: pt.x,
      y: pt.y - 14,
      width: (() => {
        const sh = sheetAt(pt.y);
        return Math.max(160, Math.min(520, sh.left + sh.width - pt.x - 32));
      })(),
      text: '',
      fontSize: 18,
      color: '#111827',
      createdAt: Date.now(),
    };
    editor.commitPage(page.id, (p) => ({ ...p, textBlocks: [...(p.textBlocks ?? []), block] }));
    setEditingTextId(block.id);
  };

  /** Ticks (or unticks) checkbox paragraph `i` of a text box. */
  const toggleCheck = (id: string, i: number) => {
    if (i < 0) return;
    editor.commitPage(page.id, (p) => ({
      ...p,
      textBlocks: (p.textBlocks ?? []).map((x) => {
        if (x.id !== id) return x;
        const paras = parasOf(x).map((q, k) => (k === i && q.list === 'check' ? { ...q, checked: !q.checked } : q));
        return { ...x, paras: compactParas(paras) };
      }),
    }));
    haptic('snap');
  };

  /**
   * The laser pointer (the dock's laser tool): a red dot where the pen is and a trail fading over
   * `LASER_TRAIL_MS`, nothing saved; sent to the cast's viewers too (mirrorLaser). In the apps it
   * is drawn by the shell's native ink layer (a `d` drawing a frame, as the lasso): WebKit no
   * longer paints an SVG and its glow filter every frame while the pen points. Elsewhere on an SVG
   * of its own, changed in place each frame (no React render per move). A shell with `shellLaser`
   * draws a pen's laser itself, from its own samples, and mirrors it to the cast (nativeInk.ts `L`,
   * the look below sent with it): the page then draws and mirrors only a finger's.
   */
  const LASER_TRAIL_MS = 300;
  /** The laser's look, for the page's drawing and the shell's (sizes in page px at zoom 1). */
  const LASER_LOOK: LaserLook = {
    trailMs: LASER_TRAIL_MS,
    trail: 'rgba(239,68,68,0.45)',
    trailWidth: 5,
    // The page's drop shadow (4 px of rgba(239,68,68,0.9)), as a halo under the dot.
    halo: 'rgba(239,68,68,0.3)',
    haloR: 10,
    dot: '#ef4444',
    dotR: 7,
  };
  const laserSvgRef = useRef<SVGSVGElement>(null);
  const laser = useRef<{ pointerId: number; down: boolean; trail: { x: number; y: number; t: number }[]; raf: number; ink: NativeInk | null; tf: InkTransform | null } | null>(null);
  /** The laser as the shell draws it: the trail, and the dot with its glow while the pen is down. */
  const drawLaser = (ctx: CanvasRenderingContext2D, trail: readonly { x: number; y: number }[], down: boolean, k: number) => {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (trail.length > 1) {
      ctx.strokeStyle = LASER_LOOK.trail;
      ctx.lineWidth = LASER_LOOK.trailWidth * k;
      ctx.beginPath();
      ctx.moveTo(trail[0].x, trail[0].y);
      for (let i = 1; i < trail.length; i++) ctx.lineTo(trail[i].x, trail[i].y);
      ctx.stroke();
    }
    const head = trail[trail.length - 1];
    if (!down || !head) return;
    ctx.fillStyle = LASER_LOOK.halo;
    ctx.beginPath();
    ctx.arc(head.x, head.y, LASER_LOOK.haloR * k, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = LASER_LOOK.dot;
    ctx.beginPath();
    ctx.arc(head.x, head.y, LASER_LOOK.dotR * k, 0, Math.PI * 2);
    ctx.fill();
  };
  // The shell drops its laser once the laser tool is no longer the active tool.
  const laserTool = tools.tool === 'laser';
  const wasLaserTool = useRef(laserTool);
  useEffect(() => {
    if (wasLaserTool.current && !laserTool && shellDrawsLaser()) shellLaserEnd();
    wasLaserTool.current = laserTool;
  }, [laserTool]);
  const paintLaser = () => {
    const L = laser.current, svg = laserSvgRef.current;
    if (!L) return;
    const now = performance.now();
    L.trail = L.trail.filter((p) => now - p.t < LASER_TRAIL_MS || (L.down && p === L.trail[L.trail.length - 1]));
    const k = 1 / Math.max(0.3, zoomRef.current);
    const head = L.trail[L.trail.length - 1];
    if (L.ink) {
      L.tf ??= inkTransform();
      if (L.trail.length) L.ink.drawing(record(L.tf, (ctx) => drawLaser(ctx, L.trail, L.down, k)), L.tf);
    } else if (isNative) {
      if (L.trail.length) {
        rustSetCanvasOverlay({
          laser: { points: L.trail.map((p) => [p.x, p.y]), down: L.down, k },
        });
      } else {
        rustSetCanvasOverlay({ clear: true });
      }
    } else if (svg) {
      const [path, dot] = [svg.children[0] as SVGPathElement, svg.children[1] as SVGCircleElement];
      path.setAttribute('d', L.trail.length > 1 ? 'M' + L.trail.map((p) => `${p.x},${p.y}`).join('L') : '');
      path.setAttribute('stroke-width', String(5 * k));
      dot.setAttribute('r', String(7 * k));
      dot.setAttribute('cx', String(head?.x ?? 0));
      dot.setAttribute('cy', String(head?.y ?? 0));
      dot.style.opacity = L.down && head ? '1' : '0';
    }
    if (L.down || L.trail.length) L.raf = requestAnimationFrame(paintLaser);
    else {
      L.ink?.cancel();
      if (isNative && !L.ink) rustSetCanvasOverlay({ clear: true });
      laser.current = null;
    }
  };
  const laserAt = (e: React.PointerEvent<HTMLDivElement>, down: boolean) => {
    const L = laser.current;
    if (!L) return;
    const p = toPoint(e, 0);
    L.down = down;
    L.trail.push({ x: p.x, y: p.y, t: performance.now() });
    mirrorLaser(p.x, p.y, down);
  };

  /** When the pen last touched the glass or left it: the hand's own light touches come around then. */
  const penAt = useRef(-Infinity);
  /**
   * A tap on a shape selects it, whatever the tool: its handles appear (shapeEdit.ts). `inside`: a
   * filled shape's inside counts as the shape.
   */
  const tapShape = (e: { clientX: number; clientY: number }, reach: number, inside: boolean): boolean => {
    const pg = pageRef.current;
    const hit = shapeAt(pg.strokes, pagePoint(e), reach / Math.max(0.3, zoomRef.current), inside);
    if (!hit) return false;
    const sel = { pageId: pg.id, strokeIds: [hit.id], latexIds: [], textIds: [], imageIds: [] };
    const bounds = computeBounds(pg, sel);
    if (bounds) setSelection({ ...sel, bounds });
    return !!bounds;
  };
  /** A shape just made shows its handles once the page holds it (Selection `fresh`). */
  const offered = useRef<string | null>(null);
  useEffect(() => {
    const made = offered.current ? page.strokes.find((s) => s.id === offered.current) : undefined;
    if (!made) return;
    offered.current = null;
    const sel = { pageId: page.id, strokeIds: [made.id], latexIds: [], textIds: [], imageIds: [] };
    const bounds = handlesOnly(made) && !drawing.current ? computeBounds(page, sel) : null;
    if (bounds) setSelection({ ...sel, bounds, fresh: true });
  }, [page.strokes]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!selection?.fresh) return;
    const timer = setTimeout(() => setSelection(null), FRESH_MS);
    return () => clearTimeout(timer);
  }, [selection, setSelection]);
  /** The Text tool on a box edits it, elsewhere with a box being written ends that; whether it did. */
  const tapText = (pt: { x: number; y: number }): boolean => {
    // A text box under the pen is edited (its text and its bar), not covered by a new one: the
    // drawing layer lies over the boxes, so they never saw the tap.
    const hit = [...(pageRef.current.textBlocks ?? [])].reverse().find((t) => pt.x >= t.x - 6 && pt.x <= t.x + t.width + 6 && pt.y >= t.y - 6 && pt.y <= t.y + textHeight(t) + 6);
    // Now, not after an answer from Rust: iOS shows the keyboard only for a focus made within
    // the touch itself (its checkboxes were looked for before).
    if (hit && hit.id !== editingTextId) setEditingTextId(hit.id);
    else if (!hit && editingTextId) setEditingTextId(null);
    return !!hit || !!editingTextId;
  };
  const fingerTap = useRef<(x: number, y: number) => void>(() => {});
  fingerTap.current = (clientX, clientY) => {
    const t = toolsRef.current, inks = !t.stylusOnly && t.tool !== 'hand';
    if (printMode || performance.now() - penAt.current < PALM_AFTER_PEN_MS || t.tool === 'laser') return;
    // A drawing finger taps with its own tool: only a shape under it takes the tap from the inks.
    if (inks && (t.tool === 'eraser' || t.tool === 'lasso' || t.tool === 'text' || (t.tool === 'shape' && t.shapeMode === 'point'))) return;
    // A finger that only scrolls still places and opens text boxes: they are typed, not drawn.
    const text = t.tool === 'text';
    if (tapShape({ clientX, clientY }, FINGER_REACH, !inks && !text)) {
      if (inks) gestures.cancelStrokes();
    } else if (text) {
      const pt = pagePoint({ clientX, clientY });
      if (!tapText(pt)) placeText(pt);
    }
  };
  useEffect(() => gestures.onTap((x, y) => fingerTap.current(x, y)), [gestures]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const tool = tools.tool;
    if (e.pointerType === 'pen') penAt.current = performance.now();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Any touch outside the selection lets it go at once: a finger, the pen, any tool (the frame,
    // its handles and the selection bar lie over this layer, so a touch reaching it is outside).
    if (selection) setSelection(null);
    offered.current = null;
    if (tool === 'hand') return;
    if (e.pointerType === 'touch' && (tools.stylusOnly || gestures.touches > 1 || gestures.navigating)) return;
    if (tool === 'laser') {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      if (laser.current) {
        cancelAnimationFrame(laser.current.raf);
        laser.current.ink?.cancel();
        laser.current = null;
      }
      rectCache.current = null;
      if (e.pointerType === 'pen' && shellDrawsLaser()) {
        // The shell draws this pen's laser from its own samples and mirrors it to the cast.
        shellLaserBegin(canvasRect(), sizeRef.current, inkTransform(), LASER_LOOK, 1 / Math.max(0.3, zoomRef.current));
        return;
      }
      laser.current = { pointerId: e.pointerId, down: true, trail: [], raf: 0, ink: NativeInk.available ? new NativeInk('shell') : null, tf: null };
      laserAt(e, true);
      paintLaser();
      return;
    }
    const existing = drawing.current;
    if (existing) {
      // Palm rejection: a pencil touching down replaces a finger/palm stroke in progress.
      if (existing.pointerType === 'touch' && e.pointerType === 'pen') {
        if (existing.holdTimer) clearTimeout(existing.holdTimer);
        retireInk(existing);
        existing.ink?.cancel();
        drawing.current = null;
      } else if (existing.pointerId === e.pointerId || e.pointerType === existing.pointerType) {
        // A pointerup was lost (e.g. pointer capture dropped by the system): finish the old stroke
        // instead of ignoring every following stroke.
        finishStroke(existing, false);
      } else return;
    }
    e.preventDefault();
    if (selectedBlockId) setSelectedBlockId(null);

    // A tap on a checkbox of a text box (not being edited) ticks it, with any writing tool: the
    // drawing layer lies over the boxes, so they never see the tap.
    if (tool === 'text' || tool === 'pen' || tool === 'highlighter' || tool === 'shape') {
      const at = toPoint(e, performance.now());
      for (const t of [...(pageRef.current.textBlocks ?? [])].reverse()) {
        if (t.id === editingTextId || !t.paras?.some((q) => q.list === 'check')) continue;
        if (at.x < t.x - 6 || at.x > t.x + t.width + 6 || at.y < t.y - 6 || at.y > t.y + textHeight(t) + 6) continue;
        const root = (e.currentTarget.parentElement ?? document).querySelector<HTMLElement>(`[data-text-id="${t.id}"] .on-text`);
        const p = root ? checkboxAt(root, e.clientX, e.clientY) : null;
        if (root && p) {
          toggleCheck(t.id, paragraphsOf(root).indexOf(p));
          return;
        }
      }
    }

    if (tool === 'text') {
      const pt = toPoint(e, performance.now());
      if (tapText(pt)) return;
      if (e.pointerType === 'touch') {
        pendingText.current = { pointerId: e.pointerId, pt };
        return;
      }
      placeText(pt);
      return;
    }

    if (selection && tool !== 'lasso') setSelection(null);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    rectCache.current = null;
    // The eraser is Rust's whole gesture when its copy is the note as it is now.
    if (tool === 'eraser' && e.pointerType === 'pen' && isNative && shellErases() && documentInStep() && loadSettings().rustEraser) {
      const at = toPoint(e, 0);
      shellErase.current.push({ pointerId: e.pointerId, at: [{ x: at.x, y: at.y }], down: true, refused: false });
      const { eraserSize: radius, eraserMode, holdToSnap: hold } = toolsRef.current;
      shellEraseBegin(canvasRect(), sizeRef.current, { radius, zoom: zoomRef.current, partial: eraserMode === 'partial', hold });
      // The canvas shows its ring: the page's own (a hovering pen's) goes.
      eraserPos.current = null;
      requestRender();
      releaseLive();
      gestures.inking = true;
      gestures.inkingWith = 'pen';
      return;
    }
    // In the apps the shell draws pen strokes (NativeInk): the live canvas is not needed for them
    // (the Draw tool still shows its measurements there).
    // A highlighter over the native canvas: the canvas draws it from the shell's samples.
    const rustHighlighter = tool === 'highlighter' && isNative && e.pointerType === 'pen' && NativeInk.available && rustHas('liveHighlighter') && shellComputesLine();
    if (!((tool === 'pen' || tool === 'lasso') && NativeInk.available) && !rustHighlighter) claimLive();
    const start = eventTime(e.nativeEvent);
    const pt = toPoint(e, start, stylusAngles(e.nativeEvent));
    paperStyleRef.current = sheetAt(pt.y).paperStyle;
    // The pen engine takes a force-less pen sample as unknown, not as the 0.5 fallback.
    if (tool === 'pen' && e.pointerType === 'pen' && !(e.pressure > 0)) pt.pressure = 0;
    const isRectLasso = tool === 'lasso' && toolsRef.current.lassoMode === 'rect';
    drawing.current = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      tool,
      isRectLasso,
      points: [pt],
      predicted: [],
      start,
      snapped: null,
      adjust: null,
      holdTimer: null,
      lastMove: { x: pt.x, y: pt.y },
      lastStable: pt.pressure >= 0.05 ? { x: pt.x, y: pt.y } : null,
      smart: tool === 'shape' ? beginSmartPen(pt, smartOptions(), page.strokes, zoomRef.current) : null,
      ...(tool === 'shape' ? { smartLog: [{ ...pt }], smartZoom: zoomRef.current } : {}),
      pressure: pt.pressure,
      force: [pt.pressure],
      // Handwriting (pen, highlighter) is drawn live as the line it will be (SmoothLiveStroke): the
      // highlighter's engine line as modelled, redrawn every frame, was straight between samples
      // and changed when the pen lifted.
      model: tool === 'pen' || tool === 'highlighter' ? new SmoothLiveStroke() : null,
      // Handwriting's and the lasso's: fast movements fill their wide gaps on a smooth curve (a
      // fast lasso was a polygon of straight pieces, a fast highlighter stroke jagged).
      dense: !isRectLasso && (tool === 'pen' || tool === 'highlighter' || tool === 'lasso' || (tool === 'shape' && toolsRef.current.shapeMode === 'curve')) ? new SampleDensifier() : null,
      ink: (tool === 'pen' || tool === 'shape' || tool === 'lasso' || rustHighlighter) && NativeInk.available ? new NativeInk() : null,
      castInk: tool === 'highlighter' && !rustHighlighter && NativeInk.cast && NativeInk.available ? new NativeInk('cast') : null,
      inkTf: null,
      realPressure: e.pointerType === 'pen' && e.pressure > 0 && e.pressure !== 0.5,
      native: null,
      nativeSeen: false,
      nativeEnded: false,
      lastNativeAt: 0,
      webBuffer: [],
      finishPending: null,
      lead: null,
      rec: tool === 'pen' && penRecorder.enabled ? [recSample(pt, e.pointerType === 'pen' ? e.pressure : 0.5, start)] : null,
      recFrames: [],
    };
    drawing.current.model?.add(pt.x, pt.y, pt.t ?? 0, pt.pressure);
    drawing.current.dense?.push(pt);
    const edge = tool === 'pen' || tool === 'highlighter' || (tool === 'shape' && toolsRef.current.shapeMode !== 'point') ? rulerEdgeAt(e.clientX, e.clientY) : null;
    // A shape's line under a pen that stays still: the shape is picked up, no lasso needed. Any
    // movement arms the hold that snaps instead (armHoldToSnap), which takes this timer's place.
    if (!edge && (tool === 'pen' || tool === 'highlighter')) {
      const d = drawing.current, where = { clientX: e.clientX, clientY: e.clientY };
      if (shapeAt(pageRef.current.strokes, pagePoint(where), PEN_REACH / Math.max(0.3, zoomRef.current), false))
        d.holdTimer = setTimeout(() => {
          if (drawing.current !== d || !d.points.every((p) => Math.hypot(p.x - d.points[0].x, p.y - d.points[0].y) < 3)) return;
          if (!tapShape(where, PEN_REACH, false)) return;
          finishStroke(d, true, d.pointerType);
          haptic('snap');
          requestRender();
        }, PICK_HOLD_MS);
    }
    if (edge) {
      const at = pagePoint({ clientX: edge.x, clientY: edge.y });
      drawing.current.ruled = { ...at, ux: edge.ux, uy: edge.uy, lo: Infinity, hi: -Infinity };
      drawAlongRuler(drawing.current);
    }
    syncInk(drawing.current);
    gestures.inking = true;
    gestures.inkingWith = e.pointerType;
    // The shells send every stylus sample (iOS: the Pencil's 240 Hz; Android: each touch event's
    // history, OpenNoteInkPlugin.forwardStylus); the page's own events are the fallback.
    const nativeSamples = nativePencil.available || window.OpenNoteNative?.platform === 'ios' || !!(window as { OpenNoteInk?: unknown }).OpenNoteInk;
    if (e.pointerType === 'pen' && nativeSamples) {
      const d = drawing.current;
      const listener: PencilListener = (samples, predicted, ended) => nativeInputRef.current(d, samples, predicted, ended);
      d.native = listener;
      const queued = nativePencil.attach(listener);
      if (queued.length) nativeInputRef.current(d, queued, [], nativePencil.ended);
    }
    if (drawing.current.smart?.snapDot) haptic('snap');
    if (tool === 'lasso') setSelection(null);
    if (tool === 'eraser') {
      editor.beginGesture();
      eraseMade.current = new Set();
      eraseLog.current = null;
      eraserPos.current = pt;
      eraseAt(pt.x, pt.y);
    }
    requestRender();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (laser.current?.down && laser.current.pointerId === e.pointerId) {
      laserAt(e, true);
      return;
    }
    const erasing = shellErasing();
    if (erasing) {
      if (e.pointerId !== erasing.pointerId) return;
      const all = e.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const q of all.length ? all : [e.nativeEvent]) {
        const at = toPoint(q, 0);
        erasing.at.push({ x: at.x, y: at.y });
      }
      return;
    }
    const d = drawing.current;
    if (!d) {
      // Hover preview of the eraser (Apple Pencil hover / mouse).
      if (tools.tool === 'eraser' && e.pointerType !== 'touch') {
        if (!claimLive()) return;
        rectCache.current = null;
        const pt = toPoint(e, performance.now());
        eraserPos.current = { x: pt.x, y: pt.y };
        requestRender();
      }
      return;
    }
    if (e.pointerId !== d.pointerId) return;
    // Hover moves (buttons == 0 / non-contact pointermove) are ignored while inking
    if ((e.pointerType === 'pen' || e.pointerType === 'mouse') && e.buttons === 0) return;
    const native = e.nativeEvent;
    const coalesced: PointerEvent[] = native.getCoalescedEvents ? native.getCoalescedEvents() : [];
    const events = coalesced.length ? coalesced : [native];
    if (d.native) {
      // The shell's 240 Hz samples drive the stroke; the web events are held back and take over if
      // the shell's samples do not arrive or stop arriving while the pen is still moving, so a
      // stroke is never cut short.
      d.webBuffer.push(...events);
      const now = performance.now();
      if (d.nativeSeen ? d.nativeEnded || now - d.lastNativeAt < NATIVE_STALL_MS : now - d.start < NATIVE_GRACE_MS) return;
      // A Pencil held still can go quiet: only a pen that has moved away means the samples stopped.
      if (d.nativeSeen) {
        const at = toPoint(native, d.start), last = d.points[d.points.length - 1];
        if (Math.hypot(at.x - last.x, at.y - last.y) < NATIVE_STALL_PX) return;
      }
      nativePencil.detach(d.native);
      d.native = null;
      events.splice(0, events.length, ...webAfterNative(d));
    }
    if (d.tool === 'highlighter' && d.ink && !d.nativeSeen) {
      // The shell sent no samples for it: the page draws it, as without the shell.
      d.ink = null;
      d.castInk = NativeInk.cast ? new NativeInk('cast') : null;
      claimLive();
    }
    ingestSamples(d, retimeSamples(d, events), null);
    requestRender();
  };

  /**
   * Retimes event samples (web pointer events or native 240 Hz samples): bunched or duplicate
   * timestamps (dt < MIN_SAMPLE_DT) are spread evenly over the time since the previous sample,
   * preventing velocity spikes and chord radius ballooning in NibModeler.
   */
  function retimeSamples(d: NonNullable<typeof drawing.current>, events: (PointerEvent | PencilSample)[]): (PointerEvent | PencilSample)[] {
    if (!events.length) return events;
    const times = events.map((e) => eventTime(e));
    const prev = d.start + (d.points[d.points.length - 1]?.t ?? 0);
    const end = Math.max(times[times.length - 1], prev + events.length * MIN_SAMPLE_DT);
    let bunched = false;
    for (let i = 0; i < times.length; i++) if (times[i] - (i ? times[i - 1] : prev) < MIN_SAMPLE_DT) bunched = true;
    if (!bunched) return events;
    return events.map((e, i) => {
      const anyE = e as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
      return {
        clientX: e.clientX, clientY: e.clientY, pressure: e.pressure, pointerType: 'pen' as const,
        timeStamp: prev + ((end - prev) * (i + 1)) / events.length,
        altitudeAngle: anyE.altitudeAngle ?? 0, azimuthAngle: anyE.azimuthAngle ?? 0, tiltX: e.tiltX ?? 0, tiltY: e.tiltY ?? 0,
        ...(e.pointerType !== 'pen' ? { pointerType: e.pointerType as 'pen' } : {}),
      };
    });
  }

  /** Adds pen samples (web pointer events or the shell's 240 Hz Pencil samples) to the stroke. */
  function ingestSamples(d: NonNullable<typeof drawing.current>, events: (PointerEvent | PencilSample)[], predictedEvent: PointerEvent | PencilSample | null) {
    let snapTick = false;
    const before = d.points.length - 1;
    for (const ce of events) {
      if ('buttons' in ce && (ce.pointerType === 'pen' || ce.pointerType === 'mouse') && (ce as PointerEvent).buttons === 0) continue;
      const pt = toPoint(ce, d.start, stylusAngles(ce as PointerEvent));
      if (d.isRectLasso) {
        // Only its corner: it selects when the pen lifts, as the freehand lasso (3.0.7 selected
        // again on every sample, the selection's frame, handles and bar redrawn under the pen).
        d.points = [d.points[0], pt];
        continue;
      }
      if (d.rec) d.rec.push(recSample(pt, ce.pointerType === 'pen' ? ce.pressure : 0.5, d.start));
      // Pen: the densifier decides about samples where the pen rests (some must reach the engine,
      // src/ink/densify.ts); other tools skip them.
      const dense = d.dense && !d.snapped && (d.model || d.tool === 'lasso' || d.smart?.mode === 'curve') ? d.dense : null;
      const last = d.points[d.points.length - 1];
      if (!dense && Math.abs(pt.x - last.x) < 0.2 && Math.abs(pt.y - last.y) < 0.2) continue;
      if (ce.pointerType === 'pen' && ce.pressure > 0 && ce.pressure !== 0.5) d.realPressure = true;
      // Preserve valid low-pressure tapering contacts so they are not stripped by engine_points or ink_end.
      const lifting = ce.pointerType === 'pen' && !(ce.pressure > 0);
      if (d.model) pt.pressure = lifting ? 0 : pt.pressure;
      else {
        if (!lifting) d.pressure = d.pressure * 0.55 + pt.pressure * 0.45;
        pt.pressure = d.pressure;
      }
      // Pen: wide gaps between samples are filled with points on a smooth curve (src/ink/densify.ts);
      // the stroke keeps them, so the finished stroke is the line drawn live.
      for (const q of dense ? dense.push(pt) : [pt]) {
        d.force.push(lifting ? 0 : q.pressure);
        d.points.push(q);
        if (d.model && !d.snapped) d.model.add(q.x, q.y, q.t ?? 0, q.pressure);
        // The Draw tool's free curve takes the filled-in points too (between fast samples its ink
        // engine drew straight pieces, as the pen's did); its engine needs to know the pen is in
        // the air (force-less) too.
        if (d.smart && !d.snapped) {
          const fed = lifting ? { ...q, pressure: 0 } : q;
          snapTick = moveSmartPen(d.smart, fed) || snapTick;
          d.smartLog?.push({ ...fed });
        }
      }
      if (d.tool === 'eraser') {
        eraserPos.current = pt;
        if (!d.snapped) eraseTo(last, pt);
      }
    }
    if (snapTick) haptic('snap');
    if (d.ruled) drawAlongRuler(d, before);
    if (d.snapped && d.adjust) {
      const pen = d.points[d.points.length - 1];
      d.snapped = { ...d.snapped, points: adjustSnappedShape(d.adjust, pen) };
      d.snapPen = { x: pen.x, y: pen.y };
      if (d.tool === 'eraser') eraseAlongSnapped(d);
    }
    if (!d.smart && !d.snapped && (d.tool === 'eraser' || d.tool === 'lasso')) {
      const last = d.points[d.points.length - 1];
      if (Math.hypot(last.x - d.lastMove.x, last.y - d.lastMove.y) > 3) {
        d.lastMove = { x: last.x, y: last.y };
        armHoldToSnap();
      }
    }
    if (d.smart?.mode === 'curve' && !d.snapped) {
      const last = d.points[d.points.length - 1];
      if (Math.hypot(last.x - d.lastMove.x, last.y - d.lastMove.y) > 3) {
        d.lastMove = { x: last.x, y: last.y };
        armHoldToSnap();
      }
    }
    if (!d.smart && (d.tool === 'pen' || d.tool === 'highlighter')) {
      d.predicted = dampedPrediction(d.points, predictedEvent ? { ...toPoint(predictedEvent, d.start), pressure: d.pressure } : null);
      const last = d.points[d.points.length - 1];
      if (!d.snapped && Math.hypot(last.x - d.lastMove.x, last.y - d.lastMove.y) > 3) {
        d.lastMove = { x: last.x, y: last.y };
        armHoldToSnap();
      }
    }
    syncInk(d);
    requestRender();
  }

  /** Page px to the shell's view units, measured once per stroke (the page does not move under the pen). */
  function inkTransform(): InkTransform {
    const rect = canvasRect();
    const unit = nativeInkUnit();
    const root = scrollRoot?.getBoundingClientRect() ?? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    return {
      ox: rect.left * unit,
      oy: rect.top * unit,
      k: (rect.width / sizeRef.current.w) * unit,
      clip: { x: root.left * unit, y: root.top * unit, w: root.width * unit, h: root.height * unit },
    };
  }

  /**
   * The live painter's style for handwriting (SmoothLiveStroke): its drawn width, whether it follows
   * the pressure, and a pen's dashes.
   */
  function livePenStyle(style: InkStyle, hl: boolean, realPressure: boolean): SmoothLiveStyle {
    return {
      color: style.color,
      width: hl ? style.width * 5.5 : strokeWidth({ ...style, isShape: false }),
      variable: !hl && isVariableWidth(style) && realPressure,
      dash: hl ? null : handDash(style.lineStyle, style.width),
    };
  }

  /** Sends the live stroke or shape to the shell's native ink layer (iOS / Android app). */
  function syncInk(d: NonNullable<typeof drawing.current>) {
    const ink = d.ink ?? d.castInk;
    if (!ink) return;
    d.inkTf ??= inkTransform();
    if (d.tool === 'lasso') {
      // The lasso on the shell's native layer (no screen-sized canvas in the web view), once a
      // frame however many samples came (a big loop is a long drawing).
      if (d.points.length < 2 || lassoQueued.has(d)) return;
      lassoQueued.add(d);
      requestAnimationFrame(() => {
        lassoQueued.delete(d);
        if (drawing.current !== d || !d.ink || !d.inkTf) return;
        const k = 1 / Math.max(0.3, zoomRef.current);
        d.ink.drawing(record(d.inkTf, (ctx) => paintLasso(ctx, d, k, true)), d.inkTf);
      });
      return;
    }
    if (d.smart || d.snapped) {
      // Shapes (Draw tool, or a pen stroke held still and snapped): the whole drawing, as the page draws it.
      const k = 1 / Math.max(0.3, zoomRef.current);
      ink.drawing(record(d.inkTf, (ctx) => (d.smart ? paintSmart(ctx, d, k) : paintSnapped(ctx, d))), d.inkTf);
      return;
    }
    if (!d.model) return;
    const hl = d.tool === 'highlighter';
    const style = liveStyle(hl ? 'highlighter' : 'pen');
    const live = livePenStyle(style, hl, d.realPressure);
    if (hl && !d.ink) {
      ink.update(d.model, { color: live.color, width: live.width, variable: false, alpha: style.highlightAlpha ?? 0.35 }, d.inkTf);
      return;
    }
    if (hl && !d.nativeSeen) return;
    if (live.dash) {
      // Dashes and dots: the shell draws the whole line as a drawing (the pattern runs from its start).
      const model = d.model;
      ink.drawing(record(d.inkTf, (ctx) => model.drawDashes(ctx, live)), d.inkTf);
      return;
    }
    // A stroke of the shell's own samples: the shell computes the line itself (`r`, Rust).
    let shell: ShellLine | undefined;
    if (d.nativeSeen) {
      const rect = canvasRect();
      shell = {
        left: rect.left, top: rect.top, w: sizeRef.current.w, rw: rect.width, h: sizeRef.current.h, rh: rect.height,
        offset: nativePencil.clockOffset, start: d.start, variable: isVariableWidth(style),
        penStyle: style.penStyle ?? 'fountain', penWidth: style.width, highlighter: hl,
      };
    }
    ink.update(d.model, { color: live.color, width: live.width, variable: live.variable, ...(hl ? { alpha: style.highlightAlpha ?? 0.35 } : {}) }, d.inkTf, shell);
  }

  const nativeInputRef = useRef<(d: NonNullable<typeof drawing.current>, samples: PencilSample[], predicted: PencilSample[], ended: boolean) => void>(() => {});
  nativeInputRef.current = (d, samples, predicted, ended) => {
    if (drawing.current !== d || d.nativeEnded) return;
    d.lastNativeAt = performance.now();
    // Web events up to here are covered by these samples.
    d.webBuffer = [];
    if (!d.nativeSeen && samples.length && d.model && d.points.length === 1) {
      // Restart the stroke on the shell's first sample. The pointerdown point is a different
      // reading of the same touch: a less precise position and a time on another clock. Native
      // samples stamped before it all had their times clamped to +0.5 ms steps by the model, so
      // the first milliseconds of every stroke were squeezed together and the start was bent.
      const first = samples[0];
      d.start = first.timeStamp;
      const pt = toPoint(first, d.start, stylusAngles(first as unknown as PointerEvent));
      if (!(first.pressure > 0)) pt.pressure = 0;
      retireInk(d);
      d.points = [pt];
      d.pressure = pt.pressure;
      d.force = [first.pressure > 0 ? pt.pressure : 0];
      d.lastMove = { x: pt.x, y: pt.y };
      d.lastStable = pt.pressure >= 0.05 ? { x: pt.x, y: pt.y } : null;
      d.realPressure = first.pressure > 0 && first.pressure !== 0.5;
      d.model = new SmoothLiveStroke();
      d.model.add(pt.x, pt.y, pt.t ?? 0, pt.pressure);
      d.dense = new SampleDensifier();
      d.dense.push(pt);
      if (d.rec) d.rec = [recSample(pt, first.pressure, d.start)];
      const rect = canvasRect();
      d.shell = { at: [rect.left, rect.top, sizeRef.current.w, rect.width, sizeRef.current.h, rect.height, d.start], samples: [] };
      d.shell.samples.push(shellSample(first));
      samples = samples.slice(1);
    }
    if (d.shell) for (const q of samples) d.shell.samples.push(shellSample(q));
    if (!d.nativeSeen && samples.length && d.smart?.mode === 'curve' && d.points.length === 1) {
      // The smart curve is drawn by the ink engine too: it also starts on the shell's first sample.
      const first = samples[0];
      d.start = first.timeStamp;
      const pt = toPoint(first, d.start, stylusAngles(first as unknown as PointerEvent));
      retireInk(d);
      d.points = [pt];
      d.force = [first.pressure > 0 ? pt.pressure : 0];
      d.lastMove = { x: pt.x, y: pt.y };
      d.lastStable = pt.pressure >= 0.05 ? { x: pt.x, y: pt.y } : null;
      d.smart = beginSmartPen(pt, smartOptions(), page.strokes, zoomRef.current);
      d.smartLog = [{ ...pt }];
      d.smartZoom = zoomRef.current;
      d.dense = new SampleDensifier();
      d.dense.push(pt);
      samples = samples.slice(1);
    }
    d.nativeSeen = true;
    if (ended) d.nativeEnded = true;
    const lead = nativePencil.lead;
    d.lead = ended ? null : (lead && lead.pressure >= 0.05 ? toPoint(lead, d.start, stylusAngles(lead as unknown as PointerEvent)) : null);
    ingestSamples(d, retimeSamples(d, samples), null);
    if (ended && d.finishPending) {
      clearTimeout(d.finishPending.timer);
      finishStroke(d, d.finishPending.cancelled, d.finishPending.pointerType);
    }
  };

  /**
   * The web events held back that come after the stroke's last (native) sample. Matched by
   * position: the shell's sample times and the web events' are different clocks, and by time alone
   * events the shell had already delivered were added again, so the line went back over itself.
   * Without a web event near the last sample (the pen moved on far), by time.
   */
  function webAfterNative(d: NonNullable<typeof drawing.current>): PointerEvent[] {
    const buf = d.webBuffer;
    d.webBuffer = [];
    // None of them came: the web's events are the whole stroke. (Looked for the first point's place
    // among them, a loop closed where it began lost all it had: a lasso that selected nothing.)
    if (!d.nativeSeen) return buf;
    const last = d.points[d.points.length - 1];
    let near = -1, best = 4;
    for (const [i, w] of buf.entries()) {
      const at = toPoint(w, d.start);
      const dist = Math.hypot(at.x - last.x, at.y - last.y);
      if (dist <= best) {
        best = dist;
        near = i;
      } else if (near >= 0 && dist > 4) break; // The line may come back there: the first time counts.
    }
    if (near >= 0) return buf.slice(near + 1);
    const lastT = last.t ?? 0;
    return buf.filter((w) => eventTime(w) - d.start > lastT);
  }

  /** The shell's samples stopped: the web events held back since its last delivery continue the stroke. */
  function ingestWebAfterNative(d: NonNullable<typeof drawing.current>) {
    if (d.native) nativePencil.detach(d.native);
    d.native = null;
    const rest = webAfterNative(d);
    if (rest.length) ingestSamples(d, rest, null);
  }

  function finishStroke(d: NonNullable<typeof drawing.current>, cancelled: boolean, pointerType?: string) {
    if (d.holdTimer) clearTimeout(d.holdTimer);
    if (d.finishPending) clearTimeout(d.finishPending.timer);
    if (d.native) nativePencil.detach(d.native);
    if (drawing.current !== d) return;
    drawing.current = null;
    gestures.inking = false;
    // A tap by the ruler is a dot, not a line without length.
    if (d.ruled && d.ruled.hi - d.ruled.lo < 2 / Math.max(0.3, zoomRef.current)) d.snapped = null;
    retireInk(d);
    releaseLive();
    const ink = d.ink ?? d.castInk;
    if (ink) {
      // The finished stroke is painted with React's commit below; the shell's layer is cleared
      // once a frame showing it has been drawn, so the ink never blinks.
      // Over the native canvas the page has no ink canvases or vectors to measure (3.0.4 logged
      // empty ink-grid entries, after a layout read, in the middle of writing).
      const end = () => { ink.end(); if (!isNative) logInkGrid(zoomRef.current); };
      const sent = sceneSent.current;
      // The lasso leaves nothing behind: its outline goes with the lift.
      if (cancelled || d.tool === 'lasso') ink.cancel();
      else if (isNative) {
        // The native canvas draws it once its scene is in (a long note's took 150 ms and more,
        // and the stroke vanished meanwhile): the shell's copy is cleared a frame after that.
        const start = performance.now();
        const waitForCommit = () => {
          if (sceneSent.current !== sent) {
            void sceneIn.current.then(() => requestAnimationFrame(end));
          } else if (performance.now() - start < 600) {
            requestAnimationFrame(waitForCommit);
          } else {
            // No scene was sent for it: the stroke leaves the screen until the canvas asks for its
            // sheet (`missing`).
            crashLog.event('live-unsent', { tool: d.tool, ms: Math.round(performance.now() - start) });
            end();
          }
        };
        requestAnimationFrame(waitForCommit);
      } else requestAnimationFrame(() => requestAnimationFrame(end));
    }

    if (!cancelled && d.smart && d.snapped) {
      // Draw & hold made a clean shape: it keeps the Draw tool's style.
      const opts = smartOptions();
      const sh = d.snapped;
      const stroke: Stroke = {
        id: newId('stroke'), createdAt: Date.now(), tool: 'pen', color: opts.color, width: opts.width, opacity: 1, penStyle: 'ballpoint',
        lineStyle: opts.lineStyle, points: sh.points, isShape: true, closed: sh.closed, shapeKind: sh.kind,
        ...(sh.closed && opts.fill !== 'none' ? { fill: opts.fill } : {}),
        ...(!sh.closed && opts.arrow ? { arrow: true } : {}),
      };
      // The shape as Rust makes it from the line the hold snapped, committed in place of the page's
      // when it is the same (S2 step 5).
      const pid = page.id, src = d.snapSource, pen0 = d.snapPen0, sized = d.snapPen;
      editor.commitPage(
        pid,
        (p) => ({ ...p, strokes: [...p.strokes, stroke] }),
        src ? (own) => documentSnap(pid, stroke, src, opts.width, sized, own, { sizeWidth: false, pen0 }) : undefined
      );
      haptic('success');
    } else if (!cancelled && d.smart) {
      const made = smartPenStroke(d.smart, smartOptions(), newId('stroke'));
      if (made) {
        const stroke: Stroke = { ...made, createdAt: Date.now() };
        // The shell shows its copy until the page's is on screen (two frames): the finished curve
        // (simplified, a spline), not the line drawn live, or the two showed together for those
        // frames, apart where they differ most (at the start: a doubled beginning).
        if (d.ink) {
          d.inkTf ??= inkTransform();
          d.ink.drawing(record(d.inkTf, (ctx) => drawLiveStroke(ctx, stroke.points, styleOf(stroke))), d.inkTf);
        }
        // The stroke as Rust makes it from the same samples, committed in place of the page's when
        // it is the same (S2 step 5).
        const pid = page.id, samples = d.smartLog, opts = smartOptions(), zoom = d.smartZoom ?? zoomRef.current;
        editor.commitPage(
          pid,
          (p) => ({ ...p, strokes: [...p.strokes, stroke] }),
          samples && ((own) => documentDraw(pid, stroke, opts, zoom, samples, own)),
          samples && (() => documentDrawCheck(pid, stroke.id, opts, zoom, samples))
        );
        if (stroke.closed && d.smart.closing) haptic('success');
      }
    } else if (!cancelled && (d.tool === 'pen' || d.tool === 'highlighter')) {
      const style = liveStyle(d.tool);
      if (d.rec) {
        penRecorder.add({
          tool: d.tool, penStyle: style.penStyle, width: style.width, source: d.nativeSeen ? 'native' : 'web',
          pointerType: d.pointerType, zoom: zoomRef.current, recordedAt: Date.now(), samples: d.rec,
          frames: d.recFrames,
        });
      }
      // When contact ceases, the ink stops: no fabricated endpoints past lift-off.
      const stroke: Stroke = {
        id: newId('stroke'),
        createdAt: Date.now(),
        tool: d.tool,
        color: style.color,
        width: d.snapped?.width ?? style.width,
        opacity: 1,
        penStyle: style.penStyle,
        // The pen's dashes and dots (a highlighter is always drawn solid here).
        lineStyle: d.tool === 'pen' ? style.lineStyle ?? 'solid' : 'solid',
        // Pen strokes end where physical contact ceased.
        points: d.snapped ? d.snapped.points : d.points,
        ...(d.snapped ? { isShape: true, closed: d.snapped.closed, shapeKind: d.snapped.kind } : {}),
        ...(d.tool === 'highlighter' ? { highlightAlpha: style.highlightAlpha } : {}),
      };
      // The shell shows this very stroke from now: when the page's copy takes over, nothing moves.
      // (A highlighter the canvas draws is already the finished line there, highlight.rs.)
      if (ink && !d.snapped && !(d.tool === 'highlighter' && d.ink)) ink.finish(strokeGeometry(stroke), d.inkTf ?? inkTransform());
      // A pen stroke snapped by holding: the shape as Rust makes it from the same points, committed
      // in place of the page's when it is the same (S2 step 5).
      // A stroke of the shell's own samples: its points as Rust makes them from those samples (the
      // shell's live session's), committed in place of the page's when they are the same (S2 step 2).
      const pid = page.id, snapPts = d.snapped && !d.smart ? d.snapSource : undefined, snapPen = d.snapPen, pen = d.tool === 'pen';
      const shell = !d.snapped ? d.shell : undefined;
      if (d.snapped) offered.current = stroke.id;
      editor.commitPage(
        pid,
        (p) => ({ ...p, strokes: [...p.strokes, stroke] }),
        snapPts ? (own) => documentSnap(pid, stroke, snapPts, style.width, snapPen, own, { sizeWidth: pen }) : shell ? (own) => documentPen(pid, stroke, shell, own) : undefined,
        snapPts && pen ? () => documentSnapCheck(pid, stroke.id, snapPts, style.width, snapPen) : undefined
      );
    } else if (d.tool === 'eraser') {
      endErase();
      if (pointerType === 'touch') eraserPos.current = null;
    } else if (!cancelled && d.tool === 'lasso') {
      // The rectangle and the freehand lasso select alike: the rectangle is a lasso of its four
      // corners (3.0.7 took its own path, with another tap rule), a short one is a tap.
      const p0 = d.points[0], p1 = d.points[d.points.length - 1];
      const loop = d.isRectLasso
        ? [p0, { x: p1.x, y: p0.y }, p1, { x: p0.x, y: p1.y }]
        : d.snapped
          ? d.snapped.points
          : d.points;
      let len = 0;
      for (let i = 1; i < d.points.length; i++) len += Math.hypot(d.points[i].x - d.points[i - 1].x, d.points[i].y - d.points[i - 1].y);
      if (d.isRectLasso) len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (len < 12 && !d.snapped) {
        // A tap with the lasso selects the stroke under it (topmost first).
        const at = p0;
        const pg = pageRef.current;
        const hit = [...pg.strokes].reverse().find((s) => strokeHitTest(s, at.x, at.y, 6 / Math.max(0.3, zoomRef.current)));
        if (hit) {
          const sel = { pageId: pg.id, strokeIds: [hit.id], latexIds: [], textIds: [], imageIds: [] };
          const bounds = computeBounds(pg, sel);
          if (bounds) setSelection({ ...sel, bounds });
        }
      } else if (loop.length > 3) {
        const pg = pageRef.current;
        if (!isNative) setSelection(selectInLasso(pg, loop));
        else
          // Answered by Rust's copy of the page (docs/native-editor.md S2 step 1), the page's own
          // when it cannot; with `opennote_doc_check` both, and any difference logged.
          void documentSelect(pg, loop).then((ids) => {
            // The page changed while it answered (a formula measured, an edit): what the lasso holds now.
            if (pageRef.current !== pg) return setSelection(selectInLasso(pageRef.current, loop));
            const own = !ids || DOC_CHECK ? selectInLasso(pg, loop) : null;
            if (DOC_CHECK) {
              const key = (x: { strokeIds: string[]; latexIds: string[]; textIds: string[]; imageIds: string[] } | null) =>
                x ? [x.strokeIds, x.latexIds, x.textIds, x.imageIds].map((a) => [...a].sort().join(',')).join('|') : '';
              crashLog.event('doc-check', { same: !!ids && key(ids) === key(own), rust: ids ? ids.strokeIds.length : null, page: own?.strokeIds.length ?? 0, lasso: loop.length });
            }
            if (!ids) return setSelection(own);
            const sel = { pageId: pg.id, ...ids };
            const bounds = computeBounds(pg, sel);
            setSelection(bounds ? { ...sel, bounds } : null);
          });
      }
    }
    // The committed canvas paints in the same frame as React's commit (layout effect), so the
    // live layer can be cleared on the next frame without flicker.
    requestRender();
  }

  const finish = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (laser.current?.down && laser.current.pointerId === e.pointerId) {
      laserAt(e, false);
      return;
    }
    const erasing = shellErasing();
    if (erasing && e.pointerId === erasing.pointerId) {
      erasing.down = false;
      gestures.inking = false;
      eraseRefused();
      return;
    }
    if (e.pointerType === 'pen') penAt.current = performance.now();
    const d = drawing.current;
    if (!d || e.pointerId !== d.pointerId) return;
    // The Draw tool's tap on a shape picks it up (it would have drawn nothing).
    if (!cancelled && d.tool === 'shape' && d.smart?.mode !== 'point' && !d.snapped && eventTime(e.nativeEvent) - d.start < TAP_MAX_MS) {
      const p0 = d.points[0], reach = PEN_REACH / Math.max(0.3, zoomRef.current);
      if (d.points.every((p) => Math.hypot(p.x - p0.x, p.y - p0.y) < reach) && tapShape(e, PEN_REACH, false)) {
        finishStroke(d, true, e.pointerType);
        requestRender();
        return;
      }
    }
    if (d.native && d.nativeSeen) {
      const stalled = !d.nativeEnded && performance.now() - d.lastNativeAt >= NATIVE_STALL_MS;
      if (!stalled) {
        // The shell's final samples (the true lift-off point) may still be on their way; if they
        // never come, the web events held back since its last samples finish the stroke.
        if (cancelled || d.nativeEnded) finishStroke(d, cancelled, e.pointerType);
        else if (!d.finishPending) {
          const timer = setTimeout(() => {
            if (drawing.current === d && !d.nativeEnded) ingestWebAfterNative(d);
            finishStroke(d, cancelled, e.pointerType);
          }, NATIVE_END_WAIT_MS);
          d.finishPending = { cancelled, pointerType: e.pointerType, timer };
        }
        return;
      }
      ingestWebAfterNative(d);
    }
    if (d.webBuffer.length) {
      ingestSamples(d, d.webBuffer, null);
      d.webBuffer = [];
    }
    // The eraser reaches where the pointer left: a slow device's last moves come with the lift.
    if (!cancelled && d.tool === 'eraser' && !d.snapped) eraseTo(d.points[d.points.length - 1], toPoint(e, d.start));
    if (!cancelled && d.tool !== 'eraser' && d.tool !== 'lasso' && (e.pointerType !== 'pen' || e.pressure > 0)) {
      // Include the final sample of the stroke only while pressing.
      const pt = toPoint(e, d.start, stylusAngles(e.nativeEvent));
      const last = d.points[d.points.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) > 0.2) {
        pt.pressure = d.model ? 0 : d.pressure;
        if (d.rec) d.rec.push(recSample(pt, 0, d.start));
        d.force.push(0); // the pen has left the glass
        d.points.push(pt);
        if (d.smart) {
          moveSmartPen(d.smart, { ...pt, pressure: 0 });
          d.smartLog?.push({ ...pt, pressure: 0 });
        }
        if (d.model && !d.snapped) d.model.add(pt.x, pt.y, pt.t ?? 0, pt.pressure);
      }
    }
    finishStroke(d, cancelled, e.pointerType);
  };

  // ------------------------------------------------------------------ selection transform
  // While a selection is moved or scaled nothing is written to the document: the selected ink is
  // painted once into a floating canvas that follows the pointer as a CSS transform (composited on
  // the GPU) and is hidden on the page canvas; selected blocks are shifted in place. The change is
  // committed once, on release, as one undo step. Rewriting the document on every pointermove
  // repainted the whole page, rebuilt the pressure outline of every moved stroke and re-rendered
  // the editor, which made moving anything lag.
  // Rotation: the rotate handle turns the selection about its centre; the angle is shown, and
  // snaps to every 15° (0° included) within ROTATE_SNAP. Items remember their total rotation.
  // Resizing: eight handles, on the corners (both directions) and the sides (one), the opposite
  // side staying where it is; `side` says which sides the handle moves (-1 left / top, 1 right /
  // bottom, 0 neither).
  const transform = useRef<{
    mode: 'move' | 'scale' | 'rotate'; startX: number; startY: number; sel: Selection; pointerId: number; dx: number; dy: number; fx: number; fy: number;
    rot: number; startAngle: number; base: number | null; side: { x: -1 | 0 | 1; y: -1 | 0 | 1 };
  } | null>(null);
  const [drag, setDrag] = useState<{ sel: Selection; dx: number; dy: number; fx: number; fy: number; rot: number; base: number | null } | null>(null);
  const dragFrame = useRef<number | null>(null);
  const floatCanvasRef = useRef<HTMLCanvasElement>(null);
  const glowCanvasRef = useRef<HTMLCanvasElement>(null);
  const [liveBounds, setLiveBounds] = useState<Selection['bounds'] | null>(null);
  const shownBounds = drag
    ? { x: drag.sel.bounds.x + drag.dx, y: drag.sel.bounds.y + drag.dy, width: drag.sel.bounds.width * drag.fx, height: drag.sel.bounds.height * drag.fy }
    : liveBounds ?? selection?.bounds ?? null;
  /** The rotation the selected items share (null: they differ). */
  const selRotation = useMemo(() => (selection ? selectionRotation(page, selection) : null), [page, selection]);

  const centreOf = (b: Selection['bounds']) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  const angleTo = (e: { clientX: number; clientY: number }, c: { x: number; y: number }) => {
    const p = pagePoint(e);
    return (Math.atan2(p.y - c.y, p.x - c.x) * 180) / Math.PI;
  };

  /** The finger is the note's (useViewport): another one is down already, or it stopped a glide. */
  const movesNote = (e: React.PointerEvent) => e.pointerType === 'touch' && (gestures.touches > 1 || gestures.caught);

  const startTransform = (e: React.PointerEvent, mode: 'move' | 'scale' | 'rotate', side: { x: -1 | 0 | 1; y: -1 | 0 | 1 } = { x: 1, y: 1 }) => {
    if (!selection || movesNote(e)) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const base = selRotation;
    transform.current = {
      mode, startX: e.clientX, startY: e.clientY, sel: selection, pointerId: e.pointerId, dx: 0, dy: 0, fx: 1, fy: 1,
      rot: 0, startAngle: mode === 'rotate' ? angleTo(e, centreOf(selection.bounds)) : 0, base, side,
    };
    gestures.dragging = true;
    crashLog.event('drag-start', { mode, strokes: selection.strokeIds.length, latex: selection.latexIds.length, zoom });
    setDrag({ sel: selection, dx: 0, dy: 0, fx: 1, fy: 1, rot: 0, base });
    if (selection.strokeIds.length) setHiddenIds(new Set(selection.strokeIds));
  };

  const moveTransform = (e: React.PointerEvent) => {
    const t = transform.current;
    if (!t || e.pointerId !== t.pointerId) return;
    e.stopPropagation();
    const dx = (e.clientX - t.startX) / zoom;
    const dy = (e.clientY - t.startY) / zoom;
    const b = t.sel.bounds;
    if (t.mode === 'move') {
      // Not off the sheet, where the page clips it and it could not be picked up again.
      // (Never pulled back from where it already is: the bounds carry a margin.)
      t.dx = Math.max(Math.min(0, -b.x), Math.min(Math.max(0, PAGE_W - b.x - b.width), dx));
      t.dy = Math.max(Math.min(0, -b.y), Math.min(Math.max(0, PAGE_H - b.y - b.height), dy));
    } else if (t.mode === 'scale') {
      // The grabbed sides follow the pointer, the opposite ones stay; a corner keeps the proportions.
      const scaleOf = (side: -1 | 0 | 1, size: number, d: number) => (side ? Math.max(0.2, Math.min(5, (size + side * d) / Math.max(1e-6, size))) : 1);
      t.fx = scaleOf(t.side.x, b.width, dx);
      t.fy = scaleOf(t.side.y, b.height, dy);
      if (t.side.x && t.side.y) t.fx = t.fy = Math.max(t.fx, t.fy);
      t.dx = t.side.x < 0 ? b.width * (1 - t.fx) : 0;
      t.dy = t.side.y < 0 ? b.height * (1 - t.fy) : 0;
    } else {
      let rot = normDeg(angleTo(e, centreOf(b)) - t.startAngle);
      // Snap the resulting orientation (or, for items turned differently, the turn) to 15° steps.
      const total = (t.base ?? 0) + rot;
      const near = Math.round(total / 15) * 15;
      if (Math.abs(total - near) < ROTATE_SNAP) rot = near - (t.base ?? 0);
      t.rot = normDeg(rot);
    }
    // One React update per frame, however many pointer events arrive.
    if (dragFrame.current === null) {
      dragFrame.current = requestAnimationFrame(() => {
        dragFrame.current = null;
        const cur = transform.current;
        if (cur) setDrag({ sel: cur.sel, dx: cur.dx, dy: cur.dy, fx: cur.fx, fy: cur.fy, rot: cur.rot, base: cur.base });
      });
    }
  };

  const endTransform = (e: React.PointerEvent, cancelled = false) => {
    const t = transform.current;
    if (!t || e.pointerId !== t.pointerId) return;
    transform.current = null;
    gestures.dragging = false;
    crashLog.event('drag-end', { mode: t.mode, fx: Math.round(t.fx * 100) / 100, fy: Math.round(t.fy * 100) / 100, cancelled });
    if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current);
    dragFrame.current = null;
    const moved = Math.abs(t.dx) > 0.01 || Math.abs(t.dy) > 0.01 || Math.abs(t.fx - 1) > 1e-4 || Math.abs(t.fy - 1) > 1e-4 || Math.abs(t.rot) > 1e-3;
    if (moved && !cancelled) {
      const next = transformSelection(pageRef.current, t.sel, t.dx, t.dy, t.fx, t.rot, t.fy);
      // The transform as Rust makes it, committed in place of the page's when it is the same (S2 step 5).
      const pid = page.id;
      editor.commitPage(
        pid,
        (p) => transformSelection(p, t.sel, t.dx, t.dy, t.fx, t.rot, t.fy),
        (own, before) => documentTransform(pid, t.sel, t, own, before),
        () => documentTransformCheck(pid, t.sel, t)
      );
      // Rotated or stretched unevenly (text wraps again, formulas keep their shape): measured anew.
      const b = t.rot || Math.abs(t.fx - t.fy) > 1e-4 ? computeBounds(next, t.sel) : null;
      const o = t.sel.bounds;
      setSelection({ ...t.sel, bounds: b ?? { x: o.x + t.dx, y: o.y + t.dy, width: o.width * t.fx, height: o.height * t.fy } });
    }
    setDrag(null);
    setHiddenIds(null);
  };

  /** Turns the selection back to its original orientation (0°). */
  const resetSelectionRotation = () => {
    if (!selection) return;
    const sel = selection;
    const next = resetRotation(pageRef.current, sel);
    if (next === pageRef.current) return;
    editor.commitPage(page.id, (p) => resetRotation(p, sel));
    const b = computeBounds(next, sel);
    if (b) setSelection({ ...sel, bounds: b });
  };

  // Two fingers came down (useViewport): a drag in progress is dropped, nothing is committed, and
  // everything stays where it was before the drag.
  useEffect(
    () =>
      gestures.onDragCancel(() => {
        if (transform.current) {
          transform.current = null;
          if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current);
          dragFrame.current = null;
          setDrag(null);
          setHiddenIds(null);
        }
        if (handleDrag.current) {
          handleDrag.current = null;
          setHiddenIds(null);
          setEditHandles(null);
          setLiveBounds(null);
          if (isNative) rustSetCanvasOverlay({ clear: true });
          requestRender();
          releaseLive();
        }
      }),
    [gestures, requestRender, releaseLive]
  );

  // Selection layers (Notability style blue glow). Idle: only the glow, on a canvas under the
  // page ink, so the selected strokes themselves are always the page's sharp ink (a glow looks the
  // same at any resolution; ink drawn again on top at this canvas's capped resolution was blurry
  // after enlarging a selection or zooming in). While dragging, a canvas over the page carries the
  // ink (hidden on the page canvas) and moves as a CSS transform, so picking a selection up costs
  // nothing extra; on release the page draws the moved ink again at full resolution.
  const FLOAT_PAD = 24;
  const layerSel = drag?.sel ?? null;
  // Pictures being dragged are the page's own `<img>` (moved with the selection), not the canvas's.
  // So are text boxes, formulas and TikZ (their pictures `blk:` id).
  useEffect(
    () =>
      setNativeHidden(
        layerSel && layerSel.imageIds.length + layerSel.latexIds.length + layerSel.textIds.length
          ? new Set([...layerSel.imageIds, ...layerSel.latexIds.map((id) => `blk:${id}`), ...layerSel.textIds.map((id) => `blk:${id}`)])
          : NO_IDS
      ),
    [layerSel]
  );
  const glowSel = !drag && selection && !printMode && !hiddenIds && selection.strokeIds.length ? selection : null;
  /**
   * The dragged ink and its glow, at the screen's resolution for this zoom and `k`, the scale the drag has reached (the canvas is CSS-scaled by
   * it): a bitmap at the page canvases' resolution, stretched while resizing, looked blurry until
   * the drag ended.
   */
  const paintSelection = (c: HTMLCanvasElement | null, sel: Selection, k = 1) => {
    if (!c) return;
    const b = sel.bounds;
    const w = b.width + FLOAT_PAD * 2, h = b.height + FLOAT_PAD * 2;
    const r = Math.min(zoom * Math.min(window.devicePixelRatio || 1, 3) * k, Math.sqrt(MAX_CANVAS_PIXELS / 2 / Math.max(1, w * h)));
    c.width = Math.max(1, Math.round(w * r));
    c.height = Math.max(1, Math.round(h * r));
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(r, 0, 0, r, -(b.x - FLOAT_PAD) * r, -(b.y - FLOAT_PAD) * r);
    const ids = new Set(sel.strokeIds);
    const strokes = pageRef.current.strokes.filter((s) => ids.has(s.id));
    ctx.save();
    ctx.shadowColor = 'rgba(37, 99, 235, 0.9)';
    ctx.shadowBlur = 7 * r;
    drawStrokes(ctx, strokes);
    ctx.restore();
    drawStrokes(ctx, strokes);
  };
  // Resizing: drawn again from the vectors each time the scale has moved by 8%, so it stays sharp.
  // The dragged ink drawn by the GPU (sharp at any size); the canvas copy only without it.
  const dragStrokes = useMemo(() => {
    if (isNative || !layerSel?.strokeIds.length) return [];
    const ids = new Set(layerSel.strokeIds);
    return pageRef.current.strokes.filter((st) => ids.has(st.id));
  }, [isNative, layerSel]); // eslint-disable-line react-hooks/exhaustive-deps
  const dragView = useMemo(() => (drag ? { bounds: drag.sel.bounds, dx: drag.dx, dy: drag.dy, fx: drag.fx, fy: drag.fy, rot: drag.rot } : null), [drag]);
  const webDragOnGpu = useDragInk(containerRef, scrollRoot ?? null, PAGE_W, dragView, dragStrokes);
  const dragOnGpu = isNative ? Boolean(drag?.sel.strokeIds.length) : webDragOnGpu;
  const nativeSelKeyRef = useRef<string>('');
  const nativeStrokesRef = useRef<{ list: readonly Stroke[] | null; rev: number }>({ list: null, rev: 0 });
  if (nativeStrokesRef.current.list !== page.strokes) {
    nativeStrokesRef.current = { list: page.strokes, rev: nativeStrokesRef.current.rev + 1 };
  }
  const nativeDragPayload = useMemo(
    () =>
      dragView
        ? {
            bounds: [dragView.bounds.x, dragView.bounds.y, dragView.bounds.width, dragView.bounds.height] as [number, number, number, number],
            dx: dragView.dx,
            dy: dragView.dy,
            fx: dragView.fx,
            fy: dragView.fy,
            rot: dragView.rot,
          }
        : null,
    [dragView]
  );
  // Hardware-accelerated selection glow (idle) & floating dragged ink (120 Hz affine transform) on the native GPU canvas.
  useEffect(() => {
    if (!isNative || printMode || !selection?.strokeIds.length || liveBounds) {
      if (nativeSelKeyRef.current) {
        nativeSelKeyRef.current = '';
        void rustSetCanvasSelection({ clear: true });
      }
      return;
    }
    const key = `${page.id}|${selection.strokeIds.join(',')}`;
    const fullKey = `${key}|${nativeStrokesRef.current.rev}`;
    if (nativeSelKeyRef.current === fullKey) {
      void rustSetCanvasSelection({ updateDragOnly: true, drag: nativeDragPayload });
    } else {
      nativeSelKeyRef.current = fullKey;
      void rustSetCanvasSelection({
        pageId: page.id,
        strokeIds: selection.strokeIds,
        drag: nativeDragPayload,
      });
    }
  }, [isNative, printMode, page.id, page.strokes, selection, liveBounds, nativeDragPayload]);
  useEffect(() => {
    if (!isNative) return;
    return () => {
      nativeSelKeyRef.current = '';
      void rustSetCanvasSelection({ clear: true });
      rustSetCanvasOverlay({ clear: true });
    };
  }, [isNative]);
  const dragMax = drag ? Math.max(drag.fx, drag.fy) : 1;
  const dragScale = dragMax !== 1 ? Math.pow(1.08, Math.round(Math.log(dragMax) / Math.log(1.08))) : 1;
  useLayoutEffect(() => {
    if (layerSel && !dragOnGpu) paintSelection(floatCanvasRef.current, layerSel, dragScale);
  }, [layerSel, ratio, zoom, dragScale, page.strokes, dragOnGpu]);

  // Blocks of the selection follow the drag without touching the document.
  const blockPage = useMemo(
    () => (drag && drag.sel.latexIds.length + drag.sel.textIds.length + drag.sel.imageIds.length ? transformSelection({ ...page, strokes: [] }, drag.sel, drag.dx, drag.dy, drag.fx, drag.rot, drag.fy) : page),
    [drag, page]
  );
  /** The content in stacking order (editor/zorder.ts); unchanged ink layers keep their arrays. */
  const layersRef = useRef<ZLayer[] | undefined>(undefined);
  const layers = useMemo(() => (layersRef.current = zLayers({ ...blockPage, strokes: shownStrokes }, layersRef.current)), [blockPage, shownStrokes]);
  // Ink layers drawn as vectors (vectorInk.ts): sharp at every zoom, so no SharpInk over them. A
  // layer with a "hole" fill keeps its bitmaps (the canvas punches the hole through the ink below).
  const vectorOn = useMemo(vectorInkEnabled, []);
  const vectorLayers = useMemo(
    () => new Set(vectorOn ? layers.filter((l) => l.kind === 'ink' && !l.strokes.some((st) => st.fill === 'hole')).map((l) => l.key) : []),
    [layers, vectorOn]
  );
  /** The ink layers bottom first: the GPU draws a pinch's ink in the page's stacking order. */
  const inkLayers = useMemo(() => layers.flatMap((l) => (l.kind === 'ink' ? [l.strokes] : [])), [layers]);
  // Not over the native canvas: it draws the ink while pinching (two copies, and the WebGL
  // context's memory on top of the canvas's).
  usePinchInk(containerRef, scrollRoot ?? null, inkLayers, PAGE_W, !printMode && !isNative);
  /** The ink layer the idle selection glow goes under: the lowest one with selected strokes. */
  const glowLayerKey = useMemo(() => {
    if (!glowSel) return null;
    const ids = new Set(glowSel.strokeIds);
    return layers.find((l) => l.kind === 'ink' && l.strokes.some((st) => ids.has(st.id)))?.key ?? null;
  }, [glowSel, layers]);
  /**
   * The idle glow, at the screen's resolution over the part of the selection on screen (and a
   * margin): drawn at the page canvases' resolution, the shadow took the coarse outline of the
   * strokes at that resolution, a blocky blue edge around the sharp ink when zoomed in. Drawn again
   * after a zoom and once scrolling rests away from what it covers.
   */
  const glowArea = useRef<SurfRect | null>(null);
  const paintGlow = (sel: Selection) => {
    const c = glowCanvasRef.current, cont = containerRef.current;
    if (!c || !cont) return;
    const b = sel.bounds;
    let x0 = b.x - FLOAT_PAD, y0 = b.y - FLOAT_PAD, x1 = b.x + b.width + FLOAT_PAD, y1 = b.y + b.height + FLOAT_PAD;
    const cr = cont.getBoundingClientRect(), s = cr.width / PAGE_W;
    if (s > 0) {
      const rr = scrollRoot?.getBoundingClientRect() ?? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const vw = (rr.right - rr.left) / s, vh = (rr.bottom - rr.top) / s;
      const vx = (rr.left - cr.left) / s, vy = (rr.top - cr.top) / s;
      x0 = Math.max(x0, vx - vw * 0.25);
      y0 = Math.max(y0, vy - vh * 0.25);
      x1 = Math.min(x1, vx + vw * 1.25);
      y1 = Math.min(y1, vy + vh * 1.25);
    }
    if (x1 <= x0 || y1 <= y0) {
      c.width = c.height = 1;
      c.style.visibility = 'hidden';
      glowArea.current = null;
      return;
    }
    const w = x1 - x0, h = y1 - y0;
    const r = Math.min(zoom * Math.min(window.devicePixelRatio || 1, 3), Math.sqrt(MAX_CANVAS_PIXELS / 4 / (w * h)));
    Object.assign(c.style, { left: `${x0}px`, top: `${y0}px`, width: `${w}px`, height: `${h}px`, visibility: '' });
    c.width = Math.max(1, Math.round(w * r));
    c.height = Math.max(1, Math.round(h * r));
    const ctx = c.getContext('2d');
    if (!ctx) return;
    // Just the shadow: the strokes drawn `away` to the left, past the whole selection, their shadow
    // cast back by as much (a copy of the strokes in the glow's colour showed its hard edge).
    const away = b.width + w + FLOAT_PAD * 4;
    ctx.setTransform(r, 0, 0, r, -(x0 + away) * r, -y0 * r);
    const ids = new Set(sel.strokeIds);
    // Highlighters stay on the page only (drawing them twice would darken them).
    const strokes = pageRef.current.strokes.filter((st) => ids.has(st.id) && st.tool !== 'highlighter');
    ctx.shadowColor = 'rgba(37, 99, 235, 0.9)';
    ctx.shadowBlur = 7 * r;
    ctx.shadowOffsetX = away * r;
    drawStrokes(ctx, strokes, { color: 'rgba(37, 99, 235, 1)' });
    glowArea.current = { x0, y0, x1, y1 };
  };
  useLayoutEffect(() => {
    if (glowSel && glowLayerKey) paintGlow(glowSel);
  }, [glowSel, glowLayerKey, zoom, page.strokes]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!glowSel || !glowLayerKey || !scrollRoot) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const rested = () => {
      timer = null;
      const cont = containerRef.current, a = glowArea.current;
      if (!cont) return;
      const cr = cont.getBoundingClientRect(), rr = scrollRoot.getBoundingClientRect(), s = cr.width / PAGE_W;
      if (!(s > 0)) return;
      const v = { x0: (rr.left - cr.left) / s, y0: (rr.top - cr.top) / s, x1: (rr.right - cr.left) / s, y1: (rr.bottom - cr.top) / s };
      const b = glowSel.bounds;
      // Drawn again only when the view shows part of the selection the glow does not cover.
      const need = { x0: Math.max(v.x0, b.x - FLOAT_PAD), y0: Math.max(v.y0, b.y - FLOAT_PAD), x1: Math.min(v.x1, b.x + b.width + FLOAT_PAD), y1: Math.min(v.y1, b.y + b.height + FLOAT_PAD) };
      if (need.x1 <= need.x0 || need.y1 <= need.y0) return;
      if (a && a.x0 <= need.x0 && a.y0 <= need.y0 && a.x1 >= need.x1 && a.y1 >= need.y1) return;
      paintGlow(glowSel);
    };
    const onScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(rested, 120);
    };
    scrollRoot.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      scrollRoot.removeEventListener('scroll', onScroll);
    };
  }, [glowSel, glowLayerKey, scrollRoot]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------------ shape editing (handles)
  // Same idea for reshaping: the edited shape is drawn on the live layer while dragging and
  // committed on release.
  const editShape =
    selection && !printMode && selection.strokeIds.length === 1 && !selection.latexIds.length && !selection.textIds.length && !selection.imageIds.length
      ? page.strokes.find((s) => s.id === selection.strokeIds[0])
      : undefined;
  const handles = editShape && !drag ? shapeHandles(editShape) : null;
  /** A line, an arrow, a circle…: its handles alone, without the selection's frame around them. */
  const bare = !!editShape && handlesOnly(editShape);
  const alongLine = bare && (editShape.shapeKind === 'line' || editShape.shapeKind === 'arrow') ? editShape : null;
  /** The line itself as the camera is told of it (useViewport `gripsOf`): px from its box's corner. */
  const gripLine = alongLine && selection
    ? [...alongLine.points.slice(0, 2).flatMap((p) => [p.x - selection.bounds.x, p.y - selection.bounds.y]), FINGER_REACH / zoom].join(',')
    : null;
  useEffect(() => {
    if (isNative) window.dispatchEvent(new Event(GRIPS_MOVED));
  }, [isNative, selection, editShape, zoom, drag === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const handleDrag = useRef<{
    pointerId: number; orig: Stroke; handle: ShapeHandle; cache: SnapCache | null; sel: Selection; last: Stroke; snapped: boolean; snapDot: { x: number; y: number } | null;
    guideLine?: [XY, XY] | null;
    /** Snapping as the drag began (Rust redoes the drag: documentHandle), the last pointer place and zoom. */
    snapOpt: { snap: boolean; grid: number | null }; at?: XY; zoom?: number;
  } | null>(null);
  const [editHandles, setEditHandles] = useState<ShapeHandle[] | null>(null);

  const pagePoint = (e: { clientX: number; clientY: number }) => {
    const rect = containerRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) * sizeRef.current.w) / rect.width, y: ((e.clientY - rect.top) * sizeRef.current.h) / rect.height };
  };

  const startHandle = (e: React.PointerEvent, h: ShapeHandle) => {
    if (!editShape || !selection || movesNote(e)) return;
    e.stopPropagation();
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const beside = Math.hypot(e.clientX - box.left - box.width / 2, e.clientY - box.top - box.height / 2) > FRESH_REACH;
    if (selection.fresh && e.pointerType === 'pen' && (beside || rulerEdgeAt(e.clientX, e.clientY))) {
      // The pen writes on beside a line it has just made: only right on a handle does it take it,
      // and along the ruler it draws the next line.
      inputRef.current?.dispatchEvent(new PointerEvent('pointerdown', e.nativeEvent));
      return;
    }
    const sel = { ...selection, fresh: undefined };
    if (selection.fresh) setSelection(sel);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const others = page.strokes.filter((s) => s.id !== editShape.id);
    const grid = tools.shapeGridSnap ? paperGrid(sheetAt(h.y).paperStyle) : null;
    const cache = snapCacheFor(others, tools.shapeSnap, grid);
    if (!isNative && !claimLive()) return;
    handleDrag.current = { pointerId: e.pointerId, orig: editShape, handle: h, cache, sel, last: editShape, snapped: false, snapDot: null, guideLine: null, snapOpt: { snap: tools.shapeSnap, grid } };
    gestures.dragging = true;
    setHiddenIds(new Set([editShape.id]));
    requestRender();
  };

  const moveHandle = (e: React.PointerEvent) => {
    const d = handleDrag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    e.stopPropagation();
    const p = pagePoint(e);
    d.at = p;
    d.zoom = zoom;
    const snap = d.cache ? findSnapKind(d.cache, p, zoom) : null;
    const shapeSnap = snap?.kind === 'shape' || snap?.kind === 'grid';
    let target = snap?.at ?? p;
    let snapDot = shapeSnap ? snap!.at : null;
    let guideLine: [XY, XY] | null = null;
    if (!snap) {
      let anc: XY | null = null;
      if (d.handle.role === 'end' && d.handle.anchor) anc = d.handle.anchor;
      else if ((d.orig.shapeKind === 'line' || d.orig.shapeKind === 'arrow') && d.orig.points.length >= 2) {
        anc = d.handle.index === 0 ? d.orig.points[1] : d.orig.points[0];
      }
      if (anc) {
        const dx = p.x - anc.x, dy = p.y - anc.y;
        const len = Math.hypot(dx, dy);
        if (len > 8) {
          const ang = Math.atan2(dy, dx);
          const step = Math.PI / 4;
          const snappedAng = Math.round(ang / step) * step;
          if (Math.abs(ang - snappedAng) < (6 * Math.PI) / 180) {
            target = { x: anc.x + len * Math.cos(snappedAng), y: anc.y + len * Math.sin(snappedAng) };
            snapDot = target;
            guideLine = [anc, target];
          }
        }
      }
    }
    if ((shapeSnap || guideLine) && !d.snapped) haptic('snap');
    d.snapped = !!(shapeSnap || guideLine);
    d.snapDot = snapDot;
    d.guideLine = guideLine;
    d.last = dragHandle(d.orig, d.handle, target);
    if (isNative) {
      const k = 1 / Math.max(0.3, zoom);
      rustSetCanvasOverlay({
        shape: d.last,
        snapDots: snapDot ? [{ x: snapDot.x, y: snapDot.y, k, locked: false }] : [],
        guides: guideLine ? [{ a: [guideLine[0].x, guideLine[0].y], b: [guideLine[1].x, guideLine[1].y], k }] : [],
      });
    } else {
      requestRender();
    }
    setEditHandles(shapeHandles(d.last));
    setLiveBounds(computeBounds({ ...pageRef.current, strokes: [d.last] }, d.sel));
  };

  const endHandle = (e: React.PointerEvent, cancelled = false) => {
    const d = handleDrag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    handleDrag.current = null;
    gestures.dragging = false;
    if (!cancelled && d.last !== d.orig) {
      const next = d.last;
      // The drag as Rust does it on its copy (the same snapping), committed in place of the page's
      // when it is the same (S2 step 5).
      const pid = page.id, at = d.at, z = d.zoom ?? zoom;
      editor.commitPage(
        pid,
        (pg) => ({ ...pg, strokes: pg.strokes.map((s) => (s.id === d.orig.id ? next : s)) }),
        at ? (own) => documentHandle(pid, d.orig.id, d.handle, at, z, d.snapOpt, own) : undefined
      );
      const b = computeBounds({ ...pageRef.current, strokes: [next] }, d.sel);
      if (b) setSelection({ ...d.sel, bounds: b });
    }
    setHiddenIds(null);
    setEditHandles(null);
    setLiveBounds(null);
    if (isNative) rustSetCanvasOverlay({ clear: true });
    requestRender();
    // The handle's drag was the live canvas's use: its memory goes back (a screen's worth, kept
    // until the next stroke before, the crash report's `canvases: 1` of 7-21 MB at rest).
    releaseLive();
  };

  // ------------------------------------------------------------------ render
  const blocksInteractive = tools.tool === 'lasso' || tools.tool === 'text';
  const pageStyle: React.CSSProperties = { width: PAGE_W, height: PAGE_H };

  // Block views are memoised and keep their first handlers: these read the current tool and page.
  const latexHandlers = (b: LatexBlock) => ({
    onSelect: () => {
      if (toolsRef.current.tool === 'lasso') {
        setSelection(singleBlockSelection(pageRef.current, 'latex', b.id));
        setSelectedBlockId(null);
      } else setSelectedBlockId(b.id);
    },
    onEdit: () => onEditLatex(page.id, b),
    onDelete: () => {
      setSelectedBlockId(null);
      editor.commitPage(page.id, (p) => ({ ...p, latexBlocks: p.latexBlocks.filter((x) => x.id !== b.id) }));
    },
    onSilentUpdate: (patch: Partial<LatexBlock>) =>
      editor.silentPage(page.id, (p) => ({ ...p, latexBlocks: p.latexBlocks.map((x) => (x.id === b.id ? { ...x, ...patch } : x)) })),
  });

  return (
    <div
      ref={containerRef}
      className={`on-page relative select-none overflow-hidden ${isNative ? 'bg-transparent' : ''} ${adaptDark ? 'on-adaptive-dark' : ''}`}
      style={pageStyle}
      data-page-index={pageIndex}
    >
      {/* The pages' paper: one continuous strip, cut where a page ends (a hairline). */}
      {layout.sheets.filter((sh) => (!printMode || !printSheet || sh.id === printSheet) && inSheetWin(sh.index)).map((sh) => (
        <div
          key={sh.id}
          data-sheet={sh.index}
          className={`absolute pointer-events-none ${isNative ? 'bg-transparent shadow-none' : (printMode ? 'overflow-hidden' : 'shadow-[0_4px_24px_rgba(0,0,0,0.12)]')}`}
          style={{
            left: sh.left, top: sh.top, width: sh.width, height: sh.height,
            ...(isNative || printMode ? { background: 'transparent', boxShadow: 'none' } : paperBackground(sh.paperStyle, sh.paperColor, { x: sh.left, y: sh.top }, 1, false, sh.patternColor, adaptDark)),
          }}
        >
          {printMode && !(sh.pdf && printBare) && (
            <svg
              className="block pointer-events-none"
              width={sh.width}
              height={sh.height}
              viewBox={`0 0 ${sh.width} ${sh.height}`}
              dangerouslySetInnerHTML={{ __html: paperSvg(sh.paperStyle, sh.paperColor, { x: sh.left, y: sh.top }, sh.width, sh.height, 0, sh.patternColor, adaptDark) }}
            />
          )}
          {sh.pdf && (
            <PdfBackground pdf={sh.pdf} width={sh.width} height={sh.height} zoom={zoom} baseZoom={pageZoom} scrollRoot={scrollRoot ?? null} paper={paperHex(sh.paperColor)} printMode={printMode} printBare={printMode && printBare} native={isNative ? pdfNative(sh.id) : undefined} />
          )}
          {sh.bookmarked && !printMode && (
            // A bookmarked page's ribbon (not printed or exported).
            <svg className="absolute pointer-events-none" style={{ right: 28, top: 0, width: 22, height: 34, zIndex: 2 }} viewBox="0 0 22 34" data-bookmark-ribbon>
              <path d="M0 0h22v34l-11-8-11 8z" fill="#E5484D" />
            </svg>
          )}
        </div>
      ))}
      {/*
        Stacking: the paper, then the content in the order it was made (editor/zorder.ts): strokes
        made before an image or a block are under it, strokes made after it over it. Then the
        selection being moved and the input layer.
      */}
      {layers.map((l) => {
        if (l.kind === 'ink') {
          if (isNative && !printMode) return null;
          if (!printMode) {
            // Canvases always (at the last zoom below sharp ink, kept while zoomed further in), with
            // the sharp ink over the view past it.
            return (
              <React.Fragment key={l.key}>
                {glowSel && l.key === glowLayerKey && (
                  // Placed and sized by paintGlow (the part of the selection on screen).
                  <canvas ref={glowCanvasRef} className="absolute pointer-events-none" />
                )}
                {layout.sheets.map((sh) => (
                  <InkTile
                    key={sh.id}
                    inkKey={`${l.key}:${sh.id}`}
                    eager={sh.index < 2}
                    top={sh.top}
                    width={PAGE_W}
                    height={sh.height}
                    strokes={l.strokes}
                    ratio={canvasRatio(pageZoom, PAGE_W * sh.height, true)}
                    smooth={pageSmooth.current}
                    scrollRoot={scrollRoot}
                    vector={vectorLayers.has(l.key)}
                    // Only vector tiles are laid out per zoom (VectorInk); canvas tiles keep re-renders out of a zoom.
                    zoom={vectorLayers.has(l.key) ? zoom : 1}
                  />
                ))}
                {sharp && !vectorLayers.has(l.key) && <SharpInk key={`s${l.key}`} layerKey={l.key} strokes={l.strokes} sheets={layout.sheets} width={PAGE_W} height={PAGE_H} zoom={zoom} scrollRoot={scrollRoot} />}
              </React.Fragment>
            );
          }
          return printMode ? (
            <svg
              key={l.key}
              className="absolute inset-0 pointer-events-none"
              width={PAGE_W}
              height={PAGE_H}
              viewBox={`0 0 ${PAGE_W} ${PAGE_H}`}
              dangerouslySetInnerHTML={{ __html: layerSvg(l.strokes) }}
            />
          ) : null;
        }
        if (l.kind === 'image') return blockShown(l.block.y, l.block.y + l.block.height, l.block.id) ? <ImageBlockView key={l.key} block={l.block} selected={!!selection?.imageIds.includes(l.block.id)} native={nativeImages.has(l.block)} /> : null;
        if (l.kind === 'latex') {
          const b = l.block;
          if (!blockShown(b.y, b.y + b.height, b.id)) return null;
          return (
            <LatexBlockView
              key={l.key}
              block={b}
              inkColor={inkAt(b.y + b.height / 2)}
              darkPaper={darkAt(b.y + b.height / 2)}
              interactive={blocksInteractive && !printMode}
              selected={selectedBlockId === b.id}
              zoom={zoom}
              // Not while it is being dragged: what is shown then is a moved / scaled copy, and
              // writing its measured size into the block made the next copy scale it again (an
              // endless update loop that took the editor down: a black screen while resizing).
              measure={!printMode && !drag?.sel.latexIds.includes(b.id)}
              native={nativeBlocks.has(b.id) && selectedBlockId !== b.id && !drag?.sel.latexIds.includes(b.id)}
              {...latexHandlers(b)}
            />
          );
        }
        const t = l.block;
        if (!blockShown(t.y, t.y + textHeight(t) * TEXT_REACH, t.id)) return null;
        return (
          <TextBlockView
            key={l.key}
            block={t}
            interactive={blocksInteractive && !printMode}
            editing={editingTextId === t.id}
            selected={false}
            native={nativeBlocks.has(t.id) && editingTextId !== t.id && !drag?.sel.textIds.includes(t.id)}
            zoom={zoom}
            darkPaper={darkAt(t.y)}
            onStartEdit={() => {
              if (toolsRef.current.tool === 'lasso') setSelection(singleBlockSelection(pageRef.current, 'text', t.id));
              else setEditingTextId(t.id);
            }}
            onCommit={(edit) => {
              setEditingTextId(null);
              const cur = (pageRef.current.textBlocks ?? []).find((x) => x.id === t.id);
              if (!cur) return;
              const paras = compactParas(edit.paras);
              const spans = edit.spans.length ? edit.spans : undefined;
              // A box left without text (and without list items, which show even empty) goes.
              if (!edit.text.trim() && !paras?.some((q) => q.list)) editor.commitPage(page.id, (p) => ({ ...p, textBlocks: (p.textBlocks ?? []).filter((x) => x.id !== t.id) }));
              else if (edit.text !== cur.text || JSON.stringify(spans) !== JSON.stringify(cur.spans) || JSON.stringify(paras) !== JSON.stringify(cur.paras))
                editor.commitPage(page.id, (p) => ({ ...p, textBlocks: (p.textBlocks ?? []).map((x) => (x.id === t.id ? { ...x, text: edit.text, spans, paras } : x)) }));
            }}
            onToggleCheck={(i) => toggleCheck(t.id, i)}
            onDelete={() => editor.commitPage(page.id, (p) => ({ ...p, textBlocks: (p.textBlocks ?? []).filter((x) => x.id !== t.id) }))}
            onSilentUpdate={() => undefined}
            onResize={(patch, phase) => {
              if (phase === 'start') editor.beginGesture();
              else if (phase === 'end') editor.endGesture();
              else editor.previewPage(page.id, (p) => ({ ...p, textBlocks: (p.textBlocks ?? []).map((x) => (x.id === t.id ? { ...x, ...patch } : x)) }));
            }}
          />
        );
      })}
      {layerSel && layerSel.strokeIds.length > 0 && !dragOnGpu && (
        <canvas
          ref={floatCanvasRef}
          className="absolute pointer-events-none z-[5]"
          style={{
            left: layerSel.bounds.x - FLOAT_PAD,
            top: layerSel.bounds.y - FLOAT_PAD,
            width: layerSel.bounds.width + FLOAT_PAD * 2,
            height: layerSel.bounds.height + FLOAT_PAD * 2,
            transformOrigin: drag?.rot ? 'center' : `${FLOAT_PAD}px ${FLOAT_PAD}px`,
            transform: drag ? (drag.rot ? `rotate(${drag.rot}deg)` : `translate(${drag.dx}px, ${drag.dy}px) scale(${drag.fx}, ${drag.fy})`) : undefined,
            willChange: drag ? 'transform' : undefined,
          }}
        />
      )}

      {/* Input layer (pen, highlighter, eraser, lasso, text placement) */}
      {!printMode && <canvas ref={activeCanvasRef} className="absolute z-10 pointer-events-none" />}
      {visible && !printMode && (
        <div
          ref={inputRef}
          data-ink-input={PAGE_W}
          className="absolute inset-0 z-10"
          style={{
            // Fingers that do not draw scroll the note natively (useViewport.ts); the Pencil's touches
            // are cancelled there before they can scroll.
            touchAction: tools.stylusOnly ? 'pan-x pan-y' : 'none',
            pointerEvents: tools.tool === 'hand' ? 'none' : 'auto',
            cursor: tools.tool === 'text' ? 'text' : tools.tool === 'eraser' ? 'cell' : 'crosshair',
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => {
            const t = pendingText.current;
            if (t && t.pointerId === e.pointerId) {
              pendingText.current = null;
              if (gestures.touches <= 1 && !gestures.navigating) placeText(t.pt);
            }
            finish(e, false);
          }}
          onPointerCancel={(e) => {
            if (pendingText.current?.pointerId === e.pointerId) pendingText.current = null;
            finish(e, true);
          }}
          onPointerLeave={() => {
            if (!drawing.current && eraserPos.current) {
              eraserPos.current = null;
              requestRender();
              // The eraser's hover ring was the live canvas's last use: 3.0.4 kept the canvas (a
              // screen's worth, 22 MB on an iPad Pro) from an erase until the next pen stroke.
              releaseLive();
            }
          }}
        />
      )}

      {/* The laser pointer (page px, over everything; painted in place by paintLaser). */}
      {!printMode && (
        <svg ref={laserSvgRef} className="absolute left-0 top-0 pointer-events-none z-30 overflow-visible" width={1} height={1} aria-hidden>
          <path fill="none" stroke={LASER_LOOK.trail} strokeLinecap="round" strokeLinejoin="round" />
          <circle fill={LASER_LOOK.dot} style={{ opacity: 0, filter: 'drop-shadow(0 0 4px rgba(239,68,68,0.9))' }} />
        </svg>
      )}

      {/* Lasso selection box */}
      {shownBounds && selection && !printMode && (
        <div
          data-no-pan
          data-selection-box
          data-grip={selection.fresh ? undefined : gripLine ?? ''}
          className={`absolute z-20 cursor-move ${bare ? '' : 'bg-blue-500/5'}`}
          style={{
            ...(alongLine || selection.fresh ? { pointerEvents: 'none' as const } : {}),
            left: shownBounds.x, top: shownBounds.y, width: shownBounds.width, height: shownBounds.height, touchAction: 'none', borderRadius: SEL_RADIUS / zoom,
            transform: drag?.rot ? `rotate(${drag.rot}deg)` : undefined,
          }}
          onPointerDown={(e) => startTransform(e, 'move')}
          onPointerMove={moveTransform}
          onPointerUp={(e) => endTransform(e)}
          onPointerCancel={(e) => endTransform(e, true)}
        >
          {/*
            The frame, centred on the box's edge, the same on screen at any zoom, as the handles. A
            CSS border scaled with the page was ~10 px thick zoomed in, and its edges snapped to the
            page's pixel grid (enlarged by the zoom): the handles sat off its middle. Vector lines
            are not snapped, and the handles go on the same edge.
          */}
          <svg className="absolute inset-0 w-full h-full overflow-visible pointer-events-none" aria-hidden>
            {/* A line is moved by the line itself: what lies beside it in its box is not it. */}
            {alongLine && !selection.fresh && (
              <polyline
                points={alongLine.points.slice(0, 2).map((p) => `${p.x - selection.bounds.x},${p.y - selection.bounds.y}`).join(' ')}
                fill="none" stroke="transparent" strokeWidth={(FINGER_REACH * 2) / zoom} strokeLinecap="round" style={{ pointerEvents: 'stroke' }}
              />
            )}
            {!bare && <rect
              x="0" y="0" width="100%" height="100%" rx={SEL_RADIUS / zoom} fill="none" stroke="#3B82F6"
              strokeWidth={SEL_BORDER / zoom} strokeDasharray={`${SEL_DASH[0] / zoom} ${SEL_DASH[1] / zoom}`}
            />}
          </svg>
          {/* Rotate handle, and the rotation from the original orientation (with a reset to 0°). */}
          {!bare && <div
            data-selection-rotate
            className={`absolute left-1/2 flex items-center pointer-events-none ${shownBounds.y < 80 ? 'top-full flex-col-reverse' : 'bottom-full flex-col'}`}
            style={{
              transform: `translateX(-50%) scale(${Math.max(1, 1 / zoom)})`,
              transformOrigin: shownBounds.y < 80 ? 'top center' : 'bottom center',
              ...(shownBounds.y < 80 ? { paddingTop: 6 } : { paddingBottom: 6 }),
            }}
          >
            <div className="flex items-center gap-1 my-1 pointer-events-auto" onPointerDown={(e) => e.stopPropagation()}>
              {drag && transform.current?.mode === 'rotate' ? (
                <span className="px-2 py-0.5 rounded-full bg-gray-900/85 text-white text-[11px] font-semibold tabular-nums">
                  {`${shownDeg((drag.base ?? 0) + drag.rot)}°`}
                </span>
              ) : (
                !drag && selRotation !== 0 && (
                  <>
                    <span className="px-2 py-0.5 rounded-full bg-gray-900/85 text-white text-[11px] font-semibold tabular-nums" title="Rotation from the original orientation">
                      {selRotation === null ? 'mixed' : `${shownDeg(selRotation)}°`}
                    </span>
                    <button
                      className="px-2 py-0.5 rounded-full bg-blue-600 text-white text-[11px] font-semibold"
                      title="Back to the original orientation (0°)"
                      onClick={resetSelectionRotation}
                    >
                      ↺ 0°
                    </button>
                  </>
                )
              )}
            </div>
            <div
              data-no-pan
              data-grip
              className="w-7 h-7 bg-white text-blue-600 border-2 border-blue-600 rounded-full flex items-center justify-center shadow-md cursor-grab pointer-events-auto"
              style={{ touchAction: 'none' }}
              title="Rotate (snaps every 15°)"
              onPointerDown={(e) => startTransform(e, 'rotate')}
              onPointerMove={moveTransform}
              onPointerUp={(e) => endTransform(e)}
              onPointerCancel={(e) => endTransform(e, true)}
            >
              <RotateCw className="w-3.5 h-3.5" />
            </div>
            <div className="w-px h-3 bg-blue-500" />
          </div>}
          {/* Resize: the corners change width and height, the sides one of them (a rectangle's corners are its own handles). */}
          {!drag?.rot && !bare &&
            RESIZE_HANDLES.filter(({ x, y }) => !(x && y && editShape?.isShape && editShape.shapeKind === 'rectangle')).map(({ x, y, cursor }) => (
              <div
                key={`${x},${y}`}
                data-no-pan
                data-grip
                data-resize={`${x},${y}`}
                className="absolute flex items-center justify-center"
                style={{ ...handleBox(x, y, zoom), cursor }}
                onPointerDown={(e) => startTransform(e, 'scale', { x, y })}
                onPointerMove={moveTransform}
                onPointerUp={(e) => endTransform(e)}
                onPointerCancel={(e) => endTransform(e, true)}
              >
                <span className={HANDLE_DOT} />
              </div>
            ))}
        </div>
      )}

      {/* Shape handles (a single smart shape selected), or a handwritten stroke's two ends */}
      {handles && selection &&
        (editHandles ?? handles).map((h, i) => (
          <div
            key={i}
            data-no-pan
            data-grip
            data-shape-handle={h.role}
            className="absolute z-30 flex items-center justify-center select-none"
            style={{ left: h.x - 18, top: h.y - 18, width: 36, height: 36, transform: `scale(${1 / zoom})`, transformOrigin: 'center', touchAction: 'none', cursor: 'grab' }}
            onPointerDown={(e) => startHandle(e, handles[i] ?? h)}
            onPointerMove={moveHandle}
            onPointerUp={(e) => endHandle(e)}
            onPointerCancel={(e) => endHandle(e, true)}
          >
            <span
              title={editShape && closesAt(editShape, h) ? 'Where the shape closes' : undefined}
              className={`block shadow-md border-2 ${editShape && closesAt(editShape, h) ? 'w-4 h-4 rounded-full bg-blue-600 border-white' : h.role === 'center' ? 'w-3 h-3 rounded-sm bg-blue-600 border-white' : h.role === 'axisA' || h.role === 'axisB' ? 'w-3.5 h-3.5 rounded-full bg-blue-600 border-white' : 'w-3.5 h-3.5 rounded-full bg-white border-blue-600'}`}
            />
          </div>
        ))}

      {/* Page lines and numbers; the PDF is cut at the lines. */}
      {!printMode &&
        layout.sheets.filter((sh) => inSheetWin(sh.index)).map((sh) => (
          <React.Fragment key={sh.id}>
            {/* Over the native canvas the line is the canvas's (crates/canvas frame.rs). */}
            {sh.index > 0 && !isNative && (
              <div
                className="absolute pointer-events-none"
                style={{
                  left: Math.min(sh.left, layout.sheets[sh.index - 1].left), width: Math.max(sh.width, layout.sheets[sh.index - 1].width), top: sh.top - 0.5, height: 1,
                  background: paperIsDark(sh.paperColor) ? 'rgba(255,255,255,0.18)' : 'rgba(100,116,139,0.35)',
                }}
              />
            )}
            <div className="absolute text-[11px] font-medium text-gray-500 pointer-events-none" style={{ left: sh.left + sh.width - 40, width: 24, textAlign: 'right', top: sh.top + sh.height - 22 }}>
              {sh.index + 1}
            </div>
          </React.Fragment>
        ))}
    </div>
  );
};

export const CanvasPage = React.memo(CanvasPageImpl);
