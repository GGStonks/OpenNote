import { useEffect, useRef, useState } from 'react';
import type { SheetBox } from '../editor/sheets';
import { forgetImage, rustPdfPicture } from '../services/rustCore';
import { paperHex } from './CanvasPage';
import { notByRust, pdfBaseRatio, type PdfPicture } from './PdfBackground';

/**
 * Every PDF page of the note as a picture of the native canvas, whether or not the page is near the
 * view: Rust draws one when the canvas comes near it (crates/canvas textures.rs), so a fling
 * through a PDF never waits for the web page, which does not follow the camera while it moves.
 * PdfBackground, for the pages near the web page's own view, draws those Rust cannot and the part
 * in view when zoomed in.
 */
/** Told to the canvas after this many (each time its whole list of pictures), the first few at once. */
const FIRST = 6;
const EVERY = 200;

const NONE: ReadonlyMap<string, PdfPicture> = new Map();

export function usePdfBases(on: boolean, sheets: readonly SheetBox[], baseZoom: number): ReadonlyMap<string, PdfPicture> {
  const [shown, setShown] = useState(NONE);
  /** By sheet: what its picture was made from, and the picture. */
  const held = useRef(new Map<string, { made: string; pic: PdfPicture }>());
  useEffect(() => {
    let live = true;
    const publish = () => setShown(new Map([...held.current].map(([id, h]) => [id, h.pic])));
    void (async () => {
      const wanted = on ? sheets.filter((sh) => sh.pdf) : [];
      const ids = new Set(wanted.map((sh) => sh.id));
      const old: string[] = [];
      let changed = 0;
      for (const [id, h] of held.current) {
        if (ids.has(id)) continue;
        held.current.delete(id);
        old.push(h.pic.dataUrl);
        changed++;
      }
      for (const sh of wanted) {
        const { file, page } = sh.pdf!, W = sh.width, H = sh.height, r = pdfBaseRatio(W, H, baseZoom), paper = paperHex(sh.paperColor);
        const made = [file, page, W, H, r, paper].join('|');
        const had = held.current.get(sh.id);
        if (had?.made === made || notByRust.has(`${file}|${page}`)) continue;
        const px = (v: number) => Math.max(1, Math.round(v * r));
        const dataUrl = await rustPdfPicture(file, page, px(W), px(H), paper, [W, H], [0, 0, W, H]);
        if (!live) return;
        // No Rust, or a PDF it cannot open: PdfBackground's pdf.js.
        if (!dataUrl) break;
        if (had) old.push(had.pic.dataUrl);
        held.current.set(sh.id, { made, pic: { dataUrl, x: 0, y: 0, w: W, h: H } });
        changed++;
        if (changed === FIRST || changed % EVERY === 0) publish();
      }
      if (changed) publish();
      old.forEach(forgetImage);
    })();
    return () => {
      live = false;
    };
  }, [on, sheets, baseZoom]);
  useEffect(
    () => () => {
      for (const h of held.current.values()) forgetImage(h.pic.dataUrl);
      held.current.clear();
    },
    []
  );
  return shown;
}
