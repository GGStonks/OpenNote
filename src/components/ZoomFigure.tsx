import React, { useSyncExternalStore } from 'react';
import { zoomFigure } from '../editor/zoomFigure';

/** "115%", live while two fingers zoom; as wide for every zoom, so that its pill keeps still. */
export const ZoomFigure: React.FC = () => (
  <span className="inline-block min-w-[4.5ch] text-center" data-zoom-figure>
    {useSyncExternalStore(zoomFigure.subscribe, zoomFigure.get)}%
  </span>
);
