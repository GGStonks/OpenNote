import React from 'react';
import { X } from 'lucide-react';
import { GlassButton } from './GlassButton';

/** A sheet's or dialog's way out: a round button in the bar's corner (44 px to touch). */
export const CloseButton: React.FC<{ onClick: () => void; title?: string }> = ({ onClick, title = 'Close' }) => (
  <GlassButton onClick={onClick} title={title} aria-label={title} className="w-11 h-11 -my-1.5 -mr-1.5 flex-shrink-0">
    <X className="w-5 h-5" strokeWidth={2.25} />
  </GlassButton>
);
