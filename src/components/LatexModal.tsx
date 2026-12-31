import React, { useEffect, useMemo, useState } from 'react';
import { CloseButton } from './CloseButton';
import { Segmented } from './Segmented';
import { BTN_PRIMARY, BTN_SECONDARY, GLASS, SCRIM, SHEET } from './look';
import { Copy, Check, Loader2, AlertTriangle, RotateCcw } from 'lucide-react';
import { renderLatexContent } from '../services/latexRender';
import { renderTikzPreview, renderTikzWithTeX } from '../services/tikzEngine';
import { useBack } from '../services/backStack';

export interface LatexModalState {
  latex: string;
  isTikz: boolean;
  /** 'vlm' = transcription to review, 'edit' = editing an existing block, 'new' = manual insert. */
  origin: 'vlm' | 'edit' | 'new';
  subtitle?: string;
  warning?: string;
  canReplaceInk: boolean;
}

interface LatexModalProps {
  state: LatexModalState | null;
  onClose: () => void;
  onInsert: (latex: string, isTikz: boolean, replaceInk: boolean) => void;
  onRetry?: () => void;
}

const TikzLivePreview: React.FC<{ code: string }> = ({ code }) => {
  const preview = useMemo(() => renderTikzPreview(code), [code]);
  const [tex, setTex] = useState<{ svg?: string; error?: string; busy: boolean }>({ busy: true });

  useEffect(() => {
    let cancelled = false;
    setTex({ busy: true });
    const t = setTimeout(() => {
      renderTikzWithTeX(code)
        .then((svg) => !cancelled && setTex({ svg, busy: false }))
        .catch((err) => !cancelled && setTex({ error: err instanceof Error ? err.message : String(err), busy: false }));
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [code]);

  return (
    <div className="space-y-2">
      <div className="on-tikz on-tikz-preview text-gray-900 dark:text-gray-100 flex items-center justify-center min-h-[160px] max-h-[40dvh] overflow-auto" dangerouslySetInnerHTML={{ __html: tex.svg ?? preview.svg }} />
      <div className="text-[11px] flex items-center gap-1.5 text-gray-500 dark:text-gray-400">
        {tex.busy ? (
          <>
            <Loader2 className="w-3 h-3 animate-spin" /> Compiling with TeX (TikZJax)… showing quick preview
          </>
        ) : tex.svg ? (
          <>
            <Check className="w-3 h-3 text-green-600" /> Rendered by TeX
          </>
        ) : (
          <span className="text-amber-700 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" /> TeX: {tex.error}. Showing approximate preview.
          </span>
        )}
        {!tex.svg && preview.warnings.length > 0 && <span className="text-gray-400">· {preview.warnings[0]}</span>}
      </div>
    </div>
  );
};

export const LatexModal: React.FC<LatexModalProps> = ({ state, onClose, onInsert, onRetry }) => {
  useBack(!!state, onClose);
  const [code, setCode] = useState('');
  const [debounced, setDebounced] = useState('');
  const [isTikz, setIsTikz] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (state) {
      setCode(state.latex);
      setDebounced(state.latex);
      setIsTikz(state.isTikz);
    }
  }, [state]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(code), 250);
    return () => clearTimeout(t);
  }, [code]);

  const math = useMemo(() => (isTikz ? null : renderLatexContent(debounced)), [debounced, isTikz]);

  if (!state) return null;

  const copy = () => {
    navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const primary = state.origin === 'edit' ? 'Save' : 'Insert';

  return (
    <div className={SCRIM.replace('z-50', 'z-[60]')} data-no-pan data-viewport-hole>
      <div role="dialog" aria-modal="true" aria-label={isTikz ? 'TikZ diagram' : 'LaTeX'} className={`${SHEET} sm:max-w-2xl`}>
        <div className="flex-shrink-0 pl-6 pr-4 h-[68px] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <div className="min-w-0">
              <h3 className="font-semibold text-[20px] leading-tight truncate">
                {state.origin === 'vlm' ? (isTikz ? 'Diagram → TikZ' : 'Handwriting → LaTeX') : isTikz ? 'TikZ diagram' : 'LaTeX'}
              </h3>
              {state.subtitle && <p className="text-[13px] text-gray-500 dark:text-gray-400 truncate">{state.subtitle}</p>}
            </div>
          </div>
          <div className="flex items-center gap-1">
            {state.origin === 'new' && (
              <Segmented label="Kind" className="w-36 mr-2" value={isTikz ? 'tikz' : 'math'} options={[['math', 'Math'], ['tikz', 'TikZ']] as const} onChange={(k) => setIsTikz(k === 'tikz')} />
            )}
            <CloseButton onClick={onClose} />
          </div>
        </div>

        <div className="px-4 pb-4 space-y-4 overflow-y-auto">
          {state.warning && (
            <div className="text-[13px] text-amber-800 bg-amber-50 dark:bg-amber-900/30 dark:text-amber-200 rounded-[20px] px-4 py-3 flex gap-2.5">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <span>{state.warning}</span>
            </div>
          )}
          <div className="p-5 bg-ui-panel rounded-[26px] overflow-auto">
            {isTikz ? (
              <TikzLivePreview code={debounced} />
            ) : (
              <>
                <div className="on-math text-gray-900 dark:text-gray-100 text-[22px] min-h-[64px] flex flex-col justify-center" dangerouslySetInnerHTML={{ __html: math?.html ?? '' }} />
                {math?.error && <div className="mt-2 text-[11px] text-red-600 dark:text-red-400 font-mono">{math.error}</div>}
              </>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between pl-5 pr-2">
              <label htmlFor="latex-source" className="text-[17px] font-semibold">{isTikz ? 'TikZ source' : 'LaTeX source'}</label>
              <button onClick={copy} className={`${GLASS} h-10 px-4 text-[15px] font-medium !text-blue-600 dark:!text-blue-400 gap-1.5`}>
                {copied ? <Check className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <textarea
              id="latex-source"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              rows={isTikz ? 10 : 5}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              className="block w-full px-5 py-4 bg-ui-panel rounded-[26px] font-mono text-[13px] leading-relaxed focus:ring-2 focus:ring-inset focus:ring-blue-500 focus:outline-none text-gray-800 dark:text-gray-200 select-text"
              style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
            />
          </div>
        </div>

        <div className="flex-shrink-0 px-4 pt-1 pb-[calc(1rem_+_var(--sa-bottom))] flex flex-wrap justify-end gap-2">
          {onRetry && state.origin === 'vlm' && (
            <button onClick={onRetry} className={`${BTN_SECONDARY} mr-auto`}>
              <RotateCcw className="w-4 h-4" /> Retry
            </button>
          )}
          <button onClick={onClose} className={BTN_SECONDARY}>
            Cancel
          </button>
          {state.canReplaceInk && (
            <button onClick={() => onInsert(code, isTikz, true)} className={`${BTN_SECONDARY} !text-blue-600 dark:!text-blue-400`}>
              Replace ink
            </button>
          )}
          <button onClick={() => onInsert(code, isTikz, false)} disabled={!code.trim()} className={`${BTN_PRIMARY} min-w-[96px]`}>
            {primary}
          </button>
        </div>
      </div>
    </div>
  );
};
