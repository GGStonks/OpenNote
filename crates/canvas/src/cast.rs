//! What the cast's viewer (crates/remote `viewer.html`) draws: the pages near the view, their paper
//! and their ink, as the canvas holds them (little endian, f32 unless said). The viewer places them
//! with the canvas's own surface transform (the camera packets), so a PC shows what the device's
//! screen shows. crates/remote `note.rs` sends each viewer the parts that changed.
//!
//! ```text
//! head:  f32 device width, height (px), device px per view unit;
//!        f32 x4 desk colour (straight rgba 0..1; alpha 0: none)
//! place: f64 x2 `at` (surface px)
//!        u8 has a part of the surface; then f32 x4 its box (page px)
//!        u8 has paper; then f32 width, height; u32 style; f32 x2 origin; f32 x4 base;
//!        f32 x4 x6 pattern colours (Paper::pattern_colors)
//! ink:   capsules, each f32 ax, ay, ar, bx, by, br (page px)
//!        flat vertices, each f32 x, y
//!        ops, each: u8 kind (0 ink run, 1 fill, 2 triangles); f32 x4 colour; u32 first, count;
//!          a fill also u8 mode (0 solid, 1 hole, 2 hatch), u32 box first, hatch first, hatch count
//!          a picture (kind 3) instead: u8 3, u32 x2 its key (low, high), f32 x4 box (x, y, w, h page
//!          px), f32 x4 the file's part in it (u0, v0, u1, v1), f32 degrees clockwise, f32 opacity
//! ```
//!
//! Pictures (PDF pages, text boxes, formulas, images) go by key: the viewer asks the cast's server
//! for each file once (`/pic/<key>`, picture.rs `Library::for_viewer`).

use crate::paper::Paper;
use crate::scene::{Op, Scene};
use renderer::builder::FillMode;
use renderer::color::Rgba;

struct W(Vec<u8>);

impl W {
    fn u8(&mut self, v: u8) {
        self.0.push(v);
    }
    fn u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn f32(&mut self, v: f32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn f64(&mut self, v: f64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn rgba(&mut self, c: [f32; 4]) {
        for v in c {
            self.f32(v);
        }
    }
}

/// The device's screen (`device` px, `view_px` device px per view unit) and its desk.
pub fn head(device: [f32; 2], view_px: f32, clear: Option<Rgba>) -> Vec<u8> {
    let mut w = W(Vec::with_capacity(28));
    w.f32(device[0]);
    w.f32(device[1]);
    w.f32(view_px);
    w.rgba(clear.map_or([0.0; 4], |c| [c.r, c.g, c.b, c.a]));
    w.0
}

/// Where a page sits on the surface, the part of it that is its own, and its paper.
pub fn place(at: [f64; 2], part: Option<[f64; 4]>, paper: Option<&Paper>) -> Vec<u8> {
    let mut w = W(Vec::with_capacity(156));
    w.f64(at[0]);
    w.f64(at[1]);
    w.u8(part.is_some() as u8);
    for v in part.into_iter().flatten() {
        w.f32(v as f32);
    }
    match paper {
        Some(pp) => {
            w.u8(1);
            w.f32(pp.width);
            w.f32(pp.height);
            w.u32(pp.style);
            w.f32(pp.origin[0]);
            w.f32(pp.origin[1]);
            w.rgba(pp.base);
            for c in pp.pattern_colors() {
                w.rgba(c);
            }
        }
        None => w.u8(0),
    }
    w.0
}

/// A scene's capsules, flat vertices and drawing steps.
pub fn ink(s: &Scene) -> [Vec<u8>; 3] {
    let mut caps = W(Vec::with_capacity(s.caps.len() * 24));
    for c in &s.caps {
        let (a, b) = c.ends();
        for v in a.into_iter().chain(b) {
            caps.f32(v);
        }
    }
    let mut flat = W(Vec::with_capacity(s.flat.len() * 8));
    for v in &s.flat {
        flat.f32(v[0]);
        flat.f32(v[1]);
    }
    let mut w = W(Vec::new());
    for op in &s.ops {
        match op {
            Op::See {
                first, count, col, glow, ..
            } if *glow <= 0.0 => {
                w.u8(0);
                w.rgba(*col);
                w.u32(*first);
                w.u32(*count);
            }
            Op::Fill {
                first,
                count,
                mode,
                col,
                box_first,
                hatch_first,
                hatch_count,
                ..
            } => {
                w.u8(1);
                w.rgba(*col);
                w.u32(*first);
                w.u32(*count);
                w.u8(match mode {
                    FillMode::Solid => 0,
                    FillMode::Hole => 1,
                    FillMode::Hatch => 2,
                });
                w.u32(*box_first);
                w.u32(*hatch_first);
                w.u32(*hatch_count);
            }
            Op::Flat {
                first, count, col, ..
            } => {
                w.u8(2);
                w.rgba(*col);
                w.u32(*first);
                w.u32(*count);
            }
            Op::Image {
                key,
                quad,
                uv,
                rot,
                opacity,
                ..
            } => {
                w.u8(3);
                w.u32(*key as u32);
                w.u32((*key >> 32) as u32);
                w.rgba(*quad);
                w.rgba(*uv);
                w.f32(*rot);
                w.f32(*opacity);
            }
            // A glow is not cast; a hole the viewer paints in the paper's colour.
            Op::See { .. } | Op::Group { .. } | Op::GroupEnd { .. } => {}
        }
    }
    [caps.0, flat.0, w.0]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_goes_by_its_key() {
        let mut scene = Scene::default();
        scene.ops.push(crate::scene::ImageItem::new(0x1_0000_0002, 10.0, 20.0, 300.0, 400.0).op().unwrap());
        // Its record: kind, key, box, part, turn, opacity.
        let [_, _, r] = ink(&scene);
        assert_eq!(r.len(), 1 + 8 + 16 + 16 + 8);
        assert_eq!(r[0], 3);
        assert_eq!(u64::from_le_bytes(r[1..9].try_into().unwrap()), 0x1_0000_0002);
        let f = |i: usize| f32::from_le_bytes(r[9 + i * 4..13 + i * 4].try_into().unwrap());
        assert_eq!([f(0), f(1), f(2), f(3), f(6), f(7), f(9)], [10.0, 20.0, 300.0, 400.0, 1.0, 1.0, 1.0]);
    }
    use model::{Point, Stroke};

    #[test]
    fn a_page_with_ink_is_encoded_whole() {
        let stroke = Stroke {
            id: "s".into(),
            color: "#1d4ed8".into(),
            width: 3.0,
            points: (0..=10)
                .map(|i| Point {
                    x: 10.0 + i as f64 * 8.0,
                    y: 40.0,
                    pressure: 0.5,
                    t: Some(i as f64 * 8.0),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        let scene = Scene::build(&[&[stroke]]);
        assert!(!scene.caps.is_empty());
        let paper = Paper {
            width: 600.0,
            height: 800.0,
            style: 1,
            base: [1.0, 1.0, 1.0, 1.0],
            dark: false,
            pattern: None,
            origin: [0.0, 0.0],
        };
        assert_eq!(head([1640.0, 2360.0], 2.0, Some(Rgba::WHITE)).len(), 28);
        assert_eq!(place([12.0, 900.0], None, Some(&paper)).len(), 17 + 1 + 20 + 16 + 96);
        assert_eq!(place([12.0, 900.0], Some([0.0, 0.0, 600.0, 800.0]), None).len(), 17 + 16 + 1);
        let [caps, flat, ops] = ink(&scene);
        assert_eq!((caps.len(), flat.len()), (scene.caps.len() * 24, scene.flat.len() * 8));
        assert_eq!(ops.len(), scene.ops.len() * 25);
    }
}
