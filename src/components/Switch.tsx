import React from 'react';

/** An on/off switch: a real checkbox (keyboard, screen readers) drawn as iOS draws its switches, green when on. */
export const Switch: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label?: string }> = ({ checked, onChange, label }) => (
  <span className="relative inline-flex flex-shrink-0 w-[62px] h-7">
    <input
      type="checkbox"
      role="switch"
      aria-label={label}
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      className="peer absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
    />
    {/* The colours by `checked`, not `peer-checked:`: the dark theme's off colour won over it, and on looked off. */}
    <span className={`absolute inset-0 rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 dark:peer-focus-visible:ring-offset-0 ${checked ? 'bg-[#34C759] dark:bg-[#30D158]' : 'bg-[rgba(120,120,128,0.22)] dark:bg-[rgba(120,120,128,0.42)]'}`} />
    <span className="absolute top-0.5 left-0.5 w-[37px] h-6 rounded-full bg-[#fff] shadow-[0_1px_4px_rgba(0,0,0,0.18)] transition-transform duration-200 peer-checked:translate-x-[21px]" />
  </span>
);
