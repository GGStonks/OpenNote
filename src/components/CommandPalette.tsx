import React, { useEffect, useRef, useState } from 'react';
import { Search, PenLine, Spline, Highlighter, Eraser, Lasso, Type, Hand, Pointer, FileDown, Plus, Moon, Sun, Monitor, Sparkles, Maximize, LayoutTemplate, Sigma, Image, Eye } from 'lucide-react';
import { ToolType } from '../types';
import { useBack } from '../services/backStack';

export interface CommandItem {
  id: string;
  title: string;
  category: 'Tools' | 'Canvas' | 'Paper' | 'Actions';
  icon: React.ReactNode;
  shortcut?: string;
  action: () => void;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectTool: (tool: ToolType) => void;
  onAddPage: () => void;
  onZoomFit: () => void;
  onToggleTheme: () => void;
  isDarkTheme: boolean;
  onOpenMirror: () => void;
  onExportPdf: () => void;
  onConvertAi: () => void;
  onInsertLatex: () => void;
  onInsertImage: () => void;
  onToggleZen: () => void;
  onOpenPaper: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = (p) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands: CommandItem[] = [
    // Tools
    { id: 'tool-pen', title: 'Switch to pen', category: 'Tools', icon: <PenLine className="w-4 h-4" strokeWidth={1.75} />, shortcut: '1', action: () => { p.onSelectTool('pen'); p.onClose(); } },
    { id: 'tool-shape', title: 'Switch to smart pen', category: 'Tools', icon: <Spline className="w-4 h-4" strokeWidth={1.75} />, shortcut: '7', action: () => { p.onSelectTool('shape'); p.onClose(); } },
    { id: 'tool-hl', title: 'Switch to highlighter', category: 'Tools', icon: <Highlighter className="w-4 h-4" strokeWidth={1.75} />, shortcut: '2', action: () => { p.onSelectTool('highlighter'); p.onClose(); } },
    { id: 'tool-eraser', title: 'Switch to eraser', category: 'Tools', icon: <Eraser className="w-4 h-4" strokeWidth={1.75} />, shortcut: '3', action: () => { p.onSelectTool('eraser'); p.onClose(); } },
    { id: 'tool-lasso', title: 'Switch to lasso', category: 'Tools', icon: <Lasso className="w-4 h-4" strokeWidth={1.75} />, shortcut: '4', action: () => { p.onSelectTool('lasso'); p.onClose(); } },
    { id: 'tool-text', title: 'Switch to text', category: 'Tools', icon: <Type className="w-4 h-4" strokeWidth={1.75} />, shortcut: '5', action: () => { p.onSelectTool('text'); p.onClose(); } },
    { id: 'tool-hand', title: 'Switch to hand', category: 'Tools', icon: <Hand className="w-4 h-4" strokeWidth={1.75} />, shortcut: '6', action: () => { p.onSelectTool('hand'); p.onClose(); } },

    // Canvas
    { id: 'canvas-zoom-fit', title: 'Zoom to fit', category: 'Canvas', icon: <Maximize className="w-4 h-4" strokeWidth={1.75} />, shortcut: '⌘0', action: () => { p.onZoomFit(); p.onClose(); } },
    { id: 'canvas-new-page', title: 'Add page', category: 'Canvas', icon: <Plus className="w-4 h-4" strokeWidth={1.75} />, shortcut: '⌘N', action: () => { p.onAddPage(); p.onClose(); } },
    { id: 'canvas-zen', title: 'Zen mode', category: 'Canvas', icon: <Eye className="w-4 h-4" strokeWidth={1.75} />, shortcut: 'Tab', action: () => { p.onToggleZen(); p.onClose(); } },

    // Paper & Theme
    { id: 'paper-settings', title: 'Change paper', category: 'Paper', icon: <LayoutTemplate className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onOpenPaper(); p.onClose(); } },
    { id: 'toggle-theme', title: p.isDarkTheme ? 'Light appearance' : 'Dark appearance', category: 'Paper', icon: p.isDarkTheme ? <Sun className="w-4 h-4" strokeWidth={1.75} /> : <Moon className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onToggleTheme(); p.onClose(); } },

    // Actions
    { id: 'action-mirror', title: 'Cast note to PC', category: 'Actions', icon: <Monitor className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onOpenMirror(); p.onClose(); } },
    { id: 'action-export-pdf', title: 'Export…', category: 'Actions', icon: <FileDown className="w-4 h-4" strokeWidth={1.75} />, shortcut: '⌘E', action: () => { p.onExportPdf(); p.onClose(); } },
    { id: 'action-ai', title: 'Transcribe page to LaTeX', category: 'Actions', icon: <Sparkles className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onConvertAi(); p.onClose(); } },
    { id: 'action-insert-latex', title: 'Insert LaTeX / TikZ block', category: 'Actions', icon: <Sigma className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onInsertLatex(); p.onClose(); } },
    { id: 'action-insert-img', title: 'Insert image', category: 'Actions', icon: <Image className="w-4 h-4" strokeWidth={1.75} />, action: () => { p.onInsertImage(); p.onClose(); } },
  ];

  const filtered = commands.filter((cmd) => {
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return cmd.title.toLowerCase().includes(q) || cmd.category.toLowerCase().includes(q);
  });

  useEffect(() => {
    if (p.isOpen) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [p.isOpen]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => (i + 1) % Math.max(1, filtered.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => (i - 1 + filtered.length) % Math.max(1, filtered.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (filtered[selectedIndex]) {
        filtered[selectedIndex].action();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      p.onClose();
    }
  };

  useBack(p.isOpen, p.onClose);
  if (!p.isOpen) return null;

  return (
    <div
      data-viewport-hole
      className="fixed inset-0 z-[10001] bg-black/40 flex items-start justify-center pt-[15vh] px-4 select-none"
      onClick={p.onClose}
      data-no-pan
    >
      <div
        className="glass-panel rounded-[28px] w-full max-w-lg overflow-hidden pop-enter flex flex-col text-gray-900 dark:text-gray-100"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Search header */}
        <div className="flex items-center gap-3 px-5 h-14 border-b border-gray-200/50 dark:border-white/10">
          <Search className="w-5 h-5 text-gray-500 dark:text-gray-400 flex-shrink-0" strokeWidth={1.75} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search commands"
            aria-label="Search commands"
            className="flex-1 bg-transparent text-[17px] outline-none text-gray-900 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400 select-text"
          />
        </div>

        {/* Command list */}
        <div className="max-h-[50vh] overflow-y-auto p-2 no-scrollbar">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-sm text-gray-500 dark:text-gray-400">
              No matching commands
            </div>
          ) : (
            filtered.map((cmd, idx) => {
              const active = idx === selectedIndex;
              return (
                <button
                  key={cmd.id}
                  onClick={cmd.action}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`w-full flex items-center justify-between px-3 min-h-[44px] rounded-[16px] text-[15px] text-left ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'text-gray-900 dark:text-gray-100'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span className={active ? '' : 'text-gray-600 dark:text-gray-300'}>
                      {cmd.icon}
                    </span>
                    <span className="truncate">{cmd.title}</span>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {cmd.shortcut && (
                      <kbd className={`text-[13px] font-sans ${active ? 'text-white/80' : 'text-gray-500 dark:text-gray-400'}`}>
                        {cmd.shortcut}
                      </kbd>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
