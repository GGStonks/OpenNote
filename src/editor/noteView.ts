import { NoteDocument } from '../types';
import { safeInsets } from '../components/onScreen';
import { SheetBox, surfaceLayout } from './sheets';
import type { SavedView } from './useViewport';
import { FIT_MARGIN, fitWidthZoom } from './viewportMath';

/** Margin around the surface (content px). */
export const PAD = 8;
/** The screen's top the bars take (Toolbar: 12 px from the edge, 58 high, and air), above the safe area. */
export const BAR_ROOM = 78;
/** Whether the pages panel stands open beside the notes (this device), and the room it takes. */
export const PAGES_KEY = 'opennote_pages_panel';
const PAGES_W = 300;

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
export function savedNoteView(id: string): SavedView | null {
  return readViews()[id] ?? null;
}
export function saveNoteView(id: string, v: SavedView): void {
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

/**
 * The content's room above the first page (content px), so that a note opens with its top line clear
 * of the bars: their height at the fit zoom.
 */
export const roomAbove = (first: SheetBox): number => (safeInsets().top + BAR_ROOM) / Math.max(0.2, (window.innerWidth - 2 * FIT_MARGIN) / first.width);

/** A page of a note where the editor shows it (screen px). */
export interface PlacedSheet {
  sheet: SheetBox;
  x: number;
  y: number;
  w: number;
  h: number;
}
/** The pages a note opens on: those in view, the one most of the view is of, and the zoom. */
export interface PlacedView {
  zoom: number;
  sheets: PlacedSheet[];
  main: PlacedSheet;
}

/** Where the editor will show `note` as it opens: as it was left, else its first page at the top. */
export function placedView(note: NoteDocument): PlacedView | null {
  if (!note.pages[0] || !note.sheets?.length) return null;
  const { sheets } = surfaceLayout(note), H = window.innerHeight, top = roomAbove(sheets[0]);
  let panel = false;
  try {
    panel = localStorage.getItem(PAGES_KEY) === '1' && window.innerWidth >= 768;
  } catch {
    /* no storage: closed */
  }
  const W = window.innerWidth - (panel ? PAGES_W : 0);
  const v: SavedView = savedNoteView(note.id) ?? { zoom: 1, cx: 0, cy: 0, fit: 'width' };
  const place = (zoom: number, cx: number) =>
    sheets
      .map((sheet) => ({ sheet, x: (PAD + sheet.left - cx) * zoom, y: (top + sheet.top - v.cy) * zoom, w: sheet.width * zoom, h: sheet.height * zoom }))
      .filter((p) => p.y < H && p.y + p.h > 0 && p.x < W && p.x + p.w > 0);
  const seen = (p: PlacedSheet) => (Math.min(H, p.y + p.h) - Math.max(0, p.y)) * (Math.min(W, p.x + p.w) - Math.max(0, p.x));
  const most = (l: PlacedSheet[]) => l.reduce<PlacedSheet | null>((a, b) => (a && seen(a) >= seen(b) ? a : b), null);
  let zoom = v.zoom, cx = v.cx;
  if (v.fit === 'width') {
    // Fitted again as it opens: the screen may have another width by now.
    const s = most(place(zoom, cx))?.sheet ?? sheets[0];
    zoom = fitWidthZoom(W, s.width);
    cx = PAD + s.left - FIT_MARGIN / zoom;
  }
  const shown = place(zoom, cx), main = most(shown);
  return main && { zoom, sheets: shown, main };
}
