import React from 'react';
import { X } from 'lucide-react';

/** A sheet's or dialog's way out: a round button in the bar's corner (44 px to touch). */
export const CloseButton: React.FC<{ onClick: () => void; title?: string }> = ({ onClick, title = 'Close' }) => (
  <button type="button" onClick={onClick} title={title} aria-label={title} className="group/close w-11 h-11 -my-1.5 -mr-1.5 flex-shrink-0 flex items-center justify-center">
    <span className="w-8 h-8 rounded-full flex items-center justify-center bg-[rgba(120,120,128,0.14)] dark:bg-[rgba(120,120,128,0.28)] text-gray-600 dark:text-gray-300 group-active/close:opacity-60 transition-opacity">
      <X className="w-[18px] h-[18px]" strokeWidth={2.25} />
    </span>
  </button>
);
