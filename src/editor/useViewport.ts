import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { GestureBus } from './gestures';
import { setTilesPaused, tileWork } from './tileWork';
import { crashLog, powerState } from '../services/crashLog';
import { nativePinch } from './nativePinch';
import { cameraFeed, onRustGesture, rustViewportCamera, rustViewportLayout, rustViewportSet, rustViewportShown, shellPushesCamera, type RustCamera, type RustViewportLayout } from '../services/rustCore';
import { frameRate } from '../services/frameRate';
import { zoomFigure } from './zoomFigure';
import {
  FIT_MARGIN, MAX_ZOOM, MIN_ZOOM, MOMENTUM_MIN_SPEED, MOMENTUM_STOP_SPEED, PINCH_START, PULL_EDGE, PULL_RESISTANCE, PULL_THRESHOLD,
  BROAD_RADIUS, PALM_RADIUS, RELEASE_RECENT_MS, TAP_MAX_MS, TAP_SLOP, VELOCITY_WINDOW_MS, clampZoom, fitWidthZoom as fitZoomFor, momentumStep, pinchZoom, releaseVelocity,
  shouldRebase, snapsToFit, subPixel,
} from './viewportMath';
import { platformKind } from '../platform';
import { BARS_MOVED } from '../services/nativeGlass';

export { FIT_MARGIN, MAX_ZOOM, MIN_ZOOM, PULL_THRESHOLD };

interface Options {
  contentWidth: number;
  fingersNavigate: () => boolean; // true when a single finger should scroll (stylus-only / hand tool)
  gestures: GestureBus;
  onFingerTap?: (fingers: number) => void;
  /** Distance (px) the note is pulled past its end; 0 when released. */
  onPull?: (distance: number) => void;
  /** The pull reached PULL_THRESHOLD. */
  onPullCommit?: () => void;
  /** The Pencil scrolls too (hand tool). */
  penScrolls?: () => boolean;
  /**
   * What "fit to width" fits: the page on screen (its left edge and width in the unzoomed content).
   * Without it, the whole content (the widest page and the padding around it).
   */
  fitTarget?: () => { left: number; width: number } | null;
  /** Rust owns the camera while the native canvas draws the note (rust/DECISIONS.md ADR-006). */
  rust?: RustOwner;
}

/**
 * The Rust camera (crates/viewport, a port of this file's gestures) moves the note while the native
 * canvas draws it: the shell hands it two-finger touches, the canvas draws at the display's rate,
 * and this hook only mirrors it on the page's frames (scroll, zoom and the content's transform, so
 * text, formulas, the selection and live ink follow the ink), sends the layout and its own views
 * (fit to width, fit page, saved views, the keyboard, the wheel, going to a page, its own scroll).
 * One finger, the pen and taps stay the page's.
 */
export interface RustOwner {
  owned: boolean;
  /** The surface's corner in the content and the pages on it (surface px; a new array when they change). */
  layout: () => { surface: [number, number]; sheets: [number, number, number, number][]; contentHeight: number; follow: boolean };
}

export type FitMode = 'width' | 'page' | null;

/** A view to come back to: the content point (unscaled px) at the screen's top-left corner, the zoom, and the fit. */
export interface SavedView {
  zoom: number;
  cx: number;
  cy: number;
  fit: FitMode;
}

/** What a finger drags on the note, content px at zoom 1 (RustViewportLayout `grips`, `gripLine`). */
function gripsOf(outer: HTMLElement, contentWidth: number): Pick<RustViewportLayout, 'grips' | 'gripLine'> {
  const grips: RustViewportLayout['grips'] = [];
  let gripLine: RustViewportLayout['gripLine'] = null;
  const els = outer.querySelectorAll<HTMLElement>('[data-grip]');
  if (!els.length) return { grips, gripLine };
  const o = outer.getBoundingClientRect(), k = o.width / contentWidth;
  const px = (v: number) => Math.round((v / k) * 100) / 100;
  for (const el of els) {
    const r = el.getBoundingClientRect(), x = px(r.left - o.left), y = px(r.top - o.top);
    const line = el.dataset.grip?.split(',').map(Number);
    if (line?.length === 5) gripLine = [x + line[0], y + line[1], x + line[2], y + line[3], line[4]];
    else grips.push([x, y, px(r.width), px(r.height)]);
  }
  return { grips, gripLine };
}

/** Window event after a zoom has placed the content (scroll and sub-pixel translate): ink canvases re-align to the pixel grid. */
export const CONTENT_PLACED = 'opennote-content-placed';
/** Window event: a selection or its handles (`data-grip`) are elsewhere; the Rust camera is told where. */
export const GRIPS_MOVED = 'opennote-grips-moved';

/** A content point (unscaled px, relative to the zoomed content) and where it goes on screen. */
interface Anchor {
  cx: number;
  cy: number;
  sx: number;
  sy: number;
}

/*
 * A pinch that has scaled the page REBASE_RATIO since the zoom it is drawn at commits that zoom
 * while the fingers are still down, and goes on from there: pictures, LaTeX, text and paper are
 * drawn again at the new scale (stretched from the pinch's start, a pinch from 30% to 300% showed
 * them blurred). At most every REBASE_MIN_MS. The constants and arithmetic: viewportMath.ts.
 */

/**
 * Which draws a pinch on iOS: the page (its own transform: the real note all round, zooming out
 * too), or in Low Power Mode, where WebKit draws the page at 30 fps, the shell's snapshot
 * (nativePinch.ts: fluid, but only what was on screen, scaled). A rule, not a measurement: one slow
 * pinch (the first after a start) must not hand every later one to the snapshot.
 */
// Not over the native canvas (App's `on-native-canvas`): it follows the page's pinch itself, and
// the shell's snapshot of the see-through web view would cover it (no ink while pinching).
const shellDrawsPinch = () => !!window.OpenNoteNative?.lowPower && !document.documentElement.classList.contains('on-native-canvas');

export function useViewport({ contentWidth, fingersNavigate: fingersNavigateProp, gestures, onFingerTap, onPull, onPullCommit, penScrolls, fitTarget, rust }: Options) {
  // Read through a ref: a new function on every render re-ran the gesture effect, whose clean-up
  // ended a pinch in progress (a render during the pinch, such as its zoom being committed on the
  // way, switched the GPU ink off).
  const fingersNavigateRef = useRef(fingersNavigateProp);
  fingersNavigateRef.current = fingersNavigateProp;
  const fitTargetRef = useRef(fitTarget);
  fitTargetRef.current = fitTarget;
  const penScrollsRef = useRef(penScrolls);
  penScrollsRef.current = penScrolls;
  const rustRef = useRef(rust);
  rustRef.current = rust;
  const rustOwned = !!rust?.owned;
  /** The Rust camera has this note's layout: camera changes go to it, and the page mirrors it. */
  const rustLive = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const outerRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoomState] = useState(1);
  const zoomRef = useRef(1);
  useLayoutEffect(() => {
    // While the Rust camera moves its own zoom is shown (`apply`).
    const c = rustLive.current ? cameraFeed.latest?.camera : null;
    if (!c?.gesture && !c?.moving) zoomFigure.set(zoom);
  }, [zoom]);
  const [fitMode, setFitModeState] = useState<FitMode>('width');
  const fitModeRef = useRef<FitMode>('width');
  /** Where to put the content after a zoom change (applied once the new size is laid out). */
  const anchor = useRef<Anchor | null>(null);
  const contentWidthRef = useRef(contentWidth);
  contentWidthRef.current = contentWidth;

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const last = useRef<{ x: number; y: number; t: number } | null>(null);
  const velocity = useRef({ x: 0, y: 0 });
  /** Recent finger positions (for the release velocity). */
  const history = useRef<{ x: number; y: number; t: number }[]>([]);
  /** Scroll distance not yet applied: scrolling is applied once per frame. */
  const pending = useRef({ x: 0, y: 0 });
  const scrollFrame = useRef<number | null>(null);
  const momentum = useRef<number | null>(null);
  const tap = useRef<{ start: number; fingers: number; moved: boolean; elsewhere: boolean; origins: Map<number, { x: number; y: number }> } | null>(null);
  /** Two fingers down: o = the point between them in the zoomed content's px when the pinch started. */
  /** o: the content point first between the fingers (outer px); c0 / c: the fingers' centre then / now (scroll view px). */
  /** native: the shell's pinch (nativePinch.ts) while it shows this one. */
  const pinch = useRef<{ d0: number; z0: number; o: { x: number; y: number }; c0: { x: number; y: number }; c: { x: number; y: number }; engaged: boolean; k: number; native: number | null; rebasedAt: number; seen?: number | null } | null>(null);
  /** Finger travel past the end of the note. */
  const pullRaw = useRef(0);
  const cb = useRef({ onFingerTap, onPull, onPullCommit });
  cb.current = { onFingerTap, onPull, onPullCommit };

  const setFitMode = (m: FitMode) => {
    fitModeRef.current = m;
    setFitModeState(m);
  };

  /**
   * Where the content's corner is on screen, relative to the scroll box, exactly (offsetLeft is
   * rounded to whole pixels: the content landed up to a pixel off after every zoom).
   */
  const contentCorner = (el: HTMLElement, outer: HTMLElement) => {
    const r = outer.getBoundingClientRect(), e = el.getBoundingClientRect();
    return { x: r.left - e.left - el.clientLeft, y: r.top - e.top - el.clientTop };
  };

  /** Content point under the screen point (sx, sy), relative to the scroll box. */
  const anchorAt = (sx: number, sy: number): Anchor | null => {
    const el = scrollRef.current, outer = outerRef.current;
    if (!el || !outer) return null;
    const z = zoomRef.current, o = contentCorner(el, outer);
    return { cx: (sx - o.x) / z, cy: (sy - o.y) / z, sx, sy };
  };

  /** The Rust camera's mirror: places the newest camera now (set while Rust owns the camera). */
  const placeRust = useRef<(() => void) | null>(null);

  const applyAnchor = () => {
    const el = scrollRef.current, outer = outerRef.current, a = anchor.current;
    anchor.current = null;
    // The Rust camera places the content itself: after a zoom it committed, its camera is placed
    // again on the new layout before the frame is painted. Its transform (the rest of the scroll's
    // rounding) cleared here left the content a fraction of a px off the camera for a frame, until
    // the mirror's next frame.
    if (rustLive.current && !a) {
      placeRust.current?.();
      return;
    }
    if (outer) {
      outer.style.transform = '';
      outer.style.transformOrigin = '';
    }
    if (!el || !outer || !a) return;
    const z = zoomRef.current;
    outer.style.translate = '';
    let o = contentCorner(el, outer);
    el.scrollLeft += a.cx * z + o.x - a.sx;
    el.scrollTop += a.cy * z + o.y - a.sy;
    // The browser rounds scroll positions: the rest of the way by a sub-pixel translation, so the
    // point under the fingers stays exactly where it was (the ink seemed to move slightly). Only
    // the rounding: where the scroll range stops the content short (zoomed out to the page's
    // width), it stays where scrolling can reach it.
    o = contentCorner(el, outer);
    const dx = subPixel(a.sx - (a.cx * z + o.x)), dy = subPixel(a.sy - (a.cy * z + o.y));
    if (dx || dy) outer.style.translate = `${dx}px ${dy}px`;
    window.dispatchEvent(new Event(CONTENT_PLACED));
  };

  /**
   * Sets the zoom, keeping `a` (default: the middle of the screen) in place. Below MIN_ZOOM only
   * as far as fitting the width (or `floor`, for fitting a page) needs.
   */
  const setView = useCallback((z: number, a?: Anchor | null, floor = Infinity) => {
    const el = scrollRef.current;
    if (!el) return;
    z = clampZoom(z, el.clientWidth, contentWidthRef.current, floor);
    anchor.current = a ?? anchorAt(el.clientWidth / 2, el.clientHeight / 2);
    if (Math.abs(z - zoomRef.current) < 1e-4) {
      applyAnchor();
      return;
    }
    zoomRef.current = z;
    setZoomState(z);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Fits the width of the page on screen (fitTarget), FIT_MARGIN screen px from either edge, keeping
   * the content at the top of the screen in place. v2.0.10 and earlier fitted the widest page plus
   * the padding around the surface: wide margins, and too small for narrower pages in a note that
   * mixes sizes or orientations.
   */
  const fitWidthZoom = (el: HTMLElement, t: { width: number }) => fitZoomFor(el.clientWidth, t.width);
  const fitWidth = useCallback((smooth = true) => {
    const el = scrollRef.current;
    if (!el || !el.clientWidth) return;
    setFitMode('width');
    if (rustLive.current) {
      const ft = fitTargetRef.current?.();
      void rustViewportSet({ op: 'fitWidth', target: ft ? [ft.left, ft.width] : null, smooth });
      return;
    }
    const t = fitTargetRef.current?.() ?? { left: 0, width: contentWidthRef.current };
    const z = fitWidthZoom(el, t);
    const a = anchorAt(0, 0);
    // The page's left edge goes FIT_MARGIN from the screen's.
    setView(z, a && { ...a, cx: t.left - FIT_MARGIN / z, sx: 0 });
  }, [setView]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Fits a rectangle of the content (unscaled px) on screen, centred: "fit page". */
  const zoomToRect = useCallback(
    (r: { x: number; y: number; width: number; height: number }) => {
      const el = scrollRef.current;
      if (!el || !el.clientWidth) return;
      setFitMode('page');
      if (rustLive.current) {
        void rustViewportSet({ op: 'zoomToRect', rect: [r.x, r.y, r.width, r.height], smooth: true });
        return;
      }
      const z = Math.min(el.clientWidth / r.width, el.clientHeight / r.height);
      setView(z, { cx: r.x + r.width / 2, cy: r.y + r.height / 2, sx: el.clientWidth / 2, sy: el.clientHeight / 2 }, z);
    },
    [setView]
  );

  /** The view as it is now (to come back to it: restoreView). */
  const viewState = useCallback((): SavedView | null => {
    const a = anchorAt(0, 0);
    return a ? { zoom: zoomRef.current, cx: a.cx, cy: a.cy, fit: fitModeRef.current } : null;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Back to a saved view: the same content point at the screen's top-left corner, at its zoom. A
   * view fitted to the width is fitted again (the screen may have turned since), at the same place.
   */
  const restoreView = useCallback(
    (v: SavedView, smooth = false) => {
      const el = scrollRef.current;
      if (!el || !el.clientWidth || !Number.isFinite(v.cx) || !Number.isFinite(v.cy) || !(v.zoom > 0)) return;
      if (rustLive.current) {
        setFitMode(v.fit);
        const ft = fitTargetRef.current?.();
        void rustViewportSet({ op: 'restore', view: { zoom: v.zoom, cx: v.cx, cy: v.cy, fit: v.fit }, target: ft ? [ft.left, ft.width] : null, smooth });
        return;
      }
      if (v.fit === 'width') {
        setFitMode('width');
        const t = fitTargetRef.current?.() ?? { left: 0, width: contentWidthRef.current };
        const z = fitWidthZoom(el, t);
        setView(z, { cx: t.left - FIT_MARGIN / z, cy: v.cy, sx: 0, sy: 0 });
      } else {
        setFitMode(v.fit);
        setView(v.zoom, { cx: v.cx, cy: v.cy, sx: 0, sy: 0 }, v.zoom);
      }
    },
    [setView] // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** Zooms by a factor about the middle of the screen (keyboard, buttons). */
  const zoomBy = useCallback(
    (f: number) => {
      setFitMode(null);
      if (rustLive.current) void rustViewportSet({ op: 'zoomBy', f, smooth: true });
      else setView(zoomRef.current * f);
    },
    [setView]
  );

  /**
   * The pages panel opened or closed beside the note (its view `w0` px wide, now `w1`), at a zoom of
   * the user's own: the note moves over with it. What was in the middle stays in the middle; a page
   * that was wholly in view and no longer is, is fitted beside the panel, and is back at its zoom as
   * the panel closes, unless the view was changed meanwhile.
   */
  const beforePanel = useRef<{ view: SavedView; fitted: number } | null>(null);
  const moveAside = (w0: number, w1: number) => {
    const v = viewState(), was = beforePanel.current;
    beforePanel.current = null;
    if (!v) return;
    if (w1 > w0 && was && fitModeRef.current === 'width' && Math.abs(v.zoom - was.fitted) < 1e-3) return restoreView({ ...was.view, cy: v.cy }, true);
    if (fitModeRef.current === 'width') return fitWidth(true);
    const page = (fitTargetRef.current?.()?.width ?? contentWidthRef.current) * v.zoom;
    if (w1 < w0 && page <= w0 + 1 && page > w1 - 2 * FIT_MARGIN) {
      fitWidth(true);
      beforePanel.current = { view: v, fitted: fitZoomFor(w1, page / v.zoom) };
    } else restoreView({ ...v, cx: v.cx + (w0 - w1) / 2 / v.zoom, fit: null }, true);
  };

  // Fitted to the width: refit when the window or the content width changes.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Beside a panel opening or closing the page glides to its new width; as the device turns it is
    // there at once, under the system's own animation.
    let screen = window.innerWidth, wide = el.clientWidth;
    const refit = () => {
      const w = el.clientWidth;
      if (screen === window.innerWidth && w !== wide && w && wide) moveAside(wide, w);
      else if (fitModeRef.current === 'width') fitWidth(screen === window.innerWidth);
      screen = window.innerWidth;
      wide = w || wide;
    };
    if (fitModeRef.current === 'width') fitWidth(false);
    const ro = new ResizeObserver(refit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitWidth, contentWidth]);

  // After a zoom change: put the anchor back in place before the frame is painted.
  useLayoutEffect(() => {
    applyAnchor();
  }, [zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  const stopMomentum = () => {
    if (momentum.current !== null) cancelAnimationFrame(momentum.current);
    momentum.current = null;
  };

  const startMomentum = () => {
    const el = scrollRef.current;
    if (!el) return;
    let { x: vx, y: vy } = velocity.current;
    if (Math.hypot(vx, vy) < MOMENTUM_MIN_SPEED) return;
    let t0 = performance.now();
    // UIScrollView's normal deceleration rate (0.998 per ms): long, soft glide.
    const step = (now: number) => {
      const s = momentumStep(vx, vy, now - t0);
      t0 = now;
      const bx = el.scrollLeft, by = el.scrollTop;
      el.scrollTop -= s.dy;
      el.scrollLeft -= s.dx;
      vx = s.vx;
      vy = s.vy;
      const stuck = el.scrollTop === by && el.scrollLeft === bx; // reached an edge
      if (Math.hypot(vx, vy) > MOMENTUM_STOP_SPEED && !stuck) momentum.current = requestAnimationFrame(step);
      else momentum.current = null;
    };
    momentum.current = requestAnimationFrame(step);
  };

  const reportPull = () => {
    const d = pullRaw.current * PULL_RESISTANCE;
    const outer = outerRef.current;
    if (rustLive.current) void rustViewportSet({ op: 'pull', d: d >= PULL_THRESHOLD ? 0 : Math.max(0, d), animate: false });
    else if (outer && !pinch.current?.engaged) {
      outer.style.transition = '';
      outer.style.transform = d > 0 ? `translateY(${-d}px)` : '';
    }
    cb.current.onPull?.(d);
    if (d >= PULL_THRESHOLD) {
      pullRaw.current = 0;
      if (outer && !rustLive.current) outer.style.transform = '';
      cb.current.onPull?.(0);
      cb.current.onPullCommit?.();
    }
  };

  const releasePull = () => {
    if (pullRaw.current === 0) return;
    pullRaw.current = 0;
    const outer = outerRef.current;
    if (rustLive.current) void rustViewportSet({ op: 'pull', d: 0, animate: true });
    else if (outer) {
      outer.style.transition = 'transform 220ms cubic-bezier(.2,.8,.2,1)';
      outer.style.transform = '';
      setTimeout(() => {
        if (outer.style.transform === '') outer.style.transition = '';
      }, 240);
    }
    cb.current.onPull?.(0);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    /**
     * The scroll view's place on screen, measured when a gesture starts (it does not move during
     * one): reading it at every pointer event, right after the pinch wrote a new transform, made
     * the browser recompute style and layout several times a frame.
     */
    let gestureRect: DOMRect | null = null;
    const rel = (e: { clientX: number; clientY: number }) => {
      const r = gestureRect ?? el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    /** Fingers that came down on a selection / handle (see onDown). */
    const controlFingers = new Set<number>();
    const centroid = () => {
      let x = 0, y = 0;
      for (const p of pointers.current.values()) {
        x += p.x;
        y += p.y;
      }
      const n = Math.max(1, pointers.current.size);
      return { x: x / n, y: y / n };
    };
    const spread = () => {
      const [a, b] = [...pointers.current.values()];
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };
    const resetTrack = () => {
      const c = centroid();
      last.current = { x: c.x, y: c.y, t: performance.now() };
      history.current = [last.current];
    };

    const beginPinch = () => {
      const d = spread();
      pinch.current = d > 0 ? { d0: d, z0: zoomRef.current, o: { x: 0, y: 0 }, c0: { x: 0, y: 0 }, c: { x: 0, y: 0 }, engaged: false, k: 1, native: null, rebasedAt: 0 } : null;
    };

    /**
     * The pinch on screen, once per frame: the content scaled about the point first between the
     * fingers and moved with them, as one transform (the rendered page is scaled while the
     * fingers move and drawn again once they lift). Panning by scrolling as well
     * fired every scroll listener and a layout on every frame of the pinch.
     */
    let pinchFrame: number | null = null;
    /** The scroll view's background (the desk), as r,g,b, for the shell's snapshot to sit on. */
    const deskColor = (): [number, number, number] | undefined => {
      for (let e: HTMLElement | null = el; e; e = e.parentElement) {
        const m = getComputedStyle(e).backgroundColor.match(/[\d.]+/g);
        if (m && (m.length < 4 || Number(m[3]) > 0)) return [Number(m[0]), Number(m[1]), Number(m[2])];
      }
      return undefined;
    };
    /** The pinch's scale and centre from the fingers now (on every finger event: the shell's snapshot follows each). */
    const trackPinch = (pz: NonNullable<typeof pinch.current>) => {
      const z = pinchZoom(pz.z0, spread(), pz.d0, el.clientWidth, contentWidthRef.current);
      pz.k = z / pz.z0;
      zoomFigure.set(z);
      pz.c = centroid();
      if (pz.native !== null) nativePinch.move(pz.native, pz.k, pz.c);
    };
    /** Commits the pinch's zoom while the fingers are down and goes on from it (REBASE_RATIO). */
    const rebase = (pz: NonNullable<typeof pinch.current>, now: number) => {
      const outer = outerRef.current;
      if (!outer) return;
      if (pinchFrame !== null) cancelAnimationFrame(pinchFrame);
      pinchFrame = null;
      const a = { cx: pz.o.x / pz.z0, cy: pz.o.y / pz.z0, sx: pz.c.x, sy: pz.c.y };
      // Drawn now (the anchor is applied with the new zoom, in the same commit).
      flushSync(() => setView(pz.z0 * pz.k, a));
      const corner = contentCorner(el, outer);
      pz.z0 = zoomRef.current;
      pz.d0 = spread();
      pz.k = 1;
      pz.c0 = pz.c;
      pz.o = { x: pz.c.x - corner.x, y: pz.c.y - corner.y };
      pz.rebasedAt = now;
      outer.style.transformOrigin = `${pz.o.x}px ${pz.o.y}px`;
      if (pinchTimes) pinchTimes.rebases++;
      for (const fn of tileWork.moved) fn();
    };
    const applyPinch = () => {
      pinchFrame = null;
      const pz = pinch.current, outer = outerRef.current;
      if (!pz || !pz.engaged || !outer || pointers.current.size !== 2 || pz.native !== null) return;
      outer.style.transform = `translate3d(${(pz.c.x - pz.c0.x).toFixed(3)}px, ${(pz.c.y - pz.c0.y).toFixed(3)}px, 0) scale(${pz.k})`;
      for (const fn of tileWork.moved) fn();
    };

    /**
     * The pinch's timing, for the crash report (Settings > Diagnostics): every frame while the
     * fingers zoom, the finger events, and how long the new zoom took to draw once they lifted.
     */
    let pinchTimes: { frames: number[]; events: number; loop: number | null; rebases: number } | null = null;
    const timePinch = () => {
      const pt: NonNullable<typeof pinchTimes> = (pinchTimes = { frames: [performance.now()], events: 0, loop: null, rebases: 0 });
      const tick = (t: number) => {
        pt.frames.push(t);
        pt.loop = requestAnimationFrame(tick);
      };
      pt.loop = requestAnimationFrame(tick);
    };
    const logPinch = (z0: number, z: number, native: boolean) => {
      const pt = pinchTimes;
      pinchTimes = null;
      if (!pt) return;
      if (pt.loop !== null) cancelAnimationFrame(pt.loop);
      const f = pt.frames, gaps = f.slice(1).map((t, i) => t - f[i]).sort((a, b) => a - b);
      const lifted = performance.now();
      // The second frame after the new zoom is set: React's commit and the browser's drawing done.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        crashLog.event('pinch', {
          ms: Math.round(lifted - f[0]),
          frames: gaps.length,
          events: pt.events,
          p50: Math.round(gaps[gaps.length >> 1] ?? 0),
          p95: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? 0),
          max: Math.round(gaps[gaps.length - 1] ?? 0),
          slow: gaps.filter((g) => g > frameRate.frameMs * 1.5).length,
          rebases: pt.rebases,
          hz: Math.round(frameRate.hz),
          gl: tileWork.gl,
          ...(tileWork.gl === 'gpu' ? { glStartMs: tileWork.glStartMs } : {}),
          redrawMs: Math.round(performance.now() - lifted),
          z0: Math.round(z0 * 100) / 100,
          z: Math.round(z * 100) / 100,
          native,
          ...powerState(),
        });
      }));
    };

    /** Applies the pinch's zoom (fingers lifted or down to one). */
    const endPinch = () => {
      const p = pinch.current;
      pinch.current = null;
      if (pinchFrame !== null) cancelAnimationFrame(pinchFrame);
      pinchFrame = null;
      setTilesPaused(false);
      // The fingers lifted: the content is drawn at its new scale again (see onMove).
      if (outerRef.current) outerRef.current.style.willChange = '';
      const outer = outerRef.current;
      if (p?.native != null && !(p.engaged && outer)) nativePinch.end(p.native);
      if (!p || !p.engaged || !outer) return;
      // No momentum after a pinch (the fingers' last movement was zooming, not a fling).
      jsScrolled = false;
      const z = p.z0 * p.k;
      // The content point first between the fingers goes where the fingers are now.
      const a = { cx: p.o.x / p.z0, cy: p.o.y / p.z0, sx: p.c.x, sy: p.c.y };
      const t = fitTargetRef.current?.();
      const zf = t ? fitWidthZoom(el, t) : 0;
      if (t && snapsToFit(z, zf)) {
        // Close to the page's width: fitted exactly, edge to edge, as the button does (the point
        // between the fingers keeps its height).
        setFitMode('width');
        setView(zf, { ...a, cx: t.left - FIT_MARGIN / zf, sx: 0 });
      } else {
        setFitMode(null);
        setView(z, a);
      }
      logPinch(p.z0, z, p.native !== null);
      // The shell's snapshot stays until the new zoom is on screen (the second frame from now). It
      // is told where the point first between the fingers really is: the scroll range can keep
      // the page from going where the fingers took it (zoomed out to the page's width), and the
      // snapshot then glides there rather than jumping.
      const id = p.native;
      if (id !== null) {
        requestAnimationFrame(() => {
          const o = outerRef.current, r = gestureRect ?? el.getBoundingClientRect();
          const b = o?.getBoundingClientRect(), z1 = zoomRef.current;
          const at = b ? { k: z1 / p.z0, x: b.left - r.left + (p.o.x / p.z0) * z1, y: b.top - r.top + (p.o.y / p.z0) * z1 } : undefined;
          requestAnimationFrame(() => nativePinch.end(id, at));
        });
      }
    };

    /** When the Pencil last came down (Chromium's touch events do not say which touches are a stylus). */
    let penDownAt = -Infinity;
    /** This gesture's movement scrolled the page here in JS (only then is there JS momentum). */
    let jsScrolled = false;
    /** The gesture started with the mouse (hand tool): the mouse drags the page here in JS. */
    let mouseDown = false;
    /** The finger came down beside one on a control elsewhere (the ruler): Chromium scrolls nothing then. */
    let beside = false;
    /** One finger (or the Pencil with the hand tool) scrolls natively: JS leaves it alone. */
    const fingersNavigate = () => fingersNavigateRef.current();
    const nativeSingle = () => pointers.current.size === 1 && fingersNavigate() && !mouseDown && !beside;

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'pen') penDownAt = performance.now();
      if (pointers.current.size === 0) {
        jsScrolled = false;
        mouseDown = e.pointerType === 'mouse';
        beside = e.pointerType === 'touch' && !e.isPrimary && platformKind() !== 'ios';
        gestureRect = el.getBoundingClientRect();
      }
      // The mouse drags the page only where it does not draw (hand tool, gaps between pages).
      const navigateMouse = e.pointerType === 'mouse' && fingersNavigate() && e.button === 0 && !(e.target as HTMLElement).closest('[data-ink-input]');
      if (e.pointerType !== 'touch' && !navigateMouse) return;
      // The Pencil is writing: a touch now is the hand resting on the glass. It must not scroll or
      // zoom the page under the pen (the stroke would be bent), nor count as a finger.
      if (e.pointerType === 'touch' && gestures.inking && gestures.inkingWith === 'pen') return;
      // Leave touches on controls and text boxes alone.
      const target = e.target as HTMLElement;
      if (target.closest('textarea, input, button')) return;
      // A finger on a selection or a shape handle belongs to that control, but it still counts
      // as a finger: with a second one down, the two scroll the page and the drag is abandoned.
      const onControl = !!target.closest('[data-no-pan]');
      if (onControl && e.pointerType !== 'touch') return;
      if (onControl && target.closest('[data-no-pan-strict]')) return;
      if (onControl) controlFingers.add(e.pointerId);
      const camera = cameraFeed.latest?.camera;
      const gliding = momentum.current !== null || !!camera?.moving;
      gestures.caught = gliding && e.pointerType === 'touch';
      stopMomentum();
      // The hand resting to write is no finger: it moves nothing and undoes nothing.
      if (e.pointerType === 'touch' && e.width / 2 >= PALM_RADIUS) {
        if (tap.current) tap.current.moved = true;
        return;
      }
      if (e.pointerType === 'touch') {
        const now = performance.now();
        if (pointers.current.size === 0) tap.current = { start: now, fingers: 0, moved: false, elsewhere: false, origins: new Map() };
        const t = tap.current;
        if (t) {
          t.origins.set(e.pointerId, rel(e));
          t.fingers = Math.max(t.fingers, pointers.current.size + 1);
          if (now - t.start > TAP_MAX_MS || e.width / 2 >= BROAD_RADIUS) t.moved = true;
          // One finger that stops a glide, or on a control, taps nothing on the note.
          if (gliding || onControl) t.elsewhere = true;
        }
      }
      pointers.current.set(e.pointerId, rel(e));
      gestures.touches = pointers.current.size;
      if (pointers.current.size >= 2) {
        // A second finger always scrolls and zooms, and cancels a finger stroke or a drag in progress.
        if (!gestures.navigating) gestures.cancelStrokes();
        if (gestures.dragging || controlFingers.size) gestures.cancelDrags();
        gestures.navigating = true;
        // Over the native canvas the Rust camera moves the note (the shell gave it these fingers).
        if (!rustLive.current) {
          if (pointers.current.size === 2) beginPinch();
          else endPinch();
        }
      } else if (onControl) {
        // One finger on a control: the control handles it.
      } else if (fingersNavigate() || navigateMouse) {
        gestures.navigating = true;
      }
      resetTrack();
      velocity.current = { x: 0, y: 0 };
    };

    const flushScroll = () => {
      scrollFrame.current = null;
      let dx = -pending.current.x, dy = -pending.current.y;
      pending.current = { x: 0, y: 0 };
      if (cb.current.onPullCommit && pointers.current.size > 0 && !pinch.current?.engaged) {
        // Past the end: the movement becomes pull; moving back takes the pull back first.
        if (pullRaw.current > 0 && dy < 0) {
          const back = Math.min(pullRaw.current, -dy);
          pullRaw.current -= back;
          dy += back;
          reportPull();
        }
        const maxTop = el.scrollHeight - el.clientHeight;
        if (dy > 0 && el.scrollTop + dy > maxTop - PULL_EDGE) {
          const extra = el.scrollTop + dy - Math.max(el.scrollTop, maxTop);
          dy -= extra;
          pullRaw.current += extra;
          reportPull();
        }
      }
      if (dy) el.scrollTop += dy;
      if (dx) el.scrollLeft += dx;
    };

    const onMove = (e: PointerEvent) => {
      if (!pointers.current.has(e.pointerId)) return;
      const p = rel(e);
      pointers.current.set(e.pointerId, p);
      const t = tap.current;
      if (t && !t.moved) {
        const o = t.origins.get(e.pointerId);
        if (o && Math.hypot(p.x - o.x, p.y - o.y) > TAP_SLOP) t.moved = true;
      }
      if (!gestures.navigating || !last.current) return;
      // The Rust camera moves the note (the mouse's drag, a desktop's, stays the page's).
      if (rustLive.current && !mouseDown) return;
      if (nativeSingle()) {
        resetTrack();
        return;
      }
      if (pointers.current.size >= 3) {
        // Three fingers or more are a palm, a three-finger tap (redo) or the system's own
        // gesture: the page stays still under them (no pan, no fling at their lift). As the
        // Rust camera (crates/viewport `moved`).
        resetTrack();
        return;
      }
      jsScrolled = true;
      if (gestures.dragging) {
        // A finger is moving a selection: keep the page still.
        resetTrack();
        return;
      }
      const c = centroid();
      const now = performance.now();
      const pz = pinch.current;
      const outer = outerRef.current;
      if (pz && pointers.current.size === 2 && outer) {
        const s = spread() / pz.d0;
        // Two fingers flung together are a sample apart until the second one's event: the spread
        // must still be changed at the other finger's, or at this one's next (crates/viewport `seen`).
        const changed = !pz.engaged && Math.abs(s - 1) > PINCH_START;
        const sure = pz.seen != null;
        pz.seen = changed ? e.pointerId : null;
        if (changed && sure) {
          // The pinch starts here, about the point between the fingers. Movement not scrolled yet
          // is dropped (a frame's worth at most): the page stays as it is on screen, which the
          // shell's snapshot (nativePinch.ts) shows.
          if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
          scrollFrame.current = null;
          pending.current = { x: 0, y: 0 };
          pz.engaged = true;
          pz.d0 = spread();
          pz.c0 = pz.c = c;
          // In the content's own frame (its transform origin), exactly (see contentCorner).
          const corner = contentCorner(el, outer);
          pz.o = { x: c.x - corner.x, y: c.y - corner.y };
          releasePull();
          // The shell's snapshot is the only picture while the fingers move (the page scaled
          // under it as well, at the page's own slower frame rate, showed beside it out of step).
          pz.native = shellDrawsPinch() ? nativePinch.begin(gestureRect ?? el.getBoundingClientRect(), c, deskColor()) : null;
          outer.style.transition = '';
          outer.style.transformOrigin = `${pz.o.x}px ${pz.o.y}px`;
          // Scaled as it is while the fingers move: without this the browser drew the paper,
          // text and math again at every new scale, on every frame of the pinch.
          if (pz.native === null) outer.style.willChange = 'transform';
          tileWork.shell = pz.native !== null;
          setTilesPaused(true);
          timePinch();
        }
        if (pz.engaged) {
          if (pinchTimes) pinchTimes.events++;
          trackPinch(pz);
          // A long pinch commits its zoom on the way (2.9.13; 3.0.0 dropped it: text stayed a
          // stretched bitmap until the lift). Not under the shell's native pinch.
          if (pz.native === null && shouldRebase(pz.k, now - pz.rebasedAt)) rebase(pz, now);
          if (pinchFrame === null) pinchFrame = requestAnimationFrame(applyPinch);
          last.current = { x: c.x, y: c.y, t: now };
          return;
        }
      }
      pending.current.x += c.x - last.current.x;
      pending.current.y += c.y - last.current.y;
      if (scrollFrame.current === null) scrollFrame.current = requestAnimationFrame(flushScroll);
      last.current = { x: c.x, y: c.y, t: now };
      const h = history.current;
      h.push(last.current);
      while (h.length > 2 && now - h[0].t > VELOCITY_WINDOW_MS) h.shift();
    };

    let lifted: { at: number; history: typeof history.current } | null = null;
    const onUp = (e: PointerEvent) => {
      controlFingers.delete(e.pointerId);
      if (!pointers.current.delete(e.pointerId)) return;
      // Touches the system takes back (a palm, its own gestures) are no tap: two of the hand's
      // contacts, cancelled within 30 ms on an iPad, undid the last stroke.
      if (e.type === 'pointercancel' && tap.current) tap.current.moved = true;
      gestures.touches = pointers.current.size;
      if (pointers.current.size === 1) {
        // Two fingers' scroll up to here: the other lifting with this one (a flick) has no movement
        // of its own to fling with (crates/viewport `lifted`).
        const now = performance.now();
        const scrolled = pinch.current && !pinch.current.engaged && last.current && now - last.current.t < RELEASE_RECENT_MS && e.type !== 'pointercancel';
        lifted = scrolled ? { at: now, history: history.current } : null;
      }
      if (pointers.current.size < 2) endPinch();
      if (pointers.current.size > 0) {
        // A finger lifted: continue from the remaining ones without a jump.
        resetTrack();
        return;
      }
      if (scrollFrame.current !== null) {
        cancelAnimationFrame(scrollFrame.current);
        flushScroll();
      }
      const pulled = pullRaw.current > 0;
      releasePull();
      // Release velocity over the last ~80 ms (one noisy event cannot fling or stop the page).
      const both = lifted && performance.now() - lifted.at < 50 && lifted.history.length >= 3 && history.current.length < 3;
      velocity.current = releaseVelocity(both ? lifted!.history : history.current);
      lifted = null;
      history.current = [];
      const t = tap.current;
      tap.current = null;
      const wasNavigating = gestures.navigating;
      gestures.navigating = false;
      const recent = last.current && performance.now() - last.current.t < RELEASE_RECENT_MS;
      last.current = null;
      if (t && !t.moved && performance.now() - t.start < TAP_MAX_MS) {
        if (t.fingers >= 2) cb.current.onFingerTap?.(t.fingers);
        else if (!t.elsewhere) gestures.tapped(e.clientX, e.clientY);
        return;
      }
      if (wasNavigating && recent && !pulled && jsScrolled && e.type !== 'pointercancel') startMomentum();
    };

    // Wheel: ctrl + wheel (and trackpad pinch, which arrives as ctrl + wheel) zooms about the
    // pointer; scrolling down past the end pulls a new page.
    let wheelPullTimer: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (ev: WheelEvent) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const p = rel(ev);
        const a = anchorAt(p.x, p.y);
        const unit = ev.deltaMode === 1 ? 16 : 1;
        setFitMode(null);
        if (rustLive.current) void rustViewportSet({ op: 'zoomAt', f: Math.exp(-ev.deltaY * unit * 0.0025), sx: p.x, sy: p.y });
        else setView(zoomRef.current * Math.exp(-ev.deltaY * unit * 0.0025), a);
        return;
      }
      if (!cb.current.onPullCommit || ev.deltaY <= 0) return;
      const maxTop = el.scrollHeight - el.clientHeight;
      if (el.scrollTop < maxTop - 0.5) return;
      pullRaw.current += Math.min(60, ev.deltaY * (ev.deltaMode === 1 ? 16 : 1)) * 0.6;
      reportPull();
      if (wheelPullTimer) clearTimeout(wheelPullTimer);
      wheelPullTimer = setTimeout(releasePull, 260);
    };
    // Safari's own pinch gestures would scale the whole UI.
    const noZoom = (ev: Event) => ev.preventDefault();

    // Which touches may scroll natively (see the top of this file): decided when each touch starts.
    let touchPullY: number | null = null;
    const onTouchStart = (ev: TouchEvent) => {
      const stylus = [...ev.changedTouches].some((t) => (t as Touch & { touchType?: string }).touchType === 'stylus') || performance.now() - penDownAt < 120;
      if (stylus) {
        if (!penScrollsRef.current?.()) ev.preventDefault();
        return;
      }
      if (gestures.inking && gestures.inkingWith === 'pen') ev.preventDefault();
      else if (ev.touches.length >= 2) ev.preventDefault();
      else if (rustLive.current && fingersNavigate()) {
        const target = ev.target as HTMLElement | null;
        if (!target?.closest('textarea, input, button, [data-no-pan]')) {
          ev.preventDefault();
        }
      }
      touchPullY = ev.touches.length === 1 ? ev.touches[0].clientY : null;
    };
    // One finger past the end of the note (native scrolling stops there): the pull that adds a page.
    const onTouchMove = (ev: TouchEvent) => {
      if (!cb.current.onPullCommit || ev.touches.length !== 1 || touchPullY === null || pointers.current.size > 1 || gestures.inking) return;
      if (rustLive.current && fingersNavigate()) return;
      const y = ev.touches[0].clientY;
      const dy = touchPullY - y;
      touchPullY = y;
      const maxTop = el.scrollHeight - el.clientHeight;
      if (pullRaw.current > 0 && dy < 0) {
        pullRaw.current = Math.max(0, pullRaw.current + dy);
        reportPull();
      } else if (dy > 0 && el.scrollTop >= maxTop - 1) {
        pullRaw.current += dy;
        reportPull();
      }
    };
    const onTouchEnd = (ev: TouchEvent) => {
      if (ev.touches.length) return;
      touchPullY = null;
      if (pullRaw.current > 0) releasePull();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    el.addEventListener('pointerdown', onDown, { capture: true });
    window.addEventListener('pointermove', onMove, { capture: true });
    window.addEventListener('pointerup', onUp, { capture: true });
    window.addEventListener('pointercancel', onUp, { capture: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    document.addEventListener('gesturestart', noZoom, { passive: false } as AddEventListenerOptions);
    return () => {
      el.removeEventListener('touchstart', onTouchStart, { capture: true });
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('pointerdown', onDown, { capture: true });
      window.removeEventListener('pointermove', onMove, { capture: true });
      window.removeEventListener('pointerup', onUp, { capture: true });
      window.removeEventListener('pointercancel', onUp, { capture: true });
      el.removeEventListener('wheel', onWheel);
      document.removeEventListener('gesturestart', noZoom);
      if (wheelPullTimer) clearTimeout(wheelPullTimer);
      stopMomentum();
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      if (pinchFrame !== null) cancelAnimationFrame(pinchFrame);
      if (pinchTimes?.loop != null) cancelAnimationFrame(pinchTimes.loop);
      if (pinch.current?.native != null) nativePinch.end(pinch.current.native);
      setTilesPaused(false);
    };
  }, [gestures, setView]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Scrolls the content height y (unscaled px, from the content's top) to the top of the screen. */
  const scrollToY = useCallback((y: number, smooth: boolean) => {
    const el = scrollRef.current, outer = outerRef.current;
    if (!el || !outer) return;
    if (rustLive.current) void rustViewportSet({ op: 'scrollTo', y, smooth });
    else el.scrollTo({ top: outer.offsetTop + y * zoomRef.current, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  // The Rust camera's mirror (see RustOwner): on each of the page's frames the newest camera the
  // shell pushed (or, without pushes, the bridge's reply) is put on the DOM: the committed zoom and
  // scroll positions as they are, and the rest (a pinch's scale, the pull, what the browser's
  // rounding of scroll positions left) as one transform on the content, measured, so that the
  // content's corner is exactly where the canvas drew the ink. The layout goes to Rust whenever it
  // changes; the first time with the page's camera, which Rust takes over.
  useEffect(() => {
    if (!rustOwned) return;
    let raf = 0;
    let alive = true;
    let applied = -1;
    let layoutKey = '';
    let lastSheets: unknown = null;
    let lastLayout: RustViewportLayout | null = null;
    let polling = false;
    /** The scroll positions the mirror last wrote (or the page's own last sent): a scroll event from them is no news. */
    let written = { l: NaN, t: NaN };
    let pullSeen = 0;
    let pulls = -1;
    let placed = -1;
    // One finger: a scroll or a fling (its glide included); two: a pinch.
    onRustGesture((g) => crashLog.event((g as { fingers?: number }).fingers === 1 ? 'scroll' : 'pinch', { ...g, gl: 'rust', pageHz: Math.round(frameRate.hz), ...powerState() }));
    const el0 = scrollRef.current;
    // The page's own scroll (one finger natively, the wheel, the keyboard, a mouse drag): to Rust.
    const onScroll = () => {
      const el = scrollRef.current;
      if (!el || !rustLive.current) return;
      const latestCam = cameraFeed.latest?.camera;
      if (latestCam && (latestCam.gesture || latestCam.moving)) return;
      const l = el.scrollLeft, t = el.scrollTop;
      if (Math.abs(l - written.l) < 0.5 && Math.abs(t - written.t) < 0.5) return;
      const dsl = Number.isNaN(written.l) ? 0 : l - written.l, dst = Number.isNaN(written.t) ? 0 : t - written.t;
      written = { l, t };
      void rustViewportSet({ op: 'scroll', sl: l, st: t, dsl, dst });
    };
    el0?.addEventListener('scroll', onScroll, { passive: true });
    // A camera at rest is placed as soon as the shell pushes it, not at the next page frame. The
    // pen pins the camera (crates/viewport `pen`: a palm taken for a scroll, a glide) and the
    // shell pushes that camera ahead of the pen's events: the page must show it before the pen's
    // pointerdown picks its page and reads where the content is (the stroke went to the page the
    // last frame left under the pen, its first points read off the old place).
    const placeAtRest = () => {
      const el = scrollRef.current, outer = outerRef.current, r = cameraFeed.latest;
      if (!el || !outer || !r?.owned || r.camera.gesture || r.camera.moving || r.camera.seq === applied) return false;
      const wasOut = out;
      apply(r.camera, el, outer);
      if (wasOut) outer.style.transition = 'none';
      return true;
    };
    const schedule = () => {
      if (!alive || raf) return;
      raf = requestAnimationFrame(frame);
    };
    const onPush = () => {
      schedule();
      placeAtRest();
    };
    cameraFeed.onPush = onPush;
    placeRust.current = () => {
      const el = scrollRef.current, outer = outerRef.current, r = cameraFeed.latest;
      if (el && outer && r?.owned) apply(r.camera, el, outer);
    };
    // A touch on hidden content (the pen landing while the note glides): placed at the camera now,
    // before the page reads where it is.
    const onDownWhileOut = () => {
      const el = scrollRef.current, outer = outerRef.current, r = cameraFeed.latest;
      if (!el || !outer || !r?.owned || placeAtRest()) return;
      if (!out) return;
      const o = laidOutCorner(el, outer);
      const c = r.camera, k = c.ez / laidOutZoom(outer);
      outer.style.transformOrigin = '0 0';
      outer.style.transform = `translate3d(${(c.x - o.x).toFixed(3)}px, ${(c.y - o.y).toFixed(3)}px, 0) scale(${k})`;
      outer.style.transition = 'none';
      outer.style.opacity = '';
      out = false;
      applied = -1;
      for (const fn of tileWork.moved) fn();
    };
    el0?.addEventListener('pointerdown', onDownWhileOut, { capture: true });

    const sendLayout = (el: HTMLElement, outer: HTMLElement) => {
      const info = rustRef.current?.layout();
      if (!info) return;
      const r = el.getBoundingClientRect();
      const holes = [...document.querySelectorAll('[data-viewport-hole]')]
        .map((h) => h.getBoundingClientRect())
        .filter((b) => b.width > 0 && b.height > 0)
        .map((b) => [b.left, b.top, b.width, b.height] as [number, number, number, number]);
      const { grips, gripLine } = gripsOf(outer, contentWidthRef.current);
      const layout: RustViewportLayout = {
        view: [r.left + el.clientLeft, r.top + el.clientTop, el.clientWidth, el.clientHeight],
        content: [contentWidthRef.current, info.contentHeight],
        surface: info.surface,
        sheets: info.sheets,
        pull: !!cb.current.onPullCommit,
        single: fingersNavigateRef.current(),
        holes,
        grips,
        gripLine,
        dpr: window.devicePixelRatio || 1,
        frameMs: frameRate.frameMs,
        owned: true,
        vv: [window.visualViewport?.offsetLeft ?? 0, window.visualViewport?.offsetTop ?? 0, window.visualViewport?.scale ?? 1],
        // Kept as it was while the camera moves: the page and the canvas agree for the whole gesture.
        follow: moving() && lastLayout ? lastLayout.follow : info.follow,
      };
      const key = JSON.stringify([layout.view, layout.content, layout.surface, layout.pull, layout.single, holes, grips, gripLine, layout.dpr, Math.round(layout.frameMs), layout.vv, layout.follow]);
      if (key === layoutKey && info.sheets === lastSheets) return;
      layoutKey = key;
      lastSheets = info.sheets;
      lastLayout = layout;
      const first = !rustLive.current;
      rustLive.current = true;
      if (first) {
        const [sx, sy] = (outer.style.translate || '0px 0px').split(' ').map((v) => parseFloat(v) || 0);
        written = { l: el.scrollLeft, t: el.scrollTop };
        void rustViewportLayout(layout, { zoom: zoomRef.current, sl: el.scrollLeft, st: el.scrollTop, sub: [sx ?? 0, sy ?? 0], fit: fitModeRef.current });
      } else void rustViewportLayout(layout);
    };

    let lastCommittedZoom = zoomRef.current;
    let wasActive = false;
    const moving = () => {
      const c = cameraFeed.latest?.camera;
      return !!c && (c.gesture || c.moving);
    };
    /**
     * A page that does not follow (layout `follow`) hides its content while the camera moves (what
     * is left there, page numbers and ribbons, would stand still over the moving canvas) and is
     * placed once at rest; `out` while hidden.
     */
    let out = false;
    /**
     * The content's corner as laid out (scroll and margin only): getBoundingClientRect includes the
     * transform and translation the last camera put on it, which must not count again (3.0.1
     * measured with them on: each frame's offset was taken off the next, and the content shook
     * between two places while the canvas, drawing the camera itself, did not). Read back from the
     * inline style written here: no style recalculation. The transform's origin is the corner, so
     * its scale does not move it.
     */
    const laidOutCorner = (el: HTMLElement, outer: HTMLElement) => {
      const o = contentCorner(el, outer);
      const m = outer.style.transform ? new DOMMatrixReadOnly(outer.style.transform) : null;
      const [tx, ty] = (outer.style.translate || '0px 0px').split(' ').map((v) => parseFloat(v) || 0);
      return { x: o.x - (m?.m41 ?? 0) - (tx ?? 0), y: o.y - (m?.m42 ?? 0) - (ty ?? 0) };
    };
    /**
     * The zoom the content is laid out at now (outer's width is content width x the zoom React
     * rendered): it trails zoomRef by a render after a commit, and the transform scales from it.
     */
    const laidOutZoom = (outer: HTMLElement) => {
      const z = parseFloat(outer.style.width) / contentWidthRef.current;
      return Number.isFinite(z) && z > 0 ? z : zoomRef.current;
    };
    let appliedLaid = NaN;
    const apply = (c: RustCamera, el: HTMLElement, outer: HTMLElement) => {
      // Again when React lays the content out at a newly committed zoom, the camera unchanged.
      const laid = laidOutZoom(outer);
      if (c.seq === applied && laid === appliedLaid) return;
      applied = c.seq;
      appliedLaid = laid;
      zoomFigure.set(c.ez);
      const isActive = c.gesture || c.moving;
      const settled = wasActive && !isActive;
      wasActive = isActive;
      if (isActive && lastLayout && !lastLayout.follow) {
        if (!out) {
          out = true;
          outer.style.transition = 'none';
          outer.style.opacity = '0';
        }
        if (c.pull !== pullSeen) {
          pullSeen = c.pull;
          cb.current.onPull?.(c.pull);
        }
        return;
      }

      if (!isActive) {
        if (Math.abs(c.zoom - zoomRef.current) > 1e-9) {
          zoomRef.current = c.zoom;
          lastCommittedZoom = c.zoom;
          setZoomState(c.zoom);
        } else if (Math.abs(c.zoom - lastCommittedZoom) > 1e-9) {
          lastCommittedZoom = c.zoom;
          setZoomState(c.zoom);
        }
        if (!c.byPage) {
          el.scrollLeft = c.sl;
          el.scrollTop = c.st;
          written = { l: el.scrollLeft, t: el.scrollTop };
        }
      }

      const o = laidOutCorner(el, outer);
      const dx = c.x - o.x, dy = c.y - o.y, k = c.ez / laid;
      if (Math.abs(k - 1) > 1e-7 || Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) {
        outer.style.transformOrigin = '0 0';
        outer.style.transform = `translate3d(${dx.toFixed(3)}px, ${dy.toFixed(3)}px, 0) scale(${k})`;
      } else {
        outer.style.transformOrigin = '';
        outer.style.transform = '';
      }
      outer.style.translate = '';
      outer.style.willChange = isActive ? 'transform' : '';
      if (c.fit !== fitModeRef.current) setFitMode(c.fit);
      if (c.pull !== pullSeen) {
        pullSeen = c.pull;
        cb.current.onPull?.(c.pull);
      }
      if (pulls < 0) pulls = c.pulls;
      while (pulls < c.pulls) {
        pulls++;
        cb.current.onPullCommit?.();
      }
      if (((placed !== c.placed && placed >= 0) || settled) && !isActive) window.dispatchEvent(new Event(CONTENT_PLACED));
      placed = c.placed;
      if (out) {
        out = false;
        outer.style.transition = 'opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)';
        outer.style.opacity = '';
      }
      for (const fn of tileWork.moved) fn();
      // The canvas draws the camera the DOM shows (ADR-008): text, formulas and the selection
      // move with the ink. One small call per page frame the camera changed.
      rustViewportShown(c.seq);
    };

    const frame = () => {
      raf = 0;
      if (!alive) return;
      const el = scrollRef.current, outer = outerRef.current;
      if (!el || !outer || !el.clientWidth) {
        if (!shellPushesCamera()) schedule();
        return;
      }
      sendLayout(el, outer);
      if (!shellPushesCamera()) {
        if (!polling) {
          polling = true;
          void rustViewportCamera().finally(() => {
            polling = false;
          });
        }
        schedule();
      }
      const r = cameraFeed.latest;
      if (r?.owned) {
        apply(r.camera, el, outer);
        if (shellPushesCamera() && (r.camera.gesture || r.camera.moving || out)) schedule();
      }
    };
    const onLayoutWake = () => {
      if (shellPushesCamera()) schedule();
    };
    el0?.addEventListener('scroll', onLayoutWake, { passive: true });
    window.addEventListener('resize', onLayoutWake);
    window.visualViewport?.addEventListener('resize', onLayoutWake);
    window.visualViewport?.addEventListener('scroll', onLayoutWake);
    window.addEventListener('pointerup', onLayoutWake, { capture: true, passive: true });
    window.addEventListener('keydown', onLayoutWake, { passive: true });
    window.addEventListener(BARS_MOVED, onLayoutWake);
    window.addEventListener(GRIPS_MOVED, onLayoutWake);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onLayoutWake) : null;
    if (ro && el0) ro.observe(el0);
    if (ro && outerRef.current) ro.observe(outerRef.current);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(onLayoutWake) : null;
    mo?.observe(document.body, { childList: true, subtree: true });
    schedule();
    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      el0?.removeEventListener('scroll', onLayoutWake);
      window.removeEventListener('resize', onLayoutWake);
      window.visualViewport?.removeEventListener('resize', onLayoutWake);
      window.visualViewport?.removeEventListener('scroll', onLayoutWake);
      window.removeEventListener('pointerup', onLayoutWake, { capture: true });
      window.removeEventListener('keydown', onLayoutWake);
      window.removeEventListener(BARS_MOVED, onLayoutWake);
      window.removeEventListener(GRIPS_MOVED, onLayoutWake);
      ro?.disconnect();
      mo?.disconnect();
      el0?.removeEventListener('scroll', onScroll);
      el0?.removeEventListener('pointerdown', onDownWhileOut, { capture: true });
      if (cameraFeed.onPush === onPush) cameraFeed.onPush = null;
      placeRust.current = null;
      onRustGesture(null);
      if (rustLive.current && lastLayout) void rustViewportLayout({ ...lastLayout, owned: false });
      rustLive.current = false;
      cameraFeed.latest = null;
      const outer = outerRef.current;
      if (outer) {
        outer.style.transform = '';
        outer.style.transformOrigin = '';
        outer.style.willChange = '';
        outer.style.opacity = '';
        outer.style.transition = '';
      }
    };
  }, [rustOwned]); // eslint-disable-line react-hooks/exhaustive-deps

  return { scrollRef, outerRef, zoom, fitMode, fitWidth, zoomToRect, zoomBy, viewState, restoreView, scrollToY };
}
