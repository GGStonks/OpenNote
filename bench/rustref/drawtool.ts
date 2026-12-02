// Reference outputs of the Draw tool (src/editor/smartPen.ts) for crates/shapes `draw_tool`:
// every recorded pen stroke (and the synthetic shapes) drawn in each of the tool's modes over a
// page of shapes (each stroke's own recognised shape: the free curve retraces them, the ends and
// the other modes snap to them), at two zooms, with and without the grid. Per sample: the haptic
// tick, the snap dot, the end and whether the curve is closing; the live shape now and then; the
// measure; the stored stroke.
import { SampleDensifier } from '../../src/ink/densify';
import { beginSmartPen, moveSmartPen, smartPenMeasure, smartPenShape, smartPenStroke, SmartPenOptions } from '../../src/editor/smartPen';
import { detectShape } from '../../src/services/shapeRecognition';
import type { Point, ShapeMode, Stroke } from '../../src/types';
import { listRecordingFiles, loadRecording, n } from './common';
import { synthShapes } from './synthShapes';

const P = (q: { x: number; y: number; t?: number; pressure: number }): Point => ({ x: n(q.x), y: n(q.y), t: n(q.t ?? 0), pressure: n(q.pressure) });

/** A drawn stroke's points as the page feeds the tool (densified, force-less when lifted). */
function densified(samples: number[][]): Point[] {
  const dens = new SampleDensifier();
  const out: Point[] = [];
  for (const [x, y, t, force] of samples) for (const q of dens.push({ x, y, t, pressure: force > 0 ? force : 0 })) out.push(P(q));
  return out;
}

/** The page's shapes: each input's recognised shape, stored as the pen stores a snapped stroke. */
function shapesOf(inputs: Point[][], tag: string): Stroke[] {
  const out: Stroke[] = [];
  inputs.forEach((pts, i) => {
    const s = detectShape(pts);
    if (!s) return;
    out.push({
      id: `${tag}#${i}`, createdAt: 0, tool: 'pen', color: '#000000', width: 2, opacity: 1, penStyle: 'fountain', lineStyle: 'solid',
      points: s.points.map((q) => P({ ...q, pressure: 0.5 })), isShape: true, closed: s.closed, shapeKind: s.kind,
    });
  });
  return out;
}

const xy = (p: { x: number; y: number } | null | undefined) => (p ? [p.x, p.y] : null);

export function run(opts: { per: number; files: string[] }): unknown {
  const groups: { name: string; inputs: Point[][] }[] = [];
  for (const file of listRecordingFiles(opts.files)) {
    const rec = loadRecording(file);
    const inputs = rec.strokes.filter((s) => s.tool === 'pen' && s.samples.length >= 3).map((s) => densified(s.samples)).filter((p) => p.length >= 3);
    groups.push({ name: file.split('/').pop()!, inputs });
  }
  groups.push({ name: 'synth', inputs: synthShapes(7).map((s) => s.points.map((q) => P(q))).filter((p) => p.length >= 3) });

  const pages: Record<string, Stroke[]> = {};
  const cases: unknown[] = [];
  const configs: { mode: ShapeMode; zoom: number; snap: boolean; grid: number | null }[] = [
    { mode: 'curve', zoom: 1, snap: true, grid: null },
    { mode: 'curve', zoom: 2.5, snap: true, grid: null },
    { mode: 'curve', zoom: 1, snap: false, grid: 20 },
    { mode: 'line', zoom: 1, snap: true, grid: 24 },
    { mode: 'line', zoom: 0.5, snap: false, grid: null },
    { mode: 'rectangle', zoom: 1, snap: true, grid: 24 },
    { mode: 'ellipse', zoom: 1, snap: true, grid: null },
    { mode: 'ellipse', zoom: 3, snap: false, grid: null },
    { mode: 'point', zoom: 1, snap: true, grid: 24 },
  ];
  for (const g of groups) {
    const strokes = shapesOf(g.inputs, g.name);
    pages[g.name] = strokes;
    const drawn = g.name === 'synth' ? g.inputs : g.inputs.slice(0, opts.per);
    drawn.forEach((samples, si) => {
      configs.forEach((c, ci) => {
        const o: SmartPenOptions = { mode: c.mode, color: '#123456', width: 3, fill: ci % 2 ? 'solid' : 'none', arrow: ci % 3 === 0, lineStyle: 'dashed', snap: c.snap, grid: c.grid };
        const st = beginSmartPen(samples[0], o, strokes, c.zoom);
        const moves: unknown[] = [];
        const live: unknown[] = [];
        for (let i = 1; i < samples.length; i++) {
          const tick = moveSmartPen(st, samples[i]);
          moves.push([tick, xy(st.snapDot), xy(st.end), st.closing]);
          if (i % 24 === 0 || i === samples.length - 1) {
            const s = smartPenShape(st, false);
            // Every 5th point and the last: the whole line would make the file far larger.
            live.push(s ? [i, s.kind, s.closed, s.points.length, s.points.filter((_, k) => k % 5 === 0 || k === s.points.length - 1).map((q) => [q.x, q.y])] : [i, null]);
          }
        }
        const m = smartPenMeasure(st);
        const stroke = smartPenStroke(st, o, `${g.name}#${si}`);
        cases.push({ page: g.name, stroke: si, opts: o, zoom: c.zoom, samples: samples.map((q) => [q.x, q.y, q.t, q.pressure]), moves, live, measure: m ? [m.text, m.at.x, m.at.y] : null, result: stroke });
      });
    });
  }
  return { pages, cases };
}
