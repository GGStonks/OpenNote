import React, { useEffect, useRef, useState } from 'react';
import { Switch } from './Switch';
import { Segmented } from './Segmented';
import { tile } from './look';
import { PageOrientation, PageSize, PaperColor, PaperStyle } from '../types';
import { PAGE_SIZES, PAPER_COLOR_OPTIONS, PAPER_STYLE_OPTIONS, SetupPatch } from '../editor/pageSetup';
import { PAPER_COLORS, paperBackground, paperHex } from './CanvasPage';
import { ColorPicker } from './ColorPicker';

/**
 * Pattern, colour, orientation and format of paper: the note's default (toolbar) or the selected
 * pages (page manager). A null value means the pages differ ("mixed": nothing is highlighted).
 */
export interface PaperValues {
  paperStyle: PaperStyle | null;
  paperColor: PaperColor | null;
  /** Pattern colour (#RRGGBB); null: the default (or the pages differ). */
  patternColor: string | null;
  size: PageSize | null;
  orientation: PageOrientation | null;
}

const Label: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="text-[13px] font-semibold text-gray-500 dark:text-gray-400 mb-2 mt-4 first:mt-0.5">{children}</div>
);

const chip = (on: boolean) => `${tile(on)} text-xs font-medium`;

const PAPER_PRESETS = PAPER_COLOR_OPTIONS.map((o) => PAPER_COLORS[o.id]);
/** Pattern colours offered besides any colour: blue (as ruled lines), grey, black, red, green, purple. */
const PATTERN_PRESETS = ['#3B82F6', '#9CA3AF', '#111827', '#EF4444', '#16A34A', '#7C3AED'];

/** A colour picked for the paper: the named colour when it is one of them (dark paper stays 'dark'). */
const paperColorOf = (hex: string): PaperColor => PAPER_COLOR_OPTIONS.find((o) => PAPER_COLORS[o.id].toUpperCase() === hex.toUpperCase())?.id ?? (hex.toUpperCase() as PaperColor);

/** A colour being dragged in the spectrum reaches the note this long after the last move (one undo step, not one per move). */
const COLOUR_SETTLE_MS = 150;

export const PaperPicker: React.FC<{
  value: PaperValues;
  onChange: (patch: SetupPatch) => void;
  adaptDarkPaper?: boolean;
  onToggleAdaptDarkPaper?: (adapt: boolean) => void;
}> = ({ value: given, onChange, adaptDarkPaper, onToggleAdaptDarkPaper }) => {
  const [pending, setPending] = useState<SetupPatch | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useRef<() => void>(() => undefined);
  flush.current = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (pending) onChange(pending);
    setPending(null);
  };
  useEffect(() => () => flush.current(), []);
  const setColour = (patch: SetupPatch) => {
    setPending((p) => ({ ...p, ...patch }));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => flush.current(), COLOUR_SETTLE_MS);
  };
  const value = pending ? { ...given, ...pending } : given;
  const swatchColor = value.paperColor ?? 'white';
  const pattern = value.patternColor ?? null;
  return (
    <div>
      <Label>Pattern</Label>
      <div className="grid grid-cols-3 gap-1.5">
        {PAPER_STYLE_OPTIONS.map((o) => (
          <button key={o.id} onClick={() => onChange({ paperStyle: o.id })} className={chip(value.paperStyle === o.id) + ' p-1.5 flex flex-col items-center gap-1'} title={o.label}>
            <span className="block w-full h-9 rounded-md border border-black/10 overflow-hidden" style={paperBackground(o.id, swatchColor, undefined, 1, true, pattern)} />
            <span className="leading-tight text-center">{o.label}</span>
          </button>
        ))}
      </div>
      <Label>Colour</Label>
      <ColorPicker value={value.paperColor ? paperHex(value.paperColor) : ''} onChange={(c) => setColour({ paperColor: paperColorOf(c) })} presets={PAPER_PRESETS} />
      {value.paperStyle !== 'blank' && (
        <>
          <div className="flex items-center justify-between">
            <Label>Pattern colour</Label>
            <button onClick={() => setColour({ patternColor: null })} className={chip(!pattern) + ' px-3 min-h-[32px]'}>
              Default
            </button>
          </div>
          <ColorPicker value={pattern ?? ''} onChange={(c) => setColour({ patternColor: c.toUpperCase() })} presets={PATTERN_PRESETS} size="sm" />
        </>
      )}
      <Label>Orientation</Label>
      <Segmented
        label="Orientation"
        value={value.orientation}
        options={(['portrait', 'landscape'] as PageOrientation[]).map((o) => [o, o === 'portrait' ? 'Portrait' : 'Landscape'] as const)}
        onChange={(o) => onChange({ orientation: o })}
      />
      <Label>Size</Label>
      <Segmented label="Size" value={value.size} options={(Object.keys(PAGE_SIZES) as PageSize[]).map((id) => [id, PAGE_SIZES[id].label] as const)} onChange={(id) => onChange({ size: id })} />
      {onToggleAdaptDarkPaper && (
        <div className="pt-2.5 mt-2.5 border-t border-gray-200/60 dark:border-white/10 flex items-center justify-between">
          <span className="min-w-0 pr-3">
            <span className="block text-[15px] text-gray-900 dark:text-gray-100">Darken white paper in dark mode</span>
            <span className="block text-[13px] leading-snug text-gray-500 dark:text-gray-400">Notes written in dark ink stay white.</span>
          </span>
          <Switch label="Darken white paper in dark mode" checked={adaptDarkPaper ?? true} onChange={onToggleAdaptDarkPaper} />
        </div>
      )}
    </div>
  );
};
