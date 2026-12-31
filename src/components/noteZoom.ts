import { FIT_MARGIN } from '../editor/viewportMath';
import { hasNativeCanvas } from '../platform';
import { rustGetCanvasStats } from '../services/rustCore';
import { reducedMotion } from './elastic';
import { safeInsets } from './onScreen';

/**
 * A note opens out of its card and goes back into it, as iOS zooms from an item to its content.
 * Transforms and opacity only: the compositor runs them, so they stay smooth while the note opens
 * (the page's thread busy with it) and hide that time.
 */
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
const GROW_MS = 380;
const SHRINK_MS = 340;
const FADE_MS = 160;
/** The ink not on the screen by then (from the tap): the page is shown as it is. */
const LATEST_MS = 1200;
/** Where the editor puts a note's first page at the fit zoom, below the safe area (Editor's BAR_ROOM). */
const PAGE_TOP = 78;

let cover: HTMLElement | null = null;
/** The note that grew out of its card: only that one goes back into it. */
let grown = false;
/** A note on its way: a second tap opens no other. */
let opening = false;

/** The transform laying `r` over the page's place in the editor. */
function overPage(r: DOMRect): string {
  const s = (window.innerWidth - 2 * FIT_MARGIN) / r.width;
  return `translate(${FIT_MARGIN - r.left}px, ${safeInsets().top + PAGE_TOP - r.top}px) scale(${s})`;
}

const uncover = () => {
  cover?.remove();
  cover = null;
};

/** Opens a note: `card` (its sheet in the library) grows into the page, `open` puts the note under it. */
export async function growFrom(card: HTMLElement | null, open: () => void): Promise<void> {
  if (opening) return;
  uncover();
  grown = false;
  const r = card?.getBoundingClientRect();
  if (!card || !r?.width || reducedMotion()) return open();
  grown = opening = true;
  const inkedBefore = hasNativeCanvas() ? await inked() : null;
  const root = (cover = document.createElement('div'));
  root.dataset.noteZoom = '';
  root.className = 'fixed inset-0 z-[60] overflow-hidden pointer-events-none';
  const desk = document.createElement('div');
  desk.className = 'absolute inset-0 bg-ui-desk';
  const sheet = card.cloneNode(true) as HTMLElement;
  Object.assign(sheet.style, { position: 'absolute', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: '0', transformOrigin: '0 0' });
  root.append(desk, sheet);
  document.body.append(root);
  desk.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out', fill: 'both' });
  sheet.animate([{ transform: 'none' }, { transform: overPage(r) }], { duration: GROW_MS, easing: EASE, fill: 'both' });
  const t0 = performance.now();
  // Started on the compositor before the note takes the page's thread.
  await frames(2);
  open();
  opening = false;
  await frames(2);
  while (performance.now() - t0 < LATEST_MS && cover === root) {
    if (performance.now() - t0 >= GROW_MS - FADE_MS / 2 && (inkedBefore === null || (await inked()) !== inkedBefore)) break;
    await new Promise((f) => setTimeout(f, 24));
  }
  if (cover !== root) return;
  root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: 'ease-out', fill: 'both' }).onfinish = () => {
    if (cover === root) uncover();
  };
}

/** The library is back (laid out, not shown yet): the note's page shrinks into its card. */
export function shrinkInto(library: HTMLElement, noteId: string): void {
  uncover();
  if (reducedMotion()) return;
  library.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
  if (!grown) return;
  const card = library.querySelector<HTMLElement>(`[data-note-card="${CSS.escape(noteId)}"]`);
  const sheet = card?.querySelector<HTMLElement>('.note-sheet');
  const r = sheet?.getBoundingClientRect();
  if (!sheet || !r?.width || r.bottom < 0 || r.top > window.innerHeight) return;
  // Fixed where it lies: over the list's edges, the header and the sidebar, which would cut it. By
  // its foot: it stands on its title's line, and its height settles once its width is measured.
  const was = sheet.style.cssText;
  Object.assign(sheet.style, { position: 'fixed', left: `${r.left}px`, bottom: `${window.innerHeight - r.bottom}px`, width: `${r.width}px`, zIndex: '60', transformOrigin: '0 0' });
  sheet.animate([{ transform: overPage(r) }, { transform: 'none' }], { duration: SHRINK_MS, easing: EASE }).onfinish = () => {
    sheet.style.cssText = was;
  };
}

/** When the native canvas last came to have all the pages in view drawn. */
async function inked(): Promise<number> {
  const pages = (await rustGetCanvasStats())?.pages as { inkCompleteMs?: number } | undefined;
  return pages?.inkCompleteMs ?? 0;
}

async function frames(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((f) => requestAnimationFrame(f));
}
