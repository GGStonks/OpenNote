import { splitIntoPages } from '../editor/sheets';
import { zLayers } from '../editor/zorder';
import React, { useEffect, useRef, useState } from 'react';
import { X, FileText, FileCode, Printer, Download, Save, Check, FolderDown, Share2, Sparkles, Loader2 } from 'lucide-react';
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
const FormatCard: React.FC<{ icon: React.ReactNode; title: string; sub: string; tint: string; busy: boolean; onExport: (mode?: ExportMode) => void; children?: React.ReactNode }> = ({ icon, title, sub, tint, busy, onExport, children }) => {
  const head = (
    <>
      <div className={`p-2.5 rounded-xl mr-3 flex-shrink-0 ${tint}`}>{icon}</div>
      <div className="min-w-0">
        <div className="font-semibold text-sm text-gray-900 dark:text-gray-100">{title}</div>
        <div className="text-xs text-gray-500">{sub}</div>
      </div>
    </>
  );
  const option = children && <div className="px-3 pb-3 pl-[4.25rem]">{children}</div>;
  if (!exportOffersBoth()) {
    return (
      <div className="rounded-2xl border border-gray-200 dark:border-gray-700 hover:border-blue-500 transition">
        <button disabled={busy} onClick={() => onExport()} className={`w-full flex items-center p-3 text-left disabled:opacity-50 ${children ? 'pb-2' : ''}`}>{head}</button>
        {option}
      </div>
    );
  }
  const action = 'flex-1 flex items-center justify-center gap-2 h-10 rounded-xl text-sm font-semibold transition disabled:opacity-50';
  return (
    <div className="rounded-2xl border border-gray-200 dark:border-gray-700">
      <div className="flex items-center p-3 pb-2">{head}</div>
      {option}
      <div className="flex gap-2 px-3 pb-3">
        <button disabled={busy} onClick={() => onExport('save')} className={`${action} bg-gray-100 text-gray-800 active:bg-gray-200 dark:bg-ui-raised dark:text-gray-100`}>
          <FolderDown className="w-4 h-4" /> Save to…
        </button>
        <button disabled={busy} onClick={() => onExport('share')} className={`${action} bg-blue-600 text-white active:bg-blue-700`}>
          <Share2 className="w-4 h-4" /> Share
        </button>
      </div>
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
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain" data-no-pan data-viewport-hole>
      <div className="bg-white dark:bg-ui-panel rounded-t-3xl sm:rounded-3xl w-full sm:max-w-md shadow-2xl border border-gray-200 dark:border-gray-800 overflow-hidden pb-[var(--sa-bottom)] max-h-[calc(100dvh-16px)] flex flex-col">
        <div className="px-5 py-3.5 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
          <h3 className="font-bold text-base text-gray-900 dark:text-gray-100">Export the selection</h3>
          <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 rounded-full" title="Close">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-5 space-y-2.5 flex-1 min-h-0 overflow-y-auto">
          <FormatCard
            icon={<Download className="w-5 h-5" />}
            tint="bg-emerald-100 text-emerald-600 dark:bg-emerald-900/40"
            title="Vector SVG"
            sub={`${count} item${count === 1 ? '' : 's'}: ink, shapes, TikZ and math as vectors, text as text, pictures as they are`}
            busy={busy}
            onExport={(m) => void run(m)}
          />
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
  const Format: React.FC<{ icon: React.ReactNode; title: string; sub: string; tint: string; onExport: (mode?: ExportMode) => void; children?: React.ReactNode }> = (props) => <FormatCard {...props} busy={busy} />;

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
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain" data-no-pan data-viewport-hole>
      <div className="bg-white dark:bg-ui-panel rounded-t-3xl sm:rounded-3xl w-full sm:max-w-md shadow-2xl border border-gray-200 dark:border-gray-800 overflow-hidden pb-[var(--sa-bottom)] max-h-[calc(100dvh-16px)] flex flex-col">
        <div className="px-5 py-3.5 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
          <h3 className="font-bold text-base text-gray-900 dark:text-gray-100">Export “{doc.title}”</h3>
          <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 rounded-full">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-5 space-y-2.5 flex-1 min-h-0 overflow-y-auto">
          <SavedNote saved={saved} />
          <Format
            icon={<FileText className="w-5 h-5" />}
            tint="bg-red-100 text-red-600 dark:bg-red-900/40"
            title="PDF"
            sub={canMakePdf() ? 'Vector PDF, every page at its own size and orientation' : 'Vector PDF through the system print dialog (Save as PDF / Save to Files)'}
            onExport={onPdf}
          />
          <Format icon={<Download className="w-5 h-5" />} tint="bg-emerald-100 text-emerald-600 dark:bg-emerald-900/40" title="Vector SVG" sub="All pages, ink, TikZ diagrams and math" onExport={(m) => run(`${b}.svg`, () => buildSvg(doc), 'image/svg+xml', m)} />
          <Format icon={<FileCode className="w-5 h-5" />} tint="bg-indigo-100 text-indigo-600 dark:bg-indigo-900/40" title="LaTeX (.tex)" sub="Compilable document: math, text, TikZ" onExport={(m) => run(`${b}.tex`, buildLatex(doc, includeInk), 'application/x-tex', m)}>
            <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
              <input type="checkbox" checked={includeInk} onChange={(e) => setIncludeInk(e.target.checked)} />
              Include remaining handwriting as TikZ drawings
            </label>
          </Format>
          {settings && (
            <Format
              icon={<Sparkles className="w-5 h-5" />}
              tint="bg-violet-100 text-violet-600 dark:bg-violet-900/40"
              title="Whole Note / PDF → LaTeX via Qwen4 (.tex)"
              sub="Reads every page (PDFs, handwriting, text, math) with Qwen4 into one .tex document"
              onExport={exportQwenLatex}
            >
              {qwenProgress && (
                <div className="flex items-center justify-between gap-2 text-xs rounded-xl bg-violet-50 dark:bg-violet-900/30 text-violet-800 dark:text-violet-200 px-3 py-2">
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
                    className="px-2 py-0.5 rounded-lg bg-white/80 dark:bg-ui-raised text-violet-700 dark:text-violet-200 font-semibold hover:bg-white flex-shrink-0"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </Format>
          )}
          <Format icon={<FileText className="w-5 h-5" />} tint="bg-blue-100 text-blue-600 dark:bg-blue-900/40" title="Markdown (.md)" sub="Obsidian / GitHub compatible ($$ math, latex code blocks)" onExport={(m) => run(`${b}.md`, buildMarkdown(doc), 'text/markdown', m)} />
          <Format icon={<Save className="w-5 h-5" />} tint="bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300" title="OpenNote file (.opennote)" sub="Full-fidelity note (ink with pressure, blocks) for backup or another device" onExport={(m) => run(`${b}.opennote`, async () => JSON.stringify({ ...doc, files: await filesForBackup([doc]) }), 'application/json', m)} />
          {canMakePdf() && (
            <button disabled={busy} onClick={onPrint} className="w-full flex items-center p-3 rounded-2xl border border-gray-200 dark:border-gray-700 hover:border-blue-500 transition text-left disabled:opacity-50">
              <div className="p-2.5 rounded-xl mr-3 bg-gray-100 text-gray-600 dark:bg-gray-800"><Printer className="w-5 h-5" /></div>
              <div>
                <div className="font-semibold text-sm text-gray-900 dark:text-gray-100">Print…</div>
                <div className="text-xs text-gray-500">System print dialog (one paper size for all pages)</div>
              </div>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
