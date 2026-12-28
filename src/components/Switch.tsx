import React from 'react';

/** An on/off switch: a real checkbox (keyboard, screen readers) drawn as iOS draws its switches. */
export const Switch: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label?: string }> = ({ checked, onChange, label }) => (
  <span className="relative inline-flex flex-shrink-0 w-[46px] h-7">
    <input
      type="checkbox"
      role="switch"
      aria-label={label}
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      className="peer absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
    />
    <span className="absolute inset-0 rounded-full bg-gray-300 dark:bg-gray-600 transition-colors peer-checked:bg-blue-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 dark:peer-focus-visible:ring-offset-0" />
    <span className="absolute top-0.5 left-0.5 w-6 h-6 rounded-full bg-white shadow transition-transform peer-checked:translate-x-[18px]" />
  </span>
);
