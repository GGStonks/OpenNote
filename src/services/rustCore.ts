/**
 * The app's Rust library on the devices (crates/native): the iOS shell links it (`rust` command of
 * the `opennote` message handler), Android loads it (OpenNoteRustPlugin). Requests and replies are
 * framed as crates/native/src/lib.rs says (u32 meta length, meta JSON, binary data), base64 over the
 * bridge. Everything here falls back to TypeScript only without the library (the browser, a build
 * without Rust) or when a call fails: in the apps Rust always does it.
 *
 * What Rust does now: the drawn line of every stroke of a note before the GPU ink is prepared, and
 * of a library card's strokes before its thumbnail is drawn (`prepareGeometry`), the very line
 * strokeGeometry computes (crates/ink/tests/reference.rs, to 1e-4 px), off the page's main thread.
 * The live line while writing stays TypeScript.
 */
import { useEffect, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { ImageBlock, NoteDocument, NotePage, Point, Stroke, TextBlock } from '../types';
import { itemTime, type ZLayer } from '../editor/zorder';
import { bytesToBase64, fromBase64, hasNativeCanvas, hasNativeViewport, platformKind } from '../platform';
import { hasStrokeGeometry, setStrokeGeometry, type InkGeometry } from '../ink/strokeRenderer';
import { packedPoints, PACKED_STRIDE } from '../storage/packedPoints';
import { crashLog } from './crashLog';
import { TEXT_FONTS } from '../editor/textStyle';
import { getFile } from '../storage/db';

interface RustPlugin {
  available(): Promise<{ available: boolean; error?: string }>;
  call(o: { method: string; data: string }): Promise<{ data: string }>;
}

/** Fewer points than this go faster in TypeScript than through the bridge. */
const MIN_POINTS = 2000;

let plugin: RustPlugin | null = null;
let availability: Promise<string | null> | null = null;

/** null when the library answers, else why not. */
export function rustUnavailable(): Promise<string | null> {
  availability ??= (async () => {
    const kind = platformKind();
    if (kind === 'ios') {
      try {
        const { meta } = await rustCall('info', {});
        return meta.error ? String(meta.error) : null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    if (kind === 'capacitor' && Capacitor.getPlatform() === 'android') {
      plugin = registerPlugin<RustPlugin>('OpenNoteRust');
      try {
        const a = await plugin.available();
        return a.available ? null : a.error ?? 'not loaded';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return 'no Rust library in a browser';
  })();
  return availability;
}

export interface RustReply {
  meta: Record<string, unknown>;
  data: Uint8Array;
  /** Time the page waited for the reply (bridge and Rust, off the main thread). */
  waitMs: number;
  /** How the request and reply crossed the bridge. */
  via: 'binary' | 'base64';
}

/** Android's binary route: the object OpenNoteRustPlugin injects (addWebMessageListener). */
interface RustPort {
  postMessage(data: ArrayBuffer): void;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null;
}
const port = (): RustPort | undefined => (window as unknown as { OpenNoteRustPort?: RustPort }).OpenNoteRustPort;
const waiting = new Map<number, (reply: Uint8Array) => void>();
let nextId = 1;

function viaPort(p: RustPort, method: string, req: Uint8Array): Promise<Uint8Array> {
  if (!p.onmessage) {
    p.onmessage = (e) => {
      const bytes = new Uint8Array(e.data);
      const id = new DataView(e.data).getUint32(0, true);
      waiting.get(id)?.(bytes.subarray(4));
      waiting.delete(id);
    };
  }
  const id = nextId++;
  const name = new TextEncoder().encode(method);
  const msg = new Uint8Array(5 + name.length + req.length);
  new DataView(msg.buffer).setUint32(0, id, true);
  msg[4] = name.length;
  msg.set(name, 5);
  msg.set(req, 5 + name.length);
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    p.postMessage(msg.buffer);
  });
}

/** iOS: binary unless the shell's scheme route failed once (then base64 for the session). */
let iosBinary = true;

/**
 * One call: `meta` as JSON and `data` framed, the reply unframed. Binary both ways where the
 * shell can (iOS: POST opennote://app/__rust/<method>; Android: OpenNoteRustPort), else base64
 * through the message bridge (on a Galaxy Tab A8 ~1.5 s for a 54,000-point request, more than
 * Rust's own work). Throws when the bridge fails.
 */
export async function rustCall(method: string, meta: unknown, data: Uint8Array = new Uint8Array(0)): Promise<RustReply> {
  const m = new TextEncoder().encode(JSON.stringify(meta));
  const req = new Uint8Array(4 + m.length + data.length);
  new DataView(req.buffer).setUint32(0, m.length, true);
  req.set(m, 4);
  req.set(data, 4 + m.length);
  // Only the waiting counts as off the main thread (base64 is the page's own work).
  let waitMs = 0;
  const wait = async <T>(p: Promise<T>): Promise<T> => {
    const t = performance.now();
    try {
      return await p;
    } finally {
      waitMs += performance.now() - t;
    }
  };
  let bytes: Uint8Array | null = null;
  let via: RustReply['via'] = 'binary';
  if (platformKind() === 'ios') {
    if (iosBinary) {
      try {
        const res = await wait(fetch(`/__rust/${method}`, { method: 'POST', body: req, cache: 'no-store' }));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bytes = new Uint8Array(await wait(res.arrayBuffer()));
      } catch (err) {
        iosBinary = false;
        crashLog.event('rust-binary-failed', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (!bytes) {
      via = 'base64';
      const b64 = bytesToBase64(req);
      const res = await wait(window.webkit!.messageHandlers!.opennote!.postMessage({ cmd: 'rust', method, data: b64 }));
      if (res?.error) throw new Error(String(res.error));
      bytes = fromBase64(res?.data ?? '');
    }
  } else {
    const p = port();
    if (p) bytes = await wait(viaPort(p, method, req));
    else {
      if (!plugin) throw new Error('no Rust library');
      via = 'base64';
      const b64 = bytesToBase64(req);
      bytes = fromBase64((await wait(plugin.call({ method, data: b64 }))).data);
    }
  }
  if (bytes.length < 4) throw new Error('short reply');
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  return { meta: JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n))), data: bytes.subarray(4 + n), waitMs, via };
}

/** A stroke's points as x, y, pressure, t (NaN: none), from its packed array while it has one. */
function pointsOf(s: Stroke): { n: number; put: (out: Float64Array, at: number) => void } {
  // Still packed: `points` is the getter db.ts gives a stored stroke until it is read.
  const packed = Object.getOwnPropertyDescriptor(s, 'points')?.get ? packedPoints.get(s) : undefined;
  if (packed) {
    const n = Math.floor(packed.length / PACKED_STRIDE);
    return {
      n,
      put: (out, at) => {
        for (let i = 0; i < n; i++) {
          const o = i * PACKED_STRIDE, d = (at + i) * 4;
          out[d] = packed[o];
          out[d + 1] = packed[o + 1];
          out[d + 2] = packed[o + 2];
          out[d + 3] = packed[o + 3];
        }
      },
    };
  }
  const pts = s.points;
  return {
    n: pts.length,
    put: (out, at) => {
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], d = (at + i) * 4;
        out[d] = p.x;
        out[d + 1] = p.y;
        out[d + 2] = p.pressure;
        out[d + 3] = p.t ?? NaN;
      }
    },
  };
}

export interface GeometryRun {
  strokes: number;
  points: number;
  /** The whole call as the page sees it: encoding, bridge, Rust, decoding. */
  ms: number;
  /** Its share on the page's main thread (packing, base64 both ways, the points' objects). */
  pageMs: number;
  /** Rust's own share. */
  rustMs: number;
  via: RustReply['via'];
  lines: InkGeometry[];
}

/** The drawn lines of `strokes` (pen and highlighter only) computed by Rust. */
export async function rustGeometry(strokes: Stroke[]): Promise<GeometryRun> {
  const t0 = performance.now();
  const parts = strokes.map(pointsOf);
  const total = parts.reduce((n, p) => n + p.n, 0);
  const vals = new Float64Array(total * 4);
  let at = 0;
  parts.forEach((p) => {
    p.put(vals, at);
    at += p.n;
  });
  const heads = strokes.map((s, i) => ({
    tool: s.tool, penStyle: s.penStyle ?? null, isShape: !!s.isShape, modeled: s.modeled ?? null, penEnd: !!s.penEnd, width: s.width, n: parts[i].n,
  }));
  const { meta, data, waitMs, via } = await rustCall('geometry', { strokes: heads }, new Uint8Array(vals.buffer));
  if (meta.error) throw new Error(String(meta.error));
  const out = new Float64Array(data.slice().buffer);
  const lines: InkGeometry[] = [];
  let o = 0;
  for (const m of meta.strokes as { n: number; widths: boolean; width: number }[]) {
    const pts = new Array(m.n);
    for (let i = 0; i < m.n; i++, o += 4) pts[i] = { x: out[o], y: out[o + 1], t: out[o + 2], p: out[o + 3] };
    let widths: number[] | null = null;
    if (m.widths) {
      widths = Array.from(out.subarray(o, o + m.n));
      o += m.n;
    }
    lines.push({ pts, widths, width: m.width });
  }
  if (lines.length !== strokes.length || o !== out.length) throw new Error('geometry reply does not fit the request');
  const ms = performance.now() - t0;
  return { strokes: strokes.length, points: total, ms, pageMs: ms - waitMs, rustMs: Number(meta.ms) || 0, via, lines };
}

const inFlight = new WeakMap<Stroke[], Promise<void>>();

/**
 * Has Rust compute the drawn line of every stroke of `strokes` strokeGeometry does not know yet,
 * and gives it the result. Resolves (never rejects) once done, or at once when Rust is missing
 * or there is too little to gain; strokeGeometry computes whatever is left.
 */
export function prepareGeometry(strokes: Stroke[]): Promise<void> {
  let p = inFlight.get(strokes);
  if (p) return p;
  p = (async () => {
    if (await rustUnavailable()) return;
    const todo = strokes.filter((s) => (s.tool === 'pen' || s.tool === 'highlighter') && !hasStrokeGeometry(s) && pointsOf(s).n > 0);
    if (todo.reduce((n, s) => n + pointsOf(s).n, 0) < MIN_POINTS) return;
    try {
      const run = await rustGeometry(todo);
      todo.forEach((s, i) => {
        if (!hasStrokeGeometry(s)) setStrokeGeometry(s, run.lines[i]);
      });
      crashLog.event('rust-geometry', { strokes: run.strokes, points: run.points, ms: Math.round(run.ms), pageMs: Math.round(run.pageMs), rustMs: Math.round(run.rustMs), via: run.via });
    } catch (err) {
      crashLog.event('rust-failed', { method: 'geometry', error: err instanceof Error ? err.message : String(err) });
    }
  })();
  inFlight.set(strokes, p);
  return p;
}

export interface CanvasPlacement {
  page: string;
  tf: [number, number, number, number, number, number];
  paper?: {
    width: number;
    height: number;
    style: number;
    base: [number, number, number, number];
    dark?: boolean;
    pattern?: [number, number, number] | null;
    origin?: [number, number];
  } | null;
}

export interface CanvasFrameReq {
  clear?: [number, number, number, number];
  pages?: CanvasPlacement[];
  /**
   * A long note's sheets, compact (crates/canvas FrameSpec::parse, ADR-007): the note's distinct
   * papers, each sheet's id, box (surface px: left, top, width, height) and paper; `ink` names the
   * surface whose sheets' scenes (`ink:sheetId`) are drawn over them.
   */
  papers?: { style: number; base: [number, number, number, number]; dark?: boolean; pattern?: [number, number, number] | null }[];
  sheets?: { id: string; b: [number, number, number, number]; p: number }[];
  ink?: string;
  /** The surface alone moved: the last frame otherwise. */
  keep?: boolean;
  /**
   * Where the page's surface was when it placed the pages (device px: scale, x, y). While Rust owns
   * the camera the canvas moves the frame from there to the camera's (crates/native viewport_service).
   */
  surface?: [number, number, number];
}

/**
 * The strokes the canvas holds for each page, those of the page's last scene (crates/native
 * SCENE_OPS), by `itemKey`: a changed stroke is a new object, so a new key, and Rust's copy of the
 * note has the same keys, so the native editor changes the scenes itself (`show_native_ink`).
 */
const canvasHolds = new Map<string, Set<number>>();

const imageKeys = new Map<string, number>();
let nextImageKey = 1;
export const imageKey = (dataUrl: string) => {
  let k = imageKeys.get(dataUrl);
  if (k === undefined) imageKeys.set(dataUrl, (k = nextImageKey++));
  return k;
};
/** The picture keys whose file the canvas holds (sent with `canvasImage`). */
const imagesHeld = new Set<number>();
/**
 * The pictures Rust draws itself (no file), by the name the page gives them, and the call that made
 * each: the canvas drops a picture no scene shows, so one made just before its page's scene (while
 * another page's scene went) or shown again after its scene was let go is asked for again.
 */
const rustDrawn = new Map<string, { method: string; req: object }>();
/** Has Rust make a picture (`rustDrawn`); null when it cannot. */
async function drawnByRust(name: string, method: 'pdfPicture' | 'textPicture', req: object): Promise<string | null> {
  const key = imageKey(name);
  try {
    const call = { method, req: { key, ...req } };
    if ((await rustCall(method, call.req)).meta.ok === true) {
      rustDrawn.set(name, call);
      imagesHeld.add(key);
      return name;
    }
  } catch (err) {
    crashLog.event(method === 'pdfPicture' ? 'pdf-picture' : 'text-picture', { error: err instanceof Error ? err.message : String(err) });
  }
  forgetImage(name);
  return null;
}

/**
 * A picture the page will not show again (a PDF page's drawing replaced by one at another zoom):
 * its data URL leaves the page's keys. The canvas lets the file go with the next scene that no
 * longer shows it.
 */
export function forgetImage(dataUrl: string): void {
  const k = imageKeys.get(dataUrl);
  if (k === undefined) return;
  imageKeys.delete(dataUrl);
  imagesHeld.delete(k);
  rustDrawn.delete(dataUrl);
}

/**
 * The open note as Rust holds it (crates/native document_service.rs, docs/native-editor.md S2
 * steps 1 and 4). The editor (useNoteEditor) reports every change with its kind; each page goes
 * whole once (`documentPage`), then as ordered edits of its four lists (items removed at their old
 * indices, added at their new ones; pictures without their pixels), so Rust's copy is the page's
 * item for item and in order, and Rust keeps an undo history by the editor's rules. A gesture's
 * previews are sent together (one diff per pause, or before anything else). After undo / redo
 * Rust's result is checked against the page's (ids in order; with `opennote_doc_check` the whole
 * page): a difference resets Rust's copy from the page and is logged (`doc-history`). One call
 * after another, in the editor's order.
 */
export type DocKind = 'commit' | 'begin' | 'preview' | 'end' | 'cancel' | 'silent' | 'silentDoc' | 'undo' | 'redo';
type Listed = { id: string };
type ListEdit = { remove: [number, string][]; add: [number, unknown][] };

/**
 * Every object handed to Rust's copy (a stroke, a block, a picture, a sheet) carries a key `v` of
 * its own: undo and redo answer with the keys of the objects to put back (document_service.rs
 * `K`), so the page puts back its own objects, every field kept. A copy the editor patched into
 * its undo snapshots (silentPage) takes the key of the object it was made from.
 */
const itemKeys = new WeakMap<object, number>();
let nextItemKey = 1;
export function itemKey(o: object): number {
  let k = itemKeys.get(o);
  if (k === undefined) itemKeys.set(o, (k = nextItemKey++));
  return k;
}
/** `copy` is `from` patched (the editor's silentPage on its snapshots): it answers to the same key. */
export function inheritItemKey(copy: object, from: object): void {
  const k = itemKeys.get(from);
  if (k !== undefined && copy !== from && !itemKeys.has(copy)) itemKeys.set(copy, k);
}
const withKey = <T extends object>(x: T) => ({ ...x, v: itemKey(x) });

const docHeld = new Map<string, NotePage>();
/**
 * Strokes Rust's copy has been given since the note opened: a canvas scene names them by key, their
 * points already there (`setCanvasScene`). One the copy has since let go is answered `missing`, and
 * sent with its points.
 */
let docStrokes = new WeakSet<Stroke>();
/** The note whose fields and pages (sheets) Rust holds (`documentNote`), and where it comes from. */
let docNote: NoteDocument | null = null;
let docSource: (() => NoteDocument) | null = null;
/**
 * The editor takes a change of the native editor's (useNoteEditor `native`): `apply` makes it on any
 * version of the note the editor holds, finding the objects an undo puts back in `from` (the
 * editor's own snapshot of the note it goes back to). False: not now (an answer of Rust's is awaited).
 */
export type NativeApply = (kind: 'commit' | 'undo' | 'redo', apply: (d: NoteDocument, from?: NoteDocument) => NoteDocument) => boolean;
let docNative: NativeApply | null = null;
/** The editor's document, for Rust's copy of the note's fields and pages (useNoteEditor). */
export function setDocumentSource(get: (() => NoteDocument) | null, native: NativeApply | null = null): void {
  docNative = native;
  docSource = get;
}
let docOn = false;
let docTail: Promise<unknown> = Promise.resolve();
let docPending: { to: NoteDocument } | null = null;
let docTimer: ReturnType<typeof setTimeout> | null = null;
let docCheckWhole = false;
const docImage = (im: ImageBlock) => ({ ...im, dataUrl: '', v: itemKey(im) });

/**
 * Strokes on their way to Rust: each stroke's fields without its points (read without touching
 * `points`, which unpacks a stored stroke) and their number `n`; the points, 6 numbers each (x, y,
 * pressure, t, alt, az; NaN when absent: storage/packedPoints.ts's layout, copied as it is from a
 * stroke still packed), in the call's data in the order the strokes are listed.
 */
class DocPoints {
  private parts: Float64Array[] = [];
  private total = 0;

  stroke(s: Stroke): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    for (const k of Object.keys(s)) if (k !== 'points') meta[k] = (s as unknown as Record<string, unknown>)[k];
    const packed = Object.getOwnPropertyDescriptor(s, 'points')?.get ? packedPoints.get(s) : undefined;
    let pts: Float64Array;
    if (packed) pts = packed.length % PACKED_STRIDE ? packed.subarray(0, packed.length - (packed.length % PACKED_STRIDE)) : packed;
    else {
      const src = s.points;
      pts = new Float64Array(src.length * 6);
      src.forEach((q, i) => {
        const o = i * 6;
        pts[o] = q.x;
        pts[o + 1] = q.y;
        pts[o + 2] = q.pressure;
        pts[o + 3] = q.t ?? NaN;
        pts[o + 4] = q.alt ?? NaN;
        pts[o + 5] = q.az ?? NaN;
      });
    }
    this.parts.push(pts);
    this.total += pts.length;
    meta.n = pts.length / 6;
    meta.v = itemKey(s);
    return meta;
  }

  /** `strokes`: the page's first ones, when it goes in parts. */
  page(p: NotePage, strokes: readonly Stroke[] = p.strokes): Record<string, unknown> {
    return {
      ...p,
      strokes: strokes.map((s) => this.stroke(s)),
      latexBlocks: p.latexBlocks.map(withKey),
      textBlocks: (p.textBlocks ?? []).map(withKey),
      imageBlocks: (p.imageBlocks ?? []).map(docImage),
    };
  }

  bytes(): Uint8Array {
    const out = new Float64Array(this.total);
    let at = 0;
    for (const q of this.parts) {
      out.set(q, at);
      at += q.length;
    }
    return new Uint8Array(out.buffer);
  }
}

/**
 * The ordered edit from `prev` to `next` (by object), null when equal. Kept items that changed
 * order (a z-order change, pages moved) are taken out and put back: those off the longest run
 * still in order, so Rust's history keeps the change as an edit like any other.
 */
function listEdit<T extends Listed>(prev: readonly T[] | undefined, next: readonly T[] | undefined, strip: (x: T) => unknown): ListEdit | null {
  const a = prev ?? [], b = next ?? [];
  if (a === b) return null;
  const inA = new Map<T, number>();
  a.forEach((x, i) => inA.set(x, i));
  // The kept items' places in `a`, in `b`'s order; those on a longest increasing run stay.
  const kept: number[] = [], keptB: number[] = [];
  b.forEach((x, j) => {
    const i = inA.get(x);
    if (i !== undefined) {
      kept.push(i);
      keptB.push(j);
    }
  });
  const stay = new Set<number>(longestIncreasing(kept).map((k) => kept[k]));
  const stayB = new Set<number>();
  kept.forEach((i, k) => { if (stay.has(i)) stayB.add(keptB[k]); });
  const remove: [number, string][] = [], add: [number, unknown][] = [];
  a.forEach((x, i) => { if (!stay.has(i)) remove.push([i, x.id]); });
  b.forEach((x, j) => { if (!stayB.has(j)) add.push([j, strip(x)]); });
  return remove.length || add.length ? { remove, add } : null;
}

/** The indices (into `xs`) of a longest strictly increasing subsequence. */
function longestIncreasing(xs: readonly number[]): number[] {
  const tails: number[] = [], prevIx = new Array<number>(xs.length);
  xs.forEach((x, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[tails[mid]] < x) lo = mid + 1;
      else hi = mid;
    }
    prevIx[i] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = i;
  });
  const out: number[] = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prevIx[i]) out.push(i);
  return out.reverse();
}

/** The note's fields Rust holds: all but its content pages and its sheets. */
const noteFields = (d: NoteDocument): Record<string, unknown> => {
  const { pages: _p, sheets: _s, ...rest } = d;
  return rest;
};

/** Rust's copy takes the note's fields and pages (sheets) as they are in `d`. */
async function docSendNote(d: NoteDocument): Promise<void> {
  if ((await rustCall('documentNote', { note: noteFields(d), sheets: d.sheets.map(withKey) })).meta.native) return takeNative(true);
  docNote = d;
}

/** The edit of the note's fields and pages from what Rust holds to `to` (null when none). */
function noteEdit(to: NoteDocument): { note?: { set: Record<string, unknown>; unset: string[] }; sheets?: ListEdit } | null {
  const held = docNote;
  if (!held || held === to) return null;
  const out: { note?: { set: Record<string, unknown>; unset: string[] }; sheets?: ListEdit } = {};
  const a = noteFields(held), b = noteFields(to);
  const set: Record<string, unknown> = {}, unset: string[] = [];
  for (const [k, v] of Object.entries(b)) if (!Object.is(a[k], v)) set[k] = v;
  for (const k of Object.keys(a)) if (!(k in b)) unset.push(k);
  if (Object.keys(set).length || unset.length) out.note = { set, unset };
  const sh = listEdit(held.sheets, to.sheets, withKey);
  if (sh) out.sheets = sh;
  docNote = to;
  return out.note || out.sheets ? out : null;
}

/** A page's ids in order, hashed (FNV-1a over UTF-16 code units: document_service.rs `digest`). */
export function docDigest(p: NotePage): string {
  const one = (xs: readonly Listed[]) => {
    let h = 0x811c9dc5;
    for (const x of xs) {
      for (let i = 0; i <= x.id.length; i++) h = Math.imul(h ^ (i < x.id.length ? x.id.charCodeAt(i) : 10), 0x01000193) >>> 0;
    }
    return `${xs.length}:${h.toString(16).padStart(8, '0')}`;
  };
  return [one(p.strokes), one(p.latexBlocks), one(p.textBlocks ?? []), one(p.imageBlocks ?? [])].join('|');
}

/** Points sent in one part of a page (6 f64 each: 0.5 MB): what a slow tablet hands over within a frame. */
const PART_POINTS = 11_000;
/** Parts a page is sent in at most: a note of thousands of pages in larger ones. */
const PARTS_MOST = 64;
/** The strokes of a page just opened wait this long: its ink is drawn first. */
const OPENING_MS = 600;
/** Counts notes opened and closed: one closed while its strokes go stops sending them. */
let docOpenings = 0;
/** The page whose blocks Rust has while its strokes are still on their way (rustTextPicture). */
let docBlocks: { page: NotePage; sent: Promise<void> } | null = null;

const pointCount = (s: Stroke): number =>
  (Object.getOwnPropertyDescriptor(s, 'points')?.get ? (packedPoints.get(s)?.length ?? 0) / PACKED_STRIDE : s.points.length);

/** `p`'s strokes in runs of about as many points; a short page's all in one. */
function parts(p: NotePage): Stroke[][] {
  const counts = p.strokes.map(pointCount);
  const most = Math.max(PART_POINTS, counts.reduce((a, b) => a + b, 0) / PARTS_MOST);
  const out: Stroke[][] = [[]];
  let n = 0;
  p.strokes.forEach((s, i) => {
    if (n && n + counts[i] > most) {
      out.push([]);
      n = 0;
    }
    out[out.length - 1].push(s);
    n += counts[i];
  });
  return out;
}

/** `opening`: the note is opening: its blocks go at once, a long page's strokes once its ink is drawn. */
async function docSendWhole(pages: readonly NotePage[], only: boolean, opening = false): Promise<void> {
  let first = only;
  const note = docOpenings;
  for (const p of pages) {
    const t0 = performance.now();
    const list = parts(p);
    if (opening && list.length > 1) list.unshift([]);
    let encodeMs = 0, longest = 0, bytes = 0;
    for (let i = 0; i < list.length; i++) {
      if (i) await new Promise((r) => setTimeout(r, opening && i === 1 ? OPENING_MS : 4));
      if (note !== docOpenings) return;
      const t = performance.now();
      const pts = new DocPoints();
      const page = i ? { id: p.id, strokes: list[i].map((s) => pts.stroke(s)) } : pts.page(p, list[0]);
      const data = pts.bytes();
      // The page's own work (its main thread): the fields and points made ready, and handed over.
      encodeMs += performance.now() - t;
      const sent = rustCall('documentPage', { page, only: first, more: i > 0 }, data);
      longest = Math.max(longest, performance.now() - t);
      if (!i) docBlocks = { page: p, sent: sent.then(() => {}, () => {}) };
      bytes += data.length;
      first = false;
      const reply = (await sent).meta;
      if (reply.dropped) crashLog.event('doc-native', { dropped: reply.dropped });
      if (reply.native) {
        for (const q of pages) docHeld.set(q.id, q);
        return takeNative(true);
      }
      if (reply.missing) throw new Error('the page went while it was being sent');
    }
    docHeld.set(p.id, p);
    for (const s of p.strokes) docStrokes.add(s);
    // What sending a page whole costs (on open): its strokes and points, the time to the last reply.
    const round = (x: number) => Math.round(x * 10) / 10;
    const cost = { strokes: p.strokes.length, points: bytes / 48, bytes, parts: list.length, encodeMs: round(encodeMs), longestMs: round(longest), ms: Math.round(performance.now() - t0) };
    crashLog.event('doc-page', cost);
    (window as unknown as { __opennoteDocPage?: unknown }).__opennoteDocPage = cost;
  }
}

/** The pages of `to` Rust holds, as edits from what it holds (or whole when no edit fits). */
async function docSendChange(kind: DocKind, to: NoteDocument): Promise<void> {
  const edits: Record<string, unknown>[] = [];
  const pts = new DocPoints();
  const added: Stroke[] = [];
  for (const p of to.pages) {
    const held = docHeld.get(p.id);
    if (!held || held === p) continue;
    docHeld.set(p.id, p);
    const e: Record<string, unknown> = { pageId: p.id };
    // Added strokes as fields and points (in this order: the data follows the edits).
    const s = listEdit(held.strokes, p.strokes, (x) => { added.push(x); return pts.stroke(x); });
    const l = listEdit(held.latexBlocks, p.latexBlocks, withKey), t = listEdit(held.textBlocks, p.textBlocks, withKey);
    const i = listEdit(held.imageBlocks, p.imageBlocks, docImage);
    if (s) e.strokes = s;
    if (l) e.latexBlocks = l;
    if (t) e.textBlocks = t;
    if (i) e.imageBlocks = i;
    if (s || l || t || i) edits.push(e);
  }
  const note = noteEdit(to);
  if (edits.length || note || kind !== 'preview') {
    const { meta } = await rustCall('documentChange', { kind, pages: edits, ...note }, pts.bytes());
    if (meta.native) return takeNative(true);
    if (meta.historyReset) crashLog.event('doc-history', { reset: 'silent', kind });
    if (meta.missing) {
      crashLog.event('doc-history', { reset: meta.note ? 'note' : 'whole', kind });
      await docResync(to);
    } else for (const s of added) docStrokes.add(s);
  }
}

/** Rust's copy lost track: the pages it held and the note's fields and pages, sent whole again. */
async function docResync(to: NoteDocument): Promise<void> {
  const pages = to.pages.filter((p) => docHeld.has(p.id));
  await docSendWhole(pages, true);
  if (docNote) await docSendNote(to);
}

/** The last of the native editor's changes this page has (`documentTake`). */
let nativeSeq = 0;
/** Times Rust's copy was sent whole after a merge: what was queued before it is in it already. */
let docMerges = 0;
/** Changes of the native editor taken, those merged into changes of the page's own, those that found nothing to change. */
export const docNativeTaken = { taken: 0, merged: 0, lost: 0 };
if (typeof window !== 'undefined') (window as unknown as { __opennoteDocNative?: unknown }).__opennoteDocNative = docNativeTaken;

/**
 * Takes what the native editor did to Rust's copy (crates/native editor_service.rs, document_service.rs
 * `documentTake`) into the page's note, which saves it: each an undo step of the editor's as it is
 * one of Rust's. `behind`: the page has changes of its own Rust has not (it refused them until
 * these are taken): both are kept, and the copy is sent whole again.
 */
async function takeNative(behind: boolean): Promise<void> {
  let tries = 0;
  for (;;) {
    const { meta } = await rustCall('documentTake', { seq: nativeSeq });
    const edits = (meta.edits ?? []) as NativeEdit[];
    // A gesture still changing the copy (an eraser on the glass): its change comes at its end.
    if (!edits.length && !meta.busy) break;
    if (!edits.length && !behind) return;
    const get = docSource, give = docNative;
    if (!get || !give) throw new Error('native edits with no editor to take them');
    for (const e of edits) {
      if (e.kind === 'lost') {
        behind = true;
        continue;
      }
      // Nothing of the page's on its way to Rust: Rust's answer fits as it is.
      let exact = !behind && docNote === get();
      while (!give(e.kind, (d, from) => applyNative(d, e, from))) {
        await new Promise((r) => setTimeout(r, 5));
        exact = !behind && docNote === get();
      }
      docNativeTaken.taken++;
      const now = get();
      if (exact) {
        docNote = now;
        for (const p of now.pages) if (docHeld.has(p.id)) docHeld.set(p.id, p);
      } else {
        docNativeTaken.merged++;
        behind = true;
      }
    }
    if (edits.length) nativeSeq = meta.seq as number;
    else if (++tries > 600) break;
    else await new Promise((r) => setTimeout(r, 50));
  }
  if (!behind || !docSource) return;
  crashLog.event('doc-native', { merged: true });
  docMerges++;
  await docResync(docSource());
}

/** The native editor changed the note (a shell says so after each of its edits, undo and redo). */
export function documentNative(): Promise<void> {
  if (!docOn) return Promise.resolve();
  docFlush();
  return docQueue(() => takeNative(false));
}
if (typeof window !== 'undefined') (window as unknown as { __opennoteNativeEdits?: unknown }).__opennoteNativeEdits = documentNative;

/** What is queued for Rust's copy or on its way. */
let docWaiting = 0;

/**
 * Rust's copy is the note as the page has it now, nothing on its way: a gesture may be Rust's from
 * its first sample (it reaches Rust by another route than the page's changes, and could overtake one).
 */
export function documentInStep(): boolean {
  return docOn && !docWaiting && !docPending && !!docNote && docNote === docSource?.();
}

function docQueue(f: () => Promise<void>): Promise<void> {
  docWaiting++;
  const run = docTail.then(f).finally(() => { docWaiting--; }).catch((err) => {
    // Rust's copy is no longer known to be the page's: sent whole with the next change.
    docHeld.clear();
    crashLog.event('document-sync-failed', { error: err instanceof Error ? err.message : String(err) });
  });
  docTail = run;
  return run;
}

/** Sends a gesture's previews held back so far (before anything else, and before a question). */
function docFlush(): void {
  if (docTimer) clearTimeout(docTimer);
  docTimer = null;
  const p = docPending;
  docPending = null;
  const merges = docMerges;
  if (p) void docQueue(async () => { if (merges === docMerges) await docSendChange('preview', p.to); });
}

/**
 * Rust's copy of the open note starts with these pages (the note opened in the native canvas),
 * its history empty; `check` also compares whole pages after undo / redo.
 */
export function documentStart(pages: readonly NotePage[], check = false): void {
  fontCensusOnce();
  void rustMethods();
  docOn = true;
  docOpenings++;
  docCheckWhole = check;
  docPending = null;
  docHeld.clear();
  docStrokes = new WeakSet();
  docNote = null;
  const list = [...pages];
  void docQueue(async () => {
    // The note's fields and pages (sheets), so its history covers the whole note. Read here, not
    // when called: the canvas starts the copy in its effect, before the editor's own has run. As it
    // opened: an edit made while its strokes go is a change of its own, queued behind this.
    const opened = docSource?.();
    await docSendWhole(list, true, true);
    const doc = [opened, docSource?.()].find((d) => d && list.every((p) => d.pages.includes(docHeld.get(p.id)!)));
    if (doc) await docSendNote(doc);
  });
}

let censusTaken = false;
/**
 * Once a session, a few seconds after a note opens in the native canvas: the device's font folders
 * as Rust can read them (crates/native `fontCensus`), to the crash report (`font-census`):
 * docs/native-editor.md S3 step 3 gives Rust the system's fonts, which its font database does not
 * find by itself on iOS or Android.
 */
function fontCensusOnce(): void {
  if (censusTaken) return;
  censusTaken = true;
  setTimeout(() => {
    void rustCall('fontCensus', { stacks: TEXT_FONTS.map((f) => f.css) })
      .then(({ meta }) => crashLog.keep('font-census', meta as Record<string, unknown>))
      .catch((err) => crashLog.keep('font-census', { error: err instanceof Error ? err.message : String(err) }));
  }, 4000);
}

/**
 * An eraser gesture just ended (after the editor's `end`): with `opennote_doc_check`, Rust redoes
 * it on the page as it was before it (crates/native `documentEraseCheck`, crates/ink) and compares
 * with the page's own result (docs/native-editor.md S2 step 3, shadow); each check is logged
 * (`doc-erase`). `at`: the places of each of the page's erase calls, in order.
 */
export function documentEraseCheck(pageId: string, mode: string, radius: number, at: { x: number; y: number }[][]): void {
  if (!docOn || !docCheckWhole || !docHeld.has(pageId) || !at.length) return;
  const req = { pageId, mode, radius, at: at.map((call) => call.map((q) => [q.x, q.y])) };
  void docQueue(async () => {
    const { meta } = await rustCall('documentEraseCheck', req);
    crashLog.event('doc-erase', { mode, same: !!meta.same, strokes: meta.strokes, rust: meta.rust, pieces: meta.pieces, ...(meta.same ? {} : { diff: JSON.stringify(meta.diff ?? null).slice(0, 1500) }) });
  });
}

/**
 * Eraser gestures done by Rust (docs/native-editor.md S2 step 3): `same` answers applied, `differ`
 * not (the page's own kept, `last` why), `late` not in time; `ms` the longest wait.
 */
export const docEraseExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') (window as unknown as { __opennoteDocErase?: unknown }).__opennoteDocErase = docEraseExact;

/** Two JSON-like values alike, numbers within `tol`, absent and null fields alike. */
function closeValue(a: unknown, b: unknown, tol: number): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= tol || Object.is(a, b);
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return (a ?? null) === (b ?? null);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = (o: object) => Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] != null);
  const ka = keys(a), kb = keys(b);
  return ka.length === kb.length && ka.every((k) => closeValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], tol));
}

/** A value as the page keeps it: null fields left out (Rust writes an absent field as null). */
function withoutNulls<T>(v: T): T {
  if (Array.isArray(v)) return v.map(withoutNulls) as T;
  if (typeof v !== 'object' || v === null) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x != null).map(([k, x]) => [k, withoutNulls(x)])) as T;
}

/** One item of a list as Rust answers it: the page's object by key (and fields set since), or one made anew. */
type Answered = [number, Record<string, unknown> | null] | { s: Record<string, unknown> };

/**
 * A list as Rust answered it, when it is the page's own (`mine`): the items Rust left as they were
 * are the page's same objects, those it made anew alike within 1e-6 (their ids the page's); a
 * message where they are not. The new items are Rust's.
 */
function answerList<T extends Listed>(got: readonly Answered[], mine: readonly T[], byKey: Map<number, object>, what: string): T[] | string {
  if (got.length !== mine.length) return `${what}: ${got.length} against ${mine.length}`;
  const out: T[] = [];
  for (let i = 0; i < got.length; i++) {
    const m = mine[i], g = got[i];
    if (Array.isArray(g)) {
      const o = byKey.get(g[0]) as T | undefined;
      if (!o) return `${what}: no object for key ${g[0]}`;
      const kept = g[1] && !holds(o, g[1]) ? ({ ...o, ...g[1] } as T) : o;
      if (kept !== m && !sameValue(kept, m)) return `${what}[${i}] ${m.id}: kept ${kept.id}`;
      out.push(m);
    } else {
      const made = withoutNulls({ ...g.s, id: m.id }) as unknown as T;
      if (!closeValue(made, m, 1e-6)) return `${what}[${i}] ${m.id}: made anew`;
      out.push(made);
    }
  }
  return out;
}

/** Counts of a tool's results asked of Rust: applied, not the page's, not in time; the longest wait. */
type AnswerCount = { same: number; differ: number; last: string; late: number; ms: number };

/**
 * Asks Rust for a tool's result (`work`, in turn with the copy's other calls): resolves with it, or
 * null when it is not the page's own, fails or takes over `HISTORY_WAIT_MS` (the page's own then).
 * A failed question leaves Rust's copy as it was (docQueue would count it out of step).
 */
function docAnswer(count: AnswerCount, work: () => Promise<NoteDocument | null>, t0: number): Promise<NoteDocument | null> {
  let result: NoteDocument | null = null;
  const answer = docQueue(async () => {
    try {
      result = await work();
    } catch (e) {
      count.differ++;
      count.last = e instanceof Error ? e.message : String(e);
    }
  }).then(() => result);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => {
      count.late++;
      r(null);
    }, HISTORY_WAIT_MS);
  });
  return Promise.race([answer.then((d) => {
    clearTimeout(timer);
    count.ms = Math.max(count.ms, Math.round(performance.now() - t0));
    return d;
  }), late]);
}

/** Selection transforms done by Rust (S2 step 5), counted as docEraseExact. */
export const docTransformExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') (window as unknown as { __opennoteDocTransform?: unknown }).__opennoteDocTransform = docTransformExact;

/**
 * A selection's move, resize, stretch or turn about to commit (useNoteEditor `commitPage`'s
 * answer): Rust does it on its copy of the page (crates/native `documentTransform`, crates/shapes
 * `transform_selection`) and answers with the page's four lists, the selected items made anew.
 * When that is the page's own result (`own`, the note with the editor's), resolves with the note
 * holding Rust's items, which the editor commits in place of its own; else null. Undefined where
 * Rust does not hold the page and the whole note.
 */
export function documentTransform(pageId: string, sel: { strokeIds: string[]; latexIds: string[]; textIds: string[]; imageIds: string[]; bounds: { x: number; y: number; width: number; height: number } }, t: { dx: number; dy: number; fx: number; fy: number; rot: number }, own: NoteDocument, before: NoteDocument): Promise<NoteDocument | null> | undefined {
  const page = own.pages.find((p) => p.id === pageId);
  if (!docOn || !docNote || !page || !docHeld.has(pageId)) return undefined;
  const t0 = performance.now();
  const req = { pageId, strokeIds: sel.strokeIds, latexIds: sel.latexIds, textIds: sel.textIds, imageIds: sel.imageIds, bounds: sel.bounds, dx: t.dx, dy: t.dy, fx: t.fx, fy: t.fy, rot: t.rot };
  docFlush();
  return docAnswer(docTransformExact, async () => {
    const { meta } = await rustCall('documentTransform', req);
    const fail = (why: string) => {
      docTransformExact.differ++;
      docTransformExact.last = why;
      crashLog.event('doc-transform', { applied: false, why: why.slice(0, 300) });
      return null;
    };
    const byKey = keysOf(before, own);
    let next: NotePage = page;
    for (const k of ['strokes', 'latexBlocks', 'textBlocks', 'imageBlocks'] as const) {
      const got = meta[k] as Answered[] | undefined;
      if (!Array.isArray(got)) return fail(`${k}: ${String(meta.error ?? 'no answer')}`);
      const list = answerList<Listed>(got, (page[k] ?? []) as Listed[], byKey, k);
      if (typeof list === 'string') return fail(list);
      // A list the page does not keep (no blocks of a kind) stays absent.
      if (page[k] !== undefined || list.length) next = { ...next, [k]: list };
    }
    docTransformExact.same++;
    return { ...own, pages: own.pages.map((p) => (p === page ? next : p)) };
  }, t0);
}

/**
 * An eraser gesture ending (useNoteEditor `endGesture`'s answer): Rust does it on the page as it
 * was before it (crates/native `documentErase`, crates/ink) and answers with the page's strokes:
 * the ones it kept by their keys, the pieces it cut whole. When that is the page's own result
 * (`own`; pieces within 1e-6 page px, their ids the page's), resolves with the note holding Rust's
 * strokes, which the editor puts in place of its own; else null (its own stays). Undefined where
 * Rust does not hold the page and the whole note.
 */
export function documentErase(pageId: string, mode: string, radius: number, at: { x: number; y: number }[][], own: NoteDocument): Promise<NoteDocument | null> | undefined {
  const page = own.pages.find((p) => p.id === pageId);
  if (!docOn || !docNote || !page || !docHeld.has(pageId) || !at.length) return undefined;
  const t0 = performance.now();
  const req = { pageId, mode, radius, at: at.map((call) => call.map((q) => [q.x, q.y])) };
  // The gesture's last preview reaches Rust's copy first (previews are sent at most every 120 ms).
  docFlush();
  const work = async (): Promise<NoteDocument | null> => {
    const { meta } = await rustCall('documentErase', req);
    const got = meta.strokes as Answered[] | undefined;
    const fail = (why: string) => {
      docEraseExact.differ++;
      docEraseExact.last = why;
      crashLog.event('doc-erase', { mode, applied: false, why: why.slice(0, 300) });
      return null;
    };
    if (!Array.isArray(got)) return fail(String(meta.error ?? 'no answer'));
    const strokes = answerList(got, page.strokes, keysOf(own, docNote ?? own), 'strokes');
    if (typeof strokes === 'string') return fail(strokes);
    docEraseExact.same++;
    return { ...own, pages: own.pages.map((p) => (p === page ? { ...p, strokes } : p)) };
  };
  return docAnswer(docEraseExact, work, t0);
}

/**
 * A selection's move, resize or turn just committed: with `opennote_doc_check`, Rust redoes it on
 * the page as it was before it (crates/native `documentTransformCheck`, crates/shapes
 * `transform_selection`) and compares with the page's own result (docs/native-editor.md S2 step 5,
 * shadow); each check is logged (`doc-transform`).
 */
export function documentTransformCheck(pageId: string, sel: { strokeIds: string[]; latexIds: string[]; textIds: string[]; imageIds: string[]; bounds: { x: number; y: number; width: number; height: number } }, t: { dx: number; dy: number; fx: number; fy: number; rot: number }): void {
  if (!docOn || !docCheckWhole || !docHeld.has(pageId)) return;
  const req = { pageId, strokeIds: sel.strokeIds, latexIds: sel.latexIds, textIds: sel.textIds, imageIds: sel.imageIds, bounds: sel.bounds, dx: t.dx, dy: t.dy, fx: t.fx, fy: t.fy, rot: t.rot };
  void docQueue(async () => {
    const { meta } = await rustCall('documentTransformCheck', req);
    crashLog.event('doc-transform', { same: !!meta.same, fx: t.fx, fy: t.fy, rot: t.rot, ...(meta.same ? {} : { diff: JSON.stringify(meta.diff ?? null).slice(0, 1500) }) });
  });
}

/**
 * With `opennote_doc_check`: a pen stroke snapped by holding the pen, made again by Rust from the
 * points the hold snapped (`points`), the pen's plain width and its last sizing of the shape (`pen`),
 * against the stroke `id` as Rust's copy holds it after the page's commit (S2 step 5, shadow).
 */
export function documentSnapCheck(pageId: string, id: string, points: Point[], width: number, pen?: { x: number; y: number }): void {
  if (!docOn || !docCheckWhole || !docHeld.has(pageId)) return;
  const req = { pageId, id, points, width, ...(pen ? { pen: [pen.x, pen.y] } : {}) };
  void docQueue(async () => {
    const { meta } = await rustCall('documentSnapCheck', req);
    crashLog.event('doc-snap', { same: !!meta.same, shape: meta.kind ?? null, points: points.length, sized: !!pen, ...(meta.same ? {} : { diff: JSON.stringify(meta.diff ?? null).slice(0, 1500) }) });
  });
}

/**
 * With `opennote_doc_check`: a Draw tool stroke made again by Rust (crates/shapes `draw_tool`)
 * from every sample the page's tool was fed, snapping to the page as it was before the stroke,
 * against the stroke `id` as Rust's copy holds it after the page's commit (S2 step 5, shadow).
 */
export function documentDrawCheck(pageId: string, id: string, opts: object, zoom: number, samples: Point[]): void {
  if (!docOn || !docCheckWhole || !docHeld.has(pageId)) return;
  const req = { pageId, id, opts, zoom, samples };
  void docQueue(async () => {
    const { meta } = await rustCall('documentDrawCheck', req);
    crashLog.event('doc-draw', { same: !!meta.same, shape: meta.kind ?? null, samples: samples.length, ...(meta.same ? {} : { diff: JSON.stringify(meta.diff ?? null).slice(0, 1500) }) });
  });
}

/** Draw tool strokes made by Rust (S2 step 5), counted as docEraseExact. */
export const docDrawExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
/** Pen strokes snapped by holding, made by Rust (S2 step 5), counted as docEraseExact. */
export const docSnapExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') Object.assign(window, { __opennoteDocDraw: docDrawExact, __opennoteDocSnap: docSnapExact });

/**
 * A stroke a tool is about to commit (useNoteEditor `commitPage`'s answer), made by Rust on its
 * copy of the page (`method`, `req`), which answers with the page's strokes: the ones it left by
 * their keys, the one it made whole. When that is the page's own result (`own`, within 1e-6), resolves with the note
 * holding Rust's stroke, which the editor commits in place of its own; else null. Undefined where
 * Rust does not hold the page and the whole note.
 */
function documentStrokeMade(method: string, count: AnswerCount, crumb: string, pageId: string, req: object, own: NoteDocument): Promise<NoteDocument | null> | undefined {
  const page = own.pages.find((p) => p.id === pageId);
  if (!docOn || !docNote || !page || !docHeld.has(pageId)) return undefined;
  const t0 = performance.now();
  docFlush();
  return docAnswer(count, async () => {
    const { meta } = await rustCall(method, { pageId, ...req });
    const fail = (why: string) => {
      count.differ++;
      count.last = why;
      crashLog.event(crumb, { applied: false, why: why.slice(0, 300) });
      return null;
    };
    const got = meta.strokes as Answered[] | undefined;
    if (!Array.isArray(got)) return fail(String(meta.error ?? 'no answer'));
    const strokes = answerList(got, page.strokes, keysOf(own, docNote ?? own), 'strokes');
    if (typeof strokes === 'string') return fail(strokes);
    count.same++;
    return { ...own, pages: own.pages.map((p) => (p === page ? { ...p, strokes } : p)) };
  }, t0);
}

/**
 * A Draw tool stroke about to commit, made by Rust (crates/native `documentDraw`, crates/shapes
 * `draw_tool`) from every sample the page's tool was fed (`samples`), with the page's `id` and
 * `createdAt` (see documentStrokeMade).
 */
export function documentDraw(pageId: string, stroke: { id: string; createdAt?: number }, opts: object, zoom: number, samples: Point[], own: NoteDocument): Promise<NoteDocument | null> | undefined {
  if (!samples.length) return undefined;
  return documentStrokeMade('documentDraw', docDrawExact, 'doc-draw', pageId, { id: stroke.id, createdAt: stroke.createdAt, opts, zoom, samples }, own);
}

/** Pen and highlighter strokes whose points Rust made from the shell's samples (S2 step 2), counted as docEraseExact. */
export const docPenExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') Object.assign(window, { __opennoteDocPen: docPenExact });

/**
 * A pen or highlighter stroke of the shell's own samples about to commit: Rust makes its points
 * from them (crates/native `documentPen`: live.rs's session, the points the shell's live line was
 * drawn from), the page's `stroke` giving the other fields (see documentStrokeMade).
 */
export function documentPen(pageId: string, stroke: Stroke, shell: { at: number[]; samples: number[][] }, own: NoteDocument): Promise<NoteDocument | null> | undefined {
  if (!shell.samples.length) return undefined;
  return documentStrokeMade('documentPen', docPenExact, 'doc-pen', pageId, { stroke: { ...stroke, points: [] }, at: shell.at, samples: shell.samples }, own);
}

/** Shape handle drags done by Rust (S2 step 5), counted as docEraseExact. */
export const docHandleExact: AnswerCount = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') Object.assign(window, { __opennoteDocHandle: docHandleExact });

/**
 * A shape's handle dragged, about to commit: Rust does the drag on its copy of the page
 * (crates/native `documentHandle`: the page's snapping to shapes and the lattice, else along 45°,
 * then crates/shapes `drag_handle`) from where the pointer left the handle (`at`), the shape made
 * anew (see documentStrokeMade).
 */
export function documentHandle(pageId: string, id: string, handle: object, at: { x: number; y: number }, zoom: number, snap: { snap: boolean; grid: number | null }, own: NoteDocument): Promise<NoteDocument | null> | undefined {
  return documentStrokeMade('documentHandle', docHandleExact, 'doc-handle', pageId, { id, handle, target: [at.x, at.y], zoom, snap: snap.snap, grid: snap.grid }, own);
}

/**
 * A stroke snapped by holding the pen (pen, highlighter, the Draw tool), about to commit, made by
 * Rust (crates/native `documentSnap`: `detect_shape`, `adjust_snapped_shape`, for the pen
 * `snap_width`) from the points the hold found the shape in, the tool's width and the pen's last
 * sizing (`pen`; `pen0` where it was at the snap, else the points' last); the page's `stroke`
 * gives the other fields (see documentStrokeMade).
 */
export function documentSnap(pageId: string, stroke: Stroke, points: Point[], width: number, pen: { x: number; y: number } | undefined, own: NoteDocument, how: { sizeWidth: boolean; pen0?: { x: number; y: number } }): Promise<NoteDocument | null> | undefined {
  if (!points.length) return undefined;
  const req = { stroke: { ...stroke, points: [] }, points, width, pen: pen ? [pen.x, pen.y] : null, sizeWidth: how.sizeWidth, pen0: how.pen0 ? [how.pen0.x, how.pen0.y] : null };
  return documentStrokeMade('documentSnap', docSnapExact, 'doc-snap', pageId, req, own);
}

/** The note closed: Rust's copy is no longer followed. */
export function documentStop(): void {
  docOn = false;
  docOpenings++;
  docBlocks = null;
  docPending = null;
  docHeld.clear();
  docNote = null;
  for (const fileId of [...pdfRegs.keys()]) forgetPdf(fileId);
}

/**
 * Undo and redo checked exactly (docs/native-editor.md S2 step 4): Rust's answer (`result`)
 * applied to the note as it was before (`applyResult`) must give the page's own result, object for
 * object. `same` / `differ` count them; a difference sends Rust's copy whole again.
 */
export const docHistoryExact = { same: 0, differ: 0, last: '', late: 0, ms: 0 };
if (typeof window !== 'undefined') (window as unknown as { __opennoteDocExact?: unknown }).__opennoteDocExact = docHistoryExact;

/** How long the editor waits for Rust's answer to undo / redo before it applies its own result. */
const HISTORY_WAIT_MS = 400;

/**
 * Undo / redo by Rust's history (docs/native-editor.md S2 step 4): `from` the note now, `own` the
 * editor's own result. Resolves with the note Rust's answer makes of `from` when it is the
 * editor's, object for object (that is the one the editor applies), else null (the editor applies
 * its own; Rust's copy is sent whole again). Undefined when Rust does not hold the whole note:
 * the editor applies its own at once.
 */
export function documentHistory(kind: 'undo' | 'redo', own: NoteDocument, from: NoteDocument): Promise<NoteDocument | null> | undefined {
  if (!docOn || !docNote) return undefined;
  const t0 = performance.now();
  const answer = new Promise<NoteDocument | null>((resolve) => {
    documentMirror(kind, own, undefined, from, resolve);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => {
      docHistoryExact.late++;
      r(null);
    }, HISTORY_WAIT_MS);
  });
  return Promise.race([answer.then((d) => {
    clearTimeout(timer);
    // The longest wait for an answer (the change shown that much later than the editor's own).
    docHistoryExact.ms = Math.max(docHistoryExact.ms, Math.round(performance.now() - t0));
    return d;
  }), late]);
}

/** One change of the editor (useNoteEditor), `to` the document after it; `from` before it (undo, redo). */
export function documentMirror(kind: DocKind, to?: NoteDocument, push?: boolean, from?: NoteDocument, answer?: (d: NoteDocument | null) => void): void {
  if (!docOn) {
    answer?.(null);
    return;
  }
  if (kind === 'preview' && to) {
    docPending = { to };
    if (!docTimer) docTimer = setTimeout(docFlush, 120);
    return;
  }
  docFlush();
  if (kind === 'undo' || kind === 'redo') {
    const pages = (to?.pages ?? []).filter((p) => docHeld.has(p.id));
    let answered = false;
    const reply = (d: NoteDocument | null) => {
      if (!answered) answer?.(d);
      answered = true;
    };
    const merges = docMerges;
    void docQueue(async () => {
      if (merges !== docMerges) return reply(null);
      const digest = Object.fromEntries(pages.map((p) => [p.id, docDigest(p)]));
      const pts = new DocPoints();
      // Whole pages only where the exact check cannot run (Rust not holding the whole note): it
      // compares every object, and sending a long page whole made each undo wait a second.
      const full = docCheckWhole && !docNote ? pages.map((p) => pts.page(p)) : undefined;
      const { meta } = await rustCall('documentChange', { kind, digest, ...(full ? { full } : {}) }, pts.bytes());
      if (meta.native) {
        // The editor's own result first: what is taken goes on top of it.
        reply(null);
        await takeNative(true);
        return;
      }
      pages.forEach((p) => docHeld.set(p.id, p));
      const held = docNote;
      if (held && to) docNote = to;
      if (!meta.same || docCheckWhole) crashLog.event('doc-history', { kind, same: !!meta.same, checks: meta.checks, differ: meta.differ });
      if (meta.missing) {
        reply(null);
        if (to) await docResync(to);
        return;
      }
      // The exact check: only where Rust held the whole note (its fields and pages) before.
      if (!held || !from || !to || !Array.isArray(meta.result)) {
        reply(null);
        return;
      }
      const got = applyResult(from, meta.result as ResultChange[], keysOf(from, to));
      const why = typeof got === 'string' ? got : differs(got, to);
      if (!why && typeof got !== 'string') {
        docHistoryExact.same++;
        // The note as Rust's answer made it is the one applied: the copy holds exactly it.
        got.pages.forEach((p) => { if (docHeld.has(p.id)) docHeld.set(p.id, p); });
        docNote = got;
        reply(got);
        return;
      }
      reply(null);
      docHistoryExact.differ++;
      docHistoryExact.last = why;
      crashLog.event('doc-history', { kind, exact: false, why: why.slice(0, 300) });
      await docResync(to);
    }).finally(() => reply(null));
    return;
  }
  const merges = docMerges;
  void docQueue(async () => {
    if (merges === docMerges) await (to ? docSendChange(kind, to) : rustCall('documentChange', { kind, pages: [], ...(push !== undefined ? { push } : {}) }).then(({ meta }) => (meta.native ? takeNative(true) : undefined)));
  });
}

/** One list's edit in Rust's answer: out by index (its id checked), in by index as an object's key and the fields set on it since. */
type ResultList = { remove: [number, string][]; add: [number, number, Record<string, unknown> | null][] } | null;
/** One change of Rust's answer to undo / redo (document_service.rs `Change::result`). */
export type ResultChange = {
  page: string;
  strokes: ResultList;
  latexBlocks: ResultList;
  textBlocks: ResultList;
  imageBlocks: ResultList;
  sheets: ResultList;
  note: { set: Record<string, unknown>; unset: string[] } | null;
};

/** The objects of `docs` by their keys (itemKey): content items and sheets. */
function keysOf(...docs: NoteDocument[]): Map<number, object> {
  const m = new Map<number, object>();
  const add = (xs: readonly object[] | undefined) => xs?.forEach((x) => { const k = itemKeys.get(x); if (k !== undefined) m.set(k, x); });
  for (const d of docs) {
    add(d.sheets);
    for (const p of d.pages) {
      add(p.strokes);
      add(p.latexBlocks);
      add(p.textBlocks);
      add(p.imageBlocks);
    }
  }
  return m;
}

/** Whether `o` already holds every field in `f` (then it is put back as it is, the same object). */
const holds = (o: object, f: Record<string, unknown>) => Object.entries(f).every(([k, v]) => sameValue((o as Record<string, unknown>)[k], v));

function applyList<T extends Listed>(list: readonly T[], e: NonNullable<ResultList>, byKey: Map<number, object>): T[] | string {
  const work = [...list];
  for (let j = e.remove.length - 1; j >= 0; j--) {
    const [i, id] = e.remove[j];
    if (work[i]?.id !== id) return `remove ${id} at ${i}: ${work[i]?.id ?? 'nothing'} there`;
    work.splice(i, 1);
  }
  for (const [i, v, fields] of e.add) {
    const o = byKey.get(v);
    if (!o) return `no object for key ${v}`;
    if (i > work.length) return `add at ${i}: past the end`;
    work.splice(i, 0, (fields && !holds(o, fields) ? { ...o, ...fields } : o) as T);
  }
  return work;
}

/**
 * The note `d` with Rust's answer to undo / redo applied: its changes in order, the objects put
 * back found by their keys in `byKey`. A message when it does not apply.
 */
export function applyResult(d: NoteDocument, result: readonly ResultChange[], byKey: Map<number, object>): NoteDocument | string {
  let doc = d;
  for (const c of result) {
    if (c.page) {
      const at = doc.pages.findIndex((p) => p.id === c.page);
      if (at < 0) return `page ${c.page} not in the note`;
      let page = doc.pages[at];
      for (const k of ['strokes', 'latexBlocks', 'textBlocks', 'imageBlocks'] as const) {
        const e = c[k];
        if (!e) continue;
        const got = applyList<Listed>((page[k] ?? []) as Listed[], e, byKey);
        if (typeof got === 'string') return `${k}: ${got}`;
        page = { ...page, [k]: got };
      }
      const pg = page;
      doc = { ...doc, pages: doc.pages.map((p, i) => (i === at ? pg : p)) };
    }
    if (c.sheets) {
      const got = applyList(doc.sheets, c.sheets, byKey);
      if (typeof got === 'string') return `sheets: ${got}`;
      doc = { ...doc, sheets: got };
    }
    if (c.note) {
      const n = { ...doc } as Record<string, unknown>;
      for (const [k, v] of Object.entries(c.note.set)) n[k] = sameValue(n[k], v) ? n[k] : v;
      for (const k of c.note.unset) delete n[k];
      doc = n as unknown as NoteDocument;
    }
  }
  return doc;
}

/** One of the native editor's changes (document_service.rs `tell_page`): what to apply, and the objects Rust made for it. */
type NativeEdit = {
  kind: 'commit' | 'undo' | 'redo' | 'lost';
  changes: ResultChange[];
  made: { v: number; item?: Record<string, unknown>; id?: string; set?: Record<string, unknown>; unset?: string[] }[];
};

const LISTS = ['strokes', 'latexBlocks', 'textBlocks', 'imageBlocks'] as const;

/**
 * The note `d` with a change of the native editor's in it. The objects Rust made become the page's
 * own under Rust's keys: a new one whole, a changed one the page's object with the fields set and
 * taken away. Where the page has changed the same lists meanwhile the indices no longer fit: the
 * change is then made item by item, by id.
 */
export function applyNative(d: NoteDocument, e: NativeEdit, from?: NoteDocument): NoteDocument {
  const byKey = keysOf(...(from ? [from, d] : [d]));
  const now = new Map<string, object>();
  for (const p of d.pages) for (const k of LISTS) for (const x of p[k] ?? []) now.set(x.id, x);
  for (const m of e.made) {
    if (byKey.has(m.v)) continue;
    const base = m.id === undefined ? undefined : now.get(m.id);
    if (m.id !== undefined && !base) continue;
    const o: Record<string, unknown> = m.item ? withoutNulls(m.item) : { ...base, ...withoutNulls(m.set ?? {}) };
    for (const f of m.unset ?? []) delete o[f];
    itemKeys.set(o, m.v);
    byKey.set(m.v, o);
  }
  const fits = applyResult(d, e.changes, byKey);
  if (typeof fits !== 'string') return fits;
  let doc = d;
  for (const c of e.changes) {
    const pages = doc.pages.map((p) => {
      if (p.id !== c.page) return p;
      let page = p;
      for (const k of LISTS) if (c[k]) page = { ...page, [k]: mergeList((page[k] ?? []) as Listed[], c[k]!, byKey) };
      return page;
    });
    doc = { ...doc, pages };
    if (c.sheets) doc = { ...doc, sheets: mergeList(doc.sheets, c.sheets, byKey) };
    if (c.note) {
      const n = { ...doc, ...c.note.set } as Record<string, unknown>;
      for (const k of c.note.unset) delete n[k];
      doc = n as unknown as NoteDocument;
    }
  }
  return doc;
}

/** `applyList` by id alone: what is to go goes if it is there, what comes takes its place or the nearest. */
function mergeList<T extends Listed>(list: readonly T[], e: NonNullable<ResultList>, byKey: Map<number, object>): T[] {
  const out = [...list];
  const gone = new Set(e.remove.map(([, id]) => id));
  for (const [i, v, fields] of e.add) {
    const o = byKey.get(v) as T | undefined;
    if (!o) {
      docNativeTaken.lost++;
      continue;
    }
    const x = fields && !holds(o, fields) ? { ...o, ...fields } : o;
    const at = out.findIndex((y) => y.id === x.id);
    if (at >= 0) out[at] = x;
    else if (!gone.has(x.id)) out.splice(Math.min(i, out.length), 0, x);
    gone.delete(x.id);
  }
  return out.filter((x) => !gone.has(x.id));
}

/** Two values alike: the same object, or alike field for field (numbers as numbers). */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Where `got` (Rust's result) and `want` (the page's) first differ; '' when alike. */
function differs(got: NoteDocument, want: NoteDocument): string {
  const a = noteFields(got), b = noteFields(want);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!sameValue(a[k], b[k])) return `note field ${k}`;
  const list = (x: readonly object[] | undefined, y: readonly object[] | undefined, what: string) => {
    const p = x ?? [], q = y ?? [];
    if (p.length !== q.length) return `${what}: ${p.length} against ${q.length}`;
    for (let i = 0; i < p.length; i++) if (p[i] !== q[i] && !sameValue(p[i], q[i])) return `${what}[${i}] ${(q[i] as Listed).id}`;
    return '';
  };
  const sh = list(got.sheets, want.sheets, 'sheets');
  if (sh) return sh;
  if (got.pages.length !== want.pages.length) return 'pages';
  for (let i = 0; i < got.pages.length; i++) {
    const p = got.pages[i], q = want.pages[i];
    if (p === q) continue;
    if (p.id !== q.id) return `page ${i}`;
    const why = list(p.strokes, q.strokes, 'strokes') || list(p.latexBlocks, q.latexBlocks, 'latexBlocks') || list(p.textBlocks, q.textBlocks, 'textBlocks') || list(p.imageBlocks, q.imageBlocks, 'imageBlocks');
    if (why) return `${q.id} ${why}`;
  }
  return '';
}

let methods: Promise<ReadonlySet<string>> | null = null;
let methodsKnown: ReadonlySet<string> = new Set();
/** The methods the library answers (`info`); none without it. */
function rustMethods(): Promise<ReadonlySet<string>> {
  methods ??= rustUnavailable()
    .then(async (why) => (why ? new Set<string>() : new Set<string>(((await rustCall('info', {})).meta.methods as string[] | undefined) ?? [])))
    .catch(() => new Set<string>())
    .then((m) => (methodsKnown = m));
  return methods;
}

/** Whether the library has `method`, as far as it has answered (asked when the canvas starts). */
export const rustHas = (method: string): boolean => methodsKnown.has(method);

/** The names of pictures Rust draws itself (no file): `rust-text:<n>` / `rust-pdf:<n>`. */
const RUST_TEXT = 'rust-text:';
const RUST_PDF = 'rust-pdf:';
let nextRustText = 1;
let nextRustPdf = 1;
const pdfRegs = new Map<string, Promise<boolean>>();

/** PDFs Rust holds at once (whole files; the pictures on the canvas keep theirs until they go). */
const PDFS_HELD = 4;

async function ensurePdfRegistered(fileId: string): Promise<boolean> {
  const cached = pdfRegs.get(fileId);
  if (cached) {
    // The most recently asked for last.
    pdfRegs.delete(fileId);
    pdfRegs.set(fileId, cached);
    return cached;
  }
  const p = (async () => {
    const f = await getFile(fileId).catch(() => null);
    if (!f || f.password) return false;
    try {
      const { meta } = await rustCall('pdfRegister', { pdfId: fileId }, new Uint8Array(f.bytes));
      return meta.ok === true;
    } catch {
      return false;
    }
  })();
  pdfRegs.set(fileId, p);
  void p.then((ok) => {
    if (!ok && pdfRegs.get(fileId) === p) pdfRegs.delete(fileId);
  });
  while (pdfRegs.size > PDFS_HELD) forgetPdf(pdfRegs.keys().next().value!);
  return p;
}

/**
 * Pure-Rust PDF page/region picture via `hayro` (`crates/native` `pdfRegister`/`pdfPicture`).
 * Returns a synthetic `rust-pdf:...` picture key registered in the canvas library, or `null` when
 * Rust PDF rendering is unavailable or the PDF is password-protected (caller falls back to pdf.js).
 */
export async function rustPdfPicture(
  fileId: string,
  page: number,
  width: number,
  height: number,
  paper?: string,
  sheet?: [number, number],
  region?: [number, number, number, number],
): Promise<string | null> {
  const m = await rustMethods();
  if (!m.has('pdfRegister') || !m.has('pdfPicture')) return null;
  if (!(await ensurePdfRegistered(fileId))) return null;
  return drawnByRust(`${RUST_PDF}${nextRustPdf++}`, 'pdfPicture', { pdfId: fileId, page, width, height, paper, sheet, region });
}

/**
 * Whether the canvas has drawn a picture Rust draws itself: false once it failed (a font or image
 * hayro cannot read, an annotation only pdf.js draws), null when no longer asked (`live`) or never
 * decided (it left the view before it was drawn).
 */
export async function rustPictureDrawn(name: string, live: () => boolean): Promise<boolean | null> {
  const key = imageKey(name);
  for (let round = 0; live() && round < 200; round++) {
    const st = await rustCanvasImageStatus([key]);
    if (!st) return null;
    if (st.failed.includes(key)) return false;
    if (st.ready.includes(key)) return true;
    await new Promise((r) => setTimeout(r, round < 20 ? 50 : 250));
  }
  return null;
}

/** Rust lets go of a PDF's file (whole, tens of MB for a scanned book). */
function forgetPdf(fileId: string): void {
  const registered = pdfRegs.get(fileId);
  pdfRegs.delete(fileId);
  // Asked for again meanwhile, it is registered anew after this and stays.
  void registered?.then((ok) => (ok && !pdfRegs.has(fileId) ? rustCall('pdfForget', { pdfId: fileId }) : undefined)).catch(() => undefined);
}

/** The part of a page's surface a picture shows: its corner (page px), px per page px, its size. */
export interface InkView {
  x: number;
  y: number;
  scale: number;
  width: number;
  height: number;
}

/**
 * Strokes drawn by Rust off the main thread as a PNG, see-through where there is no ink (the page
 * previews: crates/renderer picture.rs); null where there is no library. The open note's strokes
 * go by their keys, from Rust's copy of it.
 */
export async function rustInkPicture(strokes: Stroke[], view: InkView): Promise<Blob | null> {
  if (!(await rustMethods()).has('inkPicture')) return null;
  try {
    const ask = (held: (s: Stroke) => boolean) => {
      const pts = new DocPoints();
      const list = strokes.map((s) => (held(s) ? itemKey(s) : pts.stroke(s)));
      return rustCall('inkPicture', { ...view, strokes: list }, pts.bytes());
    };
    let { meta, data } = await ask((s) => docStrokes.has(s));
    if (meta.missing) ({ meta, data } = await ask(() => false));
    return meta.ok === true ? new Blob([data as BlobPart], { type: 'image/png' }) : null;
  } catch {
    return null;
  }
}

/**
 * A PDF page `width` px wide as a PNG data URL, see-through where the PDF draws nothing, drawn by
 * Rust off the main thread; null where it cannot (no library, a password, a page only pdf.js draws).
 */
export async function rustPdfImage(fileId: string, page: number, width: number): Promise<string | null> {
  if (!(await rustMethods()).has('pdfImage') || !(await ensurePdfRegistered(fileId))) return null;
  try {
    const { meta, data } = await rustCall('pdfImage', { pdfId: fileId, page, width });
    return meta.ok === true ? `data:image/png;base64,${bytesToBase64(data)}` : null;
  } catch {
    return null;
  }
}

/**
 * A text box drawn by Rust from its copy of the note (crates/native `textPicture`,
 * docs/native-editor.md S3 step 4) as the canvas's picture, at whatever size the zoom needs: the
 * name standing for it among the page's pictures (as a data URL would), or null when Rust cannot
 * (no `textPicture`: a build without the text engine; the copy not holding this page as it is).
 * `box`: the picture's box (page px, whole px wide and high); `fonts`: the CSS stacks of the
 * typefaces it uses, by id.
 */
export async function rustTextPicture(page: NotePage, block: TextBlock, ink: string, box: [number, number, number, number], fonts: Record<string, string>): Promise<string | null> {
  if (!docOn || !(await rustMethods()).has('textPicture')) return null;
  if (docBlocks?.page === page) await docBlocks.sent;
  else {
    docFlush();
    await docTail;
    if (docHeld.get(page.id) !== page) return null;
  }
  return drawnByRust(`${RUST_TEXT}${nextRustText++}`, 'textPicture', { pageId: page.id, id: block.id, ink, box, fonts });
}

/**
 * The device's own check of Rust's text layout against WebKit's (docs/native-editor.md S3 step 3:
 * the device's fonts): boxes whose lines started where WebKit started them (`same`), and those
 * where they did not (`differ`, `last` the newest), for this app version. Kept across sessions.
 */
type TextCheck = { app: string; same: number; differ: number; last: string };
const TEXT_CHECK_KEY = 'opennote_text_check_v2';
/** Boxes that must come out as WebKit's, none differing, before Rust draws one not checked itself. */
const TEXT_CHECK_MIN = 3;

function textCheckState(): TextCheck {
  try {
    const s = JSON.parse(localStorage.getItem(TEXT_CHECK_KEY) ?? 'null') as TextCheck | null;
    if (s && s.app === __APP_VERSION__) return s;
  } catch {
    /* a fresh count */
  }
  return { app: __APP_VERSION__, same: 0, differ: 0, last: '' };
}

/**
 * Rust draws a box it has not checked itself (`rustDrawsText`) once this device's check found its lines WebKit's on
 * `TEXT_CHECK_MIN` boxes and none differing; localStorage `opennote_rust_text` '1' / '0' overrides
 * (the benches, Diagnostics).
 */
export function textTrusted(): boolean {
  const force = localStorage.getItem('opennote_rust_text');
  if (force === '1' || force === '0') return force === '1';
  const s = textCheckState();
  return s.differ === 0 && s.same >= TEXT_CHECK_MIN;
}

/** Boxes checked this session (a box object is checked once), and whether Rust laid each out as WebKit. */
const textChecked = new WeakSet<TextBlock>();
const textSame = new WeakMap<TextBlock, boolean>();
export const textWasChecked = (block: TextBlock) => textChecked.has(block);

/**
 * Who draws a text box: Rust once its own check found its lines WebKit's, never when they differ.
 * Not checked yet (no element of its own near the view, or turned): as this device's boxes came out
 * so far (`textTrusted`). Until 3.2.7 every box waited for eight checked ones, so a note with a few
 * was always drawn from the web view's bitmaps: soft while zooming, late while scrolling.
 */
export function rustDrawsText(block: TextBlock): boolean {
  const force = localStorage.getItem('opennote_rust_text');
  if (force === '1' || force === '0') return force === '1';
  return textSame.get(block) ?? textTrusted();
}

function defaultTextFonts(): Record<string, string> {
  return Object.fromEntries(TEXT_FONTS.map((f) => [f.id, f.css]));
}

export interface RustTextHit {
  offset: number;
  para: number;
  line: number;
  trailing: boolean;
  checkboxPara: number | null;
}

export interface RustCaretRect {
  x: number;
  y: number;
  width: number;
  height: number;
  para: number;
  line: number;
}

export interface RustSelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RustTextEditResult {
  text: string;
  spans: TextBlock['spans'];
  paras: TextBlock['paras'];
  caret: number;
  goalX: number | null;
  caretRect: RustCaretRect;
  height: number;
}

async function ensureDocHeld(page: NotePage): Promise<boolean> {
  if (!docOn) return false;
  docFlush();
  await docTail;
  return docHeld.get(page.id) === page;
}

/** Hit-tests a text box of Rust's copy at page coordinates `(x, y)` (S3 step 5). */
export async function rustTextHit(page: NotePage, blockId: string, x: number, y: number, fonts = defaultTextFonts()): Promise<RustTextHit | null> {
  if (!(await rustMethods()).has('textHit') || !(await ensureDocHeld(page))) return null;
  try {
    const { meta } = await rustCall('textHit', { pageId: page.id, id: blockId, x, y, fonts });
    if (meta.ok !== true) return null;
    return {
      offset: Number(meta.offset ?? 0),
      para: Number(meta.para ?? 0),
      line: Number(meta.line ?? 0),
      trailing: Boolean(meta.trailing),
      checkboxPara: typeof meta.checkboxPara === 'number' ? meta.checkboxPara : null,
    };
  } catch {
    return null;
  }
}

/** Box-local caret & selection highlight rects for `offset` and optional `start..end` (S3 step 5). */
export async function rustTextCaret(
  page: NotePage,
  blockId: string,
  offset: number,
  range?: { start: number; end: number },
  fonts = defaultTextFonts(),
): Promise<{ caret: RustCaretRect; rects: RustSelRect[] } | null> {
  if (!(await rustMethods()).has('textCaret') || !(await ensureDocHeld(page))) return null;
  try {
    const { meta } = await rustCall('textCaret', { pageId: page.id, id: blockId, offset, start: range?.start, end: range?.end, fonts });
    if (meta.ok !== true) return null;
    return { caret: meta.caret as RustCaretRect, rects: (meta.rects as RustSelRect[]) ?? [] };
  } catch {
    return null;
  }
}

/** Applies a UTF-16 range edit, cursor move, or checkbox toggle via Rust's text engine (S3 step 5). */
export async function rustTextEdit(
  page: NotePage,
  blockId: string,
  req: { start: number; end: number; insert?: string; moveDir?: 'left' | 'right' | 'up' | 'down' | 'lineStart' | 'lineEnd' | 'docStart' | 'docEnd'; goalX?: number | null; toggleCheck?: number },
  fonts = defaultTextFonts(),
): Promise<RustTextEditResult | null> {
  if (!(await rustMethods()).has('textEdit') || !(await ensureDocHeld(page))) return null;
  try {
    const { meta } = await rustCall('textEdit', { pageId: page.id, id: blockId, ...req, fonts });
    if (meta.ok !== true) return null;
    return {
      text: String(meta.text ?? ''),
      spans: (meta.spans as TextBlock['spans']) ?? [],
      paras: (meta.paras as TextBlock['paras']) ?? [],
      caret: Number(meta.caret ?? 0),
      goalX: typeof meta.goalX === 'number' ? meta.goalX : null,
      caretRect: meta.caretRect as RustCaretRect,
      height: Number(meta.height ?? 0),
    };
  } catch {
    return null;
  }
}

/**
 * Checks a text box (once per box object): Rust lays it out from its copy with the device's fonts
 * (crates/native `textCheck`) against where WebKit started its lines and how wide they are (`lines`,
 * measured by the page on its own element: a box as wide as the page's never jumps as one drawing
 * gives way to the other); counted in TextCheck, a difference logged (`text-check`). What was
 * found is kept for that box (`textFound`), which Rust then draws whatever the count says.
 */
export async function textCheck(page: NotePage, block: TextBlock, fonts: Record<string, string>, lines: () => { starts: number[][]; widths: (number[] | null)[] } | null): Promise<void> {
  if (textChecked.has(block) || !docOn || !(await rustMethods()).has('textCheck')) return;
  // No element yet (a box far from the view): asked again once it has one.
  const measured = lines();
  if (!measured) return;
  docFlush();
  await docTail;
  if (docHeld.get(page.id) !== page || textChecked.has(block)) return;
  textChecked.add(block);
  try {
    const { meta } = await rustCall('textCheck', { pageId: page.id, id: block.id, fonts, lines: measured.starts, widths: measured.widths });
    if (meta.held === false) {
      textChecked.delete(block);
      return;
    }
    textSame.set(block, meta.same === true);
    const s = textCheckState();
    if (meta.same === true) s.same++;
    else {
      s.differ++;
      s.last = JSON.stringify({ page: measured.starts, rust: meta.rust, wider: meta.wider, font: meta.font }).slice(0, 600);
      crashLog.event('text-check', { same: false, font: meta.font ?? null, size: block.fontSize, wider: meta.wider ?? null, page: measured.starts.slice(0, 8), rust: (meta.rust as number[][] | undefined)?.slice(0, 8) ?? null, chars: block.text.length });
    }
    if (s.same + s.differ <= TEXT_CHECK_MIN || meta.same !== true) crashLog.event('text-checks', { same: s.same, differ: s.differ, font: meta.font ?? null, wider: meta.wider ?? null });
    localStorage.setItem(TEXT_CHECK_KEY, JSON.stringify(s));
  } catch (err) {
    crashLog.event('text-check', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** What a lasso takes on `page`, answered by Rust's copy; null when it cannot (then the page's own). */
export async function documentSelect(page: NotePage, lasso: { x: number; y: number }[]): Promise<{ strokeIds: string[]; latexIds: string[]; textIds: string[]; imageIds: string[] } | null> {
  if (!docOn || !docHeld.has(page.id)) return null;
  docFlush();
  await docTail;
  if (docHeld.get(page.id) !== page) return null;
  try {
    const { meta } = await rustCall('documentSelect', { pageId: page.id, lasso: lasso.map((p) => [p.x, p.y]), strokes: page.strokes.length });
    if (!Array.isArray(meta.strokeIds)) return null;
    return { strokeIds: meta.strokeIds as string[], latexIds: meta.latexIds as string[], textIds: meta.textIds as string[], imageIds: meta.imageIds as string[] };
  } catch {
    return null;
  }
}

/** Rust's copy: the pages' digests, the history's depth and its checks (the bench). */
export async function documentStatus(): Promise<Record<string, unknown> | null> {
  await docTail;
  try {
    return (await rustCall('documentStatus', {})).meta;
  } catch {
    return null;
  }
}

/** Sends the files of `blocks` the canvas does not hold yet (each once: the block's data URL). */
async function sendImages(blocks: ImageBlock[], force: ReadonlySet<number> = new Set()): Promise<void> {
  for (const b of blocks) {
    const k = imageKey(b.dataUrl);
    if (imagesHeld.has(k) && !force.has(k)) continue;
    // Drawn by Rust itself: no file to send, one the canvas let go is made again (`rustDrawn`).
    if (b.dataUrl.startsWith(RUST_TEXT) || b.dataUrl.startsWith(RUST_PDF)) {
      const made = rustDrawn.get(b.dataUrl);
      if (!made || !force.has(k)) continue;
      if ('pdfId' in made.req) await ensurePdfRegistered(String(made.req.pdfId));
      await rustCall(made.method, made.req).catch(() => undefined);
      continue;
    }
    const t0 = performance.now();
    try {
      const { meta } = await rustCall('canvasImage', { key: k }, new TextEncoder().encode(b.dataUrl));
      if (meta.error) throw new Error(String(meta.error));
      imagesHeld.add(k);
      crashLog.event('canvas-image', { key: k, bytes: b.dataUrl.length, width: meta.width ?? null, height: meta.height ?? null, ms: Math.round(performance.now() - t0) });
    } catch (err) {
      crashLog.event('canvas-image', { key: k, bytes: b.dataUrl.length, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * Updates a page's scene in the native Rust CanvasHost: either a list of strokes (streamed sheets,
 * ADR-007) or full z-layers with images (editor/zorder.ts).
 */
export function rustSetCanvasScene(
  pageId: string,
  items: readonly Stroke[] | readonly ZLayer[],
  arg3?: boolean | ReadonlySet<string>,
): Promise<boolean> {
  // One after the other, in the page's order: what the canvas holds is then known when each is
  // made, and an older scene never lands after a newer one.
  const run = sceneTail.then(() => setCanvasScene(pageId, items, arg3));
  sceneTail = run.catch(() => undefined);
  return run;
}
let sceneTail: Promise<unknown> = Promise.resolve();

/**
 * Scenes the canvas let go for memory (rust/DECISIONS.md ADR-007): its reply to a scene names them,
 * and the page sends them again when they come near (CanvasPage's stream).
 */
let droppedListener: ((ids: string[]) => void) | null = null;
export function onCanvasDropped(fn: ((ids: string[]) => void) | null): void {
  droppedListener = fn;
}
/** Pages near the view the canvas does not have (the camera's `missing`, in view first). */
let missingListener: ((ids: string[]) => void) | null = null;
export function onCanvasMissing(fn: ((ids: string[]) => void) | null): void {
  missingListener = fn;
}

/** The canvas forgets scenes: `ids`, or all of a note's sheets (`prefix`, its surface's id). */
export function rustForgetCanvasScenes(what: { prefix?: string; ids?: string[] }): Promise<void> {
  const run = sceneTail.then(async () => {
    if (what.prefix) for (const k of [...canvasHolds.keys()]) if (k.startsWith(`${what.prefix}:`)) canvasHolds.delete(k);
    for (const id of what.ids ?? []) canvasHolds.delete(id);
    await rustCall('canvasForget', what).catch(() => undefined);
  });
  sceneTail = run.catch(() => undefined);
  return run;
}

async function setCanvasScene(
  pageId: string,
  items: readonly Stroke[] | readonly ZLayer[],
  arg3?: boolean | ReadonlySet<string>,
): Promise<boolean> {
  // The native canvas is its own switch (Settings > Diagnostics), not "Rust ink preparation".
  const t0 = performance.now();
  let total = 0;
  const keep = typeof arg3 === 'boolean' ? arg3 : false;
  const hiddenImages = typeof arg3 === 'object' && arg3 !== null && 'has' in arg3 ? (arg3 as ReadonlySet<string>) : undefined;

  let strokes: readonly Stroke[];
  let z: Record<string, unknown>[] | undefined = undefined;
  const images: ImageBlock[] = [];

  const isZLayers = items.length > 0 && typeof (items[0] as unknown as Record<string, unknown>).kind === 'string';
  if (isZLayers) {
    const layers = items as readonly ZLayer[];
    const strokeList: Stroke[] = [];
    z = [];
    for (const l of layers) {
      if (l.kind === 'ink') {
        strokeList.push(...l.strokes);
        z.push({ n: l.strokes.length });
      } else if (l.kind === 'image' && !hiddenImages?.has(l.block.id)) {
        const b = l.block;
        images.push(b);
        z.push({ img: { k: imageKey(b.dataUrl), t: itemTime(b), x: b.x, y: b.y, w: b.width, h: b.height, r: b.rotation ?? 0 } });
      }
    }
    strokes = strokeList;
  } else {
    strokes = items as readonly Stroke[];
  }

  if (images.length) await sendImages(images);

  if (strokes.length === 0 && images.length === 0) {
    canvasHolds.delete(pageId);
    await rustCall('canvasSceneBin', { page: pageId, strokes: [], ...(keep ? { keep: true } : {}) }, new Uint8Array());
    return true;
  }

  const send = async (held: ReadonlySet<number> | null) => {
    const keys = strokes.map(itemKey);
    // Named by key alone: strokes in this scene already, or in Rust's copy of the note.
    const known = (st: Stroke, i: number) => !!held && (held.has(keys[i]) || docStrokes.has(st));
    const fresh = strokes.filter((st, i) => !known(st, i));
    const parts = fresh.map(pointsOf);
    total = parts.reduce((n, p) => n + p.n, 0);
    const vals = new Float64Array(total * 4);
    let at = 0;
    parts.forEach((p) => {
      p.put(vals, at);
      at += p.n;
    });
    let f = 0;
    const heads = strokes.map((st, i) => {
      if (known(st, i)) return { k: keys[i] };
      const head: Record<string, unknown> = {};
      // Every field but the points (a packed stroke's `points` is a getter: not touched here).
      for (const k of Object.keys(st)) if (k !== 'points') head[k] = (st as unknown as Record<string, unknown>)[k];
      return { k: keys[i], n: parts[f++].n, s: head };
    });
    const req: Record<string, unknown> = { page: pageId, strokes: heads };
    if (keep) req.keep = true;
    if (z) req.z = z;
    const { meta } = await rustCall('canvasSceneBin', req, new Uint8Array(vals.buffer));
    if (!meta.missing) {
      if (strokes.length) canvasHolds.set(pageId, new Set(keys));
      else canvasHolds.delete(pageId);
    }
    const dropped = Array.isArray(meta.dropped) ? (meta.dropped as string[]) : [];
    if (dropped.length) {
      for (const id of dropped) canvasHolds.delete(id);
      droppedListener?.(dropped);
    }
    return meta;
  };
  try {
    let meta = await send(canvasHolds.get(pageId) ?? new Set());
    // The canvas lost strokes the page thought it held (an earlier call failed): all of them again.
    if (meta.missing) meta = await send(null);
    // Files the canvas does not hold (dropped with a closed note, or a send failed): sent now; the
    // scene shows them as they come.
    const missingImages = Array.isArray(meta.missingImages) ? new Set(meta.missingImages as number[]) : new Set<number>();
    if (missingImages.size) await sendImages(images.filter((b) => missingImages.has(imageKey(b.dataUrl))), missingImages);
    // The note closed: the canvas dropped its files.
    if (!items.length) {
      imagesHeld.clear();
      imageKeys.clear();
      rustDrawn.clear();
    }
    crashLog.event('canvas-scene', { strokes: strokes.length, images: images.length, sent: meta.built ?? null, points: total, capsules: meta.capsules ?? null, attached: meta.attached ?? null, error: meta.error ?? null, ms: Math.round(performance.now() - t0) });
    return Boolean(meta.ok);
  } catch (err) {
    canvasHolds.delete(pageId);
    crashLog.event('canvas-scene', { strokes: strokes.length, images: images.length, points: total, error: err instanceof Error ? err.message : String(err), ms: Math.round(performance.now() - t0) });
    return false;
  }
}

/**
 * Of these picture keys, those the native canvas has decoded (`ready`: the page may hide its own
 * `<img>`) and those it cannot decode (`failed`: the page keeps drawing them).
 */
export async function rustCanvasImageStatus(keys: number[]): Promise<{ ready: number[]; failed: number[] } | null> {
  try {
    const { meta } = await rustCall('canvasImageStatus', { keys });
    return { ready: (meta.ready as number[]) ?? [], failed: (meta.failed as number[]) ?? [] };
  } catch {
    return null;
  }
}

export type CanvasSelectionReq =
  | { clear: true }
  | {
      updateDragOnly: true;
      drag: { bounds: [number, number, number, number]; dx: number; dy: number; fx: number; fy: number; rot: number } | null;
    }
  | {
      pageId: string;
      strokeIds: string[];
      drag?: { bounds: [number, number, number, number]; dx: number; dy: number; fx: number; fy: number; rot: number } | null;
      glowColor?: string;
      glowRadius?: number;
      glowAlpha?: number;
      strokes?: Stroke[];
    };

let selTail: Promise<unknown> = Promise.resolve();
let pendingDragReq: Extract<CanvasSelectionReq, { updateDragOnly: true }> | null = null;
let dragInFlight = false;

/** Sets, clears, or updates the native GPU selection glow and floating dragged strokes. */
export function rustSetCanvasSelection(req: CanvasSelectionReq): Promise<boolean> {
  if ('updateDragOnly' in req) {
    pendingDragReq = req;
    if (dragInFlight) return selTail.then(() => true);
    dragInFlight = true;
    const run = selTail.then(async () => {
      try {
        while (pendingDragReq) {
          const cur = pendingDragReq;
          pendingDragReq = null;
          await rustCall('canvasSelection', cur);
        }
        return true;
      } catch {
        return false;
      } finally {
        dragInFlight = false;
      }
    });
    selTail = run.catch(() => undefined);
    return run;
  }
  pendingDragReq = null;
  const payload =
    'strokes' in req && req.strokes
      ? {
          ...req,
          strokes: req.strokes.map((st) => ({ ...st, points: st.points })),
        }
      : req;
  const run = selTail.then(async () => {
    try {
      if (!('clear' in payload)) {
        docFlush();
        await docTail;
      }
      const { meta } = await rustCall('canvasSelection', payload);
      return Boolean(meta.ok);
    } catch {
      return false;
    }
  });
  selTail = run.catch(() => undefined);
  return run;
}

export interface CanvasOverlayReq {
  clear?: boolean;
  laser?: { points: [number, number][]; down: boolean; k?: number; color?: string };
  lasso?: { points?: [number, number][]; rect?: [number, number, number, number]; closed?: boolean; k?: number; color?: string };
  guides?: { a: [number, number]; b: [number, number]; k?: number; color?: string }[];
  snapDots?: { x: number; y: number; k?: number; locked?: boolean }[];
  eraser?: { x: number; y: number; r: number; k?: number };
  shape?: Stroke;
}

let overlayInFlight = false;
let pendingOverlay: CanvasOverlayReq | null = null;

/** Updates or clears procedural vector HUD overlays rendered directly by the native GPU canvas. */
export function rustSetCanvasOverlay(req: CanvasOverlayReq): void {
  pendingOverlay = req;
  if (overlayInFlight) return;
  overlayInFlight = true;
  void (async () => {
    try {
      while (pendingOverlay) {
        const cur = pendingOverlay;
        pendingOverlay = null;
        const payload = cur.shape
          ? {
              ...cur,
              shape: { ...cur.shape, points: cur.shape.points },
            }
          : cur;
        await rustCall('canvasOverlay', payload);
      }
    } catch {
      // Ignore overlay errors cleanly on fallback/close
    } finally {
      overlayInFlight = false;
    }
  })();
}

/** Updates the frame specification (clear color, page placements, paper) in the native Rust CanvasHost. */
export async function rustSetCanvasFrame(frame: CanvasFrameReq): Promise<boolean> {
  // The native canvas is its own switch (Settings > Diagnostics), not "Rust ink preparation".
  try {
    const { meta } = await rustCall('canvasFrame', frame);
    return Boolean(meta.ok);
  } catch {
    return false;
  }
}

/** Fetches native CanvasHost render statistics. */
export async function rustGetCanvasStats(): Promise<Record<string, unknown> | null> {
  try {
    const { meta } = await rustCall('canvasStats', {});
    return meta;
  } catch {
    return null;
  }
}

/**
 * Whether the native canvas draws this note (the one decision App, Editor and CanvasPage share:
 * the desk and pages are see-through exactly when the canvas draws what is under them). Notes with
 * PDF pages too since S1 (docs/native-editor.md): their pages are the canvas's pictures. Pictures are
 * the canvas's since C2 (crates/canvas picture.rs). Made separately, a note with a picture got a
 * see-through desk over a canvas nobody drew: black.
 */
export function nativeCanvasFor(note?: Pick<NoteDocument, 'sheets' | 'pages'> | null): boolean {
  if (!note || !hasNativeCanvas() || canvasFallback) return false;
  // PDF pages too: drawn by pdf.js at rest and handed to the canvas as pictures under their
  // sheet's ink (PdfBackground `native`, docs/native-editor.md S1).
  return true;
}

/**
 * Never a black page: when the canvas is not actually drawing (no host, nothing presented after
 * the page's first frame, frames failing or errors growing, the bridge silent), the page takes its
 * drawing back for the rest of the run: `nativeCanvasFor` is false from then on, so the page draws
 * its ink and paper, the desk is opaque again over the canvas, and the camera is the page's own
 * (useViewport hands it back to the page). Logged as `canvas-fallback` with the canvas's status.
 * The 2.9.5 rule (a crashed run starts the next on GLES) can therefore never leave a black page
 * either: a GLES that draws nothing ends here too. CanvasPage checks `canvasStats` once a second.
 */
let canvasFallback: string | null = null;
export const CANVAS_FALLBACK = 'opennote:canvasFallback';
export function canvasFellBack(): string | null {
  return canvasFallback;
}
export function fallBackFromNativeCanvas(why: string, status: unknown): void {
  if (canvasFallback) return;
  canvasFallback = why;
  crashLog.event('canvas-fallback', { why, status });
  window.dispatchEvent(new Event(CANVAS_FALLBACK));
}

/** Re-renders its component when the page takes its drawing back from the canvas. */
export function useCanvasFallback(): string | null {
  const [why, setWhy] = useState(canvasFallback);
  useEffect(() => {
    const on = () => setWhy(canvasFallback);
    window.addEventListener(CANVAS_FALLBACK, on);
    return () => window.removeEventListener(CANVAS_FALLBACK, on);
  }, []);
  return why;
}

/**
 * Whether the canvas is drawing, from successive `canvasStats` (CanvasPage): why not, else null.
 * `since` is when the page sent its first frame and scene (ms, performance.now()).
 */
export function canvasHealth(prev: Record<string, unknown> | null, st: Record<string, unknown> | null, since: number, now: number): string | null {
  if (!st) return 'the bridge does not answer';
  const n = (k: string, o: Record<string, unknown> | null = st) => (typeof o?.[k] === 'number' ? (o[k] as number) : 0);
  const waited = now - since;
  if (!st.attached && waited > 1500) return `no canvas host (${String(st.firstError ?? st.error ?? 'none')})`;
  if (n('frames') === 0 && st.attached && waited > 3000) return 'nothing presented';
  if (prev) {
    const failed = n('failedFrames') - n('failedFrames', prev);
    const errors = n('errors') - n('errors', prev);
    const frames = n('frames') - n('frames', prev);
    const lost = n('lost') - n('lost', prev);
    if (lost > 0 && !st.attached) return 'device lost';
    if (failed >= 3 && failed >= frames) return `${failed} frames failed`;
    if (errors >= 3 && frames === 0) return `${errors} errors, no frame`;
  }
  return null;
}

/** The theme's desk colour (index.css --ui-desk: "r g b"), 0..1, for the native canvas. */
export function deskRgba(): [number, number, number, number] {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--ui-desk').trim().split(/\s+/).map(Number);
  return v.length === 3 && v.every((x) => Number.isFinite(x)) ? [v[0] / 255, v[1] / 255, v[2] / 255, 1] : [0.9, 0.9, 0.92, 1];
}

// ------------------------------------------------------------------------------------------------
// The Rust camera (rust/DECISIONS.md ADR-006, docs/rust-native-canvas.md N5): while the native canvas
// draws a note, two fingers move crates/viewport (a port of useViewport.ts's gestures) at the
// display's rate; the page sends its layout and its own views, and mirrors the camera.

/** The camera as crates/viewport publishes it (`Camera`). */
export interface RustCamera {
  seq: number;
  /** The committed zoom and scroll positions (the page's zoom state, scrollLeft, scrollTop). */
  zoom: number;
  sl: number;
  st: number;
  /** The content's corner on screen (scroll view px) and its scale, every transform included. */
  x: number;
  y: number;
  ez: number;
  fit: 'width' | 'page' | null;
  /** useViewport's onPull distance, and how many pulls added a page. */
  pull: number;
  pulls: number;
  /** applyAnchor placements so far (CONTENT_PLACED). */
  placed: number;
  gesture: boolean;
  moving: boolean;
  /** The last change was the page's own scroll: its DOM has it. */
  byPage: boolean;
}

/** One gesture's frames, from the render thread (crates/viewport GestureSummary). */
export interface RustGesture {
  id: number;
  ms: number;
  frames: number;
  drawn: number;
  fps: number;
  hz: number;
  p50: number;
  p95: number;
  max: number;
  slow: number;
  events: number;
  rebases: number;
  z0: number;
  z: number;
  glide: boolean;
}

export interface RustCameraReply {
  owned: boolean;
  camera: RustCamera;
  view: { zoom: number; cx: number; cy: number; fit: 'width' | 'page' | null };
  page: number;
  fingers: number;
  log: RustGesture[];
  /** Pages near the view the canvas does not have (in view first): the page sends them (ADR-007). */
  missing?: string[];
  /** What lies under the glass bars of list `id` (canvasGlass), in the last frame the canvas drew. */
  glass?: { id: number; under: GlassUnder[] };
}

/** Left, top, right, bottom (client px) of the paper under a bar; it is light (1); what is beside it is. */
export type GlassUnder = [number, number, number, number, number, number];
let glassListener: ((u: { id: number; under: GlassUnder[] }) => void) | null = null;
export function onGlassUnder(fn: (u: { id: number; under: GlassUnder[] }) => void): void {
  glassListener = fn;
}

/** The layout the camera needs (crates/viewport `Layout`). */
export interface RustViewportLayout {
  view: [number, number, number, number];
  content: [number, number];
  surface: [number, number];
  sheets: [number, number, number, number][];
  pull: boolean;
  single: boolean;
  holes: [number, number, number, number][];
  /**
   * What a finger drags on the note (elements marked `data-grip`: a selection, its handles), content
   * px at zoom 1: left, top, width, height. A finger there leaves the note still; `gripLine`: the
   * line a selected line is dragged by (its ends, and how far beside it a finger takes it).
   */
  grips: [number, number, number, number][];
  gripLine: [number, number, number, number, number] | null;
  dpr: number;
  frameMs: number;
  owned: boolean;
  /** window.visualViewport: offsetLeft, offsetTop, scale (the shells' points are the web view's). */
  vv: [number, number, number];
  /**
   * The page shows something the canvas does not draw (text boxes, formulas, TikZ, a selection):
   * it follows the camera while it moves. Without it the page stays out of gestures (no
   * per-frame push, no wait, no rebase) and is placed once at rest (docs/native-editor.md S1).
   */
  follow: boolean;
}

export type RustViewportOp =
  // `smooth`: reached on the release's spring from what is shown.
  | { op: 'fitWidth'; target?: [number, number] | null; smooth?: boolean }
  | { op: 'zoomToRect'; rect: [number, number, number, number]; smooth?: boolean }
  | { op: 'restore'; view: { zoom: number; cx: number; cy: number; fit: 'width' | 'page' | null }; target?: [number, number] | null; smooth?: boolean }
  | { op: 'zoomBy'; f: number; smooth?: boolean }
  | { op: 'zoomAt'; f: number; sx: number; sy: number }
  | { op: 'scroll'; sl: number; st: number; dsl: number; dst: number }
  | { op: 'scrollTo'; y: number; smooth: boolean }
  | { op: 'pull'; d: number; animate: boolean }
  | { op: 'stop' };

/** Whether Rust owns this note's camera: the native canvas draws it and the shell runs the camera. */
export function nativeViewportFor(note?: Pick<NoteDocument, 'sheets' | 'pages'> | null): boolean {
  return nativeCanvasFor(note) && hasNativeViewport();
}

/**
 * The newest camera the page has: pushed by the shell after the canvas drew it (iOS
 * evaluateJavaScript, Android evaluateJavascript, at most once per page frame), or the reply to a
 * bridge call. Each gesture's record (the render thread's frame intervals) goes to the crash report
 * as a `pinch` entry, as useViewport logs its own pinches (`gl: 'rust'`).
 */
export const cameraFeed: {
  latest: RustCameraReply | null;
  pushedAt: number;
  pushes: number;
  /** Called after each push (useViewport: a camera at rest is placed at once, not at the next frame). */
  onPush: (() => void) | null;
} = { latest: null, pushedAt: -Infinity, pushes: 0, onPush: null };
let gestureLogger: ((g: RustGesture) => void) | null = null;
/** Who logs the gestures (useViewport, with the page's frame rate and power state). */
export function onRustGesture(fn: ((g: RustGesture) => void) | null): void {
  gestureLogger = fn;
}
function takeCamera(r: RustCameraReply | null | undefined): RustCameraReply | null {
  if (!r || !r.camera) return null;
  for (const g of r.log ?? []) gestureLogger?.(g);
  if (r.missing?.length) missingListener?.(r.missing);
  if (r.glass) glassListener?.(r.glass);
  if (!cameraFeed.latest || r.camera.seq >= cameraFeed.latest.camera.seq || !r.owned) cameraFeed.latest = r;
  return r;
}
if (typeof window !== 'undefined') {
  (window as unknown as { __opennoteCamera?: (r: RustCameraReply) => void }).__opennoteCamera = (r) => {
    cameraFeed.pushedAt = performance.now();
    cameraFeed.pushes++;
    takeCamera(r);
    cameraFeed.onPush?.();
  };
}

/** The shell pushes the camera (else the page asks for it each frame: the PC's stand-in shell). */
export function shellPushesCamera(): boolean {
  return cameraFeed.pushes > 0;
}

async function viewportCall(method: string, meta: unknown): Promise<RustCameraReply | null> {
  try {
    const { meta: m } = await rustCall(method, meta);
    if (m.error) throw new Error(String(m.error));
    return takeCamera(m as unknown as RustCameraReply);
  } catch (err) {
    crashLog.event('viewport-failed', { method, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** The page's layout (and, as Rust takes the camera over, the page's camera as it is). */
export function rustViewportLayout(layout: RustViewportLayout, adopt?: { zoom: number; sl: number; st: number; sub: [number, number]; fit: 'width' | 'page' | null }): Promise<RustCameraReply | null> {
  return viewportCall('viewportLayout', { layout, adopt: adopt ?? null });
}

/** A camera change the page makes (fit to width, a saved view, a page, the keyboard, its own scroll). */
export function rustViewportSet(op: RustViewportOp): Promise<RustCameraReply | null> {
  return viewportCall('viewportSet', op);
}

/** The camera now (and the gestures recorded since the last read). */
/** The camera the page just put on its DOM (its seq): the canvas draws that one (ADR-008). */
export function rustViewportShown(seq: number): void {
  void rustCall('viewportShown', { seq }).catch(() => undefined);
}

/**
 * A bar is moved over the note (`held`): the camera stops where it shows, lets go of every finger and
 * takes none until the bar is let go, as under the pen.
 */
export function rustViewportHold(held: boolean): void {
  if (cameraFeed.latest?.owned) void rustCall('viewportPen', { down: held }).catch(() => undefined);
}

/** Where the ruler lies on the screen (a point of its middle, its angle, its breadth), null once put away: its fingers are not the note's. */
export function rustViewportRuler(at: [number, number, number, number] | null): void {
  void rustCall('viewportRuler', { at }).catch(() => undefined);
}

export function rustViewportCamera(): Promise<RustCameraReply | null> {
  return viewportCall('viewportCamera', {});
}

export interface MirrorStatus {
  active: boolean;
  url?: string;
  pin?: string;
  port?: number;
  clients: number;
  /** The URL's QR code from Rust (remote_service.rs `qr_svg_path`): dark modules as one SVG path on a size x size grid. */
  qr?: { size: number; d: string } | null;
}

export async function mirrorStart(port?: number, pin?: string): Promise<MirrorStatus> {
  const req: { port?: number; pin?: string } = {};
  if (port) req.port = port;
  if (pin) req.pin = pin;
  const reply = await rustCall('mirrorStart', req);
  return reply.meta as unknown as MirrorStatus;
}

export async function mirrorStop(): Promise<{ active: boolean }> {
  const reply = await rustCall('mirrorStop', {});
  return reply.meta as unknown as { active: boolean };
}

/**
 * The laser pointer to the cast's viewers (surface px, `on` while the pen is down): one call in
 * flight at a time, the newest position sent when it ends (none while no cast is on).
 */
let laserBusy = false;
let laserNext: { x: number; y: number; on: boolean } | null = null;
export function mirrorLaser(x: number, y: number, on: boolean): void {
  laserNext = { x, y, on };
  if (laserBusy) return;
  const go = () => {
    const m = laserNext;
    laserNext = null;
    if (!m) {
      laserBusy = false;
      return;
    }
    laserBusy = true;
    rustCall('mirrorLaser', m).catch(() => undefined).finally(go);
  };
  go();
}

/**
 * The ink being drawn, to the cast's viewers (NativeInk.cast): one call in flight, what came
 * meanwhile in the next one, in order (of a shape drawn again and again only the newest).
 */
type InkAt = { ox: number; oy: number; k: number };
let inkBusy = false;
let inkNext: { ink: string[]; at: InkAt }[] = [];
export function mirrorInk(m: string, { ox, oy, k }: InkAt): void {
  const last = inkNext[inkNext.length - 1];
  if (last && last.at.ox === ox && last.at.oy === oy && last.at.k === k) {
    if (m[0] === 'd' && last.ink[last.ink.length - 1][0] === 'd') last.ink.pop();
    last.ink.push(m);
  } else inkNext.push({ ink: [m], at: { ox, oy, k } });
  if (inkBusy) return;
  inkBusy = true;
  const go = () => {
    const next = inkNext.shift();
    if (!next) {
      inkBusy = false;
      return;
    }
    rustCall('mirrorInk', { ink: next.ink, ...next.at }).catch(() => undefined).finally(go);
  };
  go();
}

/** Clean presentation: the cast's viewers on the PC hide their HUD (the device keeps its own UI). */
export function mirrorClean(clean: boolean): void {
  rustCall('mirrorClean', { clean }).catch(() => undefined);
}

export async function mirrorStatus(): Promise<MirrorStatus> {
  const reply = await rustCall('mirrorStatus', {});
  return reply.meta as unknown as MirrorStatus;
}

/** The bars the canvas draws as glass (services/nativeGlass.ts), list `id` of them; whether it can. */
export async function canvasGlass(rects: number[][], id: number): Promise<boolean> {
  const r = await rustCall('canvasGlass', { rects, id, dpr: window.devicePixelRatio || 1 });
  return !!r.meta.ok;
}

/** The app is in front again: the cast listens anew (iOS takes a suspended app's socket away). */
export function mirrorWake(): void {
  rustCall('mirrorWake', {}).catch(() => undefined);
}

export interface RustEditorConfig {
  tool: 'pen' | 'highlighter' | 'eraser' | 'lasso' | 'shape' | 'laser' | 'text' | 'hand';
  color?: string;
  width?: number;
  opacity?: number;
  penStyle?: string;
  eraserMode?: string;
  eraserRadius?: number;
  shapeMode?: string;
  snap?: boolean;
  grid?: number | null;
  activePage?: string | null;
  fonts?: Record<string, string>;
}

/** Configures the pure-Rust canvas editor controller (`editor_service.rs`). */
export async function rustEditorConfig(cfg: RustEditorConfig): Promise<boolean> {
  if (!(await rustMethods()).has('editorConfig')) return false;
  const { meta } = await rustCall('editorConfig', { fonts: defaultTextFonts(), ...cfg });
  return meta.ok === true;
}

/** Dispatches a pointer touch event (`phase`: 0 down, 1 move, 2 up, 3 cancel) to Rust's editor. */
export async function rustEditorTouch(touch: { phase: number; x: number; y: number; force?: number; t?: number; pageId?: string; web?: boolean }): Promise<Record<string, unknown> | null> {
  if (!(await rustMethods()).has('editorTouch')) return null;
  const { meta } = await rustCall('editorTouch', touch);
  return meta;
}

/** Sends a keyboard/text editing action to Rust's active text box (`editorKey`). */
export async function rustEditorKey(req: { insert?: string; backspace?: boolean; delete?: boolean; moveDir?: string; select?: boolean }): Promise<Record<string, unknown> | null> {
  if (!(await rustMethods()).has('editorKey')) return null;
  const { meta } = await rustCall('editorKey', req);
  return meta;
}

/** Reads Rust's active editor tool, selection, and text editing state (`editorState`). */
export async function rustEditorState(): Promise<Record<string, unknown> | null> {
  if (!(await rustMethods()).has('editorState')) return null;
  const { meta } = await rustCall('editorState', {});
  return meta;
}

/** Undoes the last native editor mutation (`editorUndo`). */
export async function rustEditorUndo(): Promise<boolean> {
  if (!(await rustMethods()).has('editorUndo')) return false;
  const { meta } = await rustCall('editorUndo', {});
  return meta.ok === true;
}

/** Redoes the last undone native editor mutation (`editorRedo`). */
export async function rustEditorRedo(): Promise<boolean> {
  if (!(await rustMethods()).has('editorRedo')) return false;
  const { meta } = await rustCall('editorRedo', {});
  return meta.ok === true;
}

/** Opens a SQLite note straight into the native GPU canvas + viewport (`storeOpenNoteInCanvas`). */
export async function rustStoreOpenNoteInCanvas(id: string, width: number, height: number, dpr: number, darkDesk: boolean): Promise<Record<string, unknown> | null> {
  if (!(await rustMethods()).has('storeOpenNoteInCanvas')) return null;
  const { meta } = await rustCall('storeOpenNoteInCanvas', { id, width, height, dpr, darkDesk });
  return meta;
}
