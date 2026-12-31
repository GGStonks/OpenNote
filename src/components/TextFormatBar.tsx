import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlignCenter, AlignLeft, AlignRight, Bold, CheckSquare, ChevronDown, IndentDecrease, IndentIncrease, Italic, List, ListOrdered,
  Minus, Plus, Square, Strikethrough, Underline,
} from 'lucide-react';
import { COLOUR_SPHERE, Spectrum } from './ColorPicker';
import type { ListKind, TextBlock } from '../types';
import { GlassSlider } from './GlassSlider';
import { OnScreen } from './onScreen';
import { TEXT_FONTS, fontStack, nextTextSize } from '../editor/textStyle';
import { activeTextEditor } from '../editor/textEditing';
import { useKeyboard } from '../services/keyboard';
import { useBack } from '../services/backStack';
import { syncGlass, useGlass } from '../services/nativeGlass';
import { useElastic } from './elastic';
import { useScrollStrip } from './scrollStrip';

/** Ink colours offered for text (the pen's palette). */
const TEXT_COLORS = ['#111827', '#6B7280', '#1A73E8', '#D93025', '#188038', '#E37400', '#9B51E0', '#FFFFFF'];
/** Box colours offered (light, so text stays readable on them); null: no box. */
const BOX_COLORS: (string | null)[] = [null, '#FFF4B8', '#FFE0B2', '#FADADD', '#E1F0FF', '#DDF3E4', '#EDE7F6', '#ECEFF1', '#FFFFFF', '#1F2937'];
/** Space added around the text when a box gets a colour (px: sideways, up and down). */
const BOX_PADDING: [number, number] = [8, 5];
const MAX_RADIUS = 40;

/**
 * Formatting of the text box being edited: size, bold / italic / underline / strikethrough,
 * alignment, typeface, lists (acting on the paragraphs selected in the editor), colour, and the
 * box (its colour and the rounding of its corners). A bar of glass standing on the on-screen
 * keyboard, or by the box (Editor `AnchoredTextFormatBar`). The bar takes no focus (pointerdown and
 * mousedown prevented), so the text being typed keeps the keyboard: a focus change would end the
 * editing (the box saves on blur). Menus open over the page (the bar scrolls sideways and would
 * cut them off); colours and the corner rounding are picked with the pointer only (an input box
 * would take the focus).
 */

/** A menu by `anchor`, on the side with more room (above a bar standing on the keyboard). */
const Floating: React.FC<{ anchor: DOMRect; width: number; children: React.ReactNode }> = ({ anchor, width, children }) => {
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, anchor.left));
  const below = window.innerHeight - useKeyboard() - anchor.bottom - 16, above = anchor.top - 16;
  const side: React.CSSProperties = below >= above ? { top: anchor.bottom + 8, maxHeight: below } : { bottom: window.innerHeight - anchor.top + 8, maxHeight: above };
  return createPortal(
    <OnScreen
      data-no-pan
      data-text-format
      className="fixed z-[200] glass-panel text-gray-900 dark:text-gray-100 rounded-[22px] p-2 overflow-y-auto no-scrollbar pop-enter"
      style={{ left, width, ...side }}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {children}
    </OnScreen>,
    document.body
  );
};

/** `at`: the screen x its middle goes to (kept on the screen); null: the middle of the screen. */
export const TextFormatBar: React.FC<{ block: TextBlock; onChange: (patch: Partial<TextBlock>) => void; at: number | null }> = ({ block, onChange, at }) => {
  const bar = useRef<HTMLDivElement>(null);
  useGlass(bar);
  useElastic(bar);
  const strip = useScrollStrip(false, '');
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const room = el.parentElement!.clientWidth - 16;
    setLeft(Math.max(0, Math.min(room - el.offsetWidth, (at ?? window.innerWidth / 2) - 8 - el.offsetWidth / 2)));
    syncGlass();
  });

  // On the tap, not the press: a finger sliding the bar along sets nothing on its way. The bar's
  // own handlers keep the focus in the text.
  const act = (fn: () => void) => ({ onClick: fn });
  const toggle = (on: boolean | undefined) =>
    `w-11 h-11 [&>svg]:w-5 [&>svg]:h-5 flex-shrink-0 flex items-center justify-center rounded-full glass-press ${on ? 'glass-chosen' : 'hover:bg-black/5 dark:hover:bg-white/10'}`;
  const family = block.fontFamily ?? 'sans';
  const [open, setOpen] = useState<{ what: 'font' | 'colour' | 'box'; at: DOMRect } | null>(null);
  useBack(!!open, () => setOpen(null));
  const toggleMenu = (what: 'font' | 'colour' | 'box') => (e: React.MouseEvent) => {
    const at = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setOpen((o) => (o?.what === what ? null : { what, at }));
  };
  const current = TEXT_FONTS.find((f) => f.id === family) ?? TEXT_FONTS[0];
  // The caret's list kind (the list buttons show it), followed as the caret moves.
  const [list, setList] = useState<ListKind | null>(null);
  useEffect(() => {
    const update = () => setList(activeTextEditor.current?.listAtCaret() ?? null);
    update();
    document.addEventListener('selectionchange', update);
    return () => document.removeEventListener('selectionchange', update);
  }, []);
  const listButton = (kind: ListKind, icon: React.ReactNode, title: string) => (
    <button
      {...act(() => {
        activeTextEditor.current?.toggleList(kind);
        setList(activeTextEditor.current?.listAtCaret() ?? null);
      })}
      className={toggle(list === kind)}
      title={title}
    >
      {icon}
    </button>
  );
  /** A box colour: the text keeps its place (the box grows around it by its padding). */
  const setBox = (c: string | null) => {
    if (!c) return onChange({ background: undefined });
    if (block.padding) return onChange({ background: c });
    const [px, py] = BOX_PADDING;
    onChange({ background: c, padding: BOX_PADDING, x: block.x - px, y: block.y - py, width: block.width + 2 * px, ...(block.height ? { height: block.height + 2 * py } : {}) });
  };
  const sep = <div className="w-px h-6 bg-[rgba(128,128,128,0.3)] mx-1 flex-shrink-0" />;
  const groups = [...new Set(TEXT_FONTS.map((f) => f.group))];
  return (
    <div
      ref={bar}
      data-glass
      data-viewport-hole
      className="glass-pill pointer-events-auto rounded-full h-[52px] px-1 max-w-full min-w-0 text-[15px] font-medium text-gray-700 dark:text-gray-200"
      style={{ marginLeft: left ?? 0, visibility: left === null ? 'hidden' : undefined }}
      data-no-pan
      data-text-format
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div ref={strip.ref} onScroll={strip.onScroll} style={strip.style} className="h-full flex items-center gap-0.5 rounded-full overflow-x-auto overscroll-contain no-scrollbar">
      <button {...act(() => onChange({ fontSize: nextTextSize(block.fontSize, -1) }))} className={toggle(false)} title="Smaller text">
        <Minus className="w-4 h-4" />
      </button>
      <span className="w-9 text-center tabular-nums flex-shrink-0" title="Text size">{Math.round(block.fontSize)}</span>
      <button {...act(() => onChange({ fontSize: nextTextSize(block.fontSize, 1) }))} className={toggle(false)} title="Larger text">
        <Plus className="w-4 h-4" />
      </button>
      {sep}
      <button {...act(() => onChange({ bold: !block.bold }))} className={toggle(block.bold)} title="Bold">
        <Bold className="w-4 h-4" />
      </button>
      <button {...act(() => onChange({ italic: !block.italic }))} className={toggle(block.italic)} title="Italic">
        <Italic className="w-4 h-4" />
      </button>
      <button {...act(() => onChange({ underline: !block.underline }))} className={toggle(block.underline)} title="Underline">
        <Underline className="w-4 h-4" />
      </button>
      <button {...act(() => onChange({ strike: !block.strike }))} className={toggle(block.strike)} title="Strikethrough">
        <Strikethrough className="w-4 h-4" />
      </button>
      {sep}
      {(['left', 'center', 'right'] as const).map((a) => (
        <button
          key={a}
          {...act(() => onChange({ align: a === 'left' ? undefined : a, paras: block.paras?.map(({ align: _drop, ...q }) => q) }))}
          className={toggle((block.align ?? 'left') === a)}
          title={a === 'left' ? 'Align left' : a === 'center' ? 'Centre' : 'Align right'}
        >
          {a === 'left' ? <AlignLeft className="w-4 h-4" /> : a === 'center' ? <AlignCenter className="w-4 h-4" /> : <AlignRight className="w-4 h-4" />}
        </button>
      ))}
      {sep}
      <button
        onClick={toggleMenu('font')}
        className={`px-3 h-11 flex-shrink-0 rounded-full flex items-center gap-1.5 transition active:scale-95 whitespace-nowrap ${open?.what === 'font' ? 'bg-black/10 dark:bg-white/15' : 'hover:bg-black/5 dark:hover:bg-white/10'}`}
        style={{ fontFamily: fontStack(current.id) }}
        title="Typeface"
      >
        {current.label}
        <ChevronDown className="w-3.5 h-3.5 opacity-70" />
      </button>
      {open?.what === 'font' && (
        <Floating anchor={open.at} width={240}>
          {groups.map((g) => (
            <div key={g}>
              <div className="px-3 pt-2 pb-1 text-[13px] font-semibold text-gray-500 dark:text-gray-400">{g}</div>
              {TEXT_FONTS.filter((f) => f.group === g).map((f) => (
                <button
                  key={f.id}
                  {...act(() => {
                    onChange({ fontFamily: f.id });
                    setOpen(null);
                  })}
                  className={`w-full text-left px-3 py-2 rounded-xl text-[16px] ${family === f.id ? 'bg-blue-600 text-white' : 'hover:bg-black/5 dark:hover:bg-white/10'}`}
                  style={{ fontFamily: fontStack(f.id) }}
                >
                  {f.label}
                </button>
              ))}
            </div>
          ))}
        </Floating>
      )}
      {sep}
      {listButton('bullet', <List className="w-4 h-4" />, 'Bulleted list')}
      {listButton('number', <ListOrdered className="w-4 h-4" />, 'Numbered list')}
      {listButton('letter', <span className="text-[13px] font-bold leading-none">a.</span>, 'Lettered list')}
      {listButton('check', <CheckSquare className="w-4 h-4" />, 'Checklist')}
      <button {...act(() => activeTextEditor.current?.indent(-1))} className={toggle(false)} title="Outdent">
        <IndentDecrease className="w-4 h-4" />
      </button>
      <button {...act(() => activeTextEditor.current?.indent(1))} className={toggle(false)} title="Indent">
        <IndentIncrease className="w-4 h-4" />
      </button>
      {sep}
      {TEXT_COLORS.map((c) => (
        <button
          key={c}
          {...act(() => onChange({ color: c }))}
          className={`w-8 h-8 mx-1 flex-shrink-0 rounded-full transition active:scale-90 ${block.color.toLowerCase() === c.toLowerCase() ? 'ring-2 ring-blue-500 border-2 border-white dark:border-ui-panel' : 'ring-1 ring-black/15 dark:ring-white/30'}`}
          style={{ backgroundColor: c }}
          title="Text colour"
        />
      ))}
      <button
        onClick={toggleMenu('colour')}
        className={`w-8 h-8 mx-1 flex-shrink-0 rounded-full flex items-center justify-center transition active:scale-90 ${open?.what === 'colour' ? 'ring-2 ring-blue-500' : ''}`}
        style={COLOUR_SPHERE}
        title="Any colour"
      >
        <Plus className="w-3 h-3 text-gray-700" strokeWidth={3} />
      </button>
      {open?.what === 'colour' && (
        <Floating anchor={open.at} width={240}>
          <div className="p-1.5">
            <Spectrum value={block.color} onChange={(c) => onChange({ color: c })} pointerOnly />
          </div>
        </Floating>
      )}
      {sep}
      <button
        onClick={toggleMenu('box')}
        className={`px-3 h-11 flex-shrink-0 rounded-full flex items-center gap-1.5 transition active:scale-95 ${open?.what === 'box' ? 'bg-black/10 dark:bg-white/15' : 'hover:bg-black/5 dark:hover:bg-white/10'}`}
        title="Box colour and corners"
      >
        <Square className="w-4 h-4" style={{ fill: block.background ?? 'none', borderRadius: 3 }} />
        Box
        <ChevronDown className="w-3.5 h-3.5 opacity-70" />
      </button>
      {open?.what === 'box' && (
        <Floating anchor={open.at} width={260}>
          <div className="px-2 pt-1 pb-1 text-[13px] font-semibold text-gray-500 dark:text-gray-400">Box colour</div>
          <div className="grid grid-cols-5 gap-1.5 px-1.5 pb-2">
            {BOX_COLORS.map((c) => (
              <button
                key={c ?? 'none'}
                {...act(() => setBox(c))}
                className={`h-9 rounded-xl flex items-center justify-center text-[11px] ${(block.background ?? null) === c ? 'ring-2 ring-blue-500' : 'ring-1 ring-black/15 dark:ring-white/25'}`}
                style={{ backgroundColor: c ?? 'transparent' }}
                title={c ? 'Box colour' : 'No box colour'}
              >
                {c ? '' : 'None'}
              </button>
            ))}
          </div>
          <div className="px-1.5 pb-1">
            <Spectrum value={block.background ?? '#FFF4B8'} onChange={(c) => setBox(c)} pointerOnly />
          </div>
          <div className="px-2 pt-2 flex items-center justify-between text-[13px] font-semibold text-gray-500 dark:text-gray-400">
            <span>Corner rounding</span>
            <span className="tabular-nums font-normal">{Math.round(block.radius ?? 0)} px</span>
          </div>
          <GlassSlider label="Corner rounding" takesFocus={false} value={Math.min(MAX_RADIUS, block.radius ?? 0)} min={0} max={MAX_RADIUS} onChange={(v) => onChange({ radius: v || undefined })} />
        </Floating>
      )}
      </div>
    </div>
  );
};
