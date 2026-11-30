import type { LatexBlock, TextBlock } from '../types';
import type { ZLayer } from '../editor/zorder';
import { textHeight } from '../editor/selection';
import { layerSvg, svgHead } from './svgExport';

/**
 * Text boxes, formulas and TikZ drawn by the native canvas (docs/native-editor.md S1): each block
 * is written as the SVG export writes it (svgExport `layerSvg`: the same HTML and style sheets as
 * the page), drawn by the web view into a bitmap at the zoom the view rests at, and handed to the
 * canvas as a picture in the block's place among the ink. The page then hides its own copy, so a
 * note with text no longer holds the canvas back while it moves; the block is soft while zooming
 * in (the bitmap scaled) and sharp again once the view rests and it is drawn at the new zoom.
 */

export type BlockLayer = Extract<ZLayer, { kind: 'text' | 'latex' }>;

export interface BlockPicture {
  /** The block it was drawn from (by identity: a changed block is drawn again). */
  src: TextBlock | LatexBlock;
  ink: string;
  dataUrl: string;
  /** Its box (page px, unturned): the block's centre at its centre, so it turns as the block does. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Bitmap px per page px. */
  scale: number;
  /**
   * The picture this one replaces at another zoom: it stays in the canvas's scene (and the page's
   * copy hidden) until this one is decoded, then goes.
   */
  prev?: BlockPicture;
}

/** Room around the block for glyphs reaching past its box (italic overhangs, TikZ labels). */
const PAD = 8;
/** WebKit's canvas limits, and memory: a bigger block is drawn at a lower scale. */
const MAX_SIDE = 4096;
const MAX_AREA = 4_000_000;

/**
 * The box the block draws in (page px), centred on the block's centre as the page turns it. A text
 * box's height is the one the page laid it out at (`shownHeight`, its element's), else estimated.
 */
export function blockBox(l: BlockLayer, shownHeight?: number): [number, number, number, number] {
  let x0: number, y0: number, x1: number, y1: number, cx: number, cy: number;
  if (l.kind === 'text') {
    const t = l.block;
    const h = shownHeight && shownHeight > 0 ? shownHeight : Math.max(t.height ?? 0, textHeight(t));
    [x0, y0, x1, y1] = [t.x, t.y, t.x + t.width, t.y + h];
    [cx, cy] = [t.x + t.width / 2, t.y + h / 2];
  } else {
    const b = l.block;
    // A formula's foreignObject (svgExport) runs past its measured box.
    const [w, h] = b.isTikz ? [b.width, b.height] : [Math.max(b.width, 40) + 20, Math.max(b.height, 30) + 10];
    [x0, y0, x1, y1] = [b.x, b.y, b.x + w, b.y + h];
    [cx, cy] = [b.x + b.width / 2, b.y + b.height / 2];
  }
  const hw = Math.max(cx - x0, x1 - cx) + PAD;
  const hh = Math.max(cy - y0, y1 - cy) + PAD;
  return [cx - hw, cy - hh, 2 * hw, 2 * hh];
}

/** The scale a block can be drawn at, at most `want`. */
export function blockScale(l: BlockLayer, want: number, shownHeight?: number): number {
  const [, , w, h] = blockBox(l, shownHeight);
  return Math.max(0.25, Math.min(want, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_AREA / (w * h))));
}

/**
 * The block as a PNG at `scale` (its rotation left to the canvas), or null when the web view
 * cannot hand the bitmap out (a canvas tainted by the SVG's HTML) or the SVG does not load.
 */
export async function drawBlock(l: BlockLayer, ink: string, scale: number, shownHeight?: number): Promise<BlockPicture | null> {
  const [x, y, w, h] = blockBox(l, shownHeight);
  if (![x, y, w, h].every(Number.isFinite)) return null;
  const s = blockScale(l, scale, shownHeight);
  // Unturned (the canvas turns the picture); a text box in the colour the page shows it in.
  const flat = { ...l, block: { ...l.block, rotation: undefined, ...(l.kind === 'text' ? { color: ink } : {}) } } as BlockLayer;
  const cw = Math.max(1, Math.ceil(w * s)), ch = Math.max(1, Math.ceil(h * s));
  // The SVG at the bitmap's size (its viewBox in page px): drawn from its vectors at that size.
  const head = (await svgHead([x, y, w, h], [flat])).replace(/ width="[^"]*" height="[^"]*">/, ` width="${cw}" height="${ch}">`);
  const svg = `${head}${layerSvg(flat, 0, '#ffffff', ink)}\n</svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  try {
    await img.decode();
  } catch {
    return null;
  }
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d');
  if (!g) return null;
  g.drawImage(img, 0, 0, cw, ch);
  let dataUrl: string;
  try {
    dataUrl = c.toDataURL('image/png');
  } catch {
    return null;
  } finally {
    c.width = c.height = 0;
  }
  // "data:," : nothing drawn (a size the canvas could not take).
  if (!dataUrl.startsWith('data:image/png')) return null;
  return { src: l.block, ink, dataUrl, x, y, w, h, scale: s };
}
