import { Point, Stroke } from '../types';
import { XY } from '../ink/spline';
import { strokeGeometry } from '../ink/strokeRenderer';

/**
 * Editing of shapes after they are drawn (PDEDraw's control-point editing): a lasso selection of a
 * single shape shows handles that reshape it while it stays the same kind of shape.
 *
 *  - line, polyline, triangle, polygon, point: one handle per vertex.
 *  - arrow (snapped single-stroke arrow): tail and tip; the head follows the shaft.
 *  - rectangle: four corners, keeping right angles (also for rotated rectangles).
 *  - ellipse: centre, both ends of the first axis (length and rotation) and of the second;
 *    circle: centre and four points on it, each of which makes it larger or smaller, still a circle.
 *  - curve: at most ~12 handles spread along the spline; dragging one bends the neighbouring
 *    control points with a smooth falloff, so dense PDEDraw curves reshape without kinks. A closed
 *    curve's first is where it closes.
 *  - handwriting (pen, highlighter; open strokes): its two ends. Dragging one moves that end while
 *    the other stays: the whole stroke turns and stretches about the other end (as a line is moved
 *    by its endpoints), the ink's width and look unchanged.
 */

export type HandleRole = 'vertex' | 'center' | 'axisA' | 'axisB' | 'curve' | 'end';

export interface ShapeHandle {
  x: number;
  y: number;
  role: HandleRole;
  /** Index of the stroke point this handle stands for. */
  index: number;
  /** 'end': the stroke's other end, which stays where it is. */
  anchor?: XY;
}

/** Handwriting shorter than this from end to end (page px: a dot, a tick) has no end handles. */
const MIN_END_SPAN = 4;

const MAX_CURVE_HANDLES = 12;

const dist = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y);

function centroid(pts: XY[]): XY {
  let x = 0, y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}

/** The points at the four quarters of a circle or ellipse of `n` points: the ends of its axes. */
const quarters = (n: number): number[] => [0, 1, 2, 3].map((k) => Math.round((k * n) / 4) % n);

/** Whether handle `h` of `s` is the point where a closed curve closes. */
export const closesAt = (s: Stroke, h: ShapeHandle): boolean => s.shapeKind === 'curve' && !!s.closed && h.index === 0;

/** Shapes whose own handles do all a selection's frame does: they are shown without it. */
export const handlesOnly = (s: Stroke): boolean =>
  !!s.isShape && (s.shapeKind === 'line' || s.shapeKind === 'arrow' || s.shapeKind === 'point' || s.shapeKind === 'circle' || s.shapeKind === 'ellipse');

/** Control-point indices that carry a handle on a curve. */
function curveHandleIndices(n: number, closed: boolean): number[] {
  if (n <= MAX_CURVE_HANDLES) return Array.from({ length: n }, (_, i) => i);
  const count = closed ? MAX_CURVE_HANDLES : MAX_CURVE_HANDLES - 1;
  const out: number[] = [];
  for (let k = 0; k < count; k++) out.push(Math.round((k * (closed ? n : n - 1)) / count));
  if (!closed) out.push(n - 1);
  return [...new Set(out)];
}

export function shapeHandles(s: Stroke): ShapeHandle[] | null {
  if (!s.isShape && (s.tool === 'pen' || s.tool === 'highlighter') && !s.closed && s.points.length > 1) {
    // Where the ink visibly begins and ends (the drawn line, not the first and last samples).
    const line = strokeGeometry(s).pts;
    const a = line[0], b = line[line.length - 1];
    if (!a || dist(a, b) < MIN_END_SPAN) return null;
    return [
      { x: a.x, y: a.y, role: 'end', index: 0, anchor: { x: b.x, y: b.y } },
      { x: b.x, y: b.y, role: 'end', index: s.points.length - 1, anchor: { x: a.x, y: a.y } },
    ];
  }
  if (!s.isShape || (s.tool !== 'pen' && s.tool !== 'highlighter') || !s.points.length) return null;
  const pts = s.points;
  const h = (p: XY, role: HandleRole, index: number): ShapeHandle => ({ x: p.x, y: p.y, role, index });
  switch (s.shapeKind) {
    case 'point':
    case 'line':
    case 'polyline':
    case 'triangle':
    case 'polygon':
    case 'rectangle':
      return pts.map((p, i) => h(p, 'vertex', i));
    case 'arrow':
      return pts.length >= 2 ? [h(pts[0], 'vertex', 0), h(pts[1], 'vertex', 1)] : null;
    case 'circle':
      return [h(centroid(pts), 'center', -1), ...quarters(pts.length).map((i) => h(pts[i], 'axisA', i))];
    case 'ellipse':
      return [h(centroid(pts), 'center', -1), ...quarters(pts.length).map((i, k) => h(pts[i], k % 2 ? 'axisB' : 'axisA', i))];
    case 'curve': {
      const closed = !!s.closed && pts.length > 2;
      return curveHandleIndices(pts.length, closed).map((i) => h(pts[i], 'curve', i));
    }
    default:
      return null;
  }
}

const P = (p: XY, like?: Point): Point => ({ ...(like ?? { pressure: 0.5 }), x: p.x, y: p.y });

export function ellipsePoints(c: XY, a: XY, rb: number, n: number): Point[] {
  // `a` is the first semi-axis as a vector; the second is perpendicular with length rb.
  const ra = Math.hypot(a.x, a.y);
  const ux = ra ? a.x / ra : 1, uy = ra ? a.y / ra : 0;
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    const x = ra * Math.cos(t), y = rb * Math.sin(t);
    out.push(P({ x: c.x + x * ux - y * uy, y: c.y + x * uy + y * ux }));
  }
  return out;
}

/**
 * Reshapes `orig` (the stroke as it was when the drag started) so that `handle` ends up at `to`.
 * Always computed from the original so that a drag never accumulates rounding.
 */
export function dragHandle(orig: Stroke, handle: ShapeHandle, to: XY): Stroke {
  if (handle.role === 'end' && handle.anchor) return swingAbout(orig, handle.anchor, handle, to);
  const pts = orig.points;
  const kind = orig.shapeKind;
  const dx = to.x - handle.x, dy = to.y - handle.y;
  switch (kind) {
    case 'point':
    case 'line':
    case 'polyline':
    case 'triangle':
    case 'polygon':
      return { ...orig, points: pts.map((p, i) => (i === handle.index ? P(to, p) : p)) };

    case 'arrow': {
      // [tail, tip, wing, tip, wing]: rebuild the head around the new shaft direction.
      const tail = handle.index === 0 ? to : pts[0];
      const tip = handle.index === 1 ? to : pts[1];
      if (pts.length < 5) return { ...orig, points: [P(tail, pts[0]), P(tip, pts[1]), ...pts.slice(2)] };
      const headLen = dist(pts[2], pts[1]);
      // Keep the head's opening angle (measured on the original arrow).
      const dir0 = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
      const rel = Math.atan2(pts[2].y - pts[1].y, pts[2].x - pts[1].x) - dir0 - Math.PI;
      const spread = Math.abs(Math.atan2(Math.sin(rel), Math.cos(rel))) || (28 * Math.PI) / 180;
      const dir = Math.atan2(tip.y - tail.y, tip.x - tail.x);
      const wing = (sgn: number) => ({ x: tip.x + headLen * Math.cos(dir + Math.PI - sgn * spread), y: tip.y + headLen * Math.sin(dir + Math.PI - sgn * spread) });
      return { ...orig, points: [P(tail, pts[0]), P(tip, pts[1]), P(wing(1), pts[2]), P(tip, pts[3]), P(wing(-1), pts[4])] };
    }

    case 'rectangle': {
      if (pts.length !== 4) return { ...orig, points: pts.map((p, i) => (i === handle.index ? P(to, p) : p)) };
      // Local frame of the rectangle: u along side 0->1, v along side 0->3.
      const o = pts[0];
      const lu = dist(pts[1], o) || 1;
      const u = { x: (pts[1].x - o.x) / lu, y: (pts[1].y - o.y) / lu };
      const v = { x: -u.y, y: u.x };
      const loc = (p: XY) => ({ x: (p.x - o.x) * u.x + (p.y - o.y) * u.y, y: (p.x - o.x) * v.x + (p.y - o.y) * v.y });
      const L = pts.map(loc);
      const d = L[handle.index];
      const n = loc(to);
      const eps = 1e-6 + 1e-6 * lu;
      const moved = L.map((q) => ({ x: Math.abs(q.x - d.x) < eps ? n.x : q.x, y: Math.abs(q.y - d.y) < eps ? n.y : q.y }));
      return { ...orig, points: moved.map((q, i) => P({ x: o.x + q.x * u.x + q.y * v.x, y: o.y + q.x * u.y + q.y * v.y }, pts[i])) };
    }

    case 'circle':
    case 'ellipse': {
      const c = centroid(pts);
      const n = pts.length;
      const a = { x: pts[0].x - c.x, y: pts[0].y - c.y };
      const qb = pts[Math.round(n / 4) % n];
      const rb = Math.hypot(qb.x - c.x, qb.y - c.y);
      if (handle.role === 'center') return { ...orig, points: pts.map((p) => P({ x: p.x + dx, y: p.y + dy }, p)) };
      if (kind === 'circle') {
        // Through the pointer, its points where they were around it.
        const r = Math.hypot(to.x - c.x, to.y - c.y), r0 = Math.hypot(a.x, a.y) || 1;
        if (r < 2) return orig;
        return { ...orig, points: ellipsePoints(c, { x: (a.x * r) / r0, y: (a.y * r) / r0 }, r, n) };
      }
      if (handle.role === 'axisA') {
        // The first axis' other end turns and stretches it from its side.
        const side = handle.index === 0 ? 1 : -1;
        const na = { x: (to.x - c.x) * side, y: (to.y - c.y) * side };
        if (Math.hypot(na.x, na.y) < 2) return orig;
        return { ...orig, points: ellipsePoints(c, na, rb, n) };
      }
      // Second axis: its length is the distance of the handle from the first axis' line.
      const ra = Math.hypot(a.x, a.y) || 1;
      const nb = Math.abs(((to.x - c.x) * -a.y + (to.y - c.y) * a.x) / ra);
      if (nb < 2) return orig;
      return { ...orig, points: ellipsePoints(c, a, nb, n) };
    }

    case 'curve': {
      const closed = !!orig.closed && pts.length > 2;
      const n = pts.length;
      const handles = curveHandleIndices(n, closed);
      const hi = handles.indexOf(handle.index);
      // Influence reaches the neighbouring handles; cosine falloff in index space.
      const prev = hi > 0 ? handles[hi - 1] : closed ? handles[handles.length - 1] - n : handle.index;
      const next = hi < handles.length - 1 ? handles[hi + 1] : closed ? handles[0] + n : handle.index;
      const left = Math.max(1, handle.index - prev), right = Math.max(1, next - handle.index);
      return {
        ...orig,
        points: pts.map((p, i) => {
          let off = i - handle.index;
          if (closed) {
            if (off > n / 2) off -= n;
            if (off < -n / 2) off += n;
          }
          const span = off < 0 ? left : right;
          const t = Math.abs(off) / span;
          if (t >= 1) return p;
          const w = 0.5 * (1 + Math.cos(Math.PI * t));
          return P({ x: p.x + dx * w, y: p.y + dy * w }, p);
        }),
      };
    }

    default:
      return orig;
  }
}

// ---------------------------------------------------------------------------------------------
// Draw-and-hold snapping, Notability style: after the shape snaps, keeping the pen down and moving
// it sizes the shape. `pen0` is where the pen was when the shape snapped.

export interface SnapAdjust {
  kind: Stroke['shapeKind'];
  base: Point[];
  closed: boolean;
  pen0: XY;
  /** A regular polygon (a square among rectangles): scaled as a whole, so it stays regular. */
  regular?: boolean;
}

const AXIS_SNAP = (4 * Math.PI) / 180;

export function adjustSnappedShape(a: SnapAdjust, pen: XY): Point[] {
  const pts = a.base;
  const asStroke = (points: Point[]): Stroke => ({ id: '', tool: 'pen', color: '', width: 1, opacity: 1, points, isShape: true, shapeKind: a.kind, closed: a.closed });
  switch (a.kind) {
    case 'line': {
      // The start stays; the end follows the pen, locked to horizontal / vertical when close.
      const s0 = pts[0];
      let end = pen;
      const ang = Math.atan2(pen.y - s0.y, pen.x - s0.x);
      for (const t of [0, Math.PI / 2, Math.PI, -Math.PI / 2, -Math.PI]) {
        if (Math.abs(ang - t) < AXIS_SNAP) end = Math.abs(Math.sin(t)) > 0.5 ? { x: s0.x, y: pen.y } : { x: pen.x, y: s0.y };
      }
      return [pts[0], P(end, pts[1])];
    }
    case 'arrow':
      return dragHandle(asStroke(pts), { x: pts[1].x, y: pts[1].y, role: 'vertex', index: 1 }, pen).points;
    case 'circle':
    case 'ellipse': {
      // Centre stays; each axis grows with the pen's distance along it ("size and curvature").
      const c = centroid(pts);
      const n = pts.length;
      const ua = { x: pts[0].x - c.x, y: pts[0].y - c.y };
      const ra = Math.hypot(ua.x, ua.y) || 1;
      const qb = pts[Math.round(n / 4) % n];
      const rb = Math.hypot(qb.x - c.x, qb.y - c.y) || 1;
      const u = { x: ua.x / ra, y: ua.y / ra }, v = { x: -u.y, y: u.x };
      if (a.kind === 'circle') {
        const k = Math.hypot(pen.x - c.x, pen.y - c.y) / Math.max(1, Math.hypot(a.pen0.x - c.x, a.pen0.y - c.y));
        return ellipsePoints(c, { x: ua.x * k, y: ua.y * k }, ra * k, n);
      }
      const along = (q: XY, d: XY) => Math.abs((q.x - c.x) * d.x + (q.y - c.y) * d.y);
      const su = along(pen, u) / Math.max(along(a.pen0, u), 0.35 * ra);
      const sv = along(pen, v) / Math.max(along(a.pen0, v), 0.35 * rb);
      const na = Math.max(2, ra * su), nb = Math.max(2, rb * sv);
      return ellipsePoints(c, { x: u.x * na, y: u.y * na }, nb, n);
    }
    case 'rectangle': {
      if (a.regular) {
        // A square: centre stays, it grows with the pen's distance from it.
        const c = centroid(pts);
        const k = Math.hypot(pen.x - c.x, pen.y - c.y) / Math.max(4, Math.hypot(a.pen0.x - c.x, a.pen0.y - c.y));
        return pts.map((q) => P({ x: c.x + (q.x - c.x) * k, y: c.y + (q.y - c.y) * k }, q));
      }
      // Centre stays; width and height follow the pen independently (right angles kept).
      const c = centroid(pts);
      const l = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
      const u = { x: (pts[1].x - pts[0].x) / l, y: (pts[1].y - pts[0].y) / l }, v = { x: -u.y, y: u.x };
      const loc = (q: XY) => ({ x: (q.x - c.x) * u.x + (q.y - c.y) * u.y, y: (q.x - c.x) * v.x + (q.y - c.y) * v.y });
      const hw = Math.max(...pts.map((q) => Math.abs(loc(q).x))), hh = Math.max(...pts.map((q) => Math.abs(loc(q).y)));
      const p0 = loc(a.pen0), p1 = loc(pen);
      const sx = Math.abs(p1.x) / Math.max(Math.abs(p0.x), 0.35 * hw), sy = Math.abs(p1.y) / Math.max(Math.abs(p0.y), 0.35 * hh);
      return pts.map((q) => {
        const L = loc(q);
        const x = L.x * sx, y = L.y * sy;
        return P({ x: c.x + x * u.x + y * v.x, y: c.y + x * u.y + y * v.y }, q);
      });
    }
    default: {
      // Triangles, polygons, polylines: scale and rotate with the pen around the centre
      // (around the first point for open polylines).
      const c = a.closed ? centroid(pts) : pts[0];
      const d0 = { x: a.pen0.x - c.x, y: a.pen0.y - c.y }, d1 = { x: pen.x - c.x, y: pen.y - c.y };
      const l0 = Math.hypot(d0.x, d0.y);
      if (l0 < 4) return pts;
      const k = Math.hypot(d1.x, d1.y) / l0;
      const rot = Math.atan2(d1.y, d1.x) - Math.atan2(d0.y, d0.x);
      const cs = Math.cos(rot) * k, sn = Math.sin(rot) * k;
      return pts.map((q) => P({ x: c.x + (q.x - c.x) * cs - (q.y - c.y) * sn, y: c.y + (q.x - c.x) * sn + (q.y - c.y) * cs }, q));
    }
  }
}

/**
 * `orig` turned and scaled about `anchor` so that `from` lands on `to` (a similarity: the stroke's
 * shape kept, its pen width too). Handwriting's end handles.
 */
function swingAbout(orig: Stroke, anchor: XY, from: XY, to: XY): Stroke {
  const fx = from.x - anchor.x, fy = from.y - anchor.y;
  const f2 = fx * fx + fy * fy;
  if (f2 < 1e-9) return orig;
  const tx = to.x - anchor.x, ty = to.y - anchor.y;
  // (to - anchor) / (from - anchor) as complex numbers: scale and turn.
  const c = (tx * fx + ty * fy) / f2, sn = (ty * fx - tx * fy) / f2;
  const points = orig.points.map((p) => {
    const x = p.x - anchor.x, y = p.y - anchor.y;
    return { ...p, x: anchor.x + c * x - sn * y, y: anchor.y + sn * x + c * y };
  });
  // Stroke.rotation counts clockwise degrees on the page (y down: a positive turn is clockwise).
  const turned = (Math.atan2(sn, c) * 180) / Math.PI;
  const rotation = (((orig.rotation ?? 0) + turned) % 360 + 360) % 360;
  return { ...orig, points, ...(Math.abs(turned) > 1e-6 || orig.rotation ? { rotation } : {}) };
}
