import { splitIntoPages } from '../editor/sheets';
import { zLayers } from '../editor/zorder';
import React, { useEffect, useRef, useState } from 'react';
import { CloseButton } from './CloseButton';
import { GROUP, SCRIM, SHEET } from './look';
import { Switch } from './Switch';
import { FileText, FileCode, Printer, Download, Save, Check, FolderDown, Share, Sparkles, Loader2 } from 'lucide-react';
import { NoteDocument } from '../types';
import { AppSettings } from '../settings';
import { convertNoteToLatex, PdfLatexProgress } from '../services/pdfToLatex';
import { latexForDocument, renderLatexContent, escapeHtml } from '../services/latexRender';
import { layerSvg, svgHead } from '../services/svgExport';
import { prepareTikz, renderTikzPreview } from '../services/tikzEngine';
import { convertStrokesToTikz } from '../services/shapeRecognition';
import { paperHex, paperIsDark, paperSvg } from './CanvasPage';
import { textHeight } from '../editor/selection';
import { ExportMode, HttpAbortError, canMakePdf, exportFile, exportOffersBoth } from '../platform';
import { textCssString } from '../editor/textStyle';
import { RICH_TEXT_CSS, listMarkers, parasOf, richTextClass, textBlockHtml } from '../editor/richText';
import type { TextBlock } from '../types';
import { useBack } from '../services/backStack';
import { filesForBackup } from '../storage/db';
import { pdfPageImage } from '../services/pdf';

/** Each paragraph with its list marker in front ("- [x] " in Markdown), indented by its level. */
function listLines(t: TextBlock, md: boolean, wrap: (s: string) => string): string {
  const paras = parasOf(t);
  const markers = listMarkers(paras);
  return t.text
    .split('\n')
    .map((line, i) => {
      const p = paras[i];
      const body = line.trim() ? wrap(line) : line;
      if (!p.list) return (md ? '  ' : '\\quad ').repeat(p.level ?? 0) + body;
      const mark = p.list === 'check' ? (md ? `- [${p.checked ? 'x' : ' '}]` : p.checked ? '$\\boxtimes$' : '$\\square$') : p.list === 'bullet' ? (md ? '-' : '\\textbullet') : markers[i];
      return (md ? '  ' : '\\quad ').repeat(p.level ?? 0) + `${mark} ${body}`;
    })
    .join(md ? '\n' : '\\\\\n');
}
/** A text box's text with its style as LaTeX / Markdown markup. */
function texText(t: TextBlock): string {
  return listLines(t, false, (line) => {
    let s = line.replace(/([#%&_{}$])/g, '\\$1');
    if (t.bold) s = `\\textbf{${s}}`;
    if (t.italic) s = `\\textit{${s}}`;
    if (t.underline) s = `\\underline{${s}}`;
    if (t.strike) s = `\\sout{${s}}`;
    return s;
  });
}
function mdText(t: TextBlock): string {
  if (!t.text.trim()) return t.text;
  return listLines(t, true, (line) => {
    let s = line;
    if (t.bold) s = `**${s}**`;
    if (t.italic) s = `*${s}*`;
    if (t.underline) s = `<u>${s}</u>`;
    if (t.strike) s = `~~${s}~~`;
    return s;
  });
}

interface ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  document: NoteDocument;
  settings?: AppSettings;
  onPdf: (mode?: ExportMode) => void;
  onPrint: () => void;
  onError: (msg: string) => void;
}

export function baseName(doc: NoteDocument): string {
  return (doc.title || 'OpenNote').replace(/[^\p{L}\p{N}\-_ ]+/gu, '').trim().replace(/\s+/g, '_') || 'OpenNote';
}

type Item = { y: number; tex: string; md: string };

export function buildLatex(doc: NoteDocument, includeInk: boolean): string {
  const libs = new Set<string>(['arrows.meta']);
  const pkgs = new Set<string>();
  const body: string[] = [];
  splitIntoPages(doc).forEach(({ page: p }, i) => {
    const items: Item[] = [];
    for (const t of p.textBlocks ?? []) items.push({ y: t.y, tex: texText(t) + '\n', md: mdText(t) + '\n' });
    for (const b of p.latexBlocks) {
      if (b.isTikz) {
        const prep = prepareTikz(b.latexCode);
        prep.libraries.forEach((l) => libs.add(l));
        Object.keys(prep.packages).forEach((k) => pkgs.add(k));
        items.push({ y: b.y, tex: `\\begin{center}\n${prep.picture}\n\\end{center}\n`, md: '```latex\n' + prep.picture + '\n```\n' });
      } else {
        const tex = latexForDocument(b.latexCode);
        items.push({ y: b.y, tex: tex + '\n', md: tex.replace(/^\\\[\n?|\n?\\\]$/g, '$$$$') + '\n' });
      }
    }
    const ink = p.strokes.filter((s) => s.tool === 'pen');
    if (includeInk && ink.length) {
      let minY = Infinity;
      ink.forEach((s) => s.points.forEach((pt) => (minY = Math.min(minY, pt.y))));
      const prep = prepareTikz(convertStrokesToTikz(ink));
      prep.libraries.forEach((l) => libs.add(l));
      items.push({ y: minY, tex: `% Handwriting on page ${i + 1} (vectorised)\n\\begin{center}\n\\resizebox{\\linewidth}{!}{%\n${prep.picture}}\n\\end{center}\n`, md: '' });
    }
    items.sort((a, b) => a.y - b.y);
    body.push(`% ----- Page ${i + 1} -----\n` + items.map((it) => it.tex).join('\n'));
  });
  const preamble = [
    '\\documentclass[11pt]{article}',
    '\\usepackage[utf8]{inputenc}',
    '\\usepackage[margin=2.5cm]{geometry}',
    '\\usepackage{amsmath,amssymb,amsfonts,amsthm,graphicx,xcolor}',
    '\\usepackage{tikz}',
    ...[...pkgs].map((p) => `\\usepackage{${p}}`),
    pkgs.has('pgfplots') ? '\\pgfplotsset{compat=1.18}' : '',
    `\\usetikzlibrary{${[...libs].join(',')}}`,
    '',
    `\\title{${doc.title.replace(/([#%&_{}$])/g, '\\$1')}}`,
    '\\date{}',
    '\\begin{document}',
    '\\maketitle',
    '',
  ].filter((l) => l !== null);
  return preamble.join('\n') + body.join('\n\\newpage\n') + '\n\\end{document}\n';
}

export function buildMarkdown(doc: NoteDocument): string {
  let md = `# ${doc.title}\n\n`;
  splitIntoPages(doc).forEach(({ page: p }, i) => {
    const items: Item[] = [];
    for (const t of p.textBlocks ?? []) items.push({ y: t.y, tex: '', md: mdText(t) + '\n' });
    for (const b of p.latexBlocks) {
      if (b.isTikz) items.push({ y: b.y, tex: '', md: '```latex\n' + prepareTikz(b.latexCode).picture + '\n```\n' });
      else {
        const tex = latexForDocument(b.latexCode);
        const m = /^\\\[\n?([\s\S]*?)\n?\\\]$/.exec(tex);
        items.push({ y: b.y, tex: '', md: m ? `$$\n${m[1]}\n$$\n` : tex.replace(/\\\[([\s\S]*?)\\\]/g, '$$$$$1$$$$') + '\n' });
      }
    }
    if (!items.length) return;
    items.sort((a, b) => a.y - b.y);
    md += `## Page ${i + 1}\n\n` + items.map((it) => it.md).join('\n') + '\n';
  });
  return md;
}

async function buildSvg(doc: NoteDocument): Promise<string> {
  const gap = 24;
  const pages = splitIntoPages(doc).map(({ page, box }) => ({ p: page, setup: box, layers: zLayers(page) }));
  // Pages showing a PDF: the PDF page as a picture under their content (SVG cannot hold the PDF).
  const pdfImages = new Map<string, string>();
  for (const { setup } of pages) {
    if (!setup.pdf) continue;
    const url = await pdfPageImage(setup.pdf, setup.width, setup.height);
    if (url) pdfImages.set(setup.id, url);
  }
  const W = Math.max(...pages.map((x) => x.setup.width));
  const total = pages.reduce((h, x) => h + x.setup.height + gap, 0) - gap;
  let out = await svgHead([0, 0, W, total], pages.flatMap((x) => x.layers));
  let top = 0;
  pages.forEach(({ setup, layers }, i) => {
    const dy = top;
    top += setup.height + gap;
    const paper = paperHex(setup.paperColor);
    const ink = paperIsDark(setup.paperColor) ? '#F3F4F6' : '#111827';
    const bgSvg = paperSvg(setup.paperStyle, setup.paperColor, { x: setup.left, y: setup.top }, setup.width, setup.height, dy, setup.patternColor);
    out += `<g id="page-${i + 1}"${setup.width < W ? ` transform="translate(${(W - setup.width) / 2} 0)"` : ''}>\n${bgSvg}\n`;
    const pdf = pdfImages.get(setup.id);
    if (pdf) out += `<image href="${pdf}" xlink:href="${pdf}" x="0" y="${dy}" width="${setup.width}" height="${setup.height}"/>\n`;
    // In stacking order (editor/zorder.ts), as on screen.
    for (const l of layers) out += layerSvg(l, dy, paper, ink) + '\n';
    out += '</g>\n';
  });
  return out + '</svg>\n';
}

/**
 * One export format. In the apps (exportOffersBoth): "Save to…" (a folder the user picks) and
 * "Share" (Drive, Mail, a chat…) side by side; in a browser the whole card saves.
 */
const FormatCard: React.FC<{ icon: React.ReactNode; title: string; sub: string; busy: boolean; onExport: (mode?: ExportMode) => void; children?: React.ReactNode }> = ({ icon, title, sub, busy, onExport, children }) => {
  const head = (
    <>
      <span className="w-7 flex-shrink-0 flex justify-center text-blue-600 dark:text-blue-400">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[17px] leading-snug text-gray-900 dark:text-gray-100">{title}</span>
        <span className="block text-[13px] leading-snug text-gray-500 dark:text-gray-400">{sub}</span>
      </span>
    </>
  );
  const option = children && <div className="pr-5 pb-3 pl-[3.75rem]">{children}</div>;
  if (!exportOffersBoth()) {
    return (
      <div>
        <button disabled={busy} onClick={() => onExport()} className="w-full flex items-center gap-3 px-4 py-3 min-h-[60px] text-left active:bg-black/5 dark:active:bg-white/10 transition-colors disabled:opacity-40">{head}</button>
        {option}
      </div>
    );
  }
  const action = 'w-11 h-11 -my-1 rounded-full flex-shrink-0 flex items-center justify-center text-blue-600 dark:text-blue-400 bg-[rgba(120,120,128,0.12)] dark:bg-[rgba(120,120,128,0.24)] active:scale-95 transition disabled:opacity-40';
  return (
    <div>
      <div className="flex items-center gap-3 px-4 py-3 min-h-[60px]">
        {head}
        <button disabled={busy} onClick={() => onExport('save')} title="Save to…" aria-label={`Save to…: ${title}`} className={action}>
          <FolderDown className="w-5 h-5" strokeWidth={1.75} />
        </button>
        <button disabled={busy} onClick={() => onExport('share')} title="Share" aria-label={`Share: ${title}`} className={action}>
          <Share className="w-5 h-5" strokeWidth={1.75} />
        </button>
      </div>
      {option}
    </div>
  );
};

/** Exports a file, keeping where it went to show (null: the dialog may close). */
function useExportRun(onClose: () => void, onError: (msg: string) => void) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const run = async (name: string, made: string | Blob | (() => Promise<string | Blob>), type: string, mode?: ExportMode) => {
    setBusy(true);
    setSaved(null);
    try {
      const content = typeof made === 'function' ? await made() : made;
      const where = await exportFile(name, content instanceof Blob ? content : new Blob([content], { type }), mode);
      if (where) setSaved(where);
      else onClose();
    } catch (err) {
      if (err instanceof HttpAbortError || (err instanceof Error && err.name === 'AbortError')) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel|abort/i.test(msg)) onError(`Export failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, saved, setSaved, run };
}

const SavedNote: React.FC<{ saved: string | null }> = ({ saved }) =>
  saved ? (
    <div className="flex items-start gap-2 text-sm rounded-2xl bg-emerald-50 dark:bg-emerald-900/30 text-emerald-800 dark:text-emerald-200 px-3 py-2.5">
      <Check className="w-4 h-4 mt-0.5 flex-shrink-0" /> {saved}
    </div>
  ) : null;

/**
 * The selection as an SVG file (Editor's selection bar): only the selected items, framed by the
 * selection, on no paper; vectors stay vectors (services/svgExport.ts). It behaves as the note's
 * PDF export: once the file is saved or shared (or the dialog cancelled) the sheet closes, and
 * `onDone` gets the message to show (the file's name, and where it was saved or that it was shared).
 */
export const SelectionExportModal: React.FC<{
  isOpen: boolean;
  onClose: () => void;
  name: string;
  count: number;
  make: () => Promise<string>;
  onDone: (message: string) => void;
  onError: (msg: string) => void;
}> = ({ isOpen, onClose, name, count, make, onDone, onError }) => {
  const [busy, setBusy] = useState(false);
  useBack(isOpen, onClose);
  if (!isOpen) return null;
  const run = async (mode?: ExportMode) => {
    setBusy(true);
    const file = `${name}.svg`;
    try {
      const where = await exportFile(file, new Blob([await make()], { type: 'image/svg+xml' }), mode);
      onClose();
      if (where) onDone(where);
      else if (mode === 'share') onDone(`Shared “${file.replace(/[\\/:*?"<>|]+/g, '_')}”.`);
    } catch (err) {
      onClose();
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) onError(`Export failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={SCRIM} data-no-pan data-viewport-hole>
      <div role="dialog" aria-modal="true" aria-label="Export the selection" className={`${SHEET} sm:max-w-md`}>
        <div className="flex-shrink-0 pl-6 pr-4 h-[68px] flex items-center justify-between gap-3">
          <h3 className="font-semibold text-[20px] truncate">Export the selection</h3>
          <CloseButton onClick={onClose} />
        </div>
        <div className="px-4 pb-[calc(1.25rem_+_var(--sa-bottom))] flex-1 min-h-0 overflow-y-auto">
          <div className={GROUP}>
          <FormatCard
            icon={<Download className="w-5 h-5" />}
            title="Vector SVG"
            sub={`${count} item${count === 1 ? '' : 's'}: ink, shapes, TikZ and math as vectors, text as text, pictures as they are`}
            busy={busy}
            onExport={(m) => void run(m)}
          />
          </div>
        </div>
      </div>
    </div>
  );
};

export const ExportModal: React.FC<ExportModalProps> = ({ isOpen, onClose, document: doc, settings, onPdf, onPrint, onError }) => {
  const [includeInk, setIncludeInk] = useState(true);
  const [qwenProgress, setQwenProgress] = useState<PdfLatexProgress | null>(null);
  const qwenAbortRef = useRef<AbortController | null>(null);
  const { busy, saved, run } = useExportRun(onClose, onError);

  useEffect(() => {
    if (!isOpen) {
      qwenAbortRef.current?.abort();
      qwenAbortRef.current = null;
      setQwenProgress(null);
    }
    return () => {
      qwenAbortRef.current?.abort();
      qwenAbortRef.current = null;
    };
  }, [isOpen]);

  useBack(isOpen, onClose);
  if (!isOpen) return null;

  const b = baseName(doc);
  const Format: React.FC<{ icon: React.ReactNode; title: string; sub: string; onExport: (mode?: ExportMode) => void; children?: React.ReactNode }> = (props) => <FormatCard {...props} busy={busy} />;

  const exportQwenLatex = (m?: ExportMode) => {
    if (!settings) return;
    qwenAbortRef.current?.abort();
    const ac = new AbortController();
    qwenAbortRef.current = ac;
    setQwenProgress({ current: 0, total: Math.max(1, splitIntoPages(doc).length), detail: 'Preparing pages…' });
    void run(
      `${b}.tex`,
      async () => {
        try {
          const res = await convertNoteToLatex(doc, settings, {
            signal: ac.signal,
            onProgress: (p) => setQwenProgress(p),
          });
          return res.tex;
        } finally {
          if (qwenAbortRef.current === ac) qwenAbortRef.current = null;
          setQwenProgress(null);
        }
      },
      'application/x-tex',
      m,
    );
  };

  return (
    <div className={SCRIM} data-no-pan data-viewport-hole>
      <div role="dialog" aria-modal="true" aria-label="Export" className={`${SHEET} sm:max-w-md`}>
        <div className="flex-shrink-0 pl-6 pr-4 h-[68px] flex items-center justify-between gap-3">
          <h3 className="font-semibold text-[20px] truncate">Export “{doc.title}”</h3>
          <CloseButton onClick={onClose} />
        </div>
        <div className="px-4 pb-[calc(1.25rem_+_var(--sa-bottom))] space-y-4 flex-1 min-h-0 overflow-y-auto">
          <SavedNote saved={saved} />
          <div className={GROUP}>
          <Format
            icon={<FileText className="w-5 h-5" />}
            title="PDF"
            sub={canMakePdf() ? 'Vectors, every page at its own size' : 'Vectors, through the system print dialog'}
            onExport={onPdf}
          />
          <Format icon={<Download className="w-5 h-5" />} title="Vector SVG" sub="All pages in one drawing" onExport={(m) => run(`${b}.svg`, () => buildSvg(doc), 'image/svg+xml', m)} />
          <Format icon={<FileCode className="w-5 h-5" />} title="LaTeX (.tex)" sub="Math, text and TikZ, ready to compile" onExport={(m) => run(`${b}.tex`, buildLatex(doc, includeInk), 'application/x-tex', m)}>
            <label className="flex items-center justify-between gap-3 py-1 text-[13px] text-gray-600 dark:text-gray-400 cursor-pointer">
              Include handwriting as TikZ
              <Switch checked={includeInk} onChange={setIncludeInk} />
            </label>
          </Format>
          {settings && (
            <Format
              icon={<Sparkles className="w-5 h-5" />}
              title="Whole note to LaTeX (.tex)"
              sub="Qwen4 reads every page: handwriting, PDFs, text and math"
              onExport={exportQwenLatex}
            >
              {qwenProgress && (
                <div className="flex items-center justify-between gap-2 text-xs rounded-xl bg-ui-raised text-gray-700 dark:text-gray-200 px-3 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                    <span className="truncate">
                      {qwenProgress.total > 0 ? `Page ${qwenProgress.current}/${qwenProgress.total} · ` : ''}
                      {qwenProgress.detail}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => qwenAbortRef.current?.abort()}
                    className="px-2 py-0.5 rounded-lg bg-ui-panel text-gray-800 dark:text-gray-100 font-semibold flex-shrink-0"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </Format>
          )}
          <Format icon={<FileText className="w-5 h-5" />} title="Markdown (.md)" sub="For Obsidian or GitHub, math between $$" onExport={(m) => run(`${b}.md`, buildMarkdown(doc), 'text/markdown', m)} />
          <Format icon={<Save className="w-5 h-5" />} title="OpenNote file (.opennote)" sub="The whole note, for a backup or another device" onExport={(m) => run(`${b}.opennote`, async () => JSON.stringify({ ...doc, files: await filesForBackup([doc]) }), 'application/json', m)} />
          {canMakePdf() && (
            <button disabled={busy} onClick={onPrint} className="w-full flex items-center gap-3 px-4 py-3 min-h-[60px] text-left active:bg-black/5 dark:active:bg-white/10 transition-colors disabled:opacity-40">
              <span className="w-7 flex-shrink-0 flex justify-center text-blue-600 dark:text-blue-400"><Printer className="w-5 h-5" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-[17px] leading-snug">Print…</span>
                <span className="block text-[13px] leading-snug text-gray-500 dark:text-gray-400">One paper size for all pages</span>
              </span>
            </button>
          )}
          </div>
        </div>
      </div>
    </div>
  );
};
