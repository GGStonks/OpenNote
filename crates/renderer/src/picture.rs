//! A small picture of a page's ink, for the page previews: the pages panel's and the library's.
//! The strokes as the page paints them (strokeRenderer.ts `drawStrokes`: highlighters, then fills,
//! then ink), see-through where there is none.
//!
//! At a preview's size a pen line is a fraction of a pixel wide, so a pixel's cover is the share of
//! it the line's width takes (`cover`), and pieces of line shorter than a pixel are drawn as one.

use crate::builder::{FillMode, RenderOp, RenderOpKind};
use crate::capsule::{sd_piece, Capsule};
use crate::color::Rgba;
use nib::geometry::XY;

/// Pieces are joined until this long (px): the line then strays less than a pixel's cover shows.
const JOIN: f64 = 0.7;
/// Rows a fill samples in each pixel row; across, its edges are exact.
const FILL_ROWS: usize = 4;

/// The part of the page shown (its corner, page px) and the picture's pixels per page px.
#[derive(Clone, Copy, Debug)]
pub struct View {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub width: usize,
    pub height: usize,
}

/// The picture, RGBA (not premultiplied).
pub fn draw(v: View, ops: &[RenderOp]) -> Vec<u8> {
    let mut p = Picture { v, px: vec![[0.0; 4]; v.width * v.height], cover: vec![0.0; v.width * v.height] };
    for op in ops {
        if let RenderOpKind::Highlighter { caps } = &op.kind {
            p.caps(caps, op.color);
        }
    }
    for op in ops {
        if let RenderOpKind::Fill { area, mode, hatch_caps } = &op.kind {
            match mode {
                FillMode::Hatch => p.hatch(area, hatch_caps, op.color),
                _ => p.fill(area, op.color, *mode == FillMode::Hole),
            }
        }
    }
    for op in ops {
        match &op.kind {
            RenderOpKind::Ink { caps } => p.caps(caps, op.color),
            RenderOpKind::Arrow { points } => p.fill(points, op.color, false),
            _ => {}
        }
    }
    p.px.iter()
        .flat_map(|&[r, g, b, a]| {
            let c = |x: f32| if a > 0.0 { (x / a * 255.0).round().clamp(0.0, 255.0) as u8 } else { 0 };
            [c(r), c(g), c(b), (a * 255.0).round().clamp(0.0, 255.0) as u8]
        })
        .collect()
}

/// How much of a pixel a line covers, `d` px from its edge (negative inside), its full width `w` px.
fn cover(d: f64, w: f64) -> f32 {
    ((0.5 - d).clamp(0.0, 1.0) - (0.5 - (d + w)).clamp(0.0, 1.0)) as f32
}

struct Picture {
    v: View,
    /// Premultiplied.
    px: Vec<[f32; 4]>,
    /// One stroke's cover, all zero between strokes: laid down whole, where a line crosses itself too.
    cover: Vec<f32>,
}

/// Pixels touched: x from, y from, x to, y to (the ends not in it).
type Area = [usize; 4];

impl Picture {
    /// The pixels a box (px, before clamping) meets.
    fn area(&self, b: [f64; 4]) -> Option<Area> {
        let at = |v: f64, max: usize| v.clamp(0.0, max as f64) as usize;
        let a = [at(b[0].floor(), self.v.width), at(b[1].floor(), self.v.height), at(b[2].ceil(), self.v.width), at(b[3].ceil(), self.v.height)];
        (a[0] < a[2] && a[1] < a[3]).then_some(a)
    }

    fn caps(&mut self, caps: &[Capsule], color: Rgba) {
        if let Some(a) = self.cover_caps(caps) {
            self.lay(a, |p, c| over(p, color, c));
        }
    }

    /// The hatching's lines, cut at the outline.
    fn hatch(&mut self, area: &[XY], caps: &[Capsule], color: Rgba) {
        let Some(a) = self.cover_caps(caps) else { return };
        let lines = std::mem::replace(&mut self.cover, vec![0.0; self.v.width * self.v.height]);
        if let Some(b) = self.cover_area(area) {
            for y in b[1]..b[3] {
                for i in y * self.v.width + b[0]..y * self.v.width + b[2] {
                    self.cover[i] *= lines[i];
                }
            }
            self.lay(b, |p, c| over(p, color, c));
        }
        let _ = a;
    }

    fn fill(&mut self, area: &[XY], color: Rgba, hole: bool) {
        if let Some(a) = self.cover_area(area) {
            self.lay(a, |p, c| if hole { p.iter_mut().for_each(|v| *v *= 1.0 - c) } else { over(p, color, c) });
        }
    }

    /// Paints the cover's pixels and clears it.
    fn lay(&mut self, a: Area, paint: impl Fn(&mut [f32; 4], f32)) {
        for y in a[1]..a[3] {
            for i in y * self.v.width + a[0]..y * self.v.width + a[2] {
                let c = std::mem::take(&mut self.cover[i]);
                if c > 0.0 {
                    paint(&mut self.px[i], c);
                }
            }
        }
    }

    fn cover_caps(&mut self, caps: &[Capsule]) -> Option<Area> {
        let View { x: ox, y: oy, scale: k, width: w, .. } = self.v;
        let mut touched: Option<Area> = None;
        for c in joined(caps, JOIN / k) {
            let (ax, ay, bx, by) = ((c.ax - ox) * k, (c.ay - oy) * k, (c.bx - ox) * k, (c.by - oy) * k);
            let (ra, rb) = (c.ra * k, c.rb * k);
            let r = ra.max(rb) + 0.5;
            let Some(a) = self.area([ax.min(bx) - r, ay.min(by) - r, ax.max(bx) + r, ay.max(by) + r]) else { continue };
            for y in a[1]..a[3] {
                for x in a[0]..a[2] {
                    let d = sd_piece(x as f64 + 0.5, y as f64 + 0.5, ax, ay, bx, by, ra, rb);
                    let at = &mut self.cover[y * w + x];
                    *at = at.max(cover(d, ra + rb));
                }
            }
            touched = Some(touched.map_or(a, |t| [t[0].min(a[0]), t[1].min(a[1]), t[2].max(a[2]), t[3].max(a[3])]));
        }
        touched
    }

    /// A polygon's cover, even-odd.
    fn cover_area(&mut self, area: &[XY]) -> Option<Area> {
        let k = self.v.scale;
        let pts: Vec<(f64, f64)> = area.iter().map(|p| ((p.x - self.v.x) * k, (p.y - self.v.y) * k)).collect();
        let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        for p in &pts {
            b = [b[0].min(p.0), b[1].min(p.1), b[2].max(p.0), b[3].max(p.1)];
        }
        let a = self.area(b)?;
        let mut xs = Vec::new();
        for y in a[1]..a[3] {
            for row in 0..FILL_ROWS {
                let sy = y as f64 + (row as f64 + 0.5) / FILL_ROWS as f64;
                xs.clear();
                for (i, p) in pts.iter().enumerate() {
                    let q = pts[(i + 1) % pts.len()];
                    if (p.1 <= sy) != (q.1 <= sy) {
                        xs.push(p.0 + (sy - p.1) / (q.1 - p.1) * (q.0 - p.0));
                    }
                }
                xs.sort_by(f64::total_cmp);
                for s in xs.as_chunks::<2>().0 {
                    let (x0, x1) = (s[0].max(a[0] as f64), s[1].min(a[2] as f64));
                    if x1 <= x0 {
                        continue;
                    }
                    for x in x0 as usize..(x1.ceil() as usize).min(a[2]) {
                        let part = (x1.min(x as f64 + 1.0) - x0.max(x as f64)).max(0.0);
                        self.cover[y * self.v.width + x] += part as f32 / FILL_ROWS as f32;
                    }
                }
            }
        }
        Some(a)
    }
}

fn over(p: &mut [f32; 4], c: Rgba, cover: f32) {
    let a = c.a * cover.min(1.0);
    for (v, s) in p.iter_mut().zip([c.r, c.g, c.b, 1.0]) {
        *v = s * a + *v * (1.0 - a);
    }
}

/// `caps` with each run of short pieces following one another drawn as one, up to `len` long.
fn joined(caps: &[Capsule], len: f64) -> impl Iterator<Item = Capsule> + '_ {
    let mut i = 0;
    std::iter::from_fn(move || {
        let mut c = caps.get(i)?.clone();
        i += 1;
        while let Some(n) = caps.get(i) {
            if n.ax != c.bx || n.ay != c.by || (n.bx - c.ax).hypot(n.by - c.ay) > len {
                break;
            }
            (c.bx, c.by, c.rb) = (n.bx, n.by, n.rb);
            i += 1;
        }
        Some(c)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ink(v: View, caps: Vec<Capsule>) -> f64 {
        let ops = [RenderOp { kind: RenderOpKind::Ink { caps }, color: Rgba::BLACK, z_order: 0.0 }];
        draw(v, &ops).as_chunks::<4>().0.iter().map(|p| p[3] as f64 / 255.0).sum()
    }

    #[test]
    fn a_thin_line_keeps_its_weight_at_every_size() {
        // 2 page px wide, 400 long: 800 px² of ink, whatever the picture's scale.
        for scale in [0.12, 0.18, 0.5, 1.0] {
            let v = View { x: 0.0, y: 0.0, scale, width: 600, height: 300 };
            let caps = (0..100).map(|i| Capsule::new(100.0 + 4.0 * i as f64, 100.3, 1.0, 104.0 + 4.0 * i as f64, 100.3, 1.0)).collect();
            let got = ink(v, caps) / (scale * scale);
            assert!((got / 800.0 - 1.0).abs() < 0.05, "{scale}: {got}");
        }
    }

    #[test]
    fn a_fill_covers_its_area_and_a_hole_takes_it_away() {
        let square = vec![XY { x: 10.25, y: 10.5 }, XY { x: 30.75, y: 10.5 }, XY { x: 30.75, y: 20.0 }, XY { x: 10.25, y: 20.0 }];
        let v = View { x: 0.0, y: 0.0, scale: 1.0, width: 50, height: 40 };
        let op = |mode, color| RenderOp { kind: RenderOpKind::Fill { area: square.clone(), mode, hatch_caps: vec![] }, color, z_order: 0.0 };
        let sum = |ops: &[RenderOp]| draw(v, ops).as_chunks::<4>().0.iter().map(|p| p[3] as f64 / 255.0).sum::<f64>();
        assert!((sum(&[op(FillMode::Solid, Rgba::BLACK)]) - 20.5 * 9.5).abs() < 0.5);
        assert!(sum(&[op(FillMode::Solid, Rgba::BLACK), op(FillMode::Hole, Rgba::BLACK)]) < 12.0);
    }
}
