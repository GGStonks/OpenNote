//! Hardware-accelerated vector HUD overlays drawn directly on `GpuCanvas` in page coordinates:
//! dashed/solid lassos, snapping guides, alignment/snap dots, eraser rings, and glowing laser trails.

use crate::scene::{CapInst, Op, PageBox, Scene};
use renderer::builder::FillMode;
use renderer::color::Rgba;
use serde::Deserialize;

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlaySpec {
    #[serde(default)]
    pub laser: Option<LaserOverlay>,
    #[serde(default)]
    pub lasso: Option<LassoOverlay>,
    #[serde(default)]
    pub guides: Vec<GuideLineOverlay>,
    #[serde(default)]
    pub snap_dots: Vec<SnapDotOverlay>,
    #[serde(default)]
    pub eraser: Option<EraserOverlay>,
    #[serde(default)]
    pub rects: Vec<RectOverlay>,
    #[serde(default)]
    pub handles: Vec<HandleOverlay>,
    #[serde(default)]
    pub caret: Option<CaretOverlay>,
}

/// Rectangular frame or fill quad (selection bounds, rotated box, text highlight), in page px.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectOverlay {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default)]
    pub angle: f32,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub stroke: Option<String>,
    #[serde(default)]
    pub stroke_alpha: Option<f32>,
    #[serde(default)]
    pub stroke_width: Option<f32>,
    #[serde(default)]
    pub dash: Option<[f32; 2]>,
    #[serde(default)]
    pub fill: Option<String>,
    #[serde(default)]
    pub fill_alpha: Option<f32>,
}

/// Selection resize, rotate, or shape vertex handle in page px.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandleOverlay {
    pub x: f32,
    pub y: f32,
    #[serde(default = "default_handle_r")]
    pub r: f32,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub square: bool,
    #[serde(default)]
    pub fill: Option<String>,
    #[serde(default)]
    pub stroke: Option<String>,
    #[serde(default)]
    pub stem_to: Option<[f32; 2]>,
}

/// Active text caret bar in page px.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaretOverlay {
    pub x: f32,
    pub y: f32,
    pub h: f32,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub color: Option<String>,
}

fn default_handle_r() -> f32 {
    5.5
}

fn rect_corners(x: f32, y: f32, w: f32, h: f32, angle: f32) -> [[f32; 2]; 4] {
    let corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    if !angle.is_finite() || angle.abs() < 1e-6 {
        return corners;
    }
    let (cx, cy) = (x + w * 0.5, y + h * 0.5);
    let (s, c) = angle.sin_cos();
    corners.map(|[px, py]| {
        let (dx, dy) = (px - cx, py - cy);
        [cx + dx * c - dy * s, cy + dx * s + dy * c]
    })
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaserOverlay {
    #[serde(default)]
    pub points: Vec<[f32; 2]>,
    #[serde(default)]
    pub down: bool,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LassoOverlay {
    #[serde(default)]
    pub points: Vec<[f32; 2]>,
    #[serde(default)]
    pub rect: Option<[f32; 4]>,
    #[serde(default)]
    pub closed: bool,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideLineOverlay {
    pub a: [f32; 2],
    pub b: [f32; 2],
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapDotOverlay {
    pub x: f32,
    pub y: f32,
    #[serde(default = "one_f32")]
    pub k: f32,
    #[serde(default)]
    pub locked: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EraserOverlay {
    pub x: f32,
    pub y: f32,
    pub r: f32,
    #[serde(default = "one_f32")]
    pub k: f32,
    /// The shape an eraser held still erases along (none: it did not snap), its band `r` each way.
    #[serde(default)]
    pub band: Vec<[f32; 2]>,
    #[serde(default)]
    pub closed: bool,
}

fn one_f32() -> f32 {
    1.0
}

fn rgba_arr(c: Rgba) -> [f32; 4] {
    [c.r, c.g, c.b, c.a]
}

fn finite_pt(p: [f32; 2]) -> bool {
    p[0].is_finite() && p[1].is_finite()
}

fn clamp_k(k: f32) -> f32 {
    if k.is_finite() && k > 0.0 {
        k.clamp(0.1, 10.0)
    } else {
        1.0
    }
}

fn caps_bounds(caps: &[CapInst]) -> PageBox {
    let mut b = PageBox {
        x0: f32::INFINITY,
        y0: f32::INFINITY,
        x1: f32::NEG_INFINITY,
        y1: f32::NEG_INFINITY,
    };
    for c in caps {
        let cb = c.bounds();
        b.x0 = b.x0.min(cb.x0);
        b.y0 = b.y0.min(cb.y0);
        b.x1 = b.x1.max(cb.x1);
        b.y1 = b.y1.max(cb.y1);
    }
    b
}

/// Appends anti-aliased SDF capsules along `pts` (`radius` in page px) as an `Op::See`.
pub fn push_polyline(
    scene: &mut Scene,
    pts: &[[f32; 2]],
    radius: f32,
    col: Rgba,
    closed: bool,
    dash: Option<[f32; 2]>,
    glow: f32,
) {
    if pts.len() < 2 || !radius.is_finite() || radius <= 0.0 || !pts.iter().copied().all(finite_pt) {
        return;
    }
    let c_arr = rgba_arr(col);
    let first = scene.caps.len() as u32;
    let total_edges = if closed { pts.len() } else { pts.len() - 1 };

    match dash {
        None => {
            for i in 0..total_edges {
                let a = pts[i];
                let b = pts[(i + 1) % pts.len()];
                scene.caps.push(CapInst::new(
                    [a[0], a[1], radius],
                    [b[0], b[1], radius],
                    c_arr,
                ));
            }
        }
        Some([on, off]) => {
            let on = on.max(0.5);
            let off = off.max(0.5);
            let period = on + off;
            let mut phase = 0.0f32;
            for i in 0..total_edges {
                let a = pts[i];
                let b = pts[(i + 1) % pts.len()];
                let dx = b[0] - a[0];
                let dy = b[1] - a[1];
                let len = dx.hypot(dy);
                if len < 1e-4 {
                    continue;
                }
                let ux = dx / len;
                let uy = dy / len;
                let mut pos = 0.0f32;
                while pos < len {
                    let rem = period - phase;
                    let step = (len - pos).min(rem);
                    if phase < on {
                        let d_end = (pos + step.min(on - phase)).min(len);
                        if d_end > pos + 1e-4 {
                            scene.caps.push(CapInst::new(
                                [a[0] + ux * pos, a[1] + uy * pos, radius],
                                [a[0] + ux * d_end, a[1] + uy * d_end, radius],
                                c_arr,
                            ));
                        }
                    }
                    pos += step;
                    phase = (phase + step) % period;
                }
            }
        }
    }

    let count = scene.caps.len() as u32 - first;
    if count > 0 {
        let bx = caps_bounds(&scene.caps[first as usize..]);
        scene.ops.push(Op::See {
            first,
            count,
            far: Default::default(),
            col: c_arr,
            bx,
            glow: glow.max(0.0),
        });
    }
}

/// Appends a filled circle disc (single degenerate capsule) with optional analytical glow.
pub fn push_disc(scene: &mut Scene, cx: f32, cy: f32, radius: f32, col: Rgba, glow: f32) {
    if !cx.is_finite() || !cy.is_finite() || !radius.is_finite() || radius <= 0.0 {
        return;
    }
    let c_arr = rgba_arr(col);
    let first = scene.caps.len() as u32;
    scene.caps.push(CapInst::new([cx, cy, radius], [cx, cy, radius], c_arr));
    let bx = PageBox {
        x0: cx - radius,
        y0: cy - radius,
        x1: cx + radius,
        y1: cy + radius,
    };
    scene.ops.push(Op::See {
        first,
        count: 1,
        far: Default::default(),
        col: c_arr,
        bx,
        glow: glow.max(0.0),
    });
}

/// Appends a smooth stroked circle ring built from AA capsule segments.
pub fn push_circle_ring(
    scene: &mut Scene,
    cx: f32,
    cy: f32,
    radius: f32,
    stroke_width: f32,
    col: Rgba,
) {
    if !cx.is_finite() || !cy.is_finite() || !radius.is_finite() || radius <= 0.0 {
        return;
    }
    let segs = ((radius * 0.75).ceil() as usize).clamp(24, 64);
    let mut ring = Vec::with_capacity(segs);
    for i in 0..segs {
        let a = (i as f32 / segs as f32) * std::f32::consts::TAU;
        ring.push([cx + radius * a.cos(), cy + radius * a.sin()]);
    }
    push_polyline(scene, &ring, (stroke_width * 0.5).max(0.4), col, true, None, 0.0);
}

/// Appends an even-odd polygon fill (`Op::Fill { mode: FillMode::Solid }`).
pub fn push_polygon_fill(scene: &mut Scene, pts: &[[f32; 2]], col: Rgba) {
    if pts.len() < 3 || !pts.iter().copied().all(finite_pt) {
        return;
    }
    let mut bx = PageBox {
        x0: f32::INFINITY,
        y0: f32::INFINITY,
        x1: f32::NEG_INFINITY,
        y1: f32::NEG_INFINITY,
    };
    for &[x, y] in pts {
        bx.x0 = bx.x0.min(x);
        bx.y0 = bx.y0.min(y);
        bx.x1 = bx.x1.max(x);
        bx.y1 = bx.y1.max(y);
    }
    let first = scene.flat.len() as u32;
    let anchor = pts[0];
    for i in 1..pts.len() - 1 {
        scene.flat.push(anchor);
        scene.flat.push(pts[i]);
        scene.flat.push(pts[i + 1]);
    }
    let count = scene.flat.len() as u32 - first;
    let box_first = scene.flat.len() as u32;
    for p in [
        [bx.x0, bx.y0],
        [bx.x1, bx.y0],
        [bx.x0, bx.y1],
        [bx.x1, bx.y0],
        [bx.x1, bx.y1],
        [bx.x0, bx.y1],
    ] {
        scene.flat.push(p);
    }
    scene.ops.push(Op::Fill {
        first,
        count,
        mode: FillMode::Solid,
        col: rgba_arr(col),
        bx,
        box_first,
        hatch_first: 0,
        hatch_count: 0,
    });
}

impl OverlaySpec {
    pub fn parse(json: &str) -> Option<Self> {
        serde_json::from_str(json).ok()
    }

    pub fn is_empty(&self) -> bool {
        let has_laser = self
            .laser
            .as_ref()
            .is_some_and(|l| !l.points.is_empty());
        let has_lasso = self
            .lasso
            .as_ref()
            .is_some_and(|l| l.rect.is_some() || l.points.len() >= 2);
        !has_laser
            && !has_lasso
            && self.guides.is_empty()
            && self.snap_dots.is_empty()
            && self.eraser.is_none()
            && self.rects.is_empty()
            && self.handles.is_empty()
            && self.caret.is_none()
    }

    /// Builds a GPU-ready `Scene` containing all active HUD primitives.
    pub fn build_scene(&self) -> Scene {
        let mut sc = Scene::default();
        for rc in &self.rects {
            if ![rc.x, rc.y, rc.w, rc.h].iter().all(|v| v.is_finite()) || rc.w <= 0.0 || rc.h <= 0.0 {
                continue;
            }
            let k = clamp_k(rc.k);
            let pts = rect_corners(rc.x, rc.y, rc.w, rc.h, rc.angle);
            if let Some(hex) = &rc.fill {
                let col = Rgba::parse(hex, rc.fill_alpha.unwrap_or(0.18).clamp(0.0, 1.0));
                push_polygon_fill(&mut sc, &pts, col);
            }
            if let Some(hex) = &rc.stroke {
                let col = Rgba::parse(hex, rc.stroke_alpha.unwrap_or(0.95).clamp(0.0, 1.0));
                let radius = (rc.stroke_width.unwrap_or(1.5) * 0.5 * k).max(0.4);
                let dash = rc.dash.map(|[a, b]| [a * k, b * k]);
                push_polyline(&mut sc, &pts, radius, col, true, dash, 0.0);
            }
        }
        if let Some(lasso) = &self.lasso {
            let k = clamp_k(lasso.k);
            let hex = lasso.color.as_deref().unwrap_or("#3B82F6");
            let stroke = Rgba::parse(hex, 1.0);
            let fill = Rgba::parse(hex, 0.07);
            if let Some([x, y, w, h]) = lasso.rect {
                if [x, y, w, h].iter().all(|v| v.is_finite()) && w > 0.0 && h > 0.0 {
                    let pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
                    push_polygon_fill(&mut sc, &pts, fill);
                    push_polyline(&mut sc, &pts, 0.75 * k, stroke, true, Some([6.0 * k, 5.0 * k]), 0.0);
                }
            } else if lasso.points.len() >= 2 {
                if lasso.closed && lasso.points.len() >= 3 {
                    push_polygon_fill(&mut sc, &lasso.points, fill);
                }
                push_polyline(
                    &mut sc,
                    &lasso.points,
                    0.75 * k,
                    stroke,
                    lasso.closed,
                    Some([6.0 * k, 5.0 * k]),
                    0.0,
                );
            }
        }
        for g in &self.guides {
            let k = clamp_k(g.k);
            let col = Rgba::parse(g.color.as_deref().unwrap_or("#3B82F6"), 0.9);
            push_polyline(&mut sc, &[g.a, g.b], 0.75 * k, col, false, Some([5.0 * k, 4.0 * k]), 0.0);
        }
        for d in &self.snap_dots {
            let k = clamp_k(d.k);
            let col = if d.locked {
                Rgba::parse("#10B981", 0.95)
            } else {
                Rgba::parse("#3B82F6", 0.9)
            };
            push_disc(&mut sc, d.x, d.y, 4.5 * k, col, 0.0);
        }
        if let Some(er) = &self.eraser {
            let k = clamp_k(er.k);
            let r = er.r.max(1.0);
            push_polyline(&mut sc, &er.band, r, Rgba::parse("#94A3B8", 0.35), er.closed, None, 0.0);
            // As the page draws its own (CanvasPage).
            push_disc(&mut sc, er.x, er.y, r, Rgba::parse("#2563EB", 0.12), 0.0);
            push_circle_ring(&mut sc, er.x, er.y, r, 1.5 * k, Rgba::parse("#2563EB", 1.0));
        }
        for hd in &self.handles {
            if !hd.x.is_finite() || !hd.y.is_finite() || !hd.r.is_finite() || hd.r <= 0.0 {
                continue;
            }
            let k = clamp_k(hd.k);
            let r = hd.r * k;
            let stroke = Rgba::parse(hd.stroke.as_deref().unwrap_or("#3B82F6"), 1.0);
            let fill = Rgba::parse(hd.fill.as_deref().unwrap_or("#FFFFFF"), 1.0);
            if let Some(stem) = hd.stem_to {
                if finite_pt(stem) {
                    push_polyline(&mut sc, &[[hd.x, hd.y], stem], (0.75 * k).max(0.4), stroke, false, None, 0.0);
                }
            }
            if hd.square {
                let sq = [[hd.x - r, hd.y - r], [hd.x + r, hd.y - r], [hd.x + r, hd.y + r], [hd.x - r, hd.y + r]];
                push_polygon_fill(&mut sc, &sq, fill);
                push_polyline(&mut sc, &sq, (0.85 * k).max(0.45), stroke, true, None, 0.0);
            } else {
                push_disc(&mut sc, hd.x, hd.y, r, fill, 0.0);
                push_circle_ring(&mut sc, hd.x, hd.y, r, (1.7 * k).max(0.9), stroke);
            }
        }
        if let Some(ct) = &self.caret {
            if [ct.x, ct.y, ct.h].iter().all(|v| v.is_finite()) && ct.h > 0.0 {
                let k = clamp_k(ct.k);
                let col = Rgba::parse(ct.color.as_deref().unwrap_or("#3B82F6"), 1.0);
                push_polyline(&mut sc, &[[ct.x, ct.y], [ct.x, ct.y + ct.h]], (1.0 * k).max(0.75), col, false, None, 0.0);
            }
        }
        if let Some(laser) = &self.laser {
            let k = clamp_k(laser.k);
            let hex = laser.color.as_deref().unwrap_or("#EF4444");
            if laser.points.len() >= 2 {
                push_polyline(
                    &mut sc,
                    &laser.points,
                    2.5 * k,
                    Rgba::parse(hex, 0.45),
                    false,
                    None,
                    0.0,
                );
            }
            if laser.down {
                if let Some(&head) = laser.points.last() {
                    // Analytical GPU glow halo under crisp laser core.
                    push_disc(&mut sc, head[0], head[1], 7.0 * k, Rgba::parse(hex, 0.75), 6.0 * k);
                    push_disc(&mut sc, head[0], head[1], 7.0 * k, Rgba::parse(hex, 1.0), 0.0);
                }
            }
        }
        sc
    }
}
