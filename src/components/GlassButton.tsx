import React, { useRef } from 'react';
import { useElastic } from './elastic';

/**
 * A button of Liquid Glass standing on the page's own content (the library, a sheet): clear, or
 * tinted by the accent for the screen's main action. It gives under the finger as the bars do
 * (elastic.ts). Over the native canvas the bars' glass is the canvas's instead (nativeGlass.ts).
 */
export const GlassButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { tint?: boolean }> = ({ tint, className = '', type = 'button', ...rest }) => {
  const ref = useRef<HTMLButtonElement>(null);
  useElastic(ref);
  return <button ref={ref} type={type} className={`glass-button ${tint ? 'glass-tinted' : ''} rounded-full flex items-center justify-center ${className}`} {...rest} />;
};
