import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { NoteDocument } from '../types';
import { placedView, type PlacedSheet } from '../editor/noteView';
import { hasNativeCanvas } from '../platform';
import { rustGetCanvasStats } from '../services/rustCore';
import { keepView } from '../services/thumbCache';
import { reducedMotion } from './elastic';
import { NoteView } from './NoteThumb';

/**
 * A note opens out of its card and goes back into it, as iOS zooms from an item to its content. What
 * grows is the note as it was left: the very pages, place and zoom the editor is about to show, the
 * ink drawn when it was left (thumbCache `keepView`); the card's own picture, its first page, is gone
 * from it in the first moments. The editor then takes over a picture of itself, with nothing to see.
 * Transforms and opacity only: the compositor runs them, so they stay smooth while the note opens
 * (the page's thread busy with it) and hide that time.
 */
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const GROW_MS = 380;
const SHRINK_MS = 340;
const FADE_MS = 120;
/** The ink not on the screen by then (from the tap): the page is shown as it is. */
const LATEST_MS = 1200;
/** The canvas has drawn the view the editor put the note at by then (from `NOTE_PLACED`), or says what it lacks. */
const DRAWN_MS = 60;

/** The editor has put the note where it was left (window event). */
export const NOTE_PLACED = 'opennote:notePlaced';

let uncover: (() => void) | null = null;
/** The note that grew out of its card: only that one goes back into it. */
let grown = false;
/** A note on its way: a second tap opens no other. */
let opening = false;

/** The transform laying a card's picture, at `r`, over the page the note shows. */
const overPage = (r: DOMRect, p: PlacedSheet) => `translate(${p.x - r.left}px, ${p.y - r.top}px) scale(${p.w / r.width})`;

/** Opens `note`: its page grows out of `card` (its sheet in the library), `open` puts the editor under it. */
export async function growFrom(card: HTMLElement | null, note: NoteDocument | undefined, open: () => void): Promise<void> {
  if (opening) return;
  uncover?.();
  grown = false;
  const placed = note && !reducedMotion() ? placedView(note) : null;
  if (!note || !placed) return open();
  const r = card?.getBoundingClientRect(), p = placed.main;
  opening = true;
  grown = !!r?.width;
  // Under the editor's bars, over all else: they are there as soon as the editor is.
  const root = document.createElement('div'), desk = document.createElement('div'), stage = document.createElement('div');
  root.dataset.noteZoom = '';
  root.className = 'fixed inset-0 z-[25] overflow-hidden pointer-events-none';
  desk.className = 'absolute inset-0 bg-ui-desk';
  stage.className = 'absolute inset-0';
  root.append(desk, stage);
  const pages = createRoot(stage);
  flushSync(() => pages.render(createElement(NoteView, { note, sheets: placed.sheets })));
  document.body.append(root);
  const gone = (uncover = () => {
    root.remove();
    if (uncover === gone) uncover = null;
    // Not while React renders (a note left at once).
    setTimeout(() => pages.unmount());
  });
  const grow = { duration: GROW_MS, easing: EASE, fill: 'both' } as const;
  desk.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out', fill: 'both' });
  if (card && r?.width) {
    const k = r.width / p.w;
    stage.style.transformOrigin = '0 0';
    stage.animate([{ transform: `translate(${r.left - p.x * k}px, ${r.top - p.y * k}px) scale(${k})` }, { transform: 'none' }], grow);
    stage.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 50, easing: 'linear', fill: 'both' });
    const sheet = card.cloneNode(true) as HTMLElement;
    Object.assign(sheet.style, { position: 'absolute', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: '0', transformOrigin: '0 0' });
    root.append(sheet);
    sheet.animate([{ transform: 'none' }, { transform: overPage(r, p) }], grow);
    sheet.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, easing: 'ease-in', fill: 'both' });
  } else {
    stage.animate([{ transform: 'scale(0.94)', opacity: 0 }, { opacity: 1, offset: 0.4 }, { transform: 'none', opacity: 1 }], grow);
  }
  const t0 = performance.now();
  let placedAt = 0;
  window.addEventListener(NOTE_PLACED, () => (placedAt = performance.now()), { once: true });
  // Started on the compositor before the note takes the page's thread.
  await frames(2);
  open();
  opening = false;
  while (performance.now() - t0 < LATEST_MS && uncover === gone) {
    const now = performance.now();
    if (now - t0 >= GROW_MS - 40 && placedAt && now - placedAt > DRAWN_MS && (!hasNativeCanvas() || (await inkShown()))) break;
    await new Promise((f) => setTimeout(f, 16));
  }
  if (uncover === gone) root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: 'ease-out', fill: 'both' }).onfinish = gone;
}

/** The library is back (laid out, not shown yet): the note's page shrinks into its card. */
export function shrinkInto(library: HTMLElement, note: NoteDocument): void {
  uncover?.();
  if (hasNativeCanvas()) void keepView(note);
  if (reducedMotion()) return;
  library.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
  const from = grown ? placedView(note)?.main : null;
  if (!from) return;
  const card = library.querySelector<HTMLElement>(`[data-note-card="${CSS.escape(note.id)}"]`);
  const sheet = card?.querySelector<HTMLElement>('.note-sheet');
  const r = sheet?.getBoundingClientRect();
  if (!sheet || !r?.width || r.bottom < 0 || r.top > window.innerHeight) return;
  // Fixed where it lies: over the list's edges, the header and the sidebar, which would cut it. By
  // its foot: it stands on its title's line, and its height settles once its width is measured.
  const was = sheet.style.cssText;
  Object.assign(sheet.style, { position: 'fixed', left: `${r.left}px`, bottom: `${window.innerHeight - r.bottom}px`, width: `${r.width}px`, zIndex: '60', transformOrigin: '0 0' });
  sheet.animate([{ transform: overPage(r, from) }, { transform: 'none' }], { duration: SHRINK_MS, easing: EASE }).onfinish = () => {
    sheet.style.cssText = was;
  };
}

/** Whether the native canvas shows all that is in view. */
async function inkShown(): Promise<boolean> {
  const pages = (await rustGetCanvasStats())?.pages as { shown?: boolean; inkCompleteMs?: number } | undefined;
  // An older library does not say (a web update).
  return pages?.shown ?? !!pages?.inkCompleteMs;
}

async function frames(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((f) => requestAnimationFrame(f));
}
