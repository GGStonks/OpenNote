import React from 'react';
import type { EraserMode, PenStyle, ShapeMode } from '../types';

/**
 * The dock's tools, drawn as things (in the spirit of PencilKit's palette, not its drawings): each
 * stands upright, tip up, whole, with its ink on its tip. They are lit from the left like the bodies
 * they are, and a thin dark outline keeps them apart from white paper seen through the glass.
 */

const EDGE = { stroke: 'rgba(17,20,28,0.42)', strokeWidth: 0.7, strokeLinejoin: 'round' as const };

/** The materials: once in the page, for every drawing. */
export const ToolArtDefs: React.FC = () => (
  <svg width="0" height="0" className="absolute" aria-hidden="true">
    <defs>
      <linearGradient id="art-body">
        <stop offset="0" stopColor="#BFC5D0" />
        <stop offset="0.24" stopColor="#FFFFFF" />
        <stop offset="0.62" stopColor="#F0F2F6" />
        <stop offset="1" stopColor="#ADB4C1" />
      </linearGradient>
      <linearGradient id="art-grip">
        <stop offset="0" stopColor="#14161B" />
        <stop offset="0.3" stopColor="#5A606D" />
        <stop offset="0.62" stopColor="#2B2E36" />
        <stop offset="1" stopColor="#121318" />
      </linearGradient>
      <linearGradient id="art-steel">
        <stop offset="0" stopColor="#868D9A" />
        <stop offset="0.32" stopColor="#FAFBFD" />
        <stop offset="0.66" stopColor="#C6CCD6" />
        <stop offset="1" stopColor="#767D8A" />
      </linearGradient>
      <linearGradient id="art-rubber">
        <stop offset="0" stopColor="#E07A90" />
        <stop offset="0.3" stopColor="#FFC9D2" />
        <stop offset="0.65" stopColor="#F79FB0" />
        <stop offset="1" stopColor="#CC637A" />
      </linearGradient>
      <linearGradient id="art-wood">
        <stop offset="0" stopColor="#C99B63" />
        <stop offset="0.35" stopColor="#F8DDB4" />
        <stop offset="1" stopColor="#BE8E56" />
      </linearGradient>
      {/* Laid over a part in the ink's colour: rounds it. */}
      <linearGradient id="art-round">
        <stop offset="0" stopColor="#000" stopOpacity="0.3" />
        <stop offset="0.28" stopColor="#FFF" stopOpacity="0.5" />
        <stop offset="0.6" stopColor="#FFF" stopOpacity="0" />
        <stop offset="1" stopColor="#000" stopOpacity="0.3" />
      </linearGradient>
      <radialGradient id="art-glow">
        <stop offset="0" stopColor="#FF3B30" stopOpacity="0.95" />
        <stop offset="0.35" stopColor="#FF3B30" stopOpacity="0.45" />
        <stop offset="1" stopColor="#FF3B30" stopOpacity="0" />
      </radialGradient>
    </defs>
  </svg>
);

const Art: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <svg viewBox="0 0 32 48" className="tool-art" aria-hidden="true">{children}</svg>
);

/** A part in a colour of its own, rounded as the rest. */
const Tinted: React.FC<{ d: string; color: string }> = ({ d, color }) => (
  <>
    <path d={d} fill={color} />
    <path d={d} fill="url(#art-round)" {...EDGE} />
  </>
);

/** The barrel from `y` down to the drawing's foot, `w` wide. */
const Barrel: React.FC<{ y: number; w: number }> = ({ y, w }) => {
  const l = 16 - w / 2, r = 16 + w / 2;
  return <path d={`M${l} ${y}H${r}V42.2A4.2 4.2 0 0 1 ${r - 4.2} 46.4H${l + 4.2}A4.2 4.2 0 0 1 ${l} 42.2Z`} fill="url(#art-body)" {...EDGE} />;
};

export const PenArt: React.FC<{ color: string; kind: PenStyle }> = ({ color, kind }) => (
  <Art>
    {kind === 'ballpoint' ? (
      <>
        <path d="M16 1.6L21 17H11Z" fill="url(#art-steel)" {...EDGE} />
        <Tinted color={color} d="M16 1.6L18.1 8H13.9Z" />
      </>
    ) : (
      <>
        <path d="M16 1.2C17.4 5 21.4 9.4 21.4 13.2L19.8 17.4H12.2L10.6 13.2C10.6 9.4 14.6 5 16 1.2Z" fill="url(#art-steel)" {...EDGE} />
        <Tinted color={color} d="M16 1.2C16.8 3.4 18.4 5.8 19.6 8.1C17.6 9.3 14.4 9.3 12.4 8.1C13.6 5.8 15.2 3.4 16 1.2Z" />
        <path d="M16 5.6V12" stroke="rgba(12,14,20,0.75)" strokeWidth="0.8" />
        <circle cx="16" cy="12.6" r="1.25" fill="rgba(12,14,20,0.8)" />
      </>
    )}
    <path d="M12 17.2H20L22.4 26H9.6Z" fill="url(#art-grip)" {...EDGE} />
    <Tinted color={color} d="M9.2 26H22.8V29H9.2Z" />
    <Barrel y={29} w={13.6} />
  </Art>
);

const MODE_MARK: Record<ShapeMode, React.ReactNode> = {
  curve: <path d="M12.9 32.2C13.4 26.6 18.6 32 19.1 26.4" />,
  line: <path d="M13 32.2L19 26.4" />,
  rectangle: <path d="M12.9 26.8H19.1V31.8H12.9Z" />,
  ellipse: <circle cx="16" cy="29.3" r="3.2" />,
  point: <circle cx="16" cy="29.3" r="1.5" fill="#1C1C1E" />,
};

/** The Draw tool: a pencil in its colour, what it draws on its label. */
export const ShapePenArt: React.FC<{ color: string; mode: ShapeMode }> = ({ color, mode }) => (
  <Art>
    <path d="M16 1.4L23 18.6C21.6 17.2 20 17.2 18.6 18.4C17 17 15 17 13.4 18.4C12 17.2 10.4 17.2 9 18.6Z" fill="url(#art-wood)" {...EDGE} />
    <Tinted color={color} d="M16 1.4L18.5 7.5C17 8.3 15 8.3 13.5 7.5Z" />
    <Tinted color={color} d="M9 18.6C10.4 17.2 12 17.2 13.4 18.4C15 17 17 17 18.6 18.4C20 17.2 21.6 17.2 23 18.6V40.4H9Z" />
    <path d="M13.4 18.8V40.2M18.6 18.8V40.2" stroke="rgba(0,0,0,0.16)" strokeWidth="0.7" />
    <path d="M8.8 40.4H23.2V43.4A3 3 0 0 1 20.2 46.4H11.8A3 3 0 0 1 8.8 43.4Z" fill="url(#art-steel)" {...EDGE} />
    <circle cx="16" cy="29.3" r="6" fill="#FFF" {...EDGE} />
    <g fill="none" stroke="#1C1C1E" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{MODE_MARK[mode]}</g>
  </Art>
);

export const HighlighterArt: React.FC<{ color: string }> = ({ color }) => (
  <Art>
    <Tinted color={color} d="M11.2 8.6L20.8 2.2V14.6H11.2Z" />
    <path d="M9.8 14.6H22.2L25 22H7Z" fill="url(#art-grip)" {...EDGE} />
    <Barrel y={22} w={18.4} />
    <Tinted color={color} d="M6.8 28H25.2V37H6.8Z" />
  </Art>
);

/** The precision eraser shows a smaller rubber. */
export const EraserArt: React.FC<{ mode: EraserMode }> = ({ mode }) => (
  <Art>
    {mode === 'partial' ? (
      <path d="M11 20V10A5 5 0 0 1 21 10V20Z" fill="url(#art-rubber)" {...EDGE} />
    ) : (
      <path d="M7.2 20V9.6A6.4 6.4 0 0 1 13.6 3.2H18.4A6.4 6.4 0 0 1 24.8 9.6V20Z" fill="url(#art-rubber)" {...EDGE} />
    )}
    <Barrel y={18.6} w={19.2} />
    <path d="M6.4 24.4H25.6V29.4H6.4Z" fill="#0A6CF0" />
    <path d="M6.4 31.2H25.6V33H6.4Z" fill="#0A6CF0" />
    <path d="M6.4 24.4H25.6V33H6.4Z" fill="url(#art-round)" />
  </Art>
);

export const LassoArt: React.FC<{ rect: boolean }> = ({ rect }) => (
  <Art>
    <g fill="rgba(10,122,255,0.16)" stroke="#0A7AFF" strokeWidth="2.3" strokeLinecap="round" strokeDasharray="3.1 3.5">
      {rect ? <rect x="4.6" y="2.6" width="22.8" height="14.2" rx="2.4" /> : <ellipse cx="16" cy="9.8" rx="12" ry="7.4" />}
    </g>
    <path d="M16 16.4L20.4 26H11.6Z" fill="url(#art-steel)" {...EDGE} />
    <Tinted color="#0A7AFF" d="M10.4 26H21.6V29H10.4Z" />
    <Barrel y={29} w={11.2} />
  </Art>
);

export const TextArt: React.FC = () => (
  <Art>
    <rect x="2.6" y="8.4" width="26.8" height="33.6" rx="7.4" fill="#8F97A6" {...EDGE} />
    <rect x="2.6" y="8.4" width="26.8" height="30.4" rx="7.4" fill="url(#art-body)" {...EDGE} />
    <path d="M8.8 15.4H23.2V20.2H21.4C21 18.4 20.2 17.8 18.6 17.8H17.8V29C17.8 30.3 18.3 30.6 20 30.8V32.2H12V30.8C13.7 30.6 14.2 30.3 14.2 29V17.8H13.4C11.8 17.8 11 18.4 10.6 20.2H8.8Z" fill="#1C1C1E" />
  </Art>
);

export const RulerArt: React.FC = () => (
  <Art>
    <rect x="7.6" y="2" width="16.8" height="44.4" rx="3" fill="url(#art-steel)" {...EDGE} />
    <path d="M8 7H16M8 10.6H12.4M8 14.2H12.4M8 17.8H16M8 21.4H12.4M8 25H12.4M8 28.6H16M8 32.2H12.4M8 35.8H12.4M8 39.4H16" stroke="#1C1F26" strokeWidth="1.3" />
    <circle cx="20" cy="41.6" r="1.7" fill="rgba(20,23,30,0.7)" />
  </Art>
);

export const LaserArt: React.FC = () => (
  <Art>
    <circle cx="16" cy="8" r="8" fill="url(#art-glow)" />
    <circle cx="16" cy="8" r="2.5" fill="#FF3B30" />
    <circle cx="16" cy="8" r="1.1" fill="#FFE3E0" />
    <path d="M12.6 15.4H19.4L21.4 21H10.6Z" fill="url(#art-steel)" {...EDGE} />
    <path d="M10.6 21H21.4V42.2A4.2 4.2 0 0 1 17.2 46.4H14.8A4.2 4.2 0 0 1 10.6 42.2Z" fill="url(#art-grip)" {...EDGE} />
    <circle cx="16" cy="29" r="2.4" fill="#FF3B30" stroke="rgba(0,0,0,0.5)" strokeWidth="0.7" />
  </Art>
);
