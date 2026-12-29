//! The page's draw list: its z-layers of strokes turned into the ops of the page's WebGL ink.
//!
//! TypeScript counterparts: `src/editor/zorder.ts` (`zLayers`: the page's items in z-order, ink
//! grouped into layers between blocks) and CanvasPage.tsx (each layer drawn as `drawStrokes`
//! draws it: highlighters, then fills, then ink, then arrowheads); the ops themselves are
//! `src/ink/glInk.ts`'s `Builder` (a highlighter laid on as one see-through shape; opaque strokes
//! of one colour in a row as one coverage run, so their overlapping capsules never darken; a
//! see-through stroke alone; a shape's fill by even-odd stencil; an arrowhead as a flat triangle).

use bytemuck::{Pod, Zeroable};
use model::Stroke;
use renderer::builder::{build_stroke_ops, FillMode, RenderOp, RenderOpKind};
use renderer::capsule::Capsule;
use renderer::color::Rgba;

/// Page px to device px: d = (a x + c y + ox, b x + d y + oy) (glInk's `GlTransform`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Transform {
    pub a: f32,
    pub b: f32,
    pub c: f32,
    pub d: f32,
    pub ox: f32,
    pub oy: f32,
}

impl Transform {
    pub fn scale(k: f32, ox: f32, oy: f32) -> Self {
        Transform {
            a: k,
            b: 0.0,
            c: 0.0,
            d: k,
            ox,
            oy,
        }
    }
    /// Device px per page px.
    pub fn px(&self) -> f32 {
        (self.a * self.d - self.b * self.c).abs().sqrt().max(1e-6)
    }
    pub(crate) fn apply(&self, x: f32, y: f32) -> (f32, f32) {
        (
            self.a * x + self.c * y + self.ox,
            self.b * x + self.d * y + self.oy,
        )
    }
}

/// A box in page px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PageBox {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}
impl PageBox {
    pub fn union(self, o: PageBox) -> PageBox {
        PageBox {
            x0: self.x0.min(o.x0),
            y0: self.y0.min(o.y0),
            x1: self.x1.max(o.x1),
            y1: self.y1.max(o.y1),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Pod, Zeroable)]
pub struct CapInst {
    a: [f32; 3],
    b: [f32; 3],
    col: [f32; 4],
}

impl CapInst {
    /// A capsule from `a` to `b` ([x, y, radius], page px) in `col` (straight alpha).
    pub fn new(a: [f32; 3], b: [f32; 3], col: [f32; 4]) -> Self {
        CapInst { a, b, col }
    }

    /// Its ends ([x, y, radius], page px).
    pub fn ends(&self) -> ([f32; 3], [f32; 3]) {
        (self.a, self.b)
    }

    /// Conservative bounding box in page px (including radius).
    #[inline]
    pub fn bounds(&self) -> PageBox {
        let r = self.a[2].max(self.b[2]);
        PageBox {
            x0: self.a[0].min(self.b[0]) - r,
            y0: self.a[1].min(self.b[1]) - r,
            x1: self.a[0].max(self.b[0]) + r,
            y1: self.a[1].max(self.b[1]) + r,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Op {
    /// A coverage run (max blend), composited once in `col` (straight alpha). When `glow > 0`,
    /// renders the analytical Gaussian glow of radius `glow` page px into the coverage texture.
    See {
        first: u32,
        count: u32,
        /// The run in `Scene::far` for each of `TIERS`: first and count (0: `caps` there too).
        far: Far,
        col: [f32; 4],
        bx: PageBox,
        glow: f32,
    },
    /// An even-odd fill of `count` flat vertices (a triangle list) from `first`; then the box
    /// (6 flat vertices at `box_first`) in `col`, erased (hole), or `hatch_count` capsules from
    /// `hatch_first` under the stencil.
    Fill {
        first: u32,
        count: u32,
        mode: FillMode,
        col: [f32; 4],
        bx: PageBox,
        box_first: u32,
        hatch_first: u32,
        hatch_count: u32,
    },
    /// Plain triangles in `col` (arrowheads).
    Flat {
        first: u32,
        count: u32,
        col: [f32; 4],
        bx: PageBox,
    },
    /// A picture (`ImageItem`): its file `key`, the box `quad` (x, y, w, h page px) turned
    /// `rot` degrees clockwise about its centre, the file's part `uv` (u0, v0, u1, v1: crop,
    /// a flip swapping a pair) shown in it at `opacity`; `bx` the turned box's bounds.
    Image {
        key: u64,
        quad: [f32; 4],
        uv: [f32; 4],
        rot: f32,
        opacity: f32,
        bx: PageBox,
    },
    /// What follows, to `GroupEnd`, is drawn by itself and then laid over what is there: a hole
    /// in it cuts the highlighters and fills of its own layer, never the paper or a picture.
    Group { bx: PageBox },
    GroupEnd { bx: PageBox },
}

/// Puts the holes of a layer to work (`under`: its highlighters and fills, in drawing order, a
/// hole erasing what was drawn before it). A hole over nothing of its layer is no work at all;
/// else all up to the last one is a group.
fn cut_holes(under: &mut Vec<Op>) {
    let is_hole = |o: &Op| matches!(o, Op::Fill { mode: FillMode::Hole, .. });
    let mut kept: Vec<Op> = Vec::with_capacity(under.len() + 2);
    let (mut last, mut all) = (0, None);
    for op in under.drain(..) {
        let bx = op.bx();
        if is_hole(&op) {
            let meets = |o: &Op| {
                let b = o.bx();
                !is_hole(o) && b.x0 < bx.x1 && bx.x0 < b.x1 && b.y0 < bx.y1 && bx.y0 < b.y1
            };
            if !kept.iter().any(meets) {
                continue;
            }
            last = kept.len() + 1;
        }
        kept.push(op);
        if last == kept.len() {
            all = kept.iter().map(Op::bx).reduce(PageBox::union);
        }
    }
    if let Some(bx) = all {
        kept.insert(last, Op::GroupEnd { bx });
        kept.insert(0, Op::Group { bx });
    }
    *under = kept;
}

impl Op {
    /// Where it draws (page px).
    pub fn bx(&self) -> PageBox {
        match self {
            Op::See { bx, .. }
            | Op::Fill { bx, .. }
            | Op::Flat { bx, .. }
            | Op::Image { bx, .. }
            | Op::Group { bx }
            | Op::GroupEnd { bx } => *bx,
        }
    }
}

/// A picture as the page places it (Blocks.tsx `ImageBlockView`: an `<img>` at the block's x, y,
/// width, height, `rotate(rotation deg)` about its centre). The page's blocks have no crop, flip
/// or opacity of their own (an imported picture's crop and flip are in its file, images.ts
/// `loadPicture`): `crop` (u0, v0, u1, v1 of the file, 0..1), `flip_h`, `flip_v` and `opacity`
/// keep their defaults for them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImageItem {
    /// The page's key for the picture's file (crate::picture::Library).
    pub key: u64,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// Degrees, clockwise about the box's centre.
    pub rotation: f32,
    pub crop: [f32; 4],
    pub flip_h: bool,
    pub flip_v: bool,
    pub opacity: f32,
}

impl ImageItem {
    /// The whole file in the box, upright, opaque.
    pub fn new(key: u64, x: f32, y: f32, w: f32, h: f32) -> Self {
        ImageItem {
            key,
            x,
            y,
            w,
            h,
            rotation: 0.0,
            crop: [0.0, 0.0, 1.0, 1.0],
            flip_h: false,
            flip_v: false,
            opacity: 1.0,
        }
    }

    /// The op drawing it; None when its box or numbers cannot be drawn.
    pub fn op(&self) -> Option<Op> {
        let n = [self.x, self.y, self.w, self.h, self.rotation, self.opacity];
        if n.iter().any(|v| !v.is_finite()) || self.w <= 0.0 || self.h <= 0.0 || self.opacity <= 0.0
        {
            return None;
        }
        let c = self.crop.map(|v| {
            if v.is_finite() {
                v.clamp(0.0, 1.0)
            } else {
                0.0
            }
        });
        let (mut u0, mut v0, mut u1, mut v1) = (c[0], c[1], c[2], c[3]);
        if self.flip_h {
            std::mem::swap(&mut u0, &mut u1);
        }
        if self.flip_v {
            std::mem::swap(&mut v0, &mut v1);
        }
        let (cx, cy) = (self.x + self.w / 2.0, self.y + self.h / 2.0);
        let (sn, cs) = self.rotation.to_radians().sin_cos();
        let (hw, hh) = (self.w / 2.0, self.h / 2.0);
        // The turned box's half extents.
        let (ex, ey) = (hw * cs.abs() + hh * sn.abs(), hw * sn.abs() + hh * cs.abs());
        Some(Op::Image {
            key: self.key,
            quad: [self.x, self.y, self.w, self.h],
            uv: [u0, v0, u1, v1],
            rot: self.rotation,
            opacity: self.opacity.min(1.0),
            bx: PageBox {
                x0: cx - ex,
                y0: cy - ey,
                x1: cx + ex,
                y1: cy + ey,
            },
        })
    }
}

/// One of the page's z-layers (zorder.ts `ZLayer`): an ink layer's strokes, or a picture.
#[derive(Clone, Copy, Debug)]
pub enum Layer<'a> {
    Ink(&'a [Stroke]),
    Image(ImageItem),
}

/// A z-layer whose strokes' ops are already made (`Scene::from_layers`).
#[derive(Clone, Debug)]
pub enum OpsLayer<'a> {
    Ink(Vec<&'a [RenderOp]>),
    Image(ImageItem),
}

/// The ink in fewer capsules for the smaller zooms: up to how many device px a page px each run of
/// `Scene::far` is drawn, and how far (page px) its outline may lie from that of `Scene::caps`: a
/// tenth of a device px at most, less than antialiasing shows. A frame's cost on a small GPU is its
/// capsules, not their pixels (a page of writing took a Mali-G52 as long at half the size), and
/// zoomed in they lie over each other: a Mali-G52 dropped to 30-50 fps while a dense
/// page was pinched larger.
///
/// Above the last, fewer capsules would be within a tenth of a px too, but saved a frame 0-1.5 ms
/// for twice the bytes and work of each scene.
pub(crate) const TIERS: [(f32, f32); 3] = [(1.0, 0.1), (1.6, 0.0625), (2.6, 0.0385)];

/// A run's place (first, count) in `Scene::far` for each of `TIERS`.
pub type Far = [(u32, u32); TIERS.len()];

/// A tier is kept when it has at most this share of the finer one's capsules, else that is drawn.
const TIER_GAIN: f32 = 0.9;

/// Appends `caps` to `out`, each stretch of a chain that one capsule draws within `tolerance`
/// (page px) as that one.
fn thin_into(out: &mut Vec<CapInst>, caps: &[CapInst], tolerance: f32) {
    let mut i = 0;
    while i < caps.len() {
        let mut j = i + 1;
        while j < caps.len()
            && j - i < 64
            && caps[j].a == caps[j - 1].b
            && one_draws(caps[i].a, caps[j].b, &caps[i..j], tolerance)
        {
            j += 1;
        }
        out.push(CapInst {
            b: caps[j - 1].b,
            ..caps[i]
        });
        i = j;
    }
}

/// Whether the capsule from `a` to `b` passes each of `caps`' second ends, in order, within
/// `tolerance` (place and radius together).
fn one_draws(a: [f32; 3], b: [f32; 3], caps: &[CapInst], tolerance: f32) -> bool {
    let d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let len2 = d[0] * d[0] + d[1] * d[1];
    let mut last = 0.0;
    len2 > 0.0
        && caps.iter().all(|c| {
            let p = [c.b[0] - a[0], c.b[1] - a[1], c.b[2] - a[2]];
            let t = (p[0] * d[0] + p[1] * d[1]) / len2;
            let on = t >= last && t <= 1.0;
            last = t;
            // The distance off the line and the radius's error together, without a square root (run
            // for each capsule of a page after every stroke).
            let (ex, ey) = (d[0] * t - p[0], d[1] * t - p[1]);
            let left = tolerance - (d[2] * t - p[2]).abs();
            on && left >= 0.0 && ex * ex + ey * ey <= left * left
        })
}

/// The page's draw list; `caps` and `flat` are the GPU buffers' contents.
#[derive(Clone, Debug, Default)]
pub struct Scene {
    pub caps: Vec<CapInst>,
    /// The coverage runs again in fewer capsules, for the smaller zooms (`TIERS`).
    pub far: Vec<CapInst>,
    pub flat: Vec<[f32; 2]>,
    pub ops: Vec<Op>,
}

const fn rgba(c: Rgba) -> [f32; 4] {
    [c.r, c.g, c.b, c.a]
}

fn box_of_caps(caps: &[Capsule]) -> PageBox {
    let mut b = PageBox {
        x0: f32::INFINITY,
        y0: f32::INFINITY,
        x1: f32::NEG_INFINITY,
        y1: f32::NEG_INFINITY,
    };
    for c in caps {
        let (x0, y0, x1, y1) = c.bounds();
        b.x0 = b.x0.min(x0 as f32);
        b.y0 = b.y0.min(y0 as f32);
        b.x1 = b.x1.max(x1 as f32);
        b.y1 = b.y1.max(y1 as f32);
    }
    b
}

impl Scene {
    /// The scene of `layers` (bottom first, strokes in page order within a layer), drawn per
    /// layer in drawStrokes' order: highlighters, fills, ink, arrowheads.
    pub fn build(layers: &[&[Stroke]]) -> Scene {
        let items: Vec<Layer> = layers.iter().map(|l| Layer::Ink(l)).collect();
        Scene::build_layers(&items)
    }

    /// The scene of the page's z-layers, pictures among them (bottom first).
    pub fn build_layers(layers: &[Layer]) -> Scene {
        let ops: Vec<Option<Vec<Vec<RenderOp>>>> = layers
            .iter()
            .map(|l| match l {
                Layer::Ink(s) => Some(s.iter().map(build_stroke_ops).collect()),
                Layer::Image(_) => None,
            })
            .collect();
        let refs: Vec<OpsLayer> = layers
            .iter()
            .zip(&ops)
            .map(|(l, o)| match (l, o) {
                (Layer::Image(im), _) => OpsLayer::Image(*im),
                (_, Some(o)) => OpsLayer::Ink(o.iter().map(|o| o.as_slice()).collect()),
                (_, None) => OpsLayer::Ink(Vec::new()),
            })
            .collect();
        Scene::from_layers(&refs)
    }

    /// The files of the pictures this scene shows (the page's keys).
    pub fn image_keys(&self) -> impl Iterator<Item = u64> + '_ {
        self.ops.iter().filter_map(|o| match o {
            Op::Image { key, .. } => Some(*key),
            _ => None,
        })
    }

    /// The scene of strokes whose ops (`build_stroke_ops`, the costly part: each stroke's drawn
    /// line) are already made: `layers` of strokes, each stroke its ops. The shells keep each
    /// stroke's ops between scenes (crates/native `canvasSceneBin`), so a new stroke on a long
    /// note costs its own geometry, not the note's.
    pub fn from_ops(layers: &[Vec<&[RenderOp]>]) -> Scene {
        let items: Vec<OpsLayer> = layers.iter().map(|l| OpsLayer::Ink(l.clone())).collect();
        Scene::from_layers(&items)
    }

    /// `from_ops` with pictures among the layers: each picture drawn between the ink layers
    /// under and over it, as the page stacks its blocks (zorder.ts).
    pub fn from_layers(layers: &[OpsLayer]) -> Scene {
        let (mut cap_count, mut flat_count, mut op_est) = (0usize, 0usize, 0usize);
        for item in layers {
            match item {
                OpsLayer::Image(_) => op_est += 1,
                OpsLayer::Ink(layer) => {
                    for stroke in layer.iter() {
                        for op in stroke.iter() {
                            match &op.kind {
                                RenderOpKind::Highlighter { caps }
                                | RenderOpKind::Ink { caps }
                                | RenderOpKind::Glow { caps, .. } => {
                                    cap_count += caps.len();
                                    op_est += 1;
                                }
                                RenderOpKind::Fill {
                                    area, hatch_caps, ..
                                } => {
                                    if area.len() >= 3 {
                                        flat_count += (area.len() - 2) * 3 + 6;
                                        cap_count += hatch_caps.len();
                                        op_est += 1;
                                    }
                                }
                                RenderOpKind::Arrow { points } => {
                                    flat_count += points.len();
                                    op_est += 1;
                                }
                            }
                        }
                    }
                }
            }
        }
        let mut sc = Scene {
            caps: Vec::with_capacity(cap_count),
            far: Vec::new(),
            flat: Vec::with_capacity(flat_count),
            ops: Vec::with_capacity(op_est),
        };
        for item in layers {
            let layer = match item {
                OpsLayer::Ink(l) => l,
                OpsLayer::Image(im) => {
                    sc.ops.extend(im.op());
                    continue;
                }
            };
            let mut glow_ops: Vec<Op> = Vec::new();
            let mut hl: Vec<Op> = Vec::new();
            let mut fills: Vec<Op> = Vec::new();
            let mut ink: Vec<Op> = Vec::new();
            let mut arrows: Vec<Op> = Vec::new();
            // The open opaque run: its op index in `ink`, its colour, and whether the capsules
            // pushed since are still contiguous with it.
            let mut run: Option<(usize, [f32; 4])> = None;
            let mut glow_run: Option<(usize, [f32; 4], f32)> = None;
            for stroke in layer.iter() {
                for op in stroke.iter() {
                    match &op.kind {
                        RenderOpKind::Highlighter { caps } => {
                            run = None;
                            glow_run = None;
                            hl.push(Op::See {
                                first: sc.push_caps(caps, op.color),
                                count: caps.len() as u32,
                                far: Far::default(),
                                col: rgba(op.color),
                                bx: box_of_caps(caps),
                                glow: 0.0,
                            });
                        }
                        RenderOpKind::Fill {
                            area,
                            mode,
                            hatch_caps,
                        } => {
                            run = None;
                            if area.len() < 3 {
                                continue;
                            }
                            let bx = {
                                let mut b = PageBox {
                                    x0: f32::INFINITY,
                                    y0: f32::INFINITY,
                                    x1: f32::NEG_INFINITY,
                                    y1: f32::NEG_INFINITY,
                                };
                                for p in area {
                                    b.x0 = b.x0.min(p.x as f32);
                                    b.y0 = b.y0.min(p.y as f32);
                                    b.x1 = b.x1.max(p.x as f32);
                                    b.y1 = b.y1.max(p.y as f32);
                                }
                                b
                            };
                            // The fan from the first corner as a triangle list (each triangle flips the stencil).
                            let first = sc.flat.len() as u32;
                            let p0 = area[0];
                            for w in area.windows(2).skip(1) {
                                sc.flat.push([p0.x as f32, p0.y as f32]);
                                sc.flat.push([w[0].x as f32, w[0].y as f32]);
                                sc.flat.push([w[1].x as f32, w[1].y as f32]);
                            }
                            let count = sc.flat.len() as u32 - first;
                            let box_first = sc.flat.len() as u32;
                            for (x, y) in [
                                (bx.x0, bx.y0),
                                (bx.x1, bx.y0),
                                (bx.x0, bx.y1),
                                (bx.x1, bx.y0),
                                (bx.x1, bx.y1),
                                (bx.x0, bx.y1),
                            ] {
                                sc.flat.push([x, y]);
                            }
                            let hatch_first = sc.push_caps(hatch_caps, op.color);
                            fills.push(Op::Fill {
                                first,
                                count,
                                mode: mode.clone(),
                                col: rgba(op.color),
                                bx,
                                box_first,
                                hatch_first,
                                hatch_count: hatch_caps.len() as u32,
                            });
                        }
                        RenderOpKind::Ink { caps } => {
                            glow_run = None;
                            let col = rgba(op.color);
                            let first = sc.push_caps(caps, op.color);
                            let bx = box_of_caps(caps);
                            match run {
                                Some((i, rc)) if rc == col && col[3] >= 1.0 => {
                                    if let Op::See { count, bx: b, .. } = &mut ink[i] {
                                        *count += caps.len() as u32;
                                        b.x0 = b.x0.min(bx.x0);
                                        b.y0 = b.y0.min(bx.y0);
                                        b.x1 = b.x1.max(bx.x1);
                                        b.y1 = b.y1.max(bx.y1);
                                    }
                                }
                                _ => {
                                    ink.push(Op::See {
                                        first,
                                        count: caps.len() as u32,
                                        far: Far::default(),
                                        col,
                                        bx,
                                        glow: 0.0,
                                    });
                                    run = if col[3] >= 1.0 {
                                        Some((ink.len() - 1, col))
                                    } else {
                                        None
                                    };
                                }
                            }
                        }
                        RenderOpKind::Arrow { points } => {
                            if points.is_empty() {
                                continue;
                            }
                            let bx = {
                                let mut b = PageBox {
                                    x0: f32::INFINITY,
                                    y0: f32::INFINITY,
                                    x1: f32::NEG_INFINITY,
                                    y1: f32::NEG_INFINITY,
                                };
                                for p in points {
                                    b.x0 = b.x0.min(p.x as f32);
                                    b.y0 = b.y0.min(p.y as f32);
                                    b.x1 = b.x1.max(p.x as f32);
                                    b.y1 = b.y1.max(p.y as f32);
                                }
                                b
                            };
                            let first = sc.flat.len() as u32;
                            for p in points {
                                sc.flat.push([p.x as f32, p.y as f32]);
                            }
                            arrows.push(Op::Flat {
                                first,
                                count: 3,
                                col: rgba(op.color),
                                bx,
                            });
                        }
                        RenderOpKind::Glow { caps, radius } => {
                            run = None;
                            let glow = (*radius as f32).max(0.0);
                            if caps.is_empty() || glow <= 0.0 {
                                continue;
                            }
                            let col = rgba(op.color);
                            let first = sc.push_caps(caps, op.color);
                            let bx = box_of_caps(caps);
                            match glow_run {
                                Some((i, gc, gr)) if gc == col && (gr - glow).abs() < 1e-4 => {
                                    if let Op::See { count, bx: b, .. } = &mut glow_ops[i] {
                                        *count += caps.len() as u32;
                                        b.x0 = b.x0.min(bx.x0);
                                        b.y0 = b.y0.min(bx.y0);
                                        b.x1 = b.x1.max(bx.x1);
                                        b.y1 = b.y1.max(bx.y1);
                                    }
                                }
                                _ => {
                                    glow_ops.push(Op::See {
                                        first,
                                        count: caps.len() as u32,
                                        far: Far::default(),
                                        col,
                                        bx,
                                        glow,
                                    });
                                    glow_run = Some((glow_ops.len() - 1, col, glow));
                                }
                            }
                        }
                    }
                }
            }
            sc.ops.extend(glow_ops);
            hl.extend(fills);
            if hl.iter().any(|o| matches!(o, Op::Fill { mode: FillMode::Hole, .. })) {
                cut_holes(&mut hl);
            }
            sc.ops.extend(hl);
            sc.ops.extend(ink);
            sc.ops.extend(arrows);
        }
        sc.far.reserve(sc.caps.len() / 2);
        for op in &mut sc.ops {
            if let Op::See {
                first, count, far, ..
            } = op
            {
                let run = *first as usize..(*first + *count) as usize;
                // The finest first: each tier is measured against the one before it.
                let mut finer = (0, *count);
                for (tier, (_, tolerance)) in TIERS.iter().enumerate().rev() {
                    let at = sc.far.len();
                    thin_into(&mut sc.far, &sc.caps[run.clone()], *tolerance);
                    let n = (sc.far.len() - at) as u32;
                    if n as f32 <= finer.1 as f32 * TIER_GAIN {
                        finer = (at as u32, n);
                    } else {
                        sc.far.truncate(at);
                    }
                    // Still `caps` when no tier so far was worth it.
                    far[tier] = if finer.1 == *count { (0, 0) } else { finer };
                }
            }
        }
        sc
    }

    /// Appends another scene's capsules, vertices, and ops onto this scene, shifting op offsets.
    pub fn extend(&mut self, other: Scene) {
        if other.ops.is_empty() {
            return;
        }
        let cap_off = self.caps.len() as u32;
        let flat_off = self.flat.len() as u32;
        let far_off = self.far.len() as u32;
        self.caps.extend(other.caps);
        self.far.extend(other.far);
        self.flat.extend(other.flat);
        self.ops.reserve(other.ops.len());
        for op in other.ops {
            self.ops.push(match op {
                Op::See {
                    first,
                    count,
                    far,
                    col,
                    bx,
                    glow,
                } => Op::See {
                    first: first + cap_off,
                    count,
                    far: far.map(|(at, n)| (at + far_off, n)),
                    col,
                    bx,
                    glow,
                },
                Op::Fill {
                    first,
                    count,
                    mode,
                    col,
                    bx,
                    box_first,
                    hatch_first,
                    hatch_count,
                } => Op::Fill {
                    first: first + flat_off,
                    count,
                    mode,
                    col,
                    bx,
                    box_first: box_first + flat_off,
                    hatch_first: hatch_first + cap_off,
                    hatch_count,
                },
                Op::Flat {
                    first,
                    count,
                    col,
                    bx,
                } => Op::Flat {
                    first: first + flat_off,
                    count,
                    col,
                    bx,
                },
                other @ (Op::Image { .. } | Op::Group { .. } | Op::GroupEnd { .. }) => other,
            });
        }
    }

    /// Where the scene draws (page px): the union of its ops' boxes; None when it draws nothing.
    pub fn bounds(&self) -> Option<PageBox> {
        let mut b: Option<PageBox> = None;
        for op in &self.ops {
            let o = op.bx();
            if !(o.x0.is_finite() && o.y0.is_finite() && o.x1.is_finite() && o.y1.is_finite()) {
                continue;
            }
            b = Some(b.map_or(o, |a| a.union(o)));
        }
        b
    }

    /// The bytes its buffers take on the GPU.
    pub fn gpu_bytes(&self) -> u64 {
        ((self.caps.len() + self.far.len()).max(1) * std::mem::size_of::<CapInst>()
            + self.flat.len().max(1) * std::mem::size_of::<[f32; 2]>()) as u64
    }

    /// The bytes it takes in memory (its buffers' contents and its ops).
    pub fn cpu_bytes(&self) -> u64 {
        self.gpu_bytes() + (self.ops.len() * std::mem::size_of::<Op>()) as u64 + 64
    }

    fn push_caps(&mut self, caps: &[Capsule], col: Rgba) -> u32 {
        let first = self.caps.len() as u32;
        let c = rgba(col);
        for k in caps {
            self.caps.push(CapInst {
                a: [k.ax as f32, k.ay as f32, k.ra as f32],
                b: [k.bx as f32, k.by as f32, k.rb as f32],
                col: c,
            });
        }
        first
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The distance from (x, y) to the nearest outline of `caps` (negative inside).
    fn distance(caps: &[CapInst], x: f32, y: f32) -> f32 {
        caps.iter()
            .map(|c| {
                let (a, b) = (c.a.map(f64::from), c.b.map(f64::from));
                renderer::capsule::sd_piece(
                    x as f64, y as f64, a[0], a[1], b[0], b[1], a[2], b[2],
                ) as f32
            })
            .fold(f32::INFINITY, f32::min)
    }

    #[test]
    fn far_ink_is_the_same_line_in_fewer_capsules() {
        // Loops of changing width, a cusp, then a second line not joined to the first.
        let line = |oy: f32| -> Vec<[f32; 3]> {
            (0..800)
                .map(|i| {
                    let t = i as f32 * 0.025;
                    [
                        t * 9.0 + 7.0 * (2.0 * t).cos(),
                        oy + 9.0 * (1.7 * t).sin().abs(),
                        1.0 + 0.5 * (0.9 * t).sin(),
                    ]
                })
                .collect()
        };
        let (one, two) = (line(0.0), line(40.0));
        let caps: Vec<CapInst> = [&one, &two]
            .iter()
            .flat_map(|l| l.windows(2).map(|w| CapInst::new(w[0], w[1], [0.0; 4])))
            .collect();
        for (px, tolerance) in TIERS {
            assert!(px * tolerance <= 0.1 + 1e-3, "over a tenth of a device px");
            let mut far = Vec::new();
            thin_into(&mut far, &caps, tolerance);
            assert!(far.len() * 3 < caps.len() * 2, "{} of {}", far.len(), caps.len());
            assert_eq!(far[0].a, one[0]);
            assert_eq!(far.last().unwrap().b, *two.last().unwrap());
            assert!(far.iter().any(|c| c.b == *one.last().unwrap()));
            let mut worst = 0.0f32;
            for iy in -20..260 {
                for ix in -40..800 {
                    let (x, y) = (ix as f32 * 0.25, iy as f32 * 0.25);
                    let d = distance(&caps, x, y);
                    if d.abs() < 0.5 {
                        worst = worst.max((d - distance(&far, x, y)).abs());
                    }
                }
            }
            assert!(worst <= tolerance + 1e-3, "{worst} at {tolerance}");
        }
    }
}
