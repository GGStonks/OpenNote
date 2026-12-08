/**
 * Whole-document and multi-page PDF to compilable LaTeX (.tex) conversion using Qwen3-VL.
 *
 * Converts either an entire OpenNote document (including PDF backgrounds, handwriting, text boxes,
 * images, and existing math/TikZ blocks) or a standalone `.pdf` file page-by-page into one clean
 * `.tex` file.
 */
import { SheetBox, splitIntoPages } from '../editor/sheets';
import { AppSettings } from '../settings';
import { NoteDocument, NotePage, Stroke } from '../types';
import { colorHint, enforceColors, inkColors, InkColorInfo } from './inkColors';
import { colorByInk } from './colorByInk';
import { latexForDocument, xcolorHtml } from './latexRender';
import { drawPdfRegion, openPdfBytes, pageSize, pdfFit } from './pdf';
import { drawInkForVlm, drawTextBlocksForVlm } from './rasterize';
import { prepareTikz } from './tikzEngine';
import { convertImage } from './vlmService';
import { HttpAbortError } from '../platform';

const PAGE_LONG_SIDE = 1536;
const PDF_MARGIN = 16;

export interface PdfLatexProgress {
  current: number;
  total: number;
  detail: string;
}

export interface PdfLatexResult {
  tex: string;
  pagesConverted: number;
  totalPages: number;
  elapsedMs: number;
}

/** Wraps ordered per-page LaTeX body strings into one compilable `.tex` article. */
export function wrapLatexDocument(title: string, pages: readonly { pageNo: number; body: string }[]): string {
  const fixedPages = pages.map((p) => ({
    pageNo: p.pageNo,
    body: xcolorHtml(p.body).replace(/\\hfill(?!l)([A-Za-z])/g, '\\hfill $1'),
  }));
  const joined = fixedPages.map((p) => p.body).join('\n');
  const pkgs = new Set<string>(['amsmath', 'amssymb', 'amsfonts', 'amsthm', 'booktabs', 'graphicx', 'xcolor', 'tikz']);
  if (/\\cancel(?:to)?\b/.test(joined)) pkgs.add('cancel');
  if (/\\begin\{axis\}|\\addplot\b/.test(joined)) pkgs.add('pgfplots');

  const libs = new Set<string>(['arrows.meta']);
  if (pkgs.has('tikz')) {
    const prep = prepareTikz(joined);
    prep.libraries.forEach((l) => libs.add(l));
    Object.keys(prep.packages).forEach((p) => pkgs.add(p));
  }

  const safeTitle = escapeTexText(title || 'OpenNote');
  const preamble = [
    '\\documentclass[11pt]{article}',
    '\\usepackage[utf8]{inputenc}',
    '\\usepackage[margin=2.2cm]{geometry}',
    `\\usepackage{${[...pkgs].join(',')}}`,
    /\\sout\b/.test(joined) ? '\\usepackage[normalem]{ulem}' : null,
    pkgs.has('pgfplots') ? '\\pgfplotsset{compat=1.18}' : null,
    `\\usetikzlibrary{${[...libs].join(',')}}`,
    '',
    `\\title{${safeTitle}}`,
    '\\date{}',
    '\\begin{document}',
    '\\maketitle',
    '',
  ].filter((l): l is string => l !== null);

  const body = fixedPages
    .map((p) => `% ----- Page ${p.pageNo} -----\n${p.body.trim()}`)
    .join('\n\n\\newpage\n\n');

  return preamble.join('\n') + body + '\n\n\\end{document}\n';
}

function escapeTexText(s: string): string {
  return s.replace(/([#%&_{}$])/g, '\\$1');
}

function sheetHasVisualContent(p: NotePage, box: SheetBox): boolean {
  return Boolean(
    box.pdf ||
    p.strokes.some((s) => s.tool === 'pen') ||
    (p.textBlocks?.some((t) => t.text.trim()) ?? false) ||
    p.latexBlocks.length > 0 ||
    (p.imageBlocks?.length ?? 0) > 0
  );
}

/** Renders an OpenNote sheet (optional PDF page + images + text + pen ink) onto a white PNG for Qwen. */
async function renderSheetForVlm(
  p: NotePage,
  box: SheetBox
): Promise<{ image: string; ink: Stroke[]; colors?: InkColorInfo } | null> {
  const pen = p.strokes.filter((s) => s.tool === 'pen');
  if (!sheetHasVisualContent(p, box)) return null;

  const scale = Math.max(1, Math.min(3, PAGE_LONG_SIDE / Math.max(box.width, box.height, 1)));
  const w = Math.max(64, Math.round(box.width * scale + PDF_MARGIN * 2));
  const h = Math.max(64, Math.round(box.height * scale + PDF_MARGIN * 2));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);

  try {
    if (box.pdf) {
      const pdfCanvas = document.createElement('canvas');
      try {
        const ok = await drawPdfRegion(
          `qwen|${box.id}`,
          box.pdf,
          { w: box.width, h: box.height },
          { x0: 0, y0: 0, x1: box.width, y1: box.height },
          scale,
          pdfCanvas,
          '#ffffff'
        );
        if (ok) ctx.drawImage(pdfCanvas, PDF_MARGIN, PDF_MARGIN, box.width * scale, box.height * scale);
      } finally {
        pdfCanvas.width = pdfCanvas.height = 0;
      }
    }

    ctx.save();
    ctx.translate(PDF_MARGIN, PDF_MARGIN);
    ctx.scale(scale, scale);

    for (const im of p.imageBlocks ?? []) {
      const img = new Image();
      img.src = im.dataUrl;
      await img.decode().catch(() => undefined);
      if (img.naturalWidth > 0) {
        ctx.save();
        ctx.translate(im.x + im.width / 2, im.y + im.height / 2);
        if (im.rotation) ctx.rotate((im.rotation * Math.PI) / 180);
        ctx.drawImage(img, -im.width / 2, -im.height / 2, im.width, im.height);
        ctx.restore();
      }
    }

    drawTextBlocksForVlm(ctx, p.textBlocks ?? []);
    const colors = pen.length
      ? inkColors(pen, { x: 0, y: 0, width: box.width, height: box.height })
      : undefined;
    const map = colors && colors.colors.length > 1
      ? new Map(colors.colors.map((c) => [c.hex, c.imageColor]))
      : undefined;
    drawInkForVlm(ctx, pen, map);
    ctx.restore();

    return { image: canvas.toDataURL('image/png'), ink: pen, colors };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/**
 * Transcribes every non-empty page of an OpenNote document (including PDF backgrounds, handwriting,
 * and mixed blocks) into one compilable `.tex` document using Qwen3-VL.
 */
export async function convertNoteToLatex(
  doc: NoteDocument,
  settings: AppSettings,
  opts: { onProgress?: (p: PdfLatexProgress) => void; signal?: AbortSignal } = {}
): Promise<PdfLatexResult> {
  const started = performance.now();
  const sheets = splitIntoPages(doc).filter(({ page, box }) => sheetHasVisualContent(page, box));
  if (!sheets.length) throw new Error('This note has no content to convert to LaTeX.');

  const bodies: { pageNo: number; body: string }[] = [];
  for (let i = 0; i < sheets.length; i++) {
    if (opts.signal?.aborted) throw new HttpAbortError();
    const { page, box } = sheets[i];
    const pageNo = box.index + 1;
    opts.onProgress?.({ current: i + 1, total: sheets.length, detail: `Converting page ${i + 1} of ${sheets.length}…` });

    const pen = page.strokes.filter((s) => s.tool === 'pen');
    const needsVlm = Boolean(box.pdf || pen.length || (page.imageBlocks?.length ?? 0));
    if (!needsVlm) {
      // Pure typed text / LaTeX page: emit cleanly without a round-trip.
      const items = [
        ...(page.textBlocks ?? []).map((t) => ({ y: t.y, s: escapeTexText(t.text) })),
        ...page.latexBlocks.map((b) => ({
          y: b.y,
          s: b.isTikz ? `\\begin{center}\n${prepareTikz(b.latexCode).picture}\n\\end{center}` : latexForDocument(b.latexCode),
        })),
      ].sort((a, b) => a.y - b.y);
      bodies.push({ pageNo, body: items.map((x) => x.s).join('\n\n') });
      continue;
    }

    const rendered = await renderSheetForVlm(page, box);
    if (!rendered) continue;
    const hint = rendered.colors ? colorHint(rendered.colors, 'text') || undefined : undefined;
    const res = await convertImage(rendered.image, 'document', settings, hint, opts.signal);
    const colored = rendered.colors
      ? (colorByInk(res.latex, rendered.ink, rendered.colors) ?? enforceColors(res.latex, rendered.colors))
      : res.latex;
    bodies.push({ pageNo, body: colored });
  }

  return {
    tex: wrapLatexDocument(doc.title, bodies),
    pagesConverted: bodies.length,
    totalPages: sheets.length,
    elapsedMs: performance.now() - started,
  };
}

/**
 * Renders every page of a standalone `.pdf` file and converts the entire PDF into one compilable
 * `.tex` file using Qwen3-VL.
 */
export async function convertPdfBytesToLatex(
  bytes: Uint8Array,
  title: string,
  settings: AppSettings,
  opts: { onProgress?: (p: PdfLatexProgress) => void; signal?: AbortSignal } = {}
): Promise<PdfLatexResult> {
  const started = performance.now();
  const doc = await openPdfBytes(bytes);
  try {
    const total = doc.numPages;
    if (total === 0) throw new Error('The PDF has no pages.');
    const bodies: { pageNo: number; body: string }[] = [];

    for (let pageNo = 1; pageNo <= total; pageNo++) {
      if (opts.signal?.aborted) throw new HttpAbortError();
      opts.onProgress?.({ current: pageNo, total, detail: `Converting page ${pageNo} of ${total}…` });
      const pdfPage = await doc.getPage(pageNo);
      const sz = pageSize(pdfPage);
      const fit = pdfFit(sz, PAGE_LONG_SIDE, PAGE_LONG_SIDE);
      const w = Math.max(64, Math.round(sz.w * fit.k));
      const h = Math.max(64, Math.round(sz.h * fit.k));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      let pngUrl = '';
      try {
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        await pdfPage.render({
          canvas,
          canvasContext: ctx,
          viewport: pdfPage.getViewport({ scale: fit.k }),
          background: '#ffffff',
          annotationMode: 1,
        }).promise;
        pngUrl = canvas.toDataURL('image/png');
      } finally {
        canvas.width = canvas.height = 0;
      }
      const res = await convertImage(pngUrl, 'document', settings, undefined, opts.signal);
      bodies.push({ pageNo, body: res.latex });
    }

    return {
      tex: wrapLatexDocument(title, bodies),
      pagesConverted: bodies.length,
      totalPages: total,
      elapsedMs: performance.now() - started,
    };
  } finally {
    void doc.loadingTask.destroy();
  }
}
