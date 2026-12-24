//! PDF annotations that carry no appearance stream (`/AP`), drawn as pdf.js draws them.
//!
//! `hayro` draws an annotation only from its appearance stream; many programs (Preview, tablet
//! readers, LaTeX tools) write a highlight as its rectangles and colour alone. pdf.js, which draws
//! these pages in the export and in the browser, makes the missing appearance up
//! (`_setDefaultAppearance`): the same geometry, colours and blending here.

use hayro::hayro_interpret::util::RectExt;
use hayro::hayro_syntax::object::{Array, Dict, Name, Rect};
use hayro::hayro_syntax::page::Page;
use hayro::kurbo::{Affine, BezPath, Cap, Circle, Join, Point, Rect as KRect, Shape, Stroke};
use hayro::vello_cpu::color::{AlphaColor, Srgb};
use hayro::vello_cpu::peniko::{BlendMode, Compose, Mix};
use hayro::vello_cpu::RenderContext;

/// Annotation flags under which pdf.js shows nothing: invisible, hidden, no view.
const NOT_SHOWN: u32 = 1 | 1 << 1 | 1 << 5;

fn numbers(d: &Dict<'_>, key: &[u8]) -> Option<Vec<f64>> {
    d.get::<Array<'_>>(key).map(|a| a.iter::<f64>().collect())
}

/// A colour array (gray, RGB, CMYK); `None` when absent, empty or of another length.
fn colour(d: &Dict<'_>, key: &[u8]) -> Option<[f32; 3]> {
    let v = numbers(d, key)?;
    let c = |x: f64| x.clamp(0.0, 1.0) as f32;
    match v[..] {
        [g] => Some([c(g); 3]),
        [r, g, b] => Some([c(r), c(g), c(b)]),
        [cy, m, y, k] => Some([cy, m, y].map(|x| c((1.0 - x) * (1.0 - k)))),
        _ => None,
    }
}

/// `/QuadPoints` as upright boxes (pdf.js `getQuadPoints`).
fn quads(d: &Dict<'_>) -> Vec<KRect> {
    let v = numbers(d, b"QuadPoints").unwrap_or_default();
    if v.len() % 8 != 0 {
        return Vec::new();
    }
    v.chunks_exact(8)
        .map(|q| {
            let first = Point::new(q[0], q[1]);
            q.chunks_exact(2).fold(KRect::from_points(first, first), |r, p| r.union_pt(Point::new(p[0], p[1])))
        })
        .collect()
}

/// The border's width (`/BS /W`, else the third number of `/Border`, 1 by default), as pdf.js: a
/// width over half the annotation's box counts as 1.
fn border(d: &Dict<'_>, rect: KRect) -> f64 {
    let w = match d.get::<Dict<'_>>(b"BS") {
        Some(bs) => bs.get::<f64>(b"W"),
        None => numbers(d, b"Border").and_then(|b| b.get(2).copied()),
    };
    let w = w.unwrap_or(1.0).max(0.0);
    let (mw, mh) = (rect.width() / 2.0, rect.height() / 2.0);
    if mw > 0.0 && mh > 0.0 && (w > mw || w > mh) {
        1.0
    } else {
        w
    }
}

fn polyline(points: &[f64], close: bool) -> BezPath {
    let mut path = BezPath::new();
    for (i, p) in points.chunks_exact(2).enumerate() {
        match i {
            0 => path.move_to((p[0], p[1])),
            _ => path.line_to((p[0], p[1])),
        }
    }
    if close && points.len() >= 4 {
        path.close_path();
    }
    path
}

/// What an annotation without an appearance is drawn as, in the page's user space.
struct Look {
    fill: Option<([f32; 3], BezPath)>,
    stroke: Option<([f32; 3], BezPath, f64)>,
    multiply: bool,
}

fn look(d: &Dict<'_>, kind: &[u8]) -> Option<Look> {
    let rect = d.get::<Rect>(b"Rect").map(|r| r.to_kurbo()).unwrap_or(KRect::ZERO);
    let ink = colour(d, b"C");
    let line = ink.unwrap_or([0.0; 3]);
    let inside = colour(d, b"IC");
    let stroked = |path: BezPath, width: f64| Look { fill: None, stroke: Some((line, path, width)), multiply: false };
    // Lines without a width are drawn 1 wide, boxes without one have no edge.
    let width = border(d, rect);
    let drawn = if width > 0.0 { width } else { 1.0 };
    let each = |f: &dyn Fn(&mut BezPath, KRect)| {
        let mut path = BezPath::new();
        quads(d).into_iter().for_each(|q| f(&mut path, q));
        path
    };
    Some(match kind {
        b"Highlight" => Look {
            fill: Some((ink.unwrap_or([1.0, 1.0, 0.0]), each(&|p, q| p.extend(q.path_elements(0.1))))),
            stroke: None,
            multiply: true,
        },
        b"Underline" => stroked(
            each(&|p, q| {
                p.move_to((q.x0, q.y0 + 1.3));
                p.line_to((q.x1, q.y0 + 1.3));
            }),
            0.571,
        ),
        b"StrikeOut" => stroked(
            each(&|p, q| {
                p.move_to((q.x0, (q.y0 + q.y1) / 2.0));
                p.line_to((q.x1, (q.y0 + q.y1) / 2.0));
            }),
            1.0,
        ),
        b"Squiggly" => stroked(
            each(&|p, q| {
                let dy = q.height() / 6.0;
                let (mut x, mut up) = (q.x0, true);
                p.move_to((x, q.y0 + dy));
                while x < q.x1 {
                    x += 2.0;
                    up = !up;
                    p.line_to((x, q.y0 + if up { dy } else { 0.0 }));
                }
            }),
            1.0,
        ),
        b"Ink" => {
            let mut path = BezPath::new();
            for list in d.get::<Array<'_>>(b"InkList")?.iter::<Array<'_>>() {
                path.extend(polyline(&list.iter::<f64>().collect::<Vec<_>>(), false));
            }
            stroked(path, drawn)
        }
        b"Line" => stroked(polyline(&numbers(d, b"L").filter(|l| l.len() == 4)?, false), drawn),
        b"PolyLine" | b"Polygon" => {
            let path = polyline(&numbers(d, b"Vertices")?, kind == b"Polygon");
            Look { fill: inside.map(|c| (c, path.clone())), ..stroked(path, drawn) }
        }
        b"Square" | b"Circle" => {
            let r = rect.inset(-width / 2.0);
            let path = if kind == b"Square" {
                r.to_path(0.1)
            } else {
                let unit = Circle::new((0.0, 0.0), 1.0).to_path(1e-3);
                Affine::translate(r.center().to_vec2()) * Affine::scale_non_uniform(r.width() / 2.0, r.height() / 2.0) * unit
            };
            Look { fill: inside.map(|c| (c, path.clone())), stroke: (width > 0.0).then_some((line, path, width)), multiply: false }
        }
        _ => return None,
    })
}

/// Draws `page`'s annotations without an appearance over what `ctx` holds (the paper included, so
/// a highlight multiplies onto it); `transform` maps the page's user space to `ctx`'s pixels.
/// `Err` names one that only pdf.js can draw (a text note written on the page: `/FreeText`).
pub(crate) fn draw(page: &Page<'_>, ctx: &mut RenderContext, transform: Affine) -> Result<(), String> {
    let Some(annots) = page.raw().get::<Array<'_>>(b"Annots") else {
        return Ok(());
    };
    ctx.set_transform(transform);
    ctx.push_clip_rect(&page.intersected_crop_box().to_kurbo());
    let mut left = Ok(());
    for d in annots.iter::<Dict<'_>>() {
        if d.contains_key(b"AP") || d.get::<u32>(b"F").unwrap_or(0) & NOT_SHOWN != 0 {
            continue;
        }
        let Some(kind) = d.get::<Name<'_>>(b"Subtype") else {
            continue;
        };
        if &*kind == b"FreeText" && d.contains_key(b"Contents") {
            left = Err("annotation without appearance: FreeText".into());
            continue;
        }
        let Some(l) = look(&d, &kind) else {
            continue;
        };
        let alpha = d.get::<f64>(b"CA").unwrap_or(1.0).clamp(0.0, 1.0) as f32;
        let paint = |[r, g, b]: [f32; 3]| AlphaColor::<Srgb>::new([r, g, b, alpha]);
        ctx.set_blend_mode(BlendMode::new(if l.multiply { Mix::Multiply } else { Mix::Normal }, Compose::SrcOver));
        if let Some((c, path)) = &l.fill {
            ctx.set_paint(paint(*c));
            ctx.fill_path(path);
        }
        if let Some((c, path, width)) = &l.stroke {
            ctx.set_paint(paint(*c));
            // A PDF line's ends are flat and its corners pointed unless it says otherwise.
            ctx.set_stroke(Stroke::new(*width).with_caps(Cap::Butt).with_join(Join::Miter).with_miter_limit(10.0));
            ctx.stroke_path(path);
        }
    }
    ctx.set_blend_mode(BlendMode::default());
    ctx.pop_clip();
    left
}
