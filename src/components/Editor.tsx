import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Loader2, AlertCircle, ClipboardPaste, Plus, Minus, Maximize, MoveHorizontal, EyeOff } from 'lucide-react';
import { copySelection, pasteClipboard, useClipboard } from '../editor/clipboard';
import { FillType, LatexBlock, NoteDocument, NotePage, Rect, Stroke, newId, LineStyle } from '../types';
import { markMoved, strokeHitTest } from '../ink/strokeRenderer';
import { setColourPicker } from '../services/eyedropper';
import { useNoteEditor } from '../state/useNoteEditor';
import { CanvasPage, ToolSettings, paperHex, paperIsDark, readsOnDark } from './CanvasPage';
import { Toolbar } from './Toolbar';
import { PencilPalette, PencilTip } from './PencilTools';

const MemoizedToolbar = React.memo(Toolbar);
import { LatexModal, LatexModalState } from './LatexModal';
import { ExportModal, SelectionExportModal, baseName } from './ExportModal';
import { MirrorPopover } from './MirrorPopover';
import { useDockPrefs } from './ToolDock';
import { setCanvasBehind, useGlass } from '../services/nativeGlass';
import { ZoomFigure } from './ZoomFigure';
import { mirrorClean, mirrorInk, mirrorStatus, mirrorWake, type MirrorStatus } from '../services/rustCore';
import { NativeInk } from '../ink/nativeInk';
import { selectionSvg } from '../services/svgExport';
import { TextFormatBar } from './TextFormatBar';
import { CommandPalette } from './CommandPalette';
import { AudioRecorder } from './AudioRecorder';
import { dialog } from './Dialog';
import { toast } from './Toast';
import { GestureBus } from '../editor/gestures';
import { MAX_ZOOM, PULL_THRESHOLD, SavedView, useViewport } from '../editor/useViewport';
import { Selection, computeBounds, isEmptySelection, removeSelection, textHeight } from '../editor/selection';
import { AppSettings, saveSettings } from '../settings';
import { THEMES } from '../theme';
import { ConversionMode, convertImage } from '../services/vlmService';
import { crashLog } from '../services/crashLog';
import { boundsOfStrokes, renderInkImage } from '../services/rasterize';
import { restamp } from '../editor/zorder';
import { DEFAULT_INKS, InkColorInfo, colorHint, enforceColors, inkColors } from '../services/inkColors';
import { colorByInk } from '../services/colorByInk';
import { renderLatexContent } from '../services/latexRender';
import { TikzLabel, convertStrokesToTikz, snapStroke } from '../services/shapeRecognition';
import { SelectionBar } from './SelectionBar';
import { SetupPatch } from '../editor/pageSetup';
import {
  SheetBox, appendBlankSheet, copySheets, deleteSheets, duplicateSheets, insertSheets, moveSheets, setSheetsBookmarked, pasteSheets, printedSheets, setNotePaper, setSheetsSetup, trailingSheetFor,
  sheetIndexAt, sheetSlice, sheetStrokes, surfaceLayout, usePageClipboard,
} from '../editor/sheets';
import { PageManager } from './PageManager';
import { useElastic } from './elastic';
import { PANEL_MS, usePresence } from './presence';
import { FIT_MARGIN } from '../editor/viewportMath';
import { safeInsets } from './onScreen';
import { useKeyboard } from '../services/keyboard';
import { nativeCanvasFor, nativeViewportFor, useCanvasFallback } from '../services/rustCore';
import { ExportMode, canMakePdf, hasNativeCanvas, haptic, keepAwake, pdfOfPrintLayout, pdfPrintingFailed, printDocument, printNeedsCalibration, printPdfDocument, exportFile } from '../platform';
import { CALIBRATION_MARK, Calibration, PrintFix, calibrationMarks, measureCalibration } from '../services/printCalibration';
import { PdfSource, PrintedPage, joinPdfPages, loadUnderlays, pdfPageCount } from '../services/pdfExport';
import { pdfPrintReady } from './PdfBackground';
import { printedBackground } from '../services/pdf';
import { importPdf } from '../import/pdf';
import { useBack } from '../services/backStack';

/** Margin around the surface (content px). */
const PAD = 8;
/** The screen's top the bars take (Toolbar: 12 px from the edge, 58 high, and air), above the safe area. */
const BAR_ROOM = 78;
/** Space below the last page for the "pull to add a page" hint. */
const TAIL = 88;
const PAGES_KEY = 'opennote_pages_panel';

/** Pull indicator below the note: grows with the pull; at the threshold a page is added. */
const PullIndicator: React.FC<{ bind: (set: (d: number) => void) => void }> = ({ bind }) => {
  const [d, setD] = useState(0);
  useEffect(() => bind(setD), [bind]);
  if (d <= 0) return null;
  const k = Math.min(1, d / PULL_THRESHOLD);
  return (
    <div className="absolute left-0 right-0 bottom-0 z-20 flex items-center justify-center pointer-events-none" style={{ height: d }}>
      <div className="flex items-center gap-2.5 px-3.5 py-2 rounded-full bg-ui-bar/90 text-white text-xs font-semibold shadow-xl" style={{ opacity: Math.min(1, d / 30), transform: `scale(${0.85 + 0.15 * k})` }}>
        <svg width="22" height="22" viewBox="0 0 22 22">
          <circle cx="11" cy="11" r="9" fill="none" stroke="rgba(255,255,255,0.25)" strokeWidth="2.5" />
          <circle cx="11" cy="11" r="9" fill="none" stroke="#3B82F6" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${k * 56.5} 56.5`} transform="rotate(-90 11 11)" />
          <path d="M11 7v8M7 11h8" stroke="white" strokeWidth="2" strokeLinecap="round" />
        </svg>
        {k < 1 ? 'Keep pulling to add a page' : 'New page'}
      </div>
    </div>
  );
};

interface EditorProps {
  note: NoteDocument;
  settings: AppSettings;
  setSettings: (s: AppSettings) => void;
  onSaved: (n: NoteDocument) => void;
  onBack: () => void;
  onOpenSettings: () => void;
}

type ConvTarget =
  | {
      kind: 'insert'; pageId: string; bounds: Rect; strokeIds: string[]; textIds: string[]; latexIds?: string[]; mode: ConversionMode; image: string; hint?: string;
      /** Ink colours of the handwriting (math / notes): kept in the LaTeX (inkColors.ts). */
      colors?: InkColorInfo;
      /** The handwriting itself: a formula's symbols take the colour of their ink (colorByInk.ts). */
      ink?: Stroke[];
    }
  | { kind: 'edit'; pageId: string; blockId: string }
  | { kind: 'new'; pageId: string; at: { x: number; y: number } };

const TOOL_KEY = 'opennote_tools_v2';

/** Between the text bar and what it stands on (px), and its own height with it. */
const TEXT_BAR_GAP = 8;
const TEXT_BAR_ROOM = 52 + 2 * TEXT_BAR_GAP;

/**
 * The text formatting bar: standing on the on-screen keyboard while there is one, as iOS's input
 * accessory does, the text brought up above it (`reveal`: scroll the note by so many px); with a
 * hardware keyboard above or below the text box.
 */
const AnchoredTextFormatBar: React.FC<{
  block: import('../types').TextBlock;
  onChange: (patch: Partial<import('../types').TextBlock>) => void;
  reveal: (px: number) => void;
}> = ({ block, onChange, reveal }) => {
  const keyboard = useKeyboard();
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const el = () => document.querySelector(`[data-text-editing="${block.id}"], [data-text-id="${block.id}"]`) as HTMLElement | null;

  useEffect(() => {
    if (keyboard) return;
    const update = () => {
      const rect = el()?.getBoundingClientRect();
      if (!rect) return setPos(null);
      const top = rect.top >= 100 ? rect.top - TEXT_BAR_ROOM + TEXT_BAR_GAP : Math.min(window.innerHeight - TEXT_BAR_ROOM, rect.bottom + TEXT_BAR_GAP);
      setPos({ top, left: rect.left + rect.width / 2 });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [keyboard, block.id, block.x, block.y, block.width, block.height]); // eslint-disable-line react-hooks/exhaustive-deps

  // The line being written stays in view: the caret's, or the box's end until there is a caret.
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  useEffect(() => {
    if (!keyboard) return;
    let id = 0;
    const bring = () => {
      cancelAnimationFrame(id);
      id = requestAnimationFrame(() => {
        const box = el(), sel = window.getSelection();
        if (!box) return;
        const caret = sel?.rangeCount && box.contains(sel.anchorNode) ? sel.getRangeAt(0).getBoundingClientRect() : null;
        const line = caret?.height ? caret : box.getBoundingClientRect();
        const below = line.bottom + 12 - (window.innerHeight - keyboard - TEXT_BAR_ROOM);
        const bar = document.querySelector('[data-editor-bar]')?.getBoundingClientRect().bottom ?? 0;
        const above = line.top - 12 - bar;
        if (below > 0) revealRef.current(below);
        else if (above < 0) revealRef.current(above);
      });
    };
    bring();
    // Typing and moving the caret alike: the box's text reaches the note only when editing ends.
    document.addEventListener('selectionchange', bring);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener('selectionchange', bring);
    };
  }, [keyboard, block.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const place: React.CSSProperties = keyboard
    ? { left: 0, right: 0, bottom: keyboard + TEXT_BAR_GAP }
    : pos
      ? { top: pos.top, left: 0, right: 0, '--text-bar-x': `${pos.left}px` } as React.CSSProperties
      : { top: 12, left: 0, right: 0 };
  return (
    <div data-text-bar={keyboard ? 'keyboard' : 'box'} className="fixed z-40 pointer-events-none px-2 flex" style={place}>
      <TextFormatBar block={block} onChange={onChange} at={keyboard ? null : pos?.left ?? null} />
    </div>
  );
};
/** Characters of shape geometry sent along with a TikZ conversion (~1k tokens). */
const MAX_TIKZ_HINT = 4000;

/** A freehand loop whose ends (almost) meet can be closed and filled. */
function canClose(s: Stroke): boolean {
  const pts = s.points;
  if (pts.length < 4) return false;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  const gap = Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y);
  return diag > 10 && gap < Math.max(14, diag * 0.2);
}

function loadToolPrefs(settings: AppSettings): ToolSettings {
  const base: ToolSettings = {
    tool: 'pen',
    penColor: '#111827',
    shapeColor: '#111827',
    penWidth: 2,
    shapeWidth: 2,
    penStyle: settings.penStyle,
    highlighterColor: '#FDE047',
    highlighterWidth: 4,
    highlighterOpacity: 0.35,
    eraserMode: settings.eraserMode,
    eraserSize: 14,
    lassoMode: 'freeform',
    stylusOnly: settings.stylusOnly,
    holdToSnap: settings.holdToSnap,
    shapeMode: 'curve',
    shapeFill: 'none',
    shapeArrow: false,
    shapeLineStyle: 'solid',
    penLineStyle: 'solid',
    shapeSnap: true,
    shapeGridSnap: true,
  };
  try {
    const raw = localStorage.getItem(TOOL_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      // Before v1.11 the Draw tool used the pen's colour: it starts from that colour.
      if (!saved.shapeColor && saved.penColor) saved.shapeColor = saved.penColor;
      // Before v2.4.0 the Draw tool used the pen's width: it starts from that width.
      if (saved.shapeWidth === undefined && saved.penWidth) saved.shapeWidth = saved.penWidth;
      return { ...base, ...saved, stylusOnly: settings.stylusOnly, holdToSnap: settings.holdToSnap, penStyle: settings.penStyle, eraserMode: settings.eraserMode };
    }
  } catch {
    /* ignore */
  }
  return base;
}

/** The print layout's @page name for a page size (a CSS identifier: hundredths of a px, no dots). */
/** Where each note was left (its view), most recent last; kept for this many notes. */
const VIEWS_KEY = 'opennote_note_views_v1';
const VIEWS_KEPT = 200;
function readViews(): Record<string, SavedView & { at: number }> {
  try {
    const v = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}
function savedNoteView(id: string): SavedView | null {
  return readViews()[id] ?? null;
}
function saveNoteView(id: string, v: SavedView) {
  const all = readViews();
  all[id] = { zoom: Math.round(v.zoom * 1e4) / 1e4, cx: Math.round(v.cx * 10) / 10, cy: Math.round(v.cy * 10) / 10, fit: v.fit, at: Date.now() };
  const ids = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
  for (const old of ids.slice(VIEWS_KEPT)) delete all[old];
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(all));
  } catch {
    /* full: not remembered */
  }
}

/** Most pages printed together in one PDF export print (a long note is printed in parts). */
const PRINT_RUN = 20;

/** How prints of each page size are placed (iOS), measured once a session. */
const printCalibrations = new Map<string, Calibration>();

/** This device's page printer gives prints that cannot be used (the print dialog is used instead). */
class PrintUnusable extends Error {}

const printPageName = (w: number, h: number) => `on-${Math.round(w * 100)}x${Math.round(h * 100)}`;

export const Editor: React.FC<EditorProps> = ({ note, settings, setSettings, onSaved, onBack, onOpenSettings }) => {
  // The page takes its drawing back when the native canvas does not draw (rustCore fallBackFromNativeCanvas).
  useCanvasFallback();
  const gestures = useMemo(() => new GestureBus(), []);
  const editor = useNoteEditor(note, onSaved, () => gestures.inking);
  const { doc } = editor;
  /** The note's continuous surface (all of its content; editor/sheets.ts). */
  const surface = doc.pages[0];
  const pageCount = doc.sheets.length;
  /** The surface's size and its pages (surface px); a new object only when the pages change. */
  const sl = useMemo(() => surfaceLayout(doc), [doc.sheets, doc.paperStyle, doc.paperColor, doc.patternColor, doc.pageSize, doc.orientation]); // eslint-disable-line react-hooks/exhaustive-deps
  /**
   * The content's room above the first page, so that a note opens with its top line clear of the
   * bars: their height at the fit zoom. Kept while the note is open: nothing moves with the zoom.
   */
  const [top] = useState(() => (safeInsets().top + BAR_ROOM) / Math.max(0.2, (window.innerWidth - 2 * FIT_MARGIN) / sl.sheets[0].width));
  /** In the zoomed content: the surface sits at (PAD, top); room below it for the pull hint. */
  const layout = useMemo(() => ({ contentWidth: sl.width + PAD * 2, bottom: top + sl.height, totalHeight: top + sl.height + PAD + TAIL }), [sl, top]);
  const keyboard = useKeyboard();
  const slRef = useRef(sl);
  slRef.current = sl;
  const docRef = useRef(doc);
  docRef.current = doc;
  const [tools, setToolsState] = useState<ToolSettings>(() => loadToolPrefs(settings));
  const toolsRef = useRef(tools);
  toolsRef.current = tools;
  const lastNonEraser = useRef<ToolSettings['tool']>('pen');
  const lastTool = useRef<ToolSettings['tool']>('pen');
  /** The palette open at the Pencil's tip. */
  const [pencilAt, setPencilAt] = useState<{ x: number; y: number } | null>(null);
  const closePencil = useCallback(() => setPencilAt(null), []);

  // White paper goes dark only when the user wants it, the interface is dark (PaperPicker's switch)
  // and the ink reads on it: decided as the note opens and at its first ink, not while writing.
  const wantsDarkPaper = settings.adaptDarkPaper && !!THEMES[settings.theme]?.dark;
  const written = doc.pages.some((p) => p.strokes.length > 0 || !!p.textBlocks?.length);
  const blankPen = written ? '' : tools.penColor;
  const adaptDarkPaper = useMemo(() => wantsDarkPaper && readsOnDark(docRef.current.pages, blankPen), [wantsDarkPaper, written, blankPen, doc.id]);
  const [isMirrorActive, setIsMirrorActive] = useState(false);
  const [mirrorOpen, setMirrorOpen] = useState(false);
  /** Bumped to open the toolbar's paper panel (the command palette's paper command). */
  const [paperSignal, setPaperSignal] = useState(0);
  useBack(mirrorOpen, () => setMirrorOpen(false));

  useEffect(() => {
    // Asked once: afterwards only the cast popover starts or stops it (`castStatus`).
    let unmounted = false;
    mirrorStatus().then((s) => !unmounted && setIsMirrorActive(!!s.active)).catch(() => undefined);
    return () => {
      unmounted = true;
    };
  }, []);
  const castStatus = useCallback((s: MirrorStatus) => setIsMirrorActive(!!s.active), []);
  // The bars' glass: over the native canvas the canvas's, elsewhere CSS (services/nativeGlass.ts).
  const zoomPill = useRef<HTMLDivElement>(null);
  useGlass(zoomPill);
  useElastic(zoomPill);
  const canvasBehind = nativeCanvasFor(note);
  useEffect(() => {
    setCanvasBehind(canvasBehind);
    return () => setCanvasBehind(false);
  }, [canvasBehind]);
  // While casting the screen stays on (a locked device stops serving the PC), coming back to the app
  // from another one makes the cast reachable again, and the ink being drawn goes to the PC too.
  useEffect(() => {
    if (!isMirrorActive) return;
    const awake = (on: boolean) => void keepAwake(on).catch(() => undefined);
    const back = () => document.visibilityState === 'visible' && mirrorWake();
    awake(true);
    NativeInk.cast = mirrorInk;
    document.addEventListener('visibilitychange', back);
    return () => {
      awake(false);
      NativeInk.cast = null;
      document.removeEventListener('visibilitychange', back);
    };
  }, [isMirrorActive]);

  const setTools = useCallback(
    (patch: Partial<ToolSettings>) => {
      setToolsState((prev) => {
        const next = { ...prev, ...patch };
        if (patch.tool && patch.tool !== 'eraser') lastNonEraser.current = patch.tool;
        if (patch.tool && patch.tool !== prev.tool) lastTool.current = prev.tool;
        try {
          const { tool: _t, ...persist } = next;
          localStorage.setItem(TOOL_KEY, JSON.stringify(persist));
        } catch {
          /* ignore */
        }
        if (
          patch.stylusOnly !== undefined || patch.holdToSnap !== undefined || patch.penStyle !== undefined || patch.eraserMode !== undefined
        ) {
          const s = { ...settings, stylusOnly: next.stylusOnly, holdToSnap: next.holdToSnap, penStyle: next.penStyle, eraserMode: next.eraserMode };
          saveSettings(s);
          setSettings(s);
        }
        return next;
      });
    },
    [settings, setSettings]
  );

  // Settings changed from the Settings sheet while the note is open.
  useEffect(() => {
    setToolsState((t) =>
      t.stylusOnly === settings.stylusOnly && t.holdToSnap === settings.holdToSnap ? t : { ...t, stylusOnly: settings.stylusOnly, holdToSnap: settings.holdToSnap }
    );
  }, [settings.stylusOnly, settings.holdToSnap]);

  const fingersNavigate = useCallback(() => toolsRef.current.stylusOnly || toolsRef.current.tool === 'hand', []);
  const penScrolls = useCallback(() => toolsRef.current.tool === 'hand', []);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onFingerTap = useCallback(
    (fingers: number) => {
      if (!settingsRef.current.fingerTapUndo) return;
      if (fingers === 2) editor.undo();
      else if (fingers === 3) editor.redo();
    },
    [editor]
  );
  // Pull past the last page: a new page (the note's paper) is added at the end.
  const pullSetter = useRef<((d: number) => void) | null>(null);
  const bindPull = useCallback((set: (d: number) => void) => {
    pullSetter.current = set;
  }, []);
  const onPull = useCallback((d: number) => pullSetter.current?.(d), []);
  const onPullCommit = useCallback(() => {
    editor.commit((d) => appendBlankSheet(d));
    haptic('success');
  }, [editor]);
  // Fit to width fits the page on screen (curSheetRef, set below once the current page is known).
  const curSheetRef = useRef<{ left: number; width: number } | null>(null);
  const fitTarget = useCallback(() => (curSheetRef.current ? { left: PAD + curSheetRef.current.left, width: curSheetRef.current.width } : null), []);
  // The Rust camera (rust/DECISIONS.md ADR-006) moves notes the native canvas draws: it needs the
  // surface's place in the content and the pages on it.
  const rustSheets = useMemo(() => sl.sheets.map((s) => [s.left, s.top, s.width, s.height] as [number, number, number, number]), [sl]);
  const rustLayoutRef = useRef({ surface: [PAD, top] as [number, number], sheets: rustSheets, contentHeight: layout.totalHeight, follow: true });
  // `follow` is set below, once the selection and the text being edited are known.
  rustLayoutRef.current = { surface: [PAD, top], sheets: rustSheets, contentHeight: layout.totalHeight, follow: true };
  const rustLayout = useCallback(() => rustLayoutRef.current, []);
  const { scrollRef, outerRef, zoom, fitMode, fitWidth, zoomToRect, zoomBy, viewState, restoreView, scrollToY } = useViewport({
    contentWidth: layout.contentWidth, fingersNavigate, gestures, onFingerTap, onPull, onPullCommit, penScrolls, fitTarget,
    rust: { owned: nativeViewportFor(note), layout: rustLayout },
  });
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  // A stable callback: an inline one is called with null and then the element again on every
  // render, which made the scroll view briefly null for everything that uses it (the GPU ink of a
  // pinch was switched off by any render during the pinch).
  const scrollRefCallback = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setScrollEl(el);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [selection, setSelectionState] = useState<Selection | null>(null);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  // The page follows the camera only while it shows what the canvas does not draw: text boxes,
  // formulas and TikZ the canvas has no picture of yet, a box being edited (its caret and
  // keyboard). A selection's frame, handles and glow are the page's: hidden while the view moves
  // (as the lasso bar), placed again at rest (docs/native-editor.md S1).
  // Text boxes, formulas and TikZ near the view are pictures of the canvas once drawn
  // (services/blockPictures.ts, CanvasPage `onBlocksNative`): until then the page follows.
  const [blocksNative, setBlocksNative] = useState(false);
  rustLayoutRef.current.follow = ((surface.textBlocks?.length ?? 0) + surface.latexBlocks.length > 0 && !blocksNative) || !!editingTextId;
  // The device's back ends the writing first (the keyboard's own back hides the keyboard), then leaves the note.
  useBack(!!editingTextId, () => setEditingTextId(null));
  const editingText = editingTextId ? (surface.textBlocks ?? []).find((t) => t.id === editingTextId) ?? null : null;
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [zenMode, setZenMode] = useState(false);
  const [cleanPresentation, setCleanPresentation] = useState(false);
  // Clean presentation hides the UI on the cast's PC viewer only (its HUD); this device keeps its own.
  useEffect(() => {
    if (hasNativeCanvas()) mirrorClean(cleanPresentation);
  }, [cleanPresentation]);
  const [dock, setDock] = useDockPrefs();
  /** Bars along the bottom edge stand above the tool dock when it is there (dock 50-58 px, 14 px from the edge). */
  const dockLift = dock.edge === 'bottom' && !zenMode ? 84 : 0;
  const [modal, setModal] = useState<LatexModalState | null>(null);
  const [target, setTarget] = useState<ConvTarget | null>(null);
  const [busy, setBusy] = useState<{ label: string; detail?: string } | null>(null);
  const busyToken = useRef(0);
  /** Aborts the conversion in flight (Cancel, a newer conversion, or leaving the note). */
  const conversionAbort = useRef<AbortController | null>(null);
  const cancelConversion = useCallback(() => {
    busyToken.current++;
    conversionAbort.current?.abort();
    conversionAbort.current = null;
    setBusy(null);
  }, []);
  useEffect(() => () => conversionAbort.current?.abort(), []);
  const [toast, setToast] = useState<{ msg: string; error?: boolean } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  /** The selection's SVG export sheet. */
  const [selExportOpen, setSelExportOpen] = useState(false);
  const [printMode, setPrintMode] = useState(false);
  /** PDF export: the one page the print layout shows (null: all pages). */
  const [printOnly, setPrintOnly] = useState<ReadonlySet<string> | null>(null);
  /** A calibration print of this page size is shown instead of pages (printCalibration.ts). */
  const [printCalibration, setPrintCalibration] = useState<{ w: number; h: number } | null>(null);
  /** PDF export: files whose pages are printed without them, the original laid under (pdfExport.ts). */
  const [printBare, setPrintBare] = useState<ReadonlySet<string>>(new Set());
  const [currentPage, setCurrentPage] = useState(0);
  const curSheet = sl.sheets[Math.min(currentPage, pageCount - 1)];
  curSheetRef.current = curSheet;
  // Fitted to the width: scrolling onto a page of another width or position refits to that page.
  const fitKey = `${curSheet.left}|${curSheet.width}`;
  useEffect(() => {
    if (fitMode === 'width') fitWidth();
  }, [fitKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Infinite roll: new content reaching the bottom of the last page adds one blank page after it (only
  // for edits: not undo / redo, erasing or page operations, so a deleted trailing page stays deleted).
  const rollBase = useRef(surface);
  useEffect(() => {
    const before = rollBase.current;
    rollBase.current = surface;
    if (before === surface || editor.lastChange() !== 'commit') return;
    if (trailingSheetFor(before, doc) !== doc) editor.silent((d) => trailingSheetFor(before, d));
  }, [surface]); // eslint-disable-line react-hooks/exhaustive-deps
  const [pagesOpen, setPagesOpenState] = useState(() => {
    try {
      return localStorage.getItem(PAGES_KEY) === '1';
    } catch {
      return false;
    }
  });
  const setPagesOpen = (open: boolean) => {
    setPagesOpenState(open);
    try {
      localStorage.setItem(PAGES_KEY, open ? '1' : '0');
    } catch {
      /* ignore */
    }
  };
  const pages = usePresence(pagesOpen, PANEL_MS);
  const [selectedPages, setSelectedPages] = useState<ReadonlySet<string>>(() => new Set());
  const pageClipboard = usePageClipboard();
  // Pages that no longer exist (undo, delete) leave the page selection.
  useEffect(() => {
    if (![...selectedPages].every((id) => doc.sheets.some((p) => p.id === id))) setSelectedPages(new Set([...selectedPages].filter((id) => doc.sheets.some((p) => p.id === id))));
  }, [doc.sheets]); // eslint-disable-line react-hooks/exhaustive-deps

  const setSelection = useCallback((s: Selection | null) => setSelectionState(isEmptySelection(s) ? null : s), []);

  const showToast = useCallback((msg: string, error = false) => {
    setToast({ msg, error });
    setTimeout(() => setToast((t) => (t?.msg === msg ? null : t)), error ? 7000 : 2500);
  }, []);

  // Keep selection bounds valid after undo/redo or external edits.
  useEffect(() => {
    if (!selection) return;
    const page = doc.pages.find((p) => p.id === selection.pageId);
    if (!page) return setSelectionState(null);
    const sel = {
      ...selection,
      strokeIds: selection.strokeIds.filter((id) => page.strokes.some((s) => s.id === id)),
      latexIds: selection.latexIds.filter((id) => page.latexBlocks.some((b) => b.id === id)),
      textIds: selection.textIds.filter((id) => (page.textBlocks ?? []).some((b) => b.id === id)),
      imageIds: selection.imageIds.filter((id) => (page.imageBlocks ?? []).some((b) => b.id === id)),
    };
    if (isEmptySelection({ ...sel, bounds: selection.bounds })) return setSelectionState(null);
    // Undo/redo of a move or a reshape: the box follows the content.
    const b = computeBounds(page, sel);
    const o = selection.bounds;
    if (b && (Math.abs(b.x - o.x) > 0.5 || Math.abs(b.y - o.y) > 0.5 || Math.abs(b.width - o.width) > 0.5 || Math.abs(b.height - o.height) > 0.5)) {
      setSelectionState({ ...sel, bounds: b });
    }
  }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tools.tool !== 'lasso') setSelectionState(null);
    if (tools.tool !== 'text') setEditingTextId(null);
    setSelectedBlockId(null);
  }, [tools.tool]);

  // The Pencil's double tap and squeeze (the iOS shell): what the user chose for each in the iPad's
  // Settings > Apple Pencil (`action`: UIPencilPreferredAction).
  useEffect(() => {
    if (!settings.pencilDoubleTapEraser) return;
    const eraser = () => setTools({ tool: toolsRef.current.tool === 'eraser' ? lastNonEraser.current : 'eraser' });
    const onPencil = (e: Event) => {
      const { action, x, y } = (e as CustomEvent<{ action: number; x: number; y: number }>).detail;
      if (action === 1) eraser();
      else if (action === 2) setTools({ tool: lastTool.current });
      else if (action >= 3 && action <= 5) setPencilAt((open) => (open ? null : { x, y }));
    };
    window.addEventListener('opennote:pencil', onPencil);
    window.addEventListener('opennote:pencilDoubleTap', eraser); // shells until 3.2.2
    return () => {
      window.removeEventListener('opennote:pencil', onPencil);
      window.removeEventListener('opennote:pencilDoubleTap', eraser);
    };
  }, [settings.pencilDoubleTapEraser, setTools]);

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((o) => !o);
      } else if (!mod && e.key === 'Tab') {
        e.preventDefault();
        setZenMode((z) => !z);
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.shiftKey ? editor.redo() : editor.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        editor.redo();
      } else if (mod && e.key.toLowerCase() === 'c' && selection) {
        e.preventDefault();
        copySelectionToClipboard();
      } else if (mod && e.key.toLowerCase() === 'x' && selection) {
        e.preventDefault();
        cutSelection();
      } else if (mod && e.key.toLowerCase() === 'v' && clipboard) {
        e.preventDefault();
        paste();
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomBy(1.25);
      } else if (mod && e.key === '-') {
        e.preventDefault();
        zoomBy(0.8);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        fitWidth();
      } else if (!mod) {
        const map: Record<string, ToolSettings['tool']> = { '1': 'pen', '2': 'highlighter', '3': 'eraser', '4': 'lasso', '5': 'text', '6': 'hand', '7': 'shape' };
        if (map[e.key]) setTools({ tool: map[e.key] });
        if ((e.key === 'Delete' || e.key === 'Backspace') && selection) deleteSelection();
        if (e.key === 'Escape') setSelectionState(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Track the page at a third of the screen's height, throttled to <= 10 Hz during active scroll.
  const lastPageRef = useRef(0);
  const pageTimerRef = useRef<number | null>(null);
  const onScroll = useCallback(() => {
    const el = scrollRef.current, outer = outerRef.current;
    if (!el || !outer) return;
    const y = (el.scrollTop + el.clientHeight / 3 - outer.offsetTop) / zoom - top;
    const next = sheetIndexAt(slRef.current, y);
    if (next !== lastPageRef.current) {
      lastPageRef.current = next;
      if (pageTimerRef.current === null) {
        pageTimerRef.current = window.setTimeout(() => {
          pageTimerRef.current = null;
          setCurrentPage(lastPageRef.current);
        }, 100);
      }
    }
  }, [zoom, scrollRef, outerRef]);
  useEffect(onScroll, [onScroll, layout]);

  /** Scrolls to the top of page `k`. */
  // Back where it was left: each note's view (where on the page, zoom) is kept, while scrolling
  // and when leaving, and given back when the note is opened again (once it is laid out).
  const viewRestored = useRef(false);
  const saveView = useCallback(() => {
    if (!viewRestored.current) return;
    const v = viewState();
    if (v) saveNoteView(note.id, v);
  }, [viewState, note.id]);
  useEffect(() => {
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        const v = savedNoteView(note.id);
        if (v) restoreView(v);
        viewRestored.current = true;
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [note.id, restoreView]);
  useEffect(() => {
    if (!scrollEl) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(saveView, 300);
    };
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    const onHide = () => document.visibilityState === 'hidden' && saveView();
    document.addEventListener('visibilitychange', onHide);
    return () => {
      if (timer) clearTimeout(timer);
      scrollEl.removeEventListener('scroll', onScroll);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [scrollEl, saveView]);

  // The colour pickers' eyedropper (services/eyedropper.ts): the next tap on the page gives its
  // colour; a tap on a menu or bar instead cancels it (and does what it does).
  const colourAtRef = useRef<(cx: number, cy: number) => Promise<string | null>>(async () => null);
  useEffect(() => {
    setColourPicker(
      () =>
        new Promise<string | null>((resolve) => {
          showToast('Tap the page to take its colour');
          // Menus fade and let taps through to the page under them while picking.
          document.documentElement.classList.add('on-eyedropping');
          const end = () => document.documentElement.classList.remove('on-eyedropping');
          const swallow = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
          };
          const done = () => {
            window.removeEventListener('pointerdown', onDown, true);
            // The tap's pointerup and click must not reach the page either.
            setTimeout(() => {
              window.removeEventListener('pointerup', swallow, true);
              window.removeEventListener('click', swallow, true);
            }, 400);
          };
          const onDown = (e: PointerEvent) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest?.('header, aside, [role="dialog"]')) {
              window.removeEventListener('pointerdown', onDown, true);
              window.removeEventListener('pointerup', swallow, true);
              window.removeEventListener('click', swallow, true);
              end();
              resolve(null);
              return;
            }
            swallow(e);
            done();
            end();
            void colourAtRef.current(e.clientX, e.clientY).then((c) => {
              if (c) showToast(`Colour ${c} taken`);
              resolve(c);
            });
          };
          window.addEventListener('pointerdown', onDown, true);
          window.addEventListener('pointerup', swallow, true);
          window.addEventListener('click', swallow, true);
        })
    );
    return () => setColourPicker(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpToPage = useCallback(
    (k: number) => {
      const sh = slRef.current.sheets[k];
      if (!sh) return;
      // Its top below the bars.
      scrollToY(top + sh.top - (safeInsets().top + BAR_ROOM) / (viewState()?.zoom ?? 1), true);
      setCurrentPage(k);
    },
    [scrollToY]
  );

  /** Bottom-right zoom button: fit the width; when already fitted, fit the whole current page. */
  const toggleFit = () => {
    if (fitMode === 'width') {
      const s = curSheet;
      zoomToRect({ x: PAD + s.left - PAD / 2, y: top + s.top - PAD / 2, width: s.width + PAD, height: s.height + PAD });
    } else fitWidth();
  };

  // ------------------------------------------------------------------------- selection actions
  const selPage = selection ? doc.pages.find((p) => p.id === selection.pageId) : undefined;
  const selStrokes = useMemo(() => (selPage && selection ? selPage.strokes.filter((s) => selection.strokeIds.includes(s.id)) : []), [selPage, selection]);

  const refreshSelectionBounds = (page: NotePage, sel: Selection) => {
    const b = computeBounds(page, sel);
    setSelection(b ? { ...sel, bounds: b } : null);
  };

  function deleteSelection() {
    if (!selection) return;
    const sel = selection;
    editor.commitPage(sel.pageId, (p) => removeSelection(p, sel));
    setSelectionState(null);
  }

  const duplicateSelection = () => {
    if (!selection || !selPage) return;
    const off = 24;
    const sel = selection;
    // The copy goes on top of everything (editor/zorder.ts), in the same order among itself.
    const { strokes, latexBlocks: latex, textBlocks: texts, imageBlocks: images } = restamp({
      strokes: selPage.strokes.filter((s) => sel.strokeIds.includes(s.id)).map((s) => markMoved({ ...s, id: newId('stroke'), points: s.points.map((p) => ({ ...p, x: p.x + off, y: p.y + off })) }, s, off, off)),
      latexBlocks: selPage.latexBlocks.filter((b) => sel.latexIds.includes(b.id)).map((b) => ({ ...b, id: newId(b.isTikz ? 'tikz' : 'latex'), x: b.x + off, y: b.y + off })),
      textBlocks: (selPage.textBlocks ?? []).filter((b) => sel.textIds.includes(b.id)).map((b) => ({ ...b, id: newId('text'), x: b.x + off, y: b.y + off })),
      imageBlocks: (selPage.imageBlocks ?? []).filter((b) => sel.imageIds.includes(b.id)).map((b) => ({ ...b, id: newId('image'), x: b.x + off, y: b.y + off })),
    });
    editor.commitPage(sel.pageId, (p) => ({
      ...p,
      strokes: [...p.strokes, ...strokes],
      latexBlocks: [...p.latexBlocks, ...latex],
      textBlocks: [...(p.textBlocks ?? []), ...texts],
      imageBlocks: [...(p.imageBlocks ?? []), ...images],
    }));
    setSelection({
      pageId: sel.pageId,
      strokeIds: strokes.map((s) => s.id),
      latexIds: latex.map((b) => b.id),
      textIds: texts.map((b) => b.id),
      imageIds: images.map((b) => b.id),
      bounds: { ...sel.bounds, x: sel.bounds.x + off, y: sel.bounds.y + off },
    });
  };

  // Clipboard (editor/clipboard.ts): copy keeps the selection without placing anything, cut also
  // removes it, paste places a copy where the screen is looking, on any page of any note.
  const clipboard = useClipboard();

  const copySelectionToClipboard = () => {
    if (!selection || !selPage) return;
    const n = copySelection(selPage, selection);
    if (n) showToast(`Copied ${n} item${n > 1 ? 's' : ''} — Paste puts them on any page`);
  };

  const cutSelection = () => {
    if (!selection || !selPage) return;
    const sel = selection;
    const n = copySelection(selPage, sel);
    if (!n) return;
    editor.commitPage(sel.pageId, (p) => removeSelection(p, sel));
    setSelectionState(null);
    showToast(`Cut ${n} item${n > 1 ? 's' : ''} — Paste puts them back on any page`);
  };

  const paste = () => {
    const at = viewCentreOnPage();
    const res = pasteClipboard(surface, { x: at.x, y: at.y }, sl.width, sl.height);
    if (!res) return;
    editor.commitPage(surface.id, () => res.page);
    const bounds = computeBounds(res.page, res.sel);
    setTools({ tool: 'lasso' });
    // After the tool change (which clears the selection), select what was pasted so it can be moved.
    setTimeout(() => bounds && setSelectionState({ ...res.sel, bounds }), 0);
  };

  const recolorSelection = (color: string) => {
    if (!selection) return;
    const sel = selection;
    editor.commitPage(sel.pageId, (p) => ({
      ...p,
      strokes: p.strokes.map((s) => (sel.strokeIds.includes(s.id) && s.tool === 'pen' ? { ...s, color } : s)),
      latexBlocks: p.latexBlocks.map((b) => (sel.latexIds.includes(b.id) ? { ...b, color } : b)),
      textBlocks: (p.textBlocks ?? []).map((b) => (sel.textIds.includes(b.id) ? { ...b, color } : b)),
    }));
  };

  const restyleSelection = (lineStyle: LineStyle) => {
    if (!selection) return;
    const sel = selection;
    editor.commitPage(sel.pageId, (p) => ({ ...p, strokes: p.strokes.map((s) => (sel.strokeIds.includes(s.id) ? { ...s, lineStyle } : s)) }));
  };

  /** Fills the selected closed strokes. Nearly closed freehand loops are closed first. */
  const fillSelection = (fill: FillType) => {
    if (!selection) return;
    const sel = selection;
    let count = 0;
    editor.commitPage(sel.pageId, (p) => ({
      ...p,
      strokes: p.strokes.map((s) => {
        if (!sel.strokeIds.includes(s.id) || s.tool !== 'pen' || s.shapeKind === 'point') return s;
        const closed = s.closed || canClose(s);
        if (!closed) return s;
        count++;
        return { ...s, closed: true, arrow: undefined, fill: fill === 'none' ? undefined : fill };
      }),
    }));
    if (!count) showToast('Fill needs a closed shape: draw it with the smart pen or close the loop');
  };

  const toggleArrowSelection = () => {
    if (!selection || !selPage) return;
    const sel = selection;
    const open = selPage.strokes.filter((s) => sel.strokeIds.includes(s.id) && s.tool === 'pen' && !s.closed && s.points.length > 1 && s.shapeKind !== 'point');
    if (!open.length) return showToast('Arrowheads go on open lines and curves');
    const on = !open.every((s) => s.arrow);
    editor.commitPage(sel.pageId, (p) => ({ ...p, strokes: p.strokes.map((s) => (open.includes(s) ? { ...s, arrow: on || undefined } : s)) }));
  };

  const snapSelection = () => {
    if (!selection || !selPage) return;
    const sel = selection;
    let count = 0;
    const page = { ...selPage, strokes: selPage.strokes.map((s) => {
      if (!sel.strokeIds.includes(s.id)) return s;
      const snapped = snapStroke(s);
      if (snapped !== s) count++;
      return snapped;
    }) };
    if (!count) return showToast('No clean shapes recognised in the selection');
    editor.commitPage(sel.pageId, () => page);
    refreshSelectionBounds(page, sel);
    showToast(`Snapped ${count} shape${count > 1 ? 's' : ''}`);
  };

  /**
   * Exact TikZ of the selection (no AI, no re-snapping): ink as geometry, selected text boxes and
   * LaTeX blocks as nodes at their positions. Opens the review sheet to copy/insert/replace.
   */
  const vectorizeSelection = () => {
    const ink = selStrokes.filter((s) => s.tool === 'pen');
    if (!selection || !selPage || !ink.length) return showToast('Select some ink first');
    const texts = (selPage.textBlocks ?? []).filter((t) => selection.textIds.includes(t.id) && t.text.trim());
    const maths = selPage.latexBlocks.filter((b) => selection.latexIds.includes(b.id) && !b.isTikz);
    const labels: TikzLabel[] = [
      ...texts.map((t) => ({ x: t.x, y: t.y, width: t.width, height: t.fontSize * 1.35 * Math.max(1, t.text.split('\n').length), text: t.text, latex: false, color: t.color, fontPx: t.fontSize })),
      ...maths.map((b) => ({ x: b.x, y: b.y, width: b.width, height: b.height, text: b.latexCode, latex: true, color: b.color, fontPx: 22 * (b.scale ?? 1) })),
    ];
    const ib = boundsOfStrokes(ink)!;
    let x0 = ib.x, y0 = ib.y, x1 = ib.x + ib.width, y1 = ib.y + ib.height;
    for (const l of labels) {
      x0 = Math.min(x0, l.x); y0 = Math.min(y0, l.y);
      x1 = Math.max(x1, l.x + l.width); y1 = Math.max(y1, l.y + l.height);
    }
    const b = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    setTarget({ kind: 'insert', pageId: selection.pageId, bounds: b, strokeIds: ink.map((s) => s.id), textIds: texts.map((t) => t.id), latexIds: maths.map((m) => m.id), mode: 'tikz', image: '' });
    setModal({
      latex: convertStrokesToTikz(ink, labels),
      isTikz: true,
      origin: 'new',
      canReplaceInk: true,
      subtitle: labels.length ? 'Exact geometry of the selected ink, with its text and math as nodes' : 'Exact geometry of the selected ink — copy it or insert it as a diagram',
    });
  };

  // ------------------------------------------------------------------------- VLM conversion
  const runConversion = useCallback(
    async (t: Extract<ConvTarget, { kind: 'insert' }>) => {
      conversionAbort.current?.abort();
      const abort = new AbortController();
      conversionAbort.current = abort;
      const token = ++busyToken.current;
      const label = t.mode === 'tikz' ? 'Drawing → TikZ' : t.mode === 'text' ? 'Notes → LaTeX' : 'Handwriting → LaTeX';
      setBusy({ label, detail: `${settings.modelName} · up to ${settings.vlmTimeoutSec}s` });
      try {
        const res = await convertImage(t.image, t.mode, settings, t.hint, abort.signal);
        if (token !== busyToken.current) return;
        setTarget(t);
        setModal({
          latex: t.colors && t.mode !== 'tikz' ? ((t.ink && colorByInk(res.latex, t.ink, t.colors)) ?? enforceColors(res.latex, t.colors)) : res.latex,
          isTikz: t.mode === 'tikz',
          origin: 'vlm',
          subtitle: `${res.model} · ${(res.elapsedMs / 1000).toFixed(1)} s — review and edit before inserting`,
          warning: res.truncated ? 'The reply hit the token limit and may be incomplete.' : undefined,
          canReplaceInk: t.strokeIds.length + t.textIds.length > 0,
        });
      } catch (err) {
        if (token !== busyToken.current) return;
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (conversionAbort.current === abort) conversionAbort.current = null;
        if (token === busyToken.current) setBusy(null);
      }
    },
    [settings, showToast]
  );

  const convertSelection = (mode: ConversionMode) => {
    if (!selection || !selPage) return;
    const texts = (selPage.textBlocks ?? []).filter((t) => selection.textIds.includes(t.id));
    const ink = selStrokes.filter((s) => s.tool === 'pen');
    const b = boundsOfStrokes(ink, texts);
    if (!b) return showToast('The selection contains no handwriting to transcribe');
    // Colours: the exact ink colours go into the prompt and the reply keeps them (inkColors.ts).
    const colors = mode === 'tikz' ? undefined : inkColors(ink, b);
    const image = renderInkImage(ink, b, texts, colors && colors.colors.length > 1 ? new Map(colors.colors.map((c) => [c.hex, c.imageColor])) : undefined);
    // TikZ: the exact geometry of drawn shapes helps the model, but handwriting as Bezier
    // coordinates is thousands of tokens (a 14k-token prompt took minutes and timed out), so only
    // shapes go in, and only while the hint stays small.
    const shapes = ink.filter((s) => s.isShape);
    const geometry = mode === 'tikz' && shapes.length ? convertStrokesToTikz(shapes) : '';
    const hint =
      geometry && geometry.length <= MAX_TIKZ_HINT
        ? `For reference, the exact geometry of the drawn shapes (coordinates in cm from the lower-left corner of the shapes; freehand lines, labels and text are NOT included — read them from the image):\n${geometry}`
        : colors
          ? colorHint(colors, mode === 'text' ? 'text' : 'math') || undefined
          : undefined;
    void runConversion({ kind: 'insert', pageId: selection.pageId, bounds: b, strokeIds: ink.map((s) => s.id), textIds: [], mode, image, hint, colors, ink });
  };

  const convertPage = () => {
    const ink = sheetStrokes(doc, sl, curSheet.index).filter((s) => s.tool === 'pen');
    const b = boundsOfStrokes(ink);
    if (!b) return showToast('This page has no handwriting to transcribe');
    const colors = inkColors(ink, b);
    const image = renderInkImage(ink, b, [], colors.colors.length > 1 ? new Map(colors.colors.map((c) => [c.hex, c.imageColor])) : undefined);
    void runConversion({ kind: 'insert', pageId: surface.id, bounds: b, strokeIds: ink.map((s) => s.id), textIds: [], mode: 'text', image, hint: colorHint(colors, 'text') || undefined, colors, ink });
  };

  const onModalInsert = (code: string, isTikz: boolean, replaceInk: boolean) => {
    crashLog.event('latex-insert', { isTikz, replaceInk, chars: code.length });
    const t = target;
    setModal(null);
    setTarget(null);
    if (!t) return;
    if (t.kind === 'edit') {
      editor.commitPage(t.pageId, (p) => ({ ...p, latexBlocks: p.latexBlocks.map((b) => (b.id === t.blockId ? { ...b, latexCode: code, isTikz } : b)) }));
      return;
    }
    const textual = t.kind === 'insert' && t.mode === 'text';
    const at = t.kind === 'insert' ? { x: t.bounds.x, y: t.bounds.y } : t.at;
    const mixedContent = !isTikz && /<p>|on-h/.test(renderLatexContent(code).html);
    const sheet = sl.sheets[sheetIndexAt(sl, at.y)];
    const pageW = sheet.left + sheet.width;
    const width =
      t.kind === 'insert' && !(mixedContent && !textual)
        ? textual
          ? Math.min(pageW - at.x - 24, Math.max(t.bounds.width, 560))
          : Math.max(isTikz ? 160 : 60, t.bounds.width)
        : isTikz
          ? 360
          : mixedContent
            ? Math.min(pageW - at.x - 24, 600)
            : 200;
    const block: LatexBlock = {
      id: newId(isTikz ? 'tikz' : 'latex'),
      x: Math.max(8, at.x),
      y: Math.max(8, at.y),
      width,
      height: t.kind === 'insert' ? t.bounds.height : 80,
      latexCode: code,
      isTikz,
      // The handwriting's main colour (other colours are in the LaTeX); the default ink follows the paper.
      ...(t.kind === 'insert' && t.colors && !isTikz && !DEFAULT_INKS.includes(t.colors.base) ? { color: t.colors.base } : {}),
      createdAt: Date.now(),
    };
    if (t.kind === 'insert' && t.mode === 'math' && !isTikz) {
      // Typeset at roughly the size of the handwriting it replaces.
      const lines = Math.max(1, (code.match(/\\\\/g) ?? []).length + 1);
      block.scale = Math.max(0.8, Math.min(3, t.bounds.height / lines / 45));
    }
    editor.commitPage(t.pageId, (p) => {
      const base =
        replaceInk && t.kind === 'insert'
          ? {
              ...p,
              strokes: p.strokes.filter((s) => !t.strokeIds.includes(s.id)),
              textBlocks: (p.textBlocks ?? []).filter((x) => !t.textIds.includes(x.id)),
              latexBlocks: p.latexBlocks.filter((x) => !(t.latexIds ?? []).includes(x.id)),
            }
          : p;
      return { ...base, latexBlocks: [...base.latexBlocks, block] };
    });
    setSelectionState(null);
  };

  const onEditLatex = useCallback((pageId: string, block: LatexBlock) => {
    setTarget({ kind: 'edit', pageId, blockId: block.id });
    setModal({ latex: block.latexCode, isTikz: !!block.isTikz, origin: 'edit', canReplaceInk: false });
  }, []);

  const insertLatexManually = () => {
    const at = visibleTopOnPage();
    setTarget({ kind: 'new', pageId: surface.id, at: { x: sl.sheets[at.index].left + 96, y: at.y + 80 } });
    setModal({ latex: '', isTikz: false, origin: 'new', canReplaceInk: false });
  };

  // ------------------------------------------------------------------------- pages & media
  // Page operations (toolbar: the current page; page manager: the selected pages). Each one is a
  // single undo step.
  const currentIds = () => new Set([curSheet.id]);

  const duplicatePagesOf = (ids: ReadonlySet<string>) => {
    if (!ids.size) return;
    const r = duplicateSheets(doc, ids);
    editor.commit(() => r.doc);
    setSelectedPages(new Set(r.copies));
    showToast(`Duplicated ${ids.size} page${ids.size > 1 ? 's' : ''}`);
  };

  const bookmarkPages = (ids: ReadonlySet<string>, on: boolean) => {
    if (!ids.size) return;
    editor.commit((d) => setSheetsBookmarked(d, ids, on));
    showToast(on ? `Bookmarked ${ids.size > 1 ? `${ids.size} pages` : 'this page'}` : `Bookmark removed`);
  };

  const deletePagesOf = async (ids: ReadonlySet<string>, confirm = false) => {
    if (!ids.size) return;
    if (confirm && !(await dialog.confirm(`Delete page ${currentPage + 1} and what is on it? (Undo can bring it back)`, 'Delete page', { destructive: true, confirmText: 'Delete' }))) return;
    editor.commit((d) => deleteSheets(d, ids));
    setSelectedPages(new Set());
    showToast(`Deleted ${ids.size} page${ids.size > 1 ? 's' : ''} — Undo brings ${ids.size > 1 ? 'them' : 'it'} back`);
  };

  const copyPagesOf = (ids: ReadonlySet<string>) => {
    const n = copySheets(doc, ids);
    if (n) showToast(`Copied ${n} page${n > 1 ? 's' : ''} — Paste puts ${n > 1 ? 'them' : 'it'} into any note`);
  };

  const cutPagesOf = (ids: ReadonlySet<string>) => {
    const n = copySheets(doc, ids);
    if (!n) return;
    editor.commit((d) => deleteSheets(d, ids));
    setSelectedPages(new Set());
    showToast(`Cut ${n} page${n > 1 ? 's' : ''} — Paste puts ${n > 1 ? 'them' : 'it'} back`);
  };

  /** Pastes copied pages after the last selected page (or after the current page). */
  const pastePages = () => {
    let after = -1;
    doc.sheets.forEach((p, i) => {
      if (selectedPages.has(p.id)) after = i;
    });
    if (after < 0) after = Math.min(currentPage, pageCount - 1);
    const r = pasteSheets(doc, after + 1);
    if (!r) return;
    editor.commit(() => r.doc);
    setSelectedPages(new Set(r.ids));
    showToast(`Pasted ${r.ids.length} page${r.ids.length > 1 ? 's' : ''}`);
  };

  const addPage = () => {
    editor.commit((d) => appendBlankSheet(d));
    setTimeout(() => jumpToPage(pageCount), 0);
  };

  /** A point on screen (relative to the scroll box) on the surface, and the page there. */
  const pagePointAt = (sx: number, sy: number) => {
    const el = scrollRef.current, outer = outerRef.current;
    const L = slRef.current;
    if (!el || !outer) return { index: Math.min(currentPage, pageCount - 1), x: L.width / 2, y: 40 };
    const x = (el.scrollLeft + sx - outer.offsetLeft) / zoom - PAD, y = (el.scrollTop + sy - outer.offsetTop) / zoom - top;
    const cy = Math.max(0, Math.min(L.height, y));
    return { index: sheetIndexAt(L, cy), x: Math.max(0, Math.min(L.width, x)), y: cy };
  };
  /**
   * The colour on the page under a screen point (the colour pickers' eyedropper): ink, then a text
   * box (the word's colour under the point, else the box's colour), a formula, a picture (its
   * pixel), an imported PDF page (its drawn pixel), and last the paper.
   */
  const colourAt = async (cx: number, cy: number): Promise<string | null> => {
    const el = scrollRef.current;
    if (!el) return null;
    const box = el.getBoundingClientRect();
    if (cx < box.left || cx > box.right || cy < box.top || cy > box.bottom) return null;
    const at = pagePointAt(cx - box.left, cy - box.top);
    const pg = docRef.current.pages[0];
    const hexOfCss = (c: string) => {
      const m = /rgba?\((\d+)[, ]+(\d+)[, ]+(\d+)/.exec(c);
      return m ? `#${[m[1], m[2], m[3]].map((v) => (+v).toString(16).padStart(2, '0')).join('')}`.toUpperCase() : null;
    };
    const ink = [...pg.strokes].reverse().find((st) => strokeHitTest(st, at.x, at.y, 5 / zoom));
    if (ink) return ink.color;
    for (const t of [...(pg.textBlocks ?? [])].reverse()) {
      if (at.x < t.x || at.x > t.x + t.width || at.y < t.y || at.y > t.y + textHeight(t)) continue;
      const root = document.querySelector<HTMLElement>(`[data-text-id="${t.id}"] .on-text`);
      if (root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of Array.from(range.getClientRects())) {
            if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) return hexOfCss(getComputedStyle(n.parentElement!).color) ?? t.color;
          }
        }
      }
      if (t.background) return t.background;
    }
    const tex = [...pg.latexBlocks].reverse().find((b) => at.x >= b.x && at.x <= b.x + b.width && at.y >= b.y && at.y <= b.y + b.height);
    if (tex) return tex.color ?? '#111827';
    // A pixel of a picture or of a drawn PDF page (its canvas) under the point.
    const pixel = (src: CanvasImageSource, sw: number, sh: number, u: number, v: number) => {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(src, Math.max(0, Math.min(sw - 1, u)), Math.max(0, Math.min(sh - 1, v)), 1, 1, 0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return d[3] > 20 ? `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase() : null;
    };
    for (const im of [...(pg.imageBlocks ?? [])].reverse()) {
      // In the picture's own frame (it may be turned about its centre).
      const a = (-(im.rotation ?? 0) * Math.PI) / 180, mx = im.x + im.width / 2, my = im.y + im.height / 2;
      const lx = mx + (at.x - mx) * Math.cos(a) - (at.y - my) * Math.sin(a), ly = my + (at.x - mx) * Math.sin(a) + (at.y - my) * Math.cos(a);
      if (lx < im.x || lx > im.x + im.width || ly < im.y || ly > im.y + im.height) continue;
      const img = new Image();
      img.src = im.dataUrl;
      try {
        await img.decode();
        const c = pixel(img, img.naturalWidth, img.naturalHeight, ((lx - im.x) / im.width) * img.naturalWidth, ((ly - im.y) / im.height) * img.naturalHeight);
        if (c) return c;
      } catch {
        /* the next layer */
      }
    }
    for (const cv of Array.from(document.querySelectorAll<HTMLCanvasElement>('[data-pdf-page] canvas'))) {
      const r = cv.getBoundingClientRect();
      if (!cv.width || cv.style.visibility === 'hidden' || cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;
      try {
        const c = pixel(cv, cv.width, cv.height, ((cx - r.left) / r.width) * cv.width, ((cy - r.top) / r.height) * cv.height);
        if (c) return c;
      } catch {
        /* the paper */
      }
    }
    return paperHex(slRef.current.sheets[at.index]?.paperColor ?? doc.paperColor);
  };
  colourAtRef.current = colourAt;

  /** The page at the top of the screen and the surface y there (for placing new content). */
  const visibleTopOnPage = () => {
    const at = pagePointAt(0, 0);
    return { index: at.index, y: Math.max(24, Math.min(slRef.current.height - 160, at.y)) };
  };
  const viewCentreOnPage = () => {
    const el = scrollRef.current;
    return el ? pagePointAt(el.clientWidth / 2, el.clientHeight / 2) : pagePointAt(0, 0);
  };

  const insertImage = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const max = 1600;
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * s);
        c.height = Math.round(img.height * s);
        c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
        const dataUrl = c.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.88);
        const at = visibleTopOnPage();
        const sheet = slRef.current.sheets[at.index];
        const w = Math.min(sheet.width - 160, c.width);
        const h = (w * c.height) / c.width;
        editor.commitPage(docRef.current.pages[0].id, (p) => ({
          ...p,
          imageBlocks: [...(p.imageBlocks ?? []), { id: newId('image'), x: sheet.left + (sheet.width - w) / 2, y: Math.max(24, Math.min(slRef.current.height - h - 24, at.y + 60)), width: w, height: h, dataUrl, createdAt: Date.now() }],
        }));
        setTools({ tool: 'lasso' });
        showToast('Image inserted — use the lasso to move or resize it');
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  };

  /**
   * A PDF's pages, each at its own size, between the current page and the next (the pages after
   * move down with their content). One undo step.
   */
  const insertPdf = async (file: File) => {
    const after = Math.min(currentPage, pageCount - 1);
    const token = ++busyToken.current;
    setBusy({ label: 'Inserting the PDF…' });
    try {
      if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error(`“${file.name}” is not a PDF`);
      const pdf = await importPdf(new Uint8Array(await file.arrayBuffer()), file.name, async (wrong) =>
        dialog.prompt(`${wrong ? 'Wrong password. ' : ''}“${file.name}” is protected by a password:`, '', {
          title: 'Protected PDF',
          password: true,
        })
      );
      if (token !== busyToken.current) return;
      editor.commit((d) => insertSheets(d, after + 1, pdf.sheets));
      crashLog.event('insert-pdf', { pages: pdf.pages, after: after + 1, kb: Math.round(file.size / 1024) });
      showToast(`Inserted ${pdf.pages} page${pdf.pages > 1 ? 's' : ''} after page ${after + 1}`);
      setTimeout(() => jumpToPage(after + 1), 0);
    } catch (err) {
      if (token !== busyToken.current || (err as Error).message === 'cancelled') return;
      crashLog.event('insert-pdf-failed', { message: String((err as Error).message ?? err) });
      showToast(`Couldn't insert the PDF: ${(err as Error).message ?? err}`, true);
    } finally {
      if (token === busyToken.current) setBusy(null);
    }
  };

  /**
   * PDF: each page at its own size and orientation (Android: made by the app, page by page, see
   * services/pdfExport.ts); elsewhere through the print dialog.
   */
  /** `mode`: saved or shared (the Android export menu asks for each file); missing: Settings' choice. */
  /**
   * The note as one PDF, each page at its own size, the original pages of imported PDFs laid
   * under the ink as vectors (pdfExport.ts): the PDF export and Print… (Android, iOS: canMakePdf).
   * Pages of one size in a row are printed together (one page size per print): a note is usually
   * one or a few prints instead of one per page, each of which lays the page out and starts the
   * web view's PDF printer again. Throws PrintUnusable when this device's page printer cannot be
   * used (the print dialog is used instead).
   */
  const makePdf = async (): Promise<Uint8Array> => {
    await editor.flush();
    const t0 = performance.now();
    const sheets = printedSheets(doc);
    const pages: PrintedPage[] = [];
    setBusy({ label: 'Making the PDF…' });
    // Pages showing a PDF are printed bare and the original page is laid under them.
    const sources = await loadUnderlays(sheets.flatMap((s) => (s.pdf ? [s.pdf.file] : []))).catch(() => new Map<string, PdfSource>());
    const bare = new Set(sources.keys());
    const isBare = (s: SheetBox) => !!s.pdf && bare.has(s.pdf.file);
    const html = document.documentElement;
    setPrintBare(bare);
    if (bare.size) html.classList.add('on-print-bare');
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let first = true;
    /** Shows these pages (or a calibration print of their size) in the print layout and prints them: a page for each. */
    const print = async (run: SheetBox[] | { w: number; h: number }, transparent: boolean) => {
      const size = Array.isArray(run) ? { w: run[0].width, h: run[0].height } : run;
      flushSync(() => {
        setPrintCalibration(Array.isArray(run) ? null : run);
        setPrintOnly(Array.isArray(run) ? new Set(run.map((s) => s.id)) : new Set());
        setPrintMode(true);
      });
      // Let TikZ / KaTeX lay out (longer the first time, which mounts the print layout).
      await wait(first ? 450 : 200);
      first = false;
      await pdfPrintReady();
      try {
        return await pdfOfPrintLayout(doc.title, size.w, size.h, transparent);
      } catch (err) {
        // iOS: a print formatter that cannot print without the dialog: the dialog then.
        if (printNeedsCalibration() && !/cancel/i.test(String(err))) throw new PrintUnusable(err instanceof Error ? err.message : String(err));
        throw err;
      }
    };
    /** iOS: how a print of this size is placed on its sheet (printCalibration.ts), measured once a session. */
    const calibrate = async (w: number, h: number) => {
      const key = `${w}x${h}`;
      let c = printCalibrations.get(key);
      if (!c) {
        c = await measureCalibration(await print({ w, h }, true), w, h).catch((e): Calibration => ({ ok: false, reason: String(e) }));
        printCalibrations.set(key, c);
        crashLog.event('export-calibration', { w, h, ...(c.ok ? { fix: c.fix, samePages: c.samePages } : { reason: c.reason }) });
      }
      if (!c.ok) throw new PrintUnusable(c.reason);
      return c;
    };
    // How this web view prints a bare page, found once: 'clear' (see-through, as asked), 'white'
    // (opaque white: multiplied over the PDF page, which its white leaves as it is), 'colored'
    // (its own background colour behind the page). Colored, the pages are printed on white
    // (`on-print-white`) and multiplied; only if even that comes out coloured is the PDF page
    // drawn as a picture in the printed page.
    let background: 'clear' | 'white' | 'colored' | null = null;
    let onWhite = false;
    const classify = async (bytes: Uint8Array, run: SheetBox[], done: number) => {
      const at = run.findIndex(isBare);
      const bg = await printedBackground(bytes, at + 1).catch(() => 'clear' as const);
      crashLog.event('export-page', { page: done + at + 1, background: bg, onWhite });
      return bg;
    };
    try {
      const runs: SheetBox[][] = [];
      for (const s of sheets) {
        const last = runs[runs.length - 1];
        if (last && last.length < PRINT_RUN && last[0].width === s.width && last[0].height === s.height) last.push(s);
        else runs.push([s]);
      }
      let done = 0;
      /** The printed pages of `run` (page i of `bytes`), with their PDF page under them when bare. */
      const placed = (run: SheetBox[], bytes: Uint8Array, fix: PrintFix | null): PrintedPage[] =>
        run.map((s, i) => {
          const at: PrintedPage = { bytes, index: i, ...(fix ? { fix, size: { w: s.width * 0.75, h: s.height * 0.75 } } : {}) };
          if (!isBare(s)) return at;
          const under = { file: s.pdf!.file, page: s.pdf!.page, paper: paperHex(s.paperColor) };
          return { ...at, under: background === 'white' ? { ...under, multiply: true } : under };
        });
      const queue = [...runs];
      while (queue.length) {
        const run = queue.shift()!;
        const cal = printNeedsCalibration() ? await calibrate(run[0].width, run[0].height) : null;
        if (cal && !cal.samePages && run.length > 1) {
          // Pages of one print placed differently: one page per print.
          queue.unshift(...run.map((s) => [s]));
          continue;
        }
        const fix = cal ? cal.fix : null;
        setBusy({ label: 'Making the PDF…', detail: run.length > 1 ? `Pages ${done + 1}–${done + run.length} of ${sheets.length}` : `Page ${done + 1} of ${sheets.length}` });
        const anyBare = run.some(isBare);
        if (anyBare && background === 'colored') {
          // Not even on white: the PDF drawn as a picture in the printed page.
          html.classList.remove('on-print-bare', 'on-print-white');
          flushSync(() => setPrintBare(new Set()));
          const bytes = await print(run, false);
          flushSync(() => setPrintBare(bare));
          html.classList.add('on-print-bare');
          if (onWhite) html.classList.add('on-print-white');
          pages.push(...placed(run, bytes, fix).map(({ under, ...p }) => p));
          done += run.length;
          continue;
        }
        let bytes = await print(run, anyBare);
        const count = await pdfPageCount(bytes);
        if (count !== run.length) {
          crashLog.event('export-run-split', { pages: run.length, printed: count });
          // Printed on another number of pages (something reaching past its page): one at a time.
          if (run.length > 1) {
            queue.unshift(...run.map((s) => [s]));
            continue;
          }
          if (cal || count < 1) throw new PrintUnusable(`a page printed on ${count} sheets`);
        }
        if (anyBare && !background) {
          background = await classify(bytes, run, done);
          if (background === 'colored') {
            onWhite = true;
            html.classList.add('on-print-white');
            bytes = await print(run, false);
            background = await classify(bytes, run, done);
            if (background === 'clear') background = 'white';
            if (background === 'colored') {
              queue.unshift(run);
              continue;
            }
          }
        }
        pages.push(...placed(run, bytes, fix));
        done += run.length;
      }
      const pdf = await joinPdfPages(pages, doc.title, sources);
      const printKB = [...new Set(pages.map((p) => p.bytes))].map((b) => Math.round(b.length / 1024));
      crashLog.event('export', { kind: 'pdf', pages: sheets.length, prints: printKB.length, printKB, kb: Math.round(pdf.length / 1024), ms: Math.round(performance.now() - t0) });
      return pdf;
    } finally {
      pages.length = 0;
      html.classList.remove('on-print-bare', 'on-print-white');
      setPrintMode(false);
      setPrintOnly(null);
      setPrintCalibration(null);
      setPrintBare(new Set());
      setBusy(null);
    }
  };

  /** `mode`: saved or shared (the Android export menu asks for each file); missing: Settings' choice. */
  const exportPdf = async (mode?: ExportMode) => {
    if (!canMakePdf()) return printNote();
    setExportOpen(false);
    let pdf: Uint8Array;
    try {
      pdf = await makePdf();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PrintUnusable) {
        // This device's page printer cannot be used: the print dialog ("Save to Files") instead.
        crashLog.event('export-unusable', { reason: msg });
        pdfPrintingFailed();
        return printWithDialog();
      }
      if (!/cancel/i.test(msg)) showToast(`PDF export failed (${msg}). Use Print… instead.`, true);
      return;
    }
    try {
      const where = await exportFile(`${baseName(doc)}.pdf`, new Blob([pdf as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), mode);
      crashLog.event('export-saved', { kind: 'pdf', saved: !!where, mode: mode ?? 'setting' });
      if (where) showToast(where);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) showToast(`Saving the PDF failed (${msg})`, true);
    }
  };

  /** Print…: the same PDF as the export (vectors, the original PDF pages) to the print dialog. */
  const printNote = async () => {
    setExportOpen(false);
    if (canMakePdf()) {
      try {
        await printPdfDocument(doc.title, await makePdf());
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/cancel/i.test(msg)) return;
        crashLog.event('print-pdf-failed', { reason: msg });
        if (err instanceof PrintUnusable) pdfPrintingFailed();
      }
    }
    return printWithDialog();
  };

  /** The print dialog printing the print layout itself (browsers; a device whose page printer failed). */
  const printWithDialog = async () => {
    await editor.flush();
    flushSync(() => setPrintMode(true));
    // Let TikZ/KaTeX layout settle before handing the view to the print system, and the PDF pages draw.
    const pdfPages = doc.sheets.some((s) => s.pdf);
    if (pdfPages) setBusy({ label: 'Preparing the PDF pages…' });
    await new Promise((r) => setTimeout(r, 400));
    await pdfPrintReady();
    if (pdfPages) setBusy(null);
    try {
      await printDocument(doc.title);
    } catch (err) {
      showToast(`Print failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setTimeout(() => setPrintMode(false), 500);
    }
  };

  // ------------------------------------------------------------------------- render
  const { contentWidth } = layout;
  // Under the on-screen keyboard: room to bring the note's last lines above it.
  const totalHeight = layout.totalHeight + (editingText ? keyboard / zoom : 0);
  rustLayoutRef.current.contentHeight = totalHeight;
  const printed = printMode ? printedSheets(doc).filter((s) => !printOnly || printOnly.has(s.id)) : [];
  const selectionHasInk = selStrokes.some((s) => s.tool === 'pen');

  const goHome = async () => {
    saveView();
    await editor.flush();
    onBack();
  };
  // The device's back (backStack.ts): the note last, as the back button at the top left; before it
  // a running conversion, the selection and the pages panel (dialogs and popovers register themselves).
  useBack(true, () => void goHome());
  useBack(pagesOpen, () => setPagesOpen(false));
  useBack(zenMode, () => setZenMode(false));
  useBack(!!selection, () => setSelectionState(null));
  useBack(!!busy, cancelConversion);

  return (
    // --pages-w: the room the pages panel takes beside the note (Toolbar: the bars keep clear of it).
    <div className={`h-full flex flex-col overflow-hidden ${pagesOpen ? 'md:[--pages-w:18.75rem]' : ''}`}>
      {/* Zen mode hides the bars (shown on hover only, which a tablet has not): its own way out. */}
      {zenMode && (
        <button
          onClick={() => setZenMode(false)}
          data-cutout-clear
          data-no-pan
          data-viewport-hole
          className="fixed z-50 top-[calc(0.75rem+var(--sa-top))] right-[calc(0.75rem+var(--sa-right))] flex items-center gap-1.5 min-h-[36px] rounded-full bg-black/55 text-white text-[13px] font-semibold px-3.5 active:scale-95 transition pop-enter"
          title="Exit zen mode (Tab)"
        >
          <EyeOff className="w-4 h-4" strokeWidth={1.75} /> Exit zen mode
        </button>
      )}
      <PencilTip tools={tools} />
      {pencilAt && (
        <PencilPalette at={pencilAt} tools={tools} setTools={setTools} onUndo={editor.undo} onRedo={editor.redo} canUndo={editor.canUndo} canRedo={editor.canRedo} onClose={closePencil} />
      )}
      <div data-bars-hidden={zenMode || undefined} className={`transition-opacity duration-300 ${zenMode ? 'opacity-0 pointer-events-none hover:opacity-100 hover:pointer-events-auto' : 'opacity-100'}`}>
        <MemoizedToolbar
          tools={tools}
          setTools={setTools}
          canUndo={editor.canUndo}
          canRedo={editor.canRedo}
          onUndo={editor.undo}
          onRedo={editor.redo}
          title={doc.title}
          setTitle={(title) => editor.commit((d) => ({ ...d, title }))}
          paper={{ paperStyle: doc.paperStyle, paperColor: doc.paperColor, patternColor: doc.patternColor ?? null, size: doc.pageSize ?? 'letter', orientation: doc.orientation ?? 'portrait' }}
          setPaper={(patch: SetupPatch) => editor.commit((d) => setNotePaper(d, patch))}
          pagesOpen={pagesOpen}
          onTogglePages={() => setPagesOpen(!pagesOpen)}
          onBack={goHome}
          onConvertPage={convertPage}
          onExport={() => setExportOpen(true)}
          onSettings={onOpenSettings}
          onDuplicatePage={() => duplicatePagesOf(currentIds())}
          pageBookmarked={!!curSheet.bookmarked}
          onToggleBookmark={() => bookmarkPages(currentIds(), !curSheet.bookmarked)}
          onDeletePage={() => deletePagesOf(currentIds(), true)}
          onInsertLatex={insertLatexManually}
          onInsertImage={insertImage}
          onInsertPdf={(f) => void insertPdf(f)}
          onPaste={clipboard ? paste : undefined}
          currentPage={currentPage + 1}
          totalPages={pageCount}
          audioSlot={<AudioRecorder noteId={doc.id} onError={(m) => showToast(m, true)} />}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          zenMode={zenMode}
          onToggleZen={() => setZenMode((z) => !z)}
          dock={dock}
          onDock={setDock}
          onOpenMirror={() => setMirrorOpen(true)}
          isMirrorActive={isMirrorActive}
          onCastStatus={castStatus}
          openPaperSignal={paperSignal}
          cleanPresentation={cleanPresentation}
          onToggleCleanPresentation={setCleanPresentation}
          adaptDarkPaper={settings.adaptDarkPaper}
          onToggleAdaptDarkPaper={(adapt) => setSettings({ ...settings, adaptDarkPaper: adapt })}
        />
      </div>

      <div className="relative flex-1 flex min-h-0">
        <div className="relative flex-1 min-w-0">
          {/* The text box being edited: dynamic smart anchoring above or below the block */}
          {editingText && (
            <AnchoredTextFormatBar
              block={editingText}
              onChange={(patch) =>
                editor.commitPage(surface.id, (p) => ({
                  ...p,
                  textBlocks: (p.textBlocks ?? []).map((x) => (x.id === editingText.id ? { ...x, ...patch } : x)),
                }))
              }
              reveal={(px) => {
                const v = viewState();
                if (v) scrollToY(v.cy + px / v.zoom, true);
              }}
            />
          )}
          <div
            ref={scrollRefCallback}
            onScroll={onScroll}
            className={`absolute inset-0 overflow-auto note-scroll ${nativeCanvasFor(note) ? 'bg-transparent dark:bg-transparent on-native-canvas-active' : 'bg-ui-desk dark:bg-ui-desk'}`}
            style={{ touchAction: 'pan-x pan-y', overscrollBehavior: 'contain' }}
          >
            <div ref={outerRef} data-note-content style={{ width: contentWidth * zoom, height: totalHeight * zoom, margin: '0 auto', position: 'relative' }}>
              <div style={{ width: contentWidth, height: totalHeight, transform: `scale(${zoom})`, transformOrigin: '0 0', position: 'relative' }}>
                <div style={{ position: 'absolute', left: PAD, top }}>
                  <CanvasPage
                    page={surface}
                    layout={sl}
                    tools={tools}
                    zoom={zoom}
                    editor={editor.ops}
                    gestures={gestures}
                    selection={selection?.pageId === surface.id ? selection : null}
                    setSelection={setSelection}
                    selectedBlockId={selectedBlockId}
                    setSelectedBlockId={setSelectedBlockId}
                    editingTextId={editingTextId}
                    setEditingTextId={setEditingTextId}
                    onEditLatex={onEditLatex}
                    printMode={false}
                    nativeCanvas={nativeCanvasFor(note)}
                    onBlocksNative={setBlocksNative}
                    adaptDarkPaper={adaptDarkPaper}
                    scrollRoot={scrollEl}
                  />
                </div>
                <div className="absolute left-0 right-0 flex justify-center pointer-events-none" style={{ top: layout.bottom + 28 }}>
                  <div className="flex items-center gap-1.5 text-[13px] font-medium text-gray-400 dark:text-gray-500">
                    <Plus className="w-4 h-4" /> Pull up to add a page
                  </div>
                </div>
              </div>
            </div>
          </div>
          <PullIndicator bind={bindPull} />

          {/* Page indicator and zoom */}
          <div
            data-cutout-clear
            className="absolute right-[calc(0.75rem+var(--sa-right))] z-30 flex items-center gap-1.5"
            style={{ bottom: `calc(${(!selection && clipboard && tools.tool === 'lasso' ? 84 : 14) + dockLift}px + var(--sa-bottom))` }}
            data-no-pan
            data-viewport-hole
          >
            <div ref={zoomPill} data-glass className="glass-pill flex items-center rounded-full text-gray-700 dark:text-gray-200 text-[14px] font-semibold tabular-nums overflow-hidden">
              <button onClick={() => zoomBy(0.8)} className="hidden sm:flex px-3.5 h-11 items-center hover:bg-black/5 dark:hover:bg-white/10" title="Zoom out (⌘−)">
                <Minus className="w-4 h-4" />
              </button>
              <button
                onClick={toggleFit}
                className="flex items-center gap-1.5 px-3 h-11 hover:bg-black/5 dark:hover:bg-white/10"
                title={fitMode === 'width' ? 'Fit the whole page' : 'Fit the page width (⌘0)'}
              >
                {fitMode === 'width' ? <Maximize className="w-4 h-4" /> : <MoveHorizontal className="w-4 h-4" />}
                <ZoomFigure />
              </button>
              <button onClick={() => zoomBy(1.25)} disabled={zoom >= MAX_ZOOM - 1e-3} className="hidden sm:flex px-3.5 h-11 items-center hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40" title="Zoom in (⌘+)">
                <Plus className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
        {pages.shown && (
          <>
            {/* Narrow screens: the panel covers the page; a tap beside it closes it. */}
            <div className={`md:hidden absolute inset-0 z-30 bg-black/25 ${pages.leaving ? 'scrim-leave' : 'scrim-enter'}`} onClick={() => setPagesOpen(false)} data-no-pan />
            <div className={`absolute right-0 z-40 h-full ${pages.leaving ? '' : 'md:relative'}`}>
              <PageManager
                leaving={pages.leaving}
                doc={doc}
                layout={sl}
                currentPage={Math.min(currentPage, pageCount - 1)}
                selected={selectedPages}
                setSelected={setSelectedPages}
                onJump={jumpToPage}
                onMove={(ids, to) => editor.commit((d) => moveSheets(d, ids, to))}
                onDelete={(ids) => deletePagesOf(ids)}
                onDuplicate={duplicatePagesOf}
                onCopy={copyPagesOf}
                onCut={cutPagesOf}
                onPaste={pastePages}
                canPaste={!!pageClipboard}
                onSetup={(ids, patch) => editor.commit((d) => setSheetsSetup(d, ids, patch))}
                onBookmark={bookmarkPages}
                onAddPage={addPage}
                onClose={() => setPagesOpen(false)}
              />
            </div>
          </>
        )}
      </div>

      {/* Paste (lasso tool, something copied, nothing selected) */}
      {!selection && clipboard && tools.tool === 'lasso' && (
        <div className="fixed left-0 right-0 z-40 flex justify-center px-3 pointer-events-none" style={{ bottom: `calc(${16 + dockLift}px + var(--sa-bottom))` }} data-no-pan>
          <button onClick={paste} className="pointer-events-auto flex items-center gap-2 glass-pill text-gray-900 dark:text-gray-100 rounded-3xl px-4 py-2.5 text-sm font-semibold active:scale-95 transition pop-enter" title="Paste the copied items here">
            <ClipboardPaste className="w-5 h-5 text-blue-600 dark:text-blue-400" strokeWidth={1.75} /> Paste
          </button>
        </div>
      )}

      {/* Selection action bar: floats by the selection (SelectionBar.tsx). */}
      {selection && (
        <SelectionBar
          hasInk={selectionHasInk}
          gestures={gestures}
          scroller={scrollEl}
          selectionKey={selection}
          actions={{
            convert: convertSelection,
            vectorize: vectorizeSelection,
            snap: snapSelection,
            recolor: recolorSelection,
            restyle: restyleSelection,
            fill: fillSelection,
            toggleArrow: toggleArrowSelection,
            cut: cutSelection,
            copy: copySelectionToClipboard,
            exportSvg: () => setSelExportOpen(true),
            duplicate: duplicateSelection,
            remove: deleteSelection,
            done: () => setSelectionState(null),
          }}
        />
      )}

      {busy && (
        <div className="fixed inset-0 bg-black/35 z-50 flex items-center justify-center" data-no-pan data-viewport-hole>
          <div className="bg-white dark:bg-ui-panel px-6 py-5 rounded-3xl shadow-2xl flex flex-col items-center text-gray-900 dark:text-gray-100 max-w-xs text-center">
            <Loader2 className="w-7 h-7 text-blue-600 animate-spin mb-2" />
            <div className="font-bold text-sm">{busy.label}</div>
            {busy.detail && <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">{busy.detail}</div>}
            <button
              className="mt-3 text-xs text-blue-600"
              onClick={cancelConversion}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed top-24 left-1/2 -translate-x-1/2 z-[70] max-w-[92vw]" data-no-pan>
          <div className={`px-4 py-2.5 rounded-2xl shadow-xl text-sm flex items-start gap-2 ${toast.error ? 'bg-red-600 text-white' : 'bg-gray-900 text-white'}`} onClick={() => setToast(null)}>
            {toast.error && <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />}
            <span>{toast.msg}</span>
          </div>
        </div>
      )}

      <LatexModal
        state={modal}
        onClose={() => {
          setModal(null);
          setTarget(null);
        }}
        onInsert={onModalInsert}
        onRetry={target?.kind === 'insert' ? () => {
          const t = target;
          setModal(null);
          void runConversion(t);
        } : undefined}
      />

      {printMode &&
        createPortal(
          <div className="on-print-root">
            {/* Each page cut from the surface, on its own sheet at its own size (named @page rules).
                The names are CSS identifiers: an imported page's size has decimals (A4: 793.71 px
                wide), and a name with a dot dropped its rule, so the page was printed at the default
                Letter size and fitted into its own: the ink came out smaller and lower than the PDF. */}
            <style>
              {[...new Set([...printed.map((x) => `${x.width}x${x.height}`), ...(printCalibration ? [`${printCalibration.w}x${printCalibration.h}`] : [])])]
                .map((k) => {
                  const [w, h] = k.split('x').map(Number);
                  return `@page ${printPageName(w, h)} { size: ${w}px ${h}px; margin: 0; }`;
                })
                .join('\n')}
            </style>
            {printCalibration &&
              [0, 1].map((i) => (
                <div key={`cal${i}`} className="on-print-page relative" style={{ width: printCalibration.w, height: printCalibration.h, page: printPageName(printCalibration.w, printCalibration.h) } as React.CSSProperties}>
                  {calibrationMarks(printCalibration.w, printCalibration.h).map(([x, y]) => (
                    <div key={`${x},${y}`} className="absolute" style={{ left: x - CALIBRATION_MARK / 2, top: y - CALIBRATION_MARK / 2, width: CALIBRATION_MARK, height: CALIBRATION_MARK, background: '#000', printColorAdjust: 'exact', WebkitPrintColorAdjust: 'exact' } as React.CSSProperties} />
                  ))}
                </div>
              ))}
            {printed.map((s) => (
              <div key={s.id} className="on-print-page" style={{ width: s.width, height: s.height, page: printPageName(s.width, s.height) } as React.CSSProperties}>
                <div style={{ transform: `translate(${-s.left}px, ${-s.top}px)` }}>
                  <CanvasPage
                    page={sheetSlice(surface, s)}
                    layout={sl}
                    tools={tools}
                    zoom={1}
                    editor={editor.ops}
                    gestures={gestures}
                    selection={null}
                    setSelection={() => undefined}
                    selectedBlockId={null}
                    setSelectedBlockId={() => undefined}
                    editingTextId={null}
                    setEditingTextId={() => undefined}
                    onEditLatex={() => undefined}
                    printMode
                    printSheet={s.id}
                    printBare={!!s.pdf && printBare.has(s.pdf.file)}
                    scrollRoot={null}
                  />
                </div>
              </div>
            ))}
          </div>,
          document.body
        )}

      <ExportModal isOpen={exportOpen} onClose={() => setExportOpen(false)} document={doc} settings={settings} onPdf={exportPdf} onPrint={printNote} onError={(m) => showToast(m, true)} />
      <SelectionExportModal
        isOpen={selExportOpen && !!selection && !!selPage}
        onClose={() => setSelExportOpen(false)}
        name={`${baseName(doc)} selection`}
        count={selection ? selection.strokeIds.length + selection.latexIds.length + selection.textIds.length + selection.imageIds.length : 0}
        make={async () => {
          const sel = selection!;
          // The paper and default ink of the page under the selection (highlighters, formulas without a colour).
          const sheet = slRef.current.sheets[sheetIndexAt(slRef.current, sel.bounds.y + sel.bounds.height / 2)];
          const paper = paperHex(sheet?.paperColor ?? doc.paperColor);
          const svg = await selectionSvg(selPage!, sel, paper, paperIsDark(sheet?.paperColor ?? doc.paperColor) ? '#F3F4F6' : '#111827');
          crashLog.event('export', { kind: 'selection-svg', items: sel.strokeIds.length + sel.latexIds.length + sel.textIds.length + sel.imageIds.length, kb: Math.round(svg.length / 1024) });
          return svg;
        }}
        onDone={(m) => showToast(m)}
        onError={(m) => showToast(m, true)}
      />

      <CommandPalette
        isOpen={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onSelectTool={(t) => setTools({ tool: t })}
        onAddPage={addPage}
        onZoomFit={toggleFit}
        onToggleTheme={() => {
          const next = settings.theme === 'light' ? 'dark' : settings.theme === 'dark' ? 'oled' : 'light';
          setSettings({ ...settings, theme: next });
        }}
        isDarkTheme={settings.theme === 'dark' || settings.theme === 'midnight' || settings.theme === 'oled'}
        onOpenMirror={() => setMirrorOpen(true)}
        onExportPdf={() => setExportOpen(true)}
        onConvertAi={convertPage}
        onInsertLatex={insertLatexManually}
        onInsertImage={() => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = 'image/*';
          input.onchange = (e) => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (file) insertImage(file);
          };
          input.click();
        }}
        onToggleZen={() => setZenMode((z) => !z)}
        onOpenPaper={() => setPaperSignal((n) => n + 1)}
      />

      {mirrorOpen && (
        // Opened from the command palette (the bar's Cast button has its own popover): the same
        // glass panel under the top bar, closed by a tap outside it or the device's back.
        <div
          className="fixed inset-0 z-50 flex items-start justify-end px-[calc(0.75rem+var(--sa-right))] pt-[calc(4.25rem+var(--sa-top))]"
          onPointerDown={(e) => { if (e.target === e.currentTarget) setMirrorOpen(false); }}
          data-no-pan
          data-viewport-hole
        >
          <div data-ui-panel className="glass-panel rounded-3xl p-4 shadow-2xl w-80 max-w-[calc(100vw-24px)] max-h-[calc(100dvh-6rem)] overflow-y-auto no-scrollbar overscroll-contain pop-enter">
            <MirrorPopover
              onStatus={castStatus}
              cleanPresentation={cleanPresentation}
              onToggleCleanPresentation={setCleanPresentation}
            />
          </div>
        </div>
      )}
    </div>
  );
};

