/**
 * Native live ink: the stroke being written is also drawn by the app shell, natively, on a layer
 * above the web view.
 *
 * Ink drawn by the page reaches the screen through the web view's rendering pipeline (the page's
 * next animation frame, its paint, the hand-off of its layers to the system compositor): one to
 * two display frames more than a native app such as Notability, which is most of the pen lag a
 * 60 Hz iPad or an Android tablet shows. The shells (ios-native/OpenNoteShell.m, android
 * MainActivity's InkOverlay) draw the same geometry the ink engine models, as soon as each pen
 * sample is modelled, and also continue the line to the newest raw pen position the moment the
 * touch arrives, without waiting for the page.
 *
 * This reads LiveStroke's model (its settled points and
 * provisional tail) and sends them, converted to the shell's view units. The page keeps drawing the
 * stroke too (the fallback, and the hand-off when the pen lifts: the shell clears its layer only
 * once the finished stroke has been painted by the page).
 *
 * Messages (one string each, numbers with up to 2 decimals):
 *   b,r,g,b,a,variable,clipX,clipY,clipW,clipH,id   begin / restart: a stroke shown before stays
 *                                                 until its own e,id (the next stroke often
 *                                                 begins before the page has drawn the last)
 *   u,n,x,y,r,...                                 n new settled points, then the tail (x, y, radius)
 *   r,<b's fields>,left,top,w,rw,h,rh,offset,start,ox,oy,k,width,variable
 *                                                 begin, and the shell computes the line itself, in
 *                                                 Rust, from its own pen samples (crates/native
 *                                                 live.rs: the page's arithmetic, numbers exact):
 *                                                 no "u" follows; the canvas's rect (left, top, rw,
 *                                                 rh) and page size (w, h), nativePencil's clock
 *                                                 offset, the stroke's first sample's time, the
 *                                                 view transform, drawn width, variable width at all
 *                                                 (2: a highlighter, which Rust has the canvas draw,
 *                                                 crates/native highlight.rs: the shell gets no
 *                                                 points; only with the library's `liveHighlighter`)
 *                                                 then, for a pen, its style and stored width: the
 *                                                 shell shows the finished line itself at the lift
 *                                                 (opennote_live_finished), before "f"; a "d" for
 *                                                 the stroke (it snapped) ends that
 *   f,id,x,y,r,...                                the pen lifted: stroke id's line is now exactly
 *                                                 these points (the stroke the page saves and draws
 *                                                 next: strokeGeometry, with its pen end): the
 *                                                 shell replaces its live line and drops its lead,
 *                                                 so nothing moves when the page's copy takes over
 *   l,id,x,y                                      (older pages) the pen lifted: stroke id's line runs on to x, y
 *                                                 at its end's radius (Stroke.penEnd: the lead,
 *                                                 kept); "l,id" alone: no lead (the shells keep it
 *                                                 from the lift until this message)
 *   d,clipX,clipY,clipW,clipH,<commands>         a whole drawing (Draw tool shapes, snapped shapes):
 *                                                 replaces what is shown (commands: inkRecorder.ts)
 *   e,id                                          the page shows stroke id: the shell removes its
 *                                                 copy a few frames later (the page's frame
 *                                                 reaches the screen after it is drawn)
 *   e                                             the page shows the drawing: clear
 *   c                                             cancel: clear now
 *   L,1,left,top,w,rw,h,rh,ox,oy,k,clipX,clipY,clipW,clipH,ms,trailW,haloR,dotR,<trail r,g,b,a>,<halo r,g,b,a>,<dot r,g,b,a>
 *                                                 the laser tool is the active tool and the pen
 *                                                 touch now down (or just lifted) is its gesture:
 *                                                 the shell draws it from its own samples, from the
 *                                                 touch's first (the trail fading over ms, the dot
 *                                                 and its halo while the pen is down; sizes in view
 *                                                 units) and hands each sample to Rust, which turns
 *                                                 it into page px as toPoint does (left..rh exact)
 *                                                 and mirrors it to the cast (crates/native
 *                                                 opennote_laser); drawn at ox + x * k. Only to
 *                                                 shells with `shellLaser` (older ones ignore it)
 *   L,0                                           the laser tool is no longer the active tool: the
 *                                                 shell drops its laser
 *   E,left,top,w,rw,h,rh,radius,zoom,partial,hold the pen touch now down (or just lifted) erases:
 *                                                 the shell gives its samples to Rust from the
 *                                                 touch's first (crates/native eraser.rs: page px
 *                                                 as toPoint, numbers exact; `partial` the precision
 *                                                 eraser, `hold` held still it snaps), and calls
 *                                                 window.__opennoteShellErase: 'refused' (Rust cannot,
 *                                                 the page erases), 'snapped', at the lift 'done' with
 *                                                 its samples and those that erased something. Only to
 *                                                 shells with `shellEraser`
 */
import type { SmoothLiveStroke } from './smoothLiveStroke';

type Sender = (msg: string) => void;

function sender(): Sender | null {
  const w = window as unknown as {
    webkit?: { messageHandlers?: { opennoteInk?: { postMessage(m: string): void } } };
    OpenNoteInk?: { post(m: string): void };
  };
  const ios = w.webkit?.messageHandlers?.opennoteInk;
  if (ios) return (m) => ios.postMessage(m);
  const android = w.OpenNoteInk;
  if (android) return (m) => android.post(m);
  return null;
}

/** Page px to the shell's view units: x' = ox + x * k (iOS: points = CSS px; Android: device px). */
export interface InkTransform {
  ox: number;
  oy: number;
  k: number;
  /** The part of the screen the page's ink is visible in (view units): outside it the toolbar etc. */
  clip: { x: number; y: number; w: number; h: number };
}

export interface InkStyle {
  color: string;
  width: number;
  variable: boolean;
  /** Drawn see-through (a highlighter): in place of the colour's own alpha. */
  alpha?: number;
}

/**
 * For a stroke made of the shell's own samples, where the shell computes the line itself (`r`):
 * how the page turns those samples into page px and times (CanvasPage toPoint), and whether the
 * pen can draw variable width (the shell follows the pressure once a sample had real force).
 * `highlighter`: the Rust canvas draws the line (crates/native highlight.rs), the shell nothing.
 */
export interface ShellLine {
  left: number;
  top: number;
  w: number;
  rw: number;
  h: number;
  rh: number;
  offset: number;
  start: number;
  variable: boolean;
  highlighter?: boolean;
  /**
   * The pen's style and stored width: the shell makes the finished line itself at the lift
   * (crates/native `opennote_live_finished`, the page's `f` numbers) and shows it at once.
   */
  penStyle?: string;
  penWidth?: number;
}

/**
 * The shell computes the live line from its own samples (iOS: OpenNoteShell.m; Android:
 * OpenNoteInkPlugin). Asked once per stroke (`NativeInk.rust`): a property on iOS, but on Android a
 * call into Java that the page waits for (0.7 ms on a Galaxy Tab A8).
 */
export function shellComputesLine(): boolean {
  const w = window as unknown as { OpenNoteNative?: { rustInk?: boolean }; OpenNoteInk?: { rustInk?: boolean | (() => boolean) } };
  const android = w.OpenNoteInk?.rustInk;
  // Android's is a method of the plugin's JavaScript interface (it has the Rust library loaded).
  return !!(w.OpenNoteNative?.rustInk || (typeof android === 'function' ? android.call(w.OpenNoteInk) : android));
}

/**
 * The shell draws the laser itself from its own pen samples and mirrors it to the cast (`L`):
 * iOS `OpenNoteNative.shellLaser`, Android `OpenNoteInk.shellLaser()` (the Rust library loaded).
 */
export function shellDrawsLaser(): boolean {
  const w = window as unknown as { OpenNoteNative?: { shellLaser?: boolean }; OpenNoteInk?: { shellLaser?: boolean | (() => boolean) } };
  const android = w.OpenNoteInk?.shellLaser;
  if (!NativeInk.available) return false;
  return !!(w.OpenNoteNative?.shellLaser || (typeof android === 'function' ? android.call(w.OpenNoteInk) : android));
}

/** The laser's look (CanvasPage drawLaser): colours, sizes in page px at zoom 1, the trail's life. */
export interface LaserLook {
  trailMs: number;
  trail: string;
  trailWidth: number;
  halo: string;
  haloR: number;
  dot: string;
  dotR: number;
}

/**
 * The pen touch now down is a laser gesture the shell draws (`L,1`): `rect` the canvas's rect and
 * `size` the page's (CanvasPage toPoint), `k` the laser's scale in page px (1 / zoom, as drawLaser).
 */
export function shellLaserBegin(
  rect: { left: number; top: number; width: number; height: number },
  size: { w: number; h: number },
  tf: InkTransform,
  look: LaserLook,
  k: number,
): void {
  if (!NativeInk.available) return;
  // Exact numbers (as `r`): Rust turns the shell's samples into the page's points with them.
  const exact = [rect.left, rect.top, size.w, rect.width, size.h, rect.height, tf.ox, tf.oy, tf.k].map(String);
  const view = k * tf.k;
  const sizes = [look.trailMs, look.trailWidth * view, look.haloR * view, look.dotR * view].map(f);
  const colours = [look.trail, look.halo, look.dot].flatMap((c) => rgba(c)).map(String);
  send!(['L', '1', ...exact, f(tf.clip.x), f(tf.clip.y), f(tf.clip.w), f(tf.clip.h), ...sizes, ...colours].join(','));
}

/** The laser tool is no longer the active tool (`L,0`). */
export function shellLaserEnd(): void {
  if (NativeInk.available) send!('L,0');
}

/** The shell can hand an eraser gesture to Rust (`E`): iOS `OpenNoteNative.shellEraser`, Android `OpenNoteInk.shellEraser()`. */
export function shellErases(): boolean {
  const w = window as unknown as { OpenNoteNative?: { shellEraser?: boolean }; OpenNoteInk?: { shellEraser?: boolean | (() => boolean) } };
  const android = w.OpenNoteInk?.shellEraser;
  if (!NativeInk.available) return false;
  return !!(w.OpenNoteNative?.shellEraser || (typeof android === 'function' ? android.call(w.OpenNoteInk) : android));
}

/** The pen touch now down is an eraser gesture Rust does whole (`E`); the shell answers `onShellErase`. */
export function shellEraseBegin(
  rect: { left: number; top: number; width: number; height: number },
  size: { w: number; h: number },
  eraser: { radius: number; zoom: number; partial: boolean; hold: boolean },
): void {
  if (!NativeInk.available) return;
  const exact = [rect.left, rect.top, size.w, rect.width, size.h, rect.height, eraser.radius, eraser.zoom].map(String);
  send!(['E', ...exact, eraser.partial ? '1' : '0', eraser.hold ? '1' : '0'].join(','));
}

export type ShellEraseAnswer = (what: 'refused' | 'snapped' | 'done', samples?: number, hits?: number) => void;

/** Who hears the shell's answers to `E` (one page canvas at a time); returns how to stop. */
export function onShellErase(fn: ShellEraseAnswer): () => void {
  const w = window as unknown as { __opennoteShellErase?: ShellEraseAnswer };
  w.__opennoteShellErase = fn;
  return () => {
    if (w.__opennoteShellErase === fn) delete w.__opennoteShellErase;
  };
}

let send: Sender | null | undefined;
let rgbaCtx: CanvasRenderingContext2D | null = null;

/** Any CSS colour as r, g, b (0-255), a (0-1). */
function rgba(color: string): [number, number, number, number] {
  rgbaCtx ??= document.createElement('canvas').getContext('2d');
  if (!rgbaCtx) return [0, 0, 0, 1];
  rgbaCtx.fillStyle = '#000';
  rgbaCtx.fillStyle = color;
  const c = String(rgbaCtx.fillStyle);
  if (c.startsWith('#')) return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16), 1];
  const m = c.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 1];
  return [m[0] ?? 0, m[1] ?? 0, m[2] ?? 0, m[3] ?? 1];
}

const f = (v: number) => String(Math.round(v * 100) / 100);

/** The units of the shell's view per CSS px (Android draws in device px). */
export function nativeInkUnit(): number {
  return (window as unknown as { OpenNoteInk?: unknown }).OpenNoteInk ? window.devicePixelRatio || 1 : 1;
}

/** One stroke's native ink. */
export class NativeInk {
  /**
   * The stroke whose ink the shell's layer shows now. A stroke's "e" goes out two frames after the
   * pen lifts; when the next stroke has begun meanwhile (quick writing, dotting an i), its "b"
   * already cleared the layer, and that late "e" wiped the new stroke's ink instead.
   */
  private static showing: NativeInk | null = null;
  private static nextId = 1;
  /** This stroke's id in the shell ("b" and "e"). */
  private readonly id = NativeInk.nextId++;
  /** The shell shows a whole drawing ("d") for it, not a stroke. */
  private scene = false;
  private model: SmoothLiveStroke | null = null;
  private key = '';
  private sent = 0;
  private done = false;
  /** Something was sent (end / cancel must clear it). */
  private shown = false;
  /** The shell computes this stroke's line itself (`r`). */
  private own = false;
  /** `shellComputesLine`, asked at this stroke's first update. */
  private rust?: boolean;
  private tf: InkTransform | null = null;

  /**
   * While a cast is on (Editor), where its viewers' copy of the ink goes (rustCore `mirrorInk`): the
   * same messages, so the PC shows what the device's ink layer shows. A stroke of the shell's own
   * samples (`r`) Rust sends itself; of those only the end goes, as `e,r` / `c,r`.
   */
  static cast: ((m: string, tf: InkTransform) => void) | null = null;

  /** `to`: the shell's layer and the cast, or one of them (the laser has a cast of its own; the page draws a highlighter itself). */
  constructor(private readonly to: 'both' | 'shell' | 'cast' = 'both') {}

  private post(m: string): void {
    if (this.to !== 'cast') send!(m);
    this.toCast(m);
  }
  private toCast(m: string): void {
    if (this.to !== 'shell' && this.tf) NativeInk.cast?.(m, this.tf);
  }

  static get available(): boolean {
    if (send === undefined) send = sender();
    return !!send;
  }

  /**
   * Sends what the stroke added since the last call (restarting if the stroke or style changed):
   * the same line the page draws (SmoothLiveStroke.line): its smoothed, final points once each, and
   * the rest (still changing) every time.
   */
  update(stroke: SmoothLiveStroke, style: InkStyle, tf: InkTransform, shell?: ShellLine): void {
    if (this.done || !NativeInk.available) return;
    this.tf = tf;
    const own = !!shell && (this.rust ??= shellComputesLine());
    // The shell's own line does not depend on the pressure seen so far (it decides that itself).
    const key = `${style.color}|${style.width}|${own ? 'shell' : style.variable}|${tf.ox}|${tf.oy}|${tf.k}`;
    if (stroke !== this.model || key !== this.key) {
      this.model = stroke;
      this.key = key;
      this.sent = 0;
      const [r, g, b, a] = rgba(style.color);
      const head = [r, g, b, style.alpha ?? a, style.variable ? 1 : 0, f(tf.clip.x), f(tf.clip.y), f(tf.clip.w), f(tf.clip.h), this.id];
      if (own) {
        const s = shell!;
        // Exact numbers (String: the shortest form that reads back as the same double).
        const exact = [s.left, s.top, s.w, s.rw, s.h, s.rh, s.offset, s.start, tf.ox, tf.oy, tf.k, style.width, s.highlighter ? 2 : s.variable ? 1 : 0].map(String);
        // Then (older shells read 13 and leave the rest) the pen's style and stored width.
        if (s.penStyle && s.penWidth !== undefined) exact.push(s.penStyle, String(s.penWidth));
        // The page's line so far (web events) or a drawing gives way to the shell's.
        if (this.shown && !this.own) this.toCast('c');
        send!(['r', ...head, ...exact].join(','));
      } else this.post(['b', ...head].join(','));
      this.shown = true;
      this.scene = false;
      this.own = own;
      if (this.to !== 'cast') NativeInk.showing = this;
    }
    // The shell draws its own line from its samples.
    if (this.own) return;
    const { final, finalW, rest, restW } = stroke.line(style);
    const out: string[] = ['u', String(Math.max(0, final.length - this.sent))];
    const push = (q: { x: number; y: number }, w: number) => {
      out.push(f(tf.ox + q.x * tf.k), f(tf.oy + q.y * tf.k), f((w / 2) * tf.k));
    };
    for (let i = this.sent; i < final.length; i++) push(final[i], finalW[i]);
    this.sent = final.length;
    rest.forEach((q, i) => push(q, restW[i]));
    this.post(out.join(','));
  }

  /**
   * The pen lifted: the shell shows the finished stroke `g` (strokeGeometry of the stroke the page
   * saves, its pen end included) in place of its live line, until the page's copy is on screen.
   */
  finish(g: { pts: readonly { x: number; y: number }[]; widths: readonly number[] | null; width: number }, tf: InkTransform): void {
    if (this.done || this.scene || !this.model || !NativeInk.available) return;
    // The live line ended on the engine's provisional tail; the saved stroke's end is the engine's
    // final one (and its pen end). Shown from now, it is what the page draws when it takes over.
    const out = ['f', String(this.id)];
    g.pts.forEach((q, i) => out.push(f(tf.ox + q.x * tf.k), f(tf.oy + q.y * tf.k), f(((g.widths ? g.widths[i] : g.width) / 2) * tf.k)));
    // Rust has sent the cast the shell's own stroke, finished, at the lift.
    if (this.own) send!(out.join(','));
    else this.post(out.join(','));
  }

  /** Shows a whole drawing (commands from inkRecorder's record), replacing the stroke or the last drawing. */
  drawing(commands: string, tf: InkTransform): void {
    if (this.done || !NativeInk.available) return;
    this.tf = tf;
    // The line drawn until now became this shape (Rust ends its own).
    if (this.model && !this.own) this.toCast('c');
    this.model = null;
    this.key = '';
    this.post(`d,${f(tf.clip.x)},${f(tf.clip.y)},${f(tf.clip.w)},${f(tf.clip.h)}${commands ? ',' + commands : ''}`);
    this.shown = true;
    this.scene = true;
    if (this.to !== 'cast') NativeInk.showing = this;
  }

  /** The page now shows the finished stroke (or its replacement): the shell's layer is cleared. */
  end(): void {
    if (this.done) return;
    this.done = true;
    // A stroke is removed by its id, also when the next one is shown already; a drawing only while
    // it is the one shown.
    if (this.shown && !this.scene && NativeInk.available) {
      if (this.to !== 'cast') send!(`e,${this.id}`);
      this.toCast(this.own ? 'e,r' : `e,${this.id}`);
    } else if (this.shown && (NativeInk.showing === this || this.to === 'cast') && NativeInk.available) this.post('e');
    if (NativeInk.showing === this) NativeInk.showing = null;
  }

  /** The stroke was dropped (or became something the shell does not draw): cleared at once. */
  cancel(): void {
    if (this.done) return;
    this.done = true;
    if (this.shown && (NativeInk.showing === this || this.to === 'cast') && NativeInk.available) {
      if (this.to !== 'cast') send!('c');
      this.toCast(this.own && !this.scene ? 'c,r' : 'c');
    }
    if (NativeInk.showing === this) NativeInk.showing = null;
  }
}
