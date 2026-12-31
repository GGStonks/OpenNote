import type { LatexBlock, NotePage, TextBlock } from '../types';
import type { ZLayer } from '../editor/zorder';
import { textHeight } from '../editor/selection';
import { layerSvg, svgHead } from './svgExport';
import { fontStack } from '../editor/textStyle';
import { rustTextPicture, textCheck, rustDrawsText } from './rustCore';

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
  /** Drawn by Rust at whatever size the zoom needs (rustBlock): never drawn again for a zoom. */
  anyZoom?: boolean;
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
/**
 * The page's dark-paper TikZ filter (index.css `.on-tikz-dark svg`: invert(1) hue-rotate(180deg),
 * in sRGB as browsers apply filter functions) on a picture's pixels.
 */
export function darkenTikz(d: Uint8ClampedArray): void {
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const r = 255 - d[i], g = 255 - d[i + 1], b = 255 - d[i + 2];
    d[i] = -0.574 * r + 1.43 * g + 0.144 * b;
    d[i + 1] = 0.426 * r + 0.43 * g + 0.144 * b;
    d[i + 2] = 0.426 * r + 1.43 * g - 0.856 * b;
  }
}

/** A picture's key beside its block: the ink it was drawn in, and `|dark` for TikZ darkened for dark paper. */
export const pictureInk = (ink: string, dark: boolean) => (dark ? `${ink}|dark` : ink);

export async function drawBlock(l: BlockLayer, ink: string, scale: number, shownHeight?: number, dark = false): Promise<BlockPicture | null> {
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
  if (dark) {
    const im = g.getImageData(0, 0, cw, ch);
    darkenTikz(im.data);
    g.putImageData(im, 0, 0);
  }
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
  return { src: l.block, ink: pictureInk(ink, dark), dataUrl, x, y, w, h, scale: s };
}

/** Boxes longer than this are not measured (a character's rects each). */
const CHECK_CHARS = 4000;

/** The lines of a text box as WebKit laid them out: per paragraph, where each starts and how wide it is. */
export interface DomLines {
  /** Each line's first character, a UTF-16 offset into the paragraph. */
  starts: number[][];
  /** From its first letter to its last (CSS px of the box); null where a paragraph begins with a space. */
  widths: (number[] | null)[];
}

/**
 * The lines of text box `id` on the page, as bench/textprobe.mjs measures them; null when the element
 * is missing, not laid out or too long.
 */
export function domLines(id: string): DomLines | null {
  const box = document.querySelector<HTMLElement>(`[data-text-id="${CSS.escape(id)}"]`);
  if (!box || !box.getClientRects().length || (box.textContent?.length ?? 0) > CHECK_CHARS) return null;
  const paras = [...box.querySelectorAll<HTMLElement>('.on-p')];
  // The laid-out width exactly (offsetWidth rounds it: a third of a percent on a narrow box).
  const css = getComputedStyle(box), beside = css.boxSizing === 'border-box' ? 0 : ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((n, k) => n + parseFloat(css[k as 'paddingLeft']), 0);
  const scale = box.getBoundingClientRect().width / (parseFloat(css.width) + beside);
  if (!paras.length || !(scale > 0)) return null;
  const out: DomLines = { starts: [], widths: [] };
  for (const p of paras) {
    const starts = [0], widths: number[] = [];
    let prev: number | null = null, at = 0, left = 0, right = 0;
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      for (let j = 0; j < node.length; j++) {
        const r = document.createRange();
        r.setStart(node, j);
        r.setEnd(node, j + 1);
        const rect = [...r.getClientRects()].find((q) => q.width > 0 || q.height > 0);
        if (!rect) continue;
        if (prev === null) left = right = rect.left;
        else if (rect.top > prev + 2) {
          starts.push(at + j);
          widths.push((right - left) / scale);
          left = right = rect.left;
        }
        prev = rect.top;
        if (/\S/.test(node.data[j])) right = rect.right;
      }
      at += node.length;
    }
    widths.push((right - left) / scale);
    out.starts.push(starts);
    out.widths.push(/^\s/.test(p.textContent ?? '') ? null : widths);
  }
  return out;
}

/** The CSS stacks of the typefaces a text box uses. */
const blockFonts = (t: TextBlock) =>
  Object.fromEntries([t.fontFamily, ...(t.spans ?? []).map((sp) => sp.font)].map((f) => f ?? 'sans').map((f) => [f, fontStack(f)]));

/**
 * Rust's layout of a text box against the page's own element, where it has one (S3 step 3). A turned
 * box's characters' rects do not run along its lines: not measured.
 */
export async function checkBlock(l: Extract<BlockLayer, { kind: 'text' }>, page: NotePage): Promise<void> {
  if (!l.block.rotation) await textCheck(page, l.block, blockFonts(l.block), () => domLines(l.block.id));
}

/**
 * A text box drawn by Rust from its own copy of the note (docs/native-editor.md S3 step 4: no
 * bitmap from the web view, sharp at every zoom, pinches included), or null when Rust cannot draw
 * it (then `drawBlock`). Its box is whole px wide and high, still centred on the block.
 */
export async function rustBlock(l: Extract<BlockLayer, { kind: 'text' }>, ink: string, page: NotePage, shownHeight?: number): Promise<BlockPicture | null> {
  const [bx, by, bw, bh] = blockBox(l, shownHeight);
  if (![bx, by, bw, bh].every(Number.isFinite)) return null;
  const w = Math.ceil(bw), h = Math.ceil(bh);
  const x = bx - (w - bw) / 2, y = by - (h - bh) / 2;
  const t = l.block, fonts = blockFonts(t);
  await checkBlock(l, page);
  if (!rustDrawsText(t)) return null;
  const name = await rustTextPicture(page, t, ink, [x, y, w, h], fonts);
  return name ? { src: t, ink, dataUrl: name, x, y, w, h, scale: 1, anyZoom: true } : null;
}
