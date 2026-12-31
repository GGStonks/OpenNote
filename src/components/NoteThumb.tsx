import React, { useEffect, useMemo, useRef, useState } from 'react';
import { zLayers } from '../editor/zorder';
import { LatexBlock, NoteDocument, NotePage, PaperColor, PaperStyle, PdfPageRef, Stroke } from '../types';
import { sheetSlice, surfaceLayout } from '../editor/sheets';
import { BASE_MATH_PX, renderLatexContent } from '../services/latexRender';
import { renderTikzPreview } from '../services/tikzEngine';
import { paperBackground, paperIsDark } from './CanvasPage';
import { rotationStyle } from './Blocks';
import { textCss } from '../editor/textStyle';
import { richTextClass, textBlockHtml } from '../editor/richText';
import { leftInk, requestInk, requestThumb } from '../services/thumbCache';
import type { PlacedSheet } from '../editor/noteView';
import { pdfPreview } from '../services/pdf';

/**
 * Page thumbnails (library cards: the first page; page manager: every page), drawn with the same content as the editor:
 * images, ink, math (KaTeX, with its fonts), TikZ diagrams and text. v1.x drew boxes in place of
 * images, math and diagrams.
 *
 * It is a scaled-down copy of the page in the DOM, not a raster: KaTeX and TikZ are HTML / SVG and
 * render exactly as on the page (fonts included), with no foreignObject rasterisation, which
 * cannot load fonts. Thumbnails are built only once they scroll near the screen; images are shown
 * once decoded, so a card never shows a half-loaded picture. Library cards show their ink from
 * images drawn once and stored (thumbCache.ts): drawn from the strokes each time, a large library
 * held the home screen up for seconds.
 */

/**
 * A library card's note: its ink comes from the stored thumbnail images. Its content is the
 * surface's, not moved: `offset` brings the page's corner to (0, 0) (moving the strokes copied every
 * point, also for a card whose image was stored).
 */
interface ThumbCache {
  noteId: string;
  updatedAt: number;
}
interface Offset {
  x: number;
  y: number;
}


const ThumbImage: React.FC<{ src: string; style: React.CSSProperties }> = ({ src, style }) => {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let alive = true;
    const img = new Image();
    img.src = src;
    img.decode().then(
      () => alive && setReady(true),
      () => alive && setReady(true)
    );
    return () => {
      alive = false;
    };
  }, [src]);
  return ready ? <img src={src} alt="" draggable={false} className="absolute" style={style} /> : null;
};

const ThumbMath: React.FC<{ block: LatexBlock; color: string }> = ({ block, color }) => {
  const html = useMemo(() => renderLatexContent(block.latexCode).html, [block.latexCode]);
  const textual = html.includes('<p>') || html.includes('on-h');
  // Stretched sideways by the resize handles (Blocks.tsx MathBlockView).
  const sx = block.stretchX ?? 1;
  return (
    <div className="absolute" style={{ left: block.x, top: block.y, width: textual ? block.width : undefined, color: block.color ?? color, ...rotationStyle(block.rotation) }}>
      <div
        className={`on-math ${textual ? 'on-math-text' : 'inline-block whitespace-nowrap'}`}
        style={{ fontSize: BASE_MATH_PX * (block.scale ?? 1), width: textual ? block.width / sx : undefined, ...(sx !== 1 ? { transform: `scaleX(${sx})`, transformOrigin: '0 0' } : {}) }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
};

const ThumbTikz: React.FC<{ block: LatexBlock; color: string; darkPaper: boolean }> = ({ block, color, darkPaper }) => {
  // The TeX-rendered SVG the editor cached; otherwise the built-in preview (a thumbnail never runs TeX).
  const cached = !!block.tikzSvg && block.tikzSvgSource === block.latexCode;
  const stretched = (block.stretchX ?? 1) !== 1;
  const svg = useMemo(() => {
    const raw = cached ? block.tikzSvg! : renderTikzPreview(block.latexCode).svg;
    // Stretched by the resize handles: the drawing fills its box, as in the editor (Blocks.tsx).
    return stretched ? raw.replace(/<svg\b([^>]*?)(\s+preserveAspectRatio="[^"]*")?([^>]*)>/, '<svg$1$3 preserveAspectRatio="none">') : raw;
  }, [cached, block.tikzSvg, block.latexCode, stretched]);
  return (
    <div className="absolute" style={{ left: block.x, top: block.y, width: block.width, height: block.height, color: block.color ?? color, ...rotationStyle(block.rotation) }}>
      <div className={`on-tikz w-full h-full ${cached && darkPaper ? 'on-tikz-dark' : ''}`} dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  );
};

/** A library card's ink layer: the stored image, drawn in the background when missing or out of date. */
const CachedInk: React.FC<{ strokes: Stroke[]; width: number; height: number; cache: ThumbCache; offset: Offset; layer: string }> = ({ strokes, width, height, cache, offset, layer }) => {
  const [url, setUrl] = useState<string | null>(null);
  const { x, y } = offset;
  useEffect(
    () => requestThumb(`${cache.noteId}|${layer}`, cache.noteId, cache.updatedAt, strokes, width, height, { x, y }, setUrl),
    [cache.noteId, cache.updatedAt, layer, strokes, width, height, x, y]
  );
  // In the surface's frame, like the rest of the card's content (see `offset`).
  return url ? <img src={url} alt="" draggable={false} className="absolute" style={{ left: -x, top: -y, width, height }} /> : null;
};

/**
 * An ink layer of the open note's page: a picture of it at the thumbnail's own size, drawn in the
 * background (by Rust in the apps). Drawn into a canvas here, on the main thread, every page in the
 * panel again after each stroke, opening the pages panel froze the note for over a second on a
 * slow device.
 */
const PageInk: React.FC<{ strokes: Stroke[]; scale: number; width: number; height: number; offset: Offset }> = ({ strokes, scale, width, height, offset }) => {
  const [url, setUrl] = useState<string | null>(null);
  const { x, y } = offset;
  useEffect(() => {
    if (!strokes.length) return setUrl(null);
    const k = Math.min(2, window.devicePixelRatio || 1) * scale;
    return requestInk(strokes, { x: -x, y: -y, scale: k, width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }, setUrl);
  }, [strokes, scale, width, height, x, y]);
  return url ? <img src={url} alt="" draggable={false} className="absolute" style={{ left: -x, top: -y, width, height, maxWidth: 'none' }} /> : null;
};

/** A page of a note about to open, shown as the note was left. */
interface LeftOn {
  note: NoteDocument;
  sheetId: string;
}

/** An ink layer of a page the note was left on: as it was on the screen (thumbCache `keepView`), else drawn now. */
const LeftInk: React.FC<{ strokes: Stroke[]; scale: number; width: number; height: number; offset: Offset; layer: string; note: NoteDocument; sheetId: string }> = ({ layer, note, sheetId, ...ink }) => {
  const t = leftInk(note, sheetId, layer);
  if (!t?.part) return <PageInk {...ink} />;
  const [left, top, width, height] = t.part;
  return <img src={t.url} alt="" draggable={false} className="absolute" style={{ left, top, width, height, maxWidth: 'none' }} />;
};

const ThumbContent: React.FC<{ page: NotePage; dark: boolean; scale: number; width: number; height: number; offset: Offset; cache?: ThumbCache; leftOn?: LeftOn }> = ({ page, dark, scale, width, height, offset, cache, leftOn }) => {
  const ink = dark ? '#F3F4F6' : '#111827';
  const layers = useMemo(() => zLayers(page), [page]);
  return (
    <>
      {/* In stacking order (editor/zorder.ts), as on the page. */}
      {layers.map((l) => {
        if (l.kind === 'ink')
          return leftOn ? (
            <LeftInk key={l.key} layer={l.key} strokes={l.strokes} scale={scale} width={width} height={height} offset={offset} note={leftOn.note} sheetId={leftOn.sheetId} />
          ) : cache ? (
            <CachedInk key={l.key} strokes={l.strokes} width={width} height={height} cache={cache} offset={offset} layer={l.key} />
          ) : (
            <PageInk key={l.key} strokes={l.strokes} scale={scale} width={width} height={height} offset={offset} />
          );
        if (l.kind === 'image') {
          const im = l.block;
          return <ThumbImage key={l.key} src={im.dataUrl} style={{ left: im.x, top: im.y, width: im.width, height: im.height, ...rotationStyle(im.rotation) }} />;
        }
        if (l.kind === 'latex') {
          const b = l.block;
          return b.isTikz ? <ThumbTikz key={l.key} block={b} color={ink} darkPaper={dark} /> : <ThumbMath key={l.key} block={b} color={ink} />;
        }
        const t = l.block;
        // The same HTML as on the page (editor/richText.ts): lists, checkboxes, styled words, the box.
        return (
          <div
            key={l.key}
            className={`absolute ${richTextClass(t)}`}
            style={{ left: t.x, top: t.y, width: t.width, minHeight: t.height, fontSize: t.fontSize, color: dark && t.color === '#111827' ? '#F3F4F6' : t.color, ...(textCss(t) as React.CSSProperties), ...rotationStyle(t.rotation) }}
            dangerouslySetInnerHTML={{ __html: textBlockHtml(t) }}
          />
        );
      })}
    </>
  );
};

/**
 * One page scaled to `scale`, its paper included. Built once it comes near the screen (`root`:
 * the scrolling list it is in).
 */
export const PageThumb: React.FC<{
  page: NotePage; width: number; height: number; paperStyle: PaperStyle; paperColor: PaperColor; patternColor?: string | null; scale: number; root?: Element | null; cache?: ThumbCache; leftOn?: LeftOn;
  /** Moves the page's content, which is the surface's, to the page's own corner. */
  offset: Offset;
  /** The PDF page shown as this page's paper: its preview under the ink. */
  pdf?: PdfPageRef | null;
}> = React.memo(({ page, width, height, paperStyle, paperColor, patternColor, scale, root, cache, leftOn, offset, pdf }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(!!leftOn);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!pdf || !near) return;
    let live = true;
    void pdfPreview(pdf).then((u) => live && setPdfUrl(u));
    return () => {
      live = false;
    };
  }, [pdf?.file, pdf?.page, near]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setNear(true);
        io.disconnect();
      }
    }, { root: root ?? null, rootMargin: '400px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [root, near]);
  return (
    <div ref={ref} className="relative overflow-hidden" style={{ width: width * scale, height: height * scale }}>
      <div
        className="relative overflow-hidden pointer-events-none select-none"
        style={{ width, height, transform: `scale(${scale})`, transformOrigin: '0 0', ...paperBackground(paperStyle, paperColor, undefined, scale, false, patternColor) }}
      >
        {pdf && pdfUrl && <img src={pdfUrl} alt="" draggable={false} className="absolute inset-0 w-full h-full" style={{ objectFit: 'contain', maxWidth: 'none' }} />}
        {near && (
          // Sized to reach the page's far corner: images are capped to their container's width.
          <div className="absolute" style={{ left: offset.x, top: offset.y, width: width - offset.x, height: height - offset.y }}>
            <ThumbContent page={page} dark={paperIsDark(paperColor)} scale={scale} width={width} height={height} offset={offset} cache={cache} leftOn={leftOn} />
          </div>
        )}
      </div>
    </div>
  );
});

/** Library card: the note's first page, cut at a letter page's height. */
export const NoteThumb: React.FC<{ note: NoteDocument }> = React.memo(({ note }) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const setup = useMemo(() => (note.pages[0] && note.sheets?.length ? surfaceLayout(note).sheets[0] : null), [note]);
  const page = useMemo(() => (setup ? sheetSlice(note.pages[0], setup) : null), [note, setup]);
  const [cardWidth, setCardWidth] = useState(160);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setCardWidth(el.clientWidth || 160));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const scale = setup ? cardWidth / setup.width : 0.2;
  return (
    <div ref={wrapRef} className="w-full overflow-hidden relative" style={{ height: Math.min((cardWidth * 22) / 17, setup ? setup.height * scale : Infinity) }}>
      {page && setup && (
        <PageThumb
          page={page}
          width={setup.width}
          height={setup.height}
          paperStyle={setup.paperStyle}
          paperColor={setup.paperColor}
          patternColor={setup.patternColor}
          pdf={setup.pdf}
          scale={scale}
          cache={{ noteId: note.id, updatedAt: note.updatedAt }}
          offset={{ x: -setup.left, y: -setup.top }}
        />
      )}
    </div>
  );
});

/** The pages a note opens on, where the editor will show them (components/noteZoom.ts). */
export const NoteView: React.FC<{ note: NoteDocument; sheets: PlacedSheet[] }> = ({ note, sheets }) => (
  <>
    {sheets.map(({ sheet: s, x, y, w }) => (
      <div key={s.id} className="absolute" style={{ left: x, top: y }}>
        <PageThumb
          page={sheetSlice(note.pages[0], s)}
          width={s.width}
          height={s.height}
          paperStyle={s.paperStyle}
          paperColor={s.paperColor}
          patternColor={s.patternColor}
          pdf={s.pdf}
          scale={w / s.width}
          leftOn={{ note, sheetId: s.id }}
          offset={{ x: -s.left, y: -s.top }}
        />
      </div>
    ))}
  </>
);
