import { Stroke } from '../types';
import { paintStrokeFill, paintStrokeInk } from '../ink/strokeRenderer';
import { StoredThumb, getAllThumbs, putThumb } from '../storage/db';
import { frameRate } from './frameRate';
import { InkView, itemKey, rustInkPicture } from './rustCore';

/**
 * Library thumbnails as images. Drawing each card's first page from its strokes when the library
 * opened (every stroke through the ink engine, for every note) held the home screen up for
 * seconds on a large library. A card's ink is now drawn once into an image, stored with the note's
 * updatedAt, and shown from there; a missing or out-of-date one is drawn in the background, a slice
 * per frame, one at a time (the cards nearest the screen first), and the out-of-date image shown
 * meanwhile.
 */

/**
 * The ink's look (widths, smoothing): a thumbnail drawn with another look is out of date even if
 * its note is not, so a change of look (2.9.0, 2.9.3: inkWidth.ts) redraws them in the background.
 */
export const INK_LOOK = 5;

/** Width (px) a thumbnail's page is drawn at: sharp on the widest cards at 2x. */
export const THUMB_PAGE_PX = 640;

let thumbs: Map<string, StoredThumb> | null = null;
let loading: Promise<Map<string, StoredThumb>> | null = null;

export function loadThumbs(): Promise<Map<string, StoredThumb>> {
  if (thumbs) return Promise.resolve(thumbs);
  loading ??= getAllThumbs()
    .catch(() => [] as StoredThumb[])
    .then((all) => (thumbs = new Map(all.map((t) => [t.id, t]))));
  return loading;
}

export function cachedThumb(id: string): StoredThumb | undefined {
  return thumbs?.get(id);
}

interface Job {
  id: string;
  run: () => Promise<void>;
  cancelled: boolean;
}
const queue: Job[] = [];
let running = false;

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const job = queue.shift()!;
      if (!job.cancelled) await job.run();
    }
  } finally {
    running = false;
  }
}

const nextSlice = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Draws `strokes` into a picture: by Rust off the main thread, else here a slice at a time, in
 * drawStrokes' order (highlighters, fills, ink); null if cancelled.
 */
async function drawInk(strokes: Stroke[], view: InkView, job: Job): Promise<Blob | null> {
  const made = await rustInkPicture(strokes, view);
  if (made || job.cancelled) return job.cancelled ? null : made;
  const c = document.createElement('canvas');
  c.width = view.width;
  c.height = view.height;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const k = view.scale;
  ctx.setTransform(k, 0, 0, k, -view.x * k, -view.y * k);
  const passes: [(s: Stroke) => boolean, (s: Stroke) => void][] = [
    [(s) => s.tool === 'highlighter', (s) => paintStrokeInk(ctx, s)],
    [(s) => s.tool !== 'highlighter' && !!s.fill && s.fill !== 'none', (s) => paintStrokeFill(ctx, s)],
    [(s) => s.tool !== 'highlighter', (s) => paintStrokeInk(ctx, s)],
  ];
  let until = performance.now() + frameRate.frameMs * 0.36;
  for (const [want, paint] of passes) {
    for (const s of strokes) {
      if (!want(s) || !s.points.length) continue;
      paint(s);
      if (performance.now() > until) {
        await nextSlice();
        if (job.cancelled) return null;
        until = performance.now() + frameRate.frameMs * 0.36;
      }
    }
  }
  const out = await new Promise<Blob | null>((done) => c.toBlob(done, 'image/webp', 0.85));
  c.width = c.height = 0;
  return out;
}

/** Pictures of the open note's pages (the pages panel), the last used last: enough to scroll back over. */
const drawn = new Map<string, string>();
const DRAWN_MAX = 160;

/**
 * A picture of an ink layer of the open note, for its pages panel: at once when these strokes were
 * already drawn so, else when it is. The picture shown before stays until then. Returns a cancel.
 */
export function requestInk(strokes: Stroke[], view: InkView, shown: (url: string) => void): () => void {
  const id = `${view.x}|${view.y}|${view.scale}|${view.width}|${view.height}|${strokes.map(itemKey).join()}`;
  const have = drawn.get(id);
  if (have) {
    drawn.delete(id);
    drawn.set(id, have);
    shown(have);
    return () => undefined;
  }
  const job: Job = {
    id,
    cancelled: false,
    run: async () => {
      const blob = await drawInk(strokes, view, job);
      if (!blob || job.cancelled) return;
      const url = URL.createObjectURL(blob);
      drawn.set(id, url);
      for (const [old, u] of drawn) {
        if (drawn.size <= DRAWN_MAX) break;
        drawn.delete(old);
        URL.revokeObjectURL(u);
      }
      shown(url);
    },
  };
  queue.push(job);
  void pump();
  return () => {
    job.cancelled = true;
  };
}

const dataUrl = (b: Blob) =>
  new Promise<string>((done, fail) => {
    const r = new FileReader();
    r.onload = () => done(r.result as string);
    r.onerror = () => fail(r.error);
    r.readAsDataURL(b);
  });

/**
 * The image of one ink layer of a note's first page: from the cache when it is up to date, else
 * drawn in the background. `shown` gets the image now if one is stored (also out of date) and again
 * when a new one is drawn. Returns a cancel.
 */
export function requestThumb(
  id: string,
  noteId: string,
  updatedAt: number,
  strokes: Stroke[],
  width: number,
  height: number,
  offset: { x: number; y: number },
  shown: (url: string) => void
): () => void {
  let cancelled = false;
  const job: Job = {
    id,
    cancelled: false,
    run: async () => {
      const k = THUMB_PAGE_PX / width;
      const view = { x: -offset.x, y: -offset.y, scale: k, width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
      const blob = await drawInk(strokes, view, job);
      if (!blob || job.cancelled) return;
      const url = await dataUrl(blob);
      if (job.cancelled) return;
      const t = { id, noteId, updatedAt, look: INK_LOOK, url };
      thumbs?.set(id, t);
      shown(url);
      await putThumb(t).catch(() => undefined);
    },
  };
  void loadThumbs().then((map) => {
    if (cancelled) return;
    const have = map.get(id);
    if (have) shown(have.url);
    if (have?.updatedAt === updatedAt && have.look === INK_LOOK) return;
    queue.push(job);
    void pump();
  });
  return () => {
    cancelled = job.cancelled = true;
  };
}
