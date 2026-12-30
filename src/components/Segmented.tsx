import React from 'react';

/** One choice of a few (iOS's segmented control): the chosen one a raised capsule in the track. */
export function Segmented<T extends string>({ value, options, onChange, label, className = '' }: {
  value: T | null;
  options: readonly (readonly [T, React.ReactNode, string?])[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
}): React.ReactElement {
  return (
    <div role="radiogroup" aria-label={label} className={`flex p-[3px] rounded-full bg-[rgba(118,118,128,0.12)] dark:bg-[rgba(118,118,128,0.24)] ${className}`}>
      {options.map(([id, text, title]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          aria-label={title}
          title={title}
          onClick={() => onChange(id)}
          className={`flex-1 min-w-0 min-h-[34px] px-2.5 rounded-full flex items-center justify-center text-[13px] whitespace-nowrap transition-colors ${
            value === id ? 'bg-white dark:bg-ui-high font-semibold text-gray-900 dark:text-white shadow-[0_1px_4px_rgba(0,0,0,0.14)]' : 'font-medium text-gray-600 dark:text-gray-300'
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
