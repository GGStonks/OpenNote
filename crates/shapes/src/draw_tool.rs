//! The Draw tool (src/editor/smartPen.ts: `beginSmartPen`, `moveSmartPen`, `smartPenShape`,
//! `smartPenStroke`, `smartPenMeasure`): lines locked every 15°, rectangles, ellipses from their
//! centre (locked to a circle), points, and the free curve drawn by the ink engine (Nib) at uniform
//! width, which closes when it comes back to its start, snaps its ends to shape points nearby and
//! lies exactly on an outline it retraces. Distances are screen px divided by the zoom.
//!
//! Checked against the page's own functions on the recordings (`npm run bench:rustref --
//! bench/rust-ref/drawtool.json --module drawtool`, tests/draw_tool_reference.rs): every sample's
//! snap and end, the live shapes, the stored stroke and the measure.

use std::collections::HashMap;
use std::f64::consts::PI;

use model::{FillType, LineStyle, PenStyle, Point, ShapeKind, Stroke};
use nib::geometry::{JsMath, XY};
use nib::NibModeler;
use serde::Deserialize;

use crate::smart_pen::{
    build_snap_cache, dist, find_snap_kind, project, ShapeMode, SnapCache, CIRCLE_LOCK,
    CLOSE_DISTANCE, EDGE_SNAP, POINT_SNAP, PX_PER_CM, VERTEX_RELEASE,
};

/// A curve that comes back within CLOSE_DISTANCE of its start after this much line closes.
const CLOSE_MIN_LENGTH: f64 = 4.0 * CLOSE_DISTANCE;
/// Once closing, the pen may go on this many CLOSE_DISTANCEs past the start and it still closes.
const CLOSE_KEEP: f64 = 3.0;
/// Retracing: line within TRACE_DIST of an outline, for at least TRACE_MIN, lies on it.
const TRACE_DIST: f64 = 8.0;
const TRACE_MIN: f64 = 20.0;
/// Length over which the line eases onto and off an outline, and onto snapped ends.
const BLEND: f64 = 6.0;
/// Stored control points: the line simplified to this tolerance (px).
const SIMPLIFY: f64 = 0.12;
const EDGE_CELL: f64 = 24.0;
/// Seam of a closed curve: the start cut back, the Gaussian's width and the stretch it fades over.
const SEAM_TRIM: f64 = 7.0;
const SEAM_SIGMA: f64 = 7.0;
const SEAM_SPAN: f64 = 34.0;
/// Line drawn more than this before the pen counts as a target for self-snapping.
const OWN_GAP: f64 = 60.0;
/// Shortest time between two snap haptics (ms).
const SNAP_TICK_MS: f64 = 250.0;

/// The Draw tool's options (the page's `SmartPenOptions`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawOptions {
    pub mode: ShapeMode,
    pub color: String,
    pub width: f64,
    pub fill: FillType,
    pub arrow: bool,
    pub line_style: LineStyle,
    pub snap: bool,
    /// Spacing of the paper's lattice to snap to (none: no grid snapping).
    pub grid: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnapKind {
    Shape,
    Grid,
}

#[derive(Clone, Copy, Debug)]
struct Near {
    at: XY,
    d: f64,
    owner: usize,
}

/// The shape being drawn (live preview and final stroke).
#[derive(Clone, Debug, PartialEq)]
pub struct DrawShape {
    pub points: Vec<Point>,
    pub kind: ShapeKind,
    pub closed: bool,
}

fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

fn pt(p: XY) -> Point {
    Point { x: p.x, y: p.y, pressure: 0.5, ..Point::default() }
}

fn xy(p: &Point) -> XY {
    XY { x: p.x, y: p.y }
}

fn path_length(pts: &[XY]) -> f64 {
    pts.windows(2).map(|w| dist(w[1], w[0])).sum()
}

fn smooth(u: f64) -> f64 {
    if u <= 0.0 {
        0.0
    } else if u >= 1.0 {
        1.0
    } else {
        u * u * (3.0 - 2.0 * u)
    }
}

/// One gesture of the Draw tool, fed the pen's samples as they come.
pub struct DrawPen {
    mode: ShapeMode,
    zoom: f64,
    cache: Option<SnapCache>,
    /// The edges by cell of EDGE_CELL px, each cell's list in edge order (the page's `edgeIndex`).
    index: HashMap<(i64, i64), Vec<usize>>,
    pub start: Option<XY>,
    start_snapped: bool,
    pub end: Option<XY>,
    pub snap_dot: Option<XY>,
    pub snap_kind: Option<SnapKind>,
    pub closing: bool,
    ink: Option<NibModeler>,
    length: f64,
    last_raw: Option<XY>,
    last_t: f64,
    settled: Vec<XY>,
    settled_near: Vec<Option<Near>>,
    last_tick_t: f64,
    vertex: Option<XY>,
}

impl DrawPen {
    /// The pen comes down (`beginSmartPen`): `strokes` are the page's, snapped to.
    pub fn begin(raw: &Point, opts: &DrawOptions, strokes: &[Stroke], zoom: f64) -> Self {
        let grid = opts.grid.filter(|&g| g != 0.0);
        let cache = (opts.snap || grid.is_some()).then(|| build_snap_cache(if opts.snap { strokes } else { &[] }, grid));
        let mut index: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        if let Some(c) = &cache {
            for (i, e) in c.edges.iter().enumerate() {
                let cell = |v: f64| (v / EDGE_CELL).floor() as i64;
                for cx in cell(e.a.x.min(e.b.x))..=cell(e.a.x.max(e.b.x)) {
                    for cy in cell(e.a.y.min(e.b.y))..=cell(e.a.y.max(e.b.y)) {
                        index.entry((cx, cy)).or_default().push(i);
                    }
                }
            }
        }
        let mut st = DrawPen {
            mode: opts.mode,
            zoom,
            cache,
            index,
            start: None,
            start_snapped: false,
            end: None,
            snap_dot: None,
            snap_kind: None,
            closing: false,
            ink: None,
            length: 0.0,
            last_raw: None,
            last_t: 0.0,
            settled: Vec::new(),
            settled_near: Vec::new(),
            last_tick_t: f64::NEG_INFINITY,
            vertex: None,
        };
        let p = st.snap_at(xy(raw));
        st.start = Some(p);
        st.start_snapped = dist(p, xy(raw)) > 0.01;
        st.end = Some(p);
        if opts.mode == ShapeMode::Curve {
            st.ink = Some(NibModeler::new());
            st.feed_ink(raw);
        }
        st
    }

    fn k(&self) -> f64 {
        1.0 / self.zoom.max(0.3)
    }

    /// Curve mode: one sample into the ink engine (uniform width; force-less: the pen in the air).
    fn feed_ink(&mut self, raw: &Point) {
        let t = raw.t.unwrap_or(self.last_t + 1000.0 / 240.0);
        self.last_t = t;
        if let Some(ink) = &mut self.ink {
            ink.add(raw.x, raw.y, t, if raw.pressure == 0.0 { 0.0 } else { 0.5 });
        }
        if let Some(l) = self.last_raw {
            self.length += dist(xy(raw), l);
        }
        self.last_raw = Some(xy(raw));
    }

    /// Snap lookup that remembers the vertex snapped to, and keeps off its edges while near it.
    fn snap_lookup(&mut self, raw: XY) -> Option<(XY, SnapKind)> {
        let cache = self.cache.as_ref()?;
        let k = self.k();
        if self.vertex.is_some_and(|v| dist(raw, v) > VERTEX_RELEASE * k) {
            self.vertex = None;
        }
        let s = find_snap_kind(cache, raw, self.zoom, self.vertex)?;
        if s.via_point {
            self.vertex = Some(s.at);
        }
        Some((s.at, if s.is_grid { SnapKind::Grid } else { SnapKind::Shape }))
    }

    fn snap_at(&mut self, raw: XY) -> XY {
        let s = self.snap_lookup(raw);
        self.snap_dot = s.map(|s| s.0);
        self.snap_kind = s.map(|s| s.1);
        s.map_or(raw, |s| s.0)
    }

    /// Feeds one sample (`moveSmartPen`). True when a shape snap just engaged (a haptic tick).
    pub fn move_to(&mut self, raw: &Point) -> bool {
        let k = self.k();
        let was_snapping = self.snap_dot.is_some() && self.snap_kind != Some(SnapKind::Grid);
        let r = xy(raw);
        match self.mode {
            ShapeMode::Curve => {
                self.feed_ink(raw);
                let start = self.start.unwrap_or(r);
                // Back at the start closes the curve; an overshoot past it keeps it closing.
                let d0 = dist(r, start);
                if self.length > CLOSE_MIN_LENGTH * k && (d0 < CLOSE_DISTANCE * k || (self.closing && d0 < CLOSE_KEEP * CLOSE_DISTANCE * k)) {
                    self.closing = true;
                    self.snap_dot = Some(start);
                    self.snap_kind = Some(SnapKind::Shape);
                } else {
                    // Shown only; the curve's own line counts as a target too.
                    self.closing = false;
                    let s = self.snap_lookup(r);
                    self.snap_dot = match s {
                        Some((at, SnapKind::Shape)) => Some(at),
                        _ if self.cache.is_some() => own_snap(r, k, &self.settled),
                        _ => None,
                    };
                    self.snap_kind = self.snap_dot.map(|_| SnapKind::Shape);
                }
            }
            ShapeMode::Line => {
                let s = self.start.unwrap_or(r);
                let snapped = self.snap_lookup(r);
                self.snap_dot = snapped.map(|s| s.0);
                self.snap_kind = snapped.map(|s| s.1);
                if let Some((at, _)) = snapped {
                    self.end = Some(at);
                } else {
                    let (dx, dy) = (r.x - s.x, r.y - s.y);
                    let d = dx.js_hypot(dy);
                    let ang = dy.atan2(dx);
                    let step = PI / 12.0;
                    let locked = js_round(ang / step) * step;
                    let a = if (ang - locked).abs() < 0.05 { locked } else { ang };
                    self.end = Some(XY { x: s.x + d * a.cos(), y: s.y + d * a.sin() });
                }
            }
            ShapeMode::Ellipse => {
                let c = self.start.unwrap_or(r);
                let t = self.snap_at(r);
                let (mut dx, mut dy) = ((t.x - c.x).abs(), (t.y - c.y).abs());
                if (dx - dy).abs() < CIRCLE_LOCK * k {
                    dx = dx.max(dy);
                    dy = dx;
                }
                self.end = Some(XY { x: c.x + dx, y: c.y + dy });
            }
            _ => self.end = Some(self.snap_at(r)),
        }
        // One tick per snap, not a buzz while the pen runs along the edge of the snap distance.
        let tick = self.snap_dot.is_some() && self.snap_kind != Some(SnapKind::Grid) && !was_snapping;
        let t = raw.t.unwrap_or(self.last_t);
        if tick && t - self.last_tick_t < SNAP_TICK_MS {
            return false;
        }
        if tick {
            self.last_tick_t = t;
        }
        tick
    }

    pub fn is_circle(&self) -> bool {
        match (self.start, self.end) {
            (Some(s), Some(e)) => ((e.x - s.x).abs() - (e.y - s.y).abs()).abs() < 0.01,
            _ => false,
        }
    }

    /// The shape drawn (`smartPenShape`): live (`final_` false) or as stored. None while degenerate.
    pub fn shape(&mut self, final_: bool) -> Option<DrawShape> {
        let k = self.k();
        let (s, e) = (self.start, self.end);
        match self.mode {
            ShapeMode::Curve => self.curve_shape(final_, k),
            ShapeMode::Line => {
                let (s, e) = (s?, e?);
                (dist(s, e) >= 2.0 * k).then(|| DrawShape { points: vec![pt(s), pt(e)], kind: ShapeKind::Line, closed: false })
            }
            ShapeMode::Rectangle => {
                let (s, e) = (s?, e?);
                if (e.x - s.x).abs() < 2.0 * k || (e.y - s.y).abs() < 2.0 * k {
                    return None;
                }
                Some(DrawShape { points: vec![pt(s), pt(XY { x: e.x, y: s.y }), pt(e), pt(XY { x: s.x, y: e.y })], kind: ShapeKind::Rectangle, closed: true })
            }
            ShapeMode::Ellipse => {
                let (c, e) = (s?, e?);
                let (rx, ry) = ((e.x - c.x).abs(), (e.y - c.y).abs());
                if rx < 2.0 * k || ry < 2.0 * k {
                    return None;
                }
                let steps = 72;
                let points = (0..steps)
                    .map(|i| {
                        let t = (i as f64 / steps as f64) * PI * 2.0;
                        pt(XY { x: c.x + rx * t.cos(), y: c.y + ry * t.sin() })
                    })
                    .collect();
                Some(DrawShape { points, kind: if self.is_circle() { ShapeKind::Circle } else { ShapeKind::Ellipse }, closed: true })
            }
            ShapeMode::Point => e.or(s).map(|p| DrawShape { points: vec![pt(p)], kind: ShapeKind::Point, closed: false }),
        }
    }

    /// The stroke stored at the lift (`smartPenStroke`).
    pub fn stroke(&mut self, opts: &DrawOptions, id: &str) -> Option<Stroke> {
        let shape = self.shape(true)?;
        let point = shape.kind == ShapeKind::Point;
        Some(Stroke {
            id: id.to_string(),
            tool: "pen".to_string(),
            color: opts.color.clone(),
            width: opts.width,
            opacity: 1.0,
            pen_style: Some(PenStyle::Ballpoint),
            line_style: Some(if point { LineStyle::Solid } else { opts.line_style }),
            points: shape.points,
            is_shape: Some(true),
            closed: Some(shape.closed),
            shape_kind: Some(shape.kind),
            fill: (shape.closed && opts.fill != FillType::None).then_some(opts.fill),
            arrow: (!shape.closed && opts.arrow && !point).then_some(true),
            ..Stroke::default()
        })
    }

    /// Live dimensions shown next to the pen (`smartPenMeasure`).
    pub fn measure(&self) -> Option<(String, XY)> {
        let (s, e) = (self.start?, self.end?);
        let cm = |px: f64| {
            let v = px / PX_PER_CM;
            if v < 10.0 {
                format!("{v:.2}")
            } else {
                format!("{v:.1}")
            }
        };
        match self.mode {
            ShapeMode::Line => {
                let l = dist(s, e);
                if l < 4.0 {
                    return None;
                }
                // Counterclockwise in [0°, 360°): right 0°, up 90°, left 180°, down 270°.
                let deg = -(e.y - s.y).atan2(e.x - s.x) * 180.0 / PI;
                let mut r = js_round((((deg % 360.0) + 360.0) % 360.0) * 10.0) / 10.0;
                if r >= 360.0 {
                    r = 0.0;
                }
                let a = if r % 1.0 != 0.0 { format!("{r:.1}") } else { format!("{r:.0}") };
                Some((format!("{a}° · {} cm", cm(l)), e))
            }
            ShapeMode::Rectangle => {
                let (w, h) = ((e.x - s.x).abs(), (e.y - s.y).abs());
                (w >= 4.0 || h >= 4.0).then(|| (format!("{} × {} cm", cm(w), cm(h)), e))
            }
            ShapeMode::Ellipse => {
                let (rx, ry) = ((e.x - s.x).abs(), (e.y - s.y).abs());
                if rx < 4.0 && ry < 4.0 {
                    return None;
                }
                Some((if self.is_circle() { format!("r {} cm", cm(rx)) } else { format!("{} × {} cm", cm(rx), cm(ry)) }, e))
            }
            _ => None,
        }
    }

    /// The closest point on any shape outline within `thr` of p.
    fn nearest_outline(&self, p: XY, thr: f64) -> Option<Near> {
        let cache = self.cache.as_ref()?;
        let cell = |v: f64| (v / EDGE_CELL).floor() as i64;
        let mut best: Option<Near> = None;
        for cx in cell(p.x - thr)..=cell(p.x + thr) {
            for cy in cell(p.y - thr)..=cell(p.y + thr) {
                for &i in self.index.get(&(cx, cy)).map_or(&[][..], |v| &v[..]) {
                    let e = &cache.edges[i];
                    let q = project(p, e.a, e.b);
                    let d = dist(p, q);
                    if d < thr && best.is_none_or(|b| d < b.d) {
                        best = Some(Near { at: q, d, owner: e.owner });
                    }
                }
            }
        }
        best
    }

    fn curve_shape(&mut self, final_: bool, k: f64) -> Option<DrawShape> {
        let ink = self.ink.as_mut()?;
        let mut near: Option<Vec<Option<Near>>> = None;
        let mut pts: Vec<XY> = if final_ {
            ink.finish().iter().map(|q| XY { x: q.x, y: q.y }).collect()
        } else {
            // Live: the settled line is kept (and its outline lookups); only the settling end is new.
            let tail: Vec<XY> = ink.tail().iter().map(|q| XY { x: q.x, y: q.y }).collect();
            for q in &ink.points[self.settled.len().min(ink.points.len())..] {
                self.settled.push(XY { x: q.x, y: q.y });
            }
            let mut pts = self.settled.clone();
            pts.extend(tail);
            if self.cache.as_ref().is_some_and(|c| !c.edges.is_empty()) {
                let thr = TRACE_DIST * k;
                for i in self.settled_near.len()..self.settled.len() {
                    let n = self.nearest_outline(self.settled[i], thr);
                    self.settled_near.push(n);
                }
                let mut nr = self.settled_near.clone();
                for &p in &pts[self.settled.len()..] {
                    nr.push(self.nearest_outline(p, thr));
                }
                near = Some(nr);
            }
            pts
        };
        if pts.len() < 2 || path_length(&pts) < 2.0 * k {
            return None;
        }

        // Auto-close: back near the start after enough line, cut where it passes closest to it.
        let start = pts[0];
        let mut closed = false;
        if self.length > CLOSE_MIN_LENGTH * k && (self.closing || dist(pts[pts.len() - 1], start) < CLOSE_DISTANCE * k) {
            let mut best = pts.len() - 1;
            for i in (pts.len() as f64 * 0.7).floor() as usize..pts.len() {
                if dist(pts[i], start) < dist(pts[best], start) {
                    best = i;
                }
            }
            pts.truncate(best + 1);
            if pts.len() > 2 && dist(pts[pts.len() - 1], start) < 1.0 {
                pts.pop();
            }
            if let Some(n) = &mut near {
                n.truncate(pts.len());
            }
            closed = pts.len() > 2;
        }
        // The seam: both ends cut back a little and joined by a smooth bridge, unless the start
        // snapped to another shape's point (the curve then keeps passing through it).
        if closed && !self.start_snapped {
            let (p, n) = close_seam(pts, near, k);
            pts = p;
            near = n;
        }

        if let Some(cache) = &self.cache {
            pts = self.retrace(pts, cache, k, closed, near);
            // The ends snap to shape points nearby (the start was looked up when the pen came down).
            if let Some(s) = self.start {
                if (self.start_snapped || !closed) && dist(s, pts[0]) > 0.01 {
                    pts = ease(&pts, s, BLEND * k, false);
                }
            }
            if final_ && !closed {
                let tip = pts[pts.len() - 1];
                let avoid = self.vertex.filter(|&v| dist(tip, v) <= VERTEX_RELEASE * k);
                let end = find_snap_kind(cache, tip, self.zoom, avoid);
                let to = match end {
                    Some(t) if !t.is_grid => Some(t.at),
                    _ => own_snap(tip, k, &pts),
                };
                if let Some(to) = to {
                    pts = ease(&pts, to, BLEND * k, true);
                }
            }
        }

        if !final_ {
            return Some(DrawShape { points: pts.into_iter().map(pt).collect(), kind: ShapeKind::Polyline, closed });
        }
        let ctrl = simplify(&pts, SIMPLIFY, closed);
        let kind = if ctrl.len() == 2 && !closed { ShapeKind::Line } else { ShapeKind::Curve };
        Some(DrawShape { points: ctrl.into_iter().map(pt).collect(), kind, closed })
    }

    /// Retracing: stretches of the line following one shape's outline (within TRACE_DIST, for at
    /// least TRACE_MIN) are put exactly on it, easing on and off over BLEND.
    fn retrace(&self, pts: Vec<XY>, cache: &SnapCache, k: f64, closed: bool, known: Option<Vec<Option<Near>>>) -> Vec<XY> {
        if cache.edges.is_empty() {
            return pts;
        }
        let (thr, min_len, blend) = (TRACE_DIST * k, TRACE_MIN * k, BLEND * k);
        let near = match known {
            Some(n) if n.len() == pts.len() => n,
            _ => pts.iter().map(|&p| self.nearest_outline(p, thr)).collect(),
        };
        let mut out = pts.clone();
        let mut i = 0;
        while i < pts.len() {
            let Some(first) = near[i] else {
                i += 1;
                continue;
            };
            let mut j = i;
            while j + 1 < pts.len() && near[j + 1].is_some_and(|n| n.owner == first.owner) {
                j += 1;
            }
            let len = path_length(&pts[i..=j]);
            if len >= min_len {
                // Arc length from each end of the run, for the easing (none where the run is a
                // stroke end, or wraps round a closed curve).
                let mut from_start = Vec::with_capacity(j - i + 1);
                let mut s = 0.0;
                for m in i..=j {
                    if m > i {
                        s += dist(pts[m], pts[m - 1]);
                    }
                    from_start.push(s);
                }
                let ease_in = !(i == 0 && !closed);
                let ease_out = !(j == pts.len() - 1 && !closed);
                for m in i..=j {
                    let fs = from_start[m - i];
                    let w = (if ease_in { smooth(fs / blend) } else { 1.0 }).min(if ease_out { smooth((len - fs) / blend) } else { 1.0 });
                    let q = near[m].map_or(pts[m], |n| n.at);
                    out[m] = XY { x: pts[m].x + (q.x - pts[m].x) * w, y: pts[m].y + (q.y - pts[m].y) * w };
                }
            }
            i = j + 1;
        }
        out
    }
}

/// Where a closed curve joins: its start cut back (the pen's landing hook), the gap to the end
/// filled in a straight line, and the line smoothed about the seam (a Gaussian fading out over
/// SEAM_SPAN either side).
fn close_seam(pts: Vec<XY>, near: Option<Vec<Option<Near>>>, k: f64) -> (Vec<XY>, Option<Vec<Option<Near>>>) {
    let total = path_length(&pts);
    let trim = (SEAM_TRIM * k).min(total * 0.05);
    let (mut a, mut s) = (0usize, 0.0);
    while a + 3 < pts.len() && s + dist(pts[a], pts[a + 1]) <= trim {
        s += dist(pts[a], pts[a + 1]);
        a += 1;
    }
    let body = &pts[a..];
    if body.len() < 4 {
        return (pts, near);
    }
    let (e, st) = (body[body.len() - 1], body[0]);
    let gap = dist(e, st);
    let nf = (gap / 0.5).floor() as usize;
    let fill: Vec<XY> = (1..nf).map(|i| XY { x: e.x + ((st.x - e.x) * i as f64) / nf as f64, y: e.y + ((st.y - e.y) * i as f64) / nf as f64 }).collect();
    let mut cur: Vec<XY> = body.iter().copied().chain(fill.iter().copied()).collect();
    let n = cur.len();
    // Arc position of every point; the seam is the middle of the filled gap (or the join itself).
    let mut at = vec![0.0; n];
    for i in 1..n {
        at[i] = at[i - 1] + dist(cur[i - 1], cur[i]);
    }
    let tt = at[n - 1] + dist(cur[n - 1], cur[0]);
    let seam = at[body.len() - 1] + gap / 2.0;
    let sigma = SEAM_SIGMA * k;
    let span = (SEAM_SPAN * k + gap).min(tt / 4.0);
    let around = |x: f64, y: f64| {
        let d = (x - y).abs() % tt;
        d.min(tt - d)
    };
    for _ in 0..2 {
        let mut next = cur.clone();
        for i in 0..n {
            let ds = around(at[i], seam);
            if ds >= span {
                continue;
            }
            let (mut sx, mut sy, mut sw) = (0.0, 0.0, 0.0);
            // Neighbours within 3 sigma along the loop (both ways, wrapping).
            for step in [-1i64, 1] {
                let mut j = if step < 0 { i } else { (i + 1) % n };
                for _ in 0..n {
                    let d = around(at[j], at[i]);
                    if d > 3.0 * sigma {
                        break;
                    }
                    let w = (-(d * d) / (2.0 * sigma * sigma)).exp();
                    sx += cur[j].x * w;
                    sy += cur[j].y * w;
                    sw += w;
                    j = ((j as i64 + step + n as i64) % n as i64) as usize;
                }
            }
            let f = 1.0 - smooth(ds / span);
            next[i] = XY { x: cur[i].x + (sx / sw - cur[i].x) * f, y: cur[i].y + (sy / sw - cur[i].y) * f };
        }
        cur = next;
    }
    let near = near.map(|nr| nr[a..].iter().copied().chain(fill.iter().map(|_| None)).collect());
    (cur, near)
}

/// Self-snapping: the curve's own line, except its last OWN_GAP px (where the pen is), as a
/// target: its corners first (where it turns sharply), then the closest point on it.
fn own_snap(p: XY, k: f64, line: &[XY]) -> Option<XY> {
    if line.len() < 3 {
        return None;
    }
    let (mut i, mut back) = (line.len() - 1, 0.0);
    while i > 0 && back < OWN_GAP * k {
        back += dist(line[i], line[i - 1]);
        i -= 1;
    }
    if i < 1 {
        return None;
    }
    let (point_thr, edge_thr) = (POINT_SNAP * k, EDGE_SNAP * k);
    // Corners: turning by more than 50° over ~6 px each way.
    let span = (js_round(6.0 * k / 0.5) as i64).max(2) as usize;
    let (mut best, mut bd): (Option<XY>, f64) = (None, f64::INFINITY);
    let mut j = span;
    while j + span <= i {
        let d = dist(p, line[j]);
        if d < point_thr && d < bd {
            let (a, b, c) = (line[j - span], line[j], line[j + span]);
            let t1 = (b.y - a.y).atan2(b.x - a.x);
            let t2 = (c.y - b.y).atan2(c.x - b.x);
            if (t2 - t1).sin().atan2((t2 - t1).cos()).abs() > (50.0 * PI) / 180.0 {
                best = Some(b);
                bd = d;
            }
        }
        j += 2;
    }
    if best.is_some() {
        return best;
    }
    for j in 1..=i {
        let q = project(p, line[j - 1], line[j]);
        let d = dist(p, q);
        if d < edge_thr && d < bd {
            best = Some(q);
            bd = d;
        }
    }
    best
}

/// Moves one end of the line onto `target`, easing the shift out over `len` of line.
fn ease(pts: &[XY], target: XY, len: f64, at_end: bool) -> Vec<XY> {
    let mut out = pts.to_vec();
    let n = out.len();
    let i0 = if at_end { n - 1 } else { 0 };
    let (dx, dy) = (target.x - out[i0].x, target.y - out[i0].y);
    let mut s = 0.0;
    let order: Box<dyn Iterator<Item = usize>> = if at_end { Box::new((0..n).rev()) } else { Box::new(0..n) };
    for i in order {
        if i != i0 {
            let prev = if at_end { i + 1 } else { i - 1 };
            s += dist(pts[i], pts[prev]);
        }
        let w = 1.0 - smooth(s / len);
        if w <= 0.0 {
            break;
        }
        out[i] = XY { x: out[i].x + dx * w, y: out[i].y + dy * w };
    }
    out
}

/// Ramer-Douglas-Peucker: the fewest points that keep the line within `tol`.
fn simplify(pts: &[XY], tol: f64, closed: bool) -> Vec<XY> {
    if pts.len() <= 2 {
        return pts.to_vec();
    }
    let mut keep = vec![false; pts.len()];
    keep[0] = true;
    keep[pts.len() - 1] = true;
    let mut stack = vec![(0usize, pts.len() - 1)];
    while let Some((a, b)) = stack.pop() {
        let (mut far, mut fd) = (None, tol);
        for i in a + 1..b {
            let d = dist(pts[i], project(pts[i], pts[a], pts[b]));
            if d > fd {
                fd = d;
                far = Some(i);
            }
        }
        if let Some(f) = far {
            keep[f] = true;
            stack.push((a, f));
            stack.push((f, b));
        }
    }
    let out: Vec<XY> = pts.iter().zip(&keep).filter(|(_, &k)| k).map(|(&p, _)| p).collect();
    // A closed curve needs its shape even when drawn as a near-straight there-and-back.
    if closed && out.len() < 3 {
        let every = (pts.len() / 3).max(1);
        return pts.iter().enumerate().filter(|(i, _)| i % every == 0).map(|(_, &p)| p).collect();
    }
    out
}
