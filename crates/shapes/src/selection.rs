pub use ink::RectBounds;
use ink::{catmull_rom_beziers, flatten_beziers, inside_polygon, stroke_bounds, stroke_geometry};
use model::{NotePage, Point, ShapeKind, Stroke};
use nib::geometry::XY;

/// Rendered-geometry helper for accurate selection.
/// - For shapes: uses `s.points`, flattening curves with Catmull-Rom beziers.
/// - For handwriting: uses `stroke_geometry(s).pts` (matches rendered ink, ignores un-inked lift points).
pub fn rendered_stroke_points(s: &Stroke) -> Vec<XY> {
    if s.shape_kind == Some(ShapeKind::Curve) {
        let pts_xy: Vec<XY> = s.points.iter().map(|p| XY { x: p.x, y: p.y }).collect();
        let is_closed = s.closed.unwrap_or(false) && pts_xy.len() > 2;
        let beziers = catmull_rom_beziers(&pts_xy, is_closed);
        flatten_beziers(&beziers, 2.0)
    } else if !s.is_shape.unwrap_or(false) {
        let g = stroke_geometry(s);
        g.pts.into_iter().map(|p| XY { x: p.x, y: p.y }).collect()
    } else {
        s.points.iter().map(|p| XY { x: p.x, y: p.y }).collect()
    }
}

/// Tests whether a line segment from a to b intersects an axis-aligned bounding box (Liang-Barsky algorithm).
pub fn segment_intersects_aabb(a: XY, b: XY, rect: &RectBounds) -> bool {
    // If either endpoint is inside the rect, it intersects
    if a.x >= rect.min_x && a.x <= rect.max_x && a.y >= rect.min_y && a.y <= rect.max_y {
        return true;
    }
    if b.x >= rect.min_x && b.x <= rect.max_x && b.y >= rect.min_y && b.y <= rect.max_y {
        return true;
    }

    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let mut t0 = 0.0;
    let mut t1 = 1.0;

    let checks = [
        (-dx, a.x - rect.min_x),
        (dx, rect.max_x - a.x),
        (-dy, a.y - rect.min_y),
        (dy, rect.max_y - a.y),
    ];

    for (p, q) in checks {
        if p == 0.0 {
            if q < 0.0 {
                return false;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                if r > t1 {
                    return false;
                }
                if r > t0 {
                    t0 = r;
                }
            } else {
                if r < t0 {
                    return false;
                }
                if r < t1 {
                    t1 = r;
                }
            }
        }
    }
    t0 <= t1
}

fn cross(o: XY, a: XY, b: XY) -> f64 {
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
}

fn segments_meet(a: XY, b: XY, c: XY, d: XY) -> bool {
    if a.x.max(b.x) < c.x.min(d.x) || c.x.max(d.x) < a.x.min(b.x) {
        return false;
    }
    if a.y.max(b.y) < c.y.min(d.y) || c.y.max(d.y) < a.y.min(b.y) {
        return false;
    }
    let d1 = cross(c, d, a);
    let d2 = cross(c, d, b);
    let d3 = cross(a, b, c);
    let d4 = cross(a, b, d);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
    {
        return true;
    }
    let on = |p: XY, q: XY, r: XY| {
        cross(p, q, r).abs() < 1e-9
            && p.x.min(q.x) <= r.x
            && r.x <= p.x.max(q.x)
            && p.y.min(q.y) <= r.y
            && r.y <= p.y.max(q.y)
    };
    on(c, d, a) || on(c, d, b) || on(a, b, c) || on(a, b, d)
}

/// Tests whether stroke `s` touches or is inside `rect`.
fn stroke_touches_rect(s: &Stroke, rect: &RectBounds) -> bool {
    let b = stroke_bounds(s);
    // Two-stage AABB culling: fast reject if stroke bounding box doesn't touch rect
    if b.max_x < rect.min_x || b.min_x > rect.max_x || b.max_y < rect.min_y || b.min_y > rect.max_y
    {
        return false;
    }

    let pts = rendered_stroke_points(s);
    if pts.is_empty() {
        return false;
    }

    // 1. Any vertex inside rect
    for p in &pts {
        if p.x >= rect.min_x && p.x <= rect.max_x && p.y >= rect.min_y && p.y <= rect.max_y {
            return true;
        }
    }

    // 2. Any segment intersects rect (Liang-Barsky)
    let n = pts.len();
    let closed = s.closed.unwrap_or(false) && n > 2;
    let seg_count = if closed { n } else { n.saturating_sub(1) };
    for i in 0..seg_count {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        if segment_intersects_aabb(a, b, rect) {
            return true;
        }
    }

    // 3. For closed filled shapes or fill_only: rect overlaps the polygon interior
    let is_filled = (closed
        && s.fill.is_some()
        && s.fill != Some(model::FillType::None)
        && s.fill != Some(model::FillType::Hole))
        || s.fill_only == Some(true);
    if is_filled && n > 2 {
        let center_x = (rect.min_x + rect.max_x) * 0.5;
        let center_y = (rect.min_y + rect.max_y) * 0.5;
        if inside_polygon(center_x, center_y, &pts) {
            return true;
        }
    }

    false
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub fn text_height(t: &model::TextBlock) -> f64 {
    let pad = t.padding.unwrap_or([0.0, 0.0]);
    let chars_per_line = ((t.width - 2.0 * pad[0]) / (t.font_size * 0.5)).max(8.0);
    let lines: usize = t
        .text
        .split('\n')
        // The page counts a line's length in UTF-16 code units (JS `length`), not bytes.
        .map(|l| (l.encode_utf16().count() as f64 / chars_per_line).ceil().max(1.0) as usize)
        .sum();
    let line_height = t.line_height.unwrap_or(1.35);
    let calculated = (lines as f64) * t.font_size * line_height + 2.0 * pad[1];
    calculated.max(t.height.unwrap_or(0.0))
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSelection {
    pub page_id: String,
    pub stroke_ids: Vec<String>,
    pub latex_ids: Vec<String>,
    pub text_ids: Vec<String>,
    pub image_ids: Vec<String>,
    pub bounds: Option<RectBounds>,
}

pub fn box_corners(x: f64, y: f64, w: f64, h: f64, deg: f64) -> [XY; 4] {
    let cx = x + w * 0.5;
    let cy = y + h * 0.5;
    let rad = deg.to_radians();
    let c = rad.cos();
    let s = rad.sin();
    let hw = w * 0.5;
    let hh = h * 0.5;
    let offsets = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)];
    let mut out = [XY { x: 0.0, y: 0.0 }; 4];
    for (i, (u, v)) in offsets.iter().enumerate() {
        out[i] = XY {
            x: cx + u * c - v * s,
            y: cy + u * s + v * c,
        };
    }
    out
}

pub fn box_touches_rect(corners: &[XY; 4], rect: &RectBounds) -> bool {
    for p in corners {
        if p.x >= rect.min_x && p.x <= rect.max_x && p.y >= rect.min_y && p.y <= rect.max_y {
            return true;
        }
    }
    for i in 0..4 {
        let a = corners[i];
        let b = corners[(i + 1) % 4];
        if segment_intersects_aabb(a, b, rect) {
            return true;
        }
    }
    let center_x = (rect.min_x + rect.max_x) * 0.5;
    let center_y = (rect.min_y + rect.max_y) * 0.5;
    if inside_polygon(center_x, center_y, corners) {
        return true;
    }
    false
}

pub fn box_touches_lasso(corners: &[XY; 4], lasso: &[XY], lasso_rect: &RectBounds) -> bool {
    for p in corners {
        if p.x >= lasso_rect.min_x
            && p.x <= lasso_rect.max_x
            && p.y >= lasso_rect.min_y
            && p.y <= lasso_rect.max_y
            && inside_polygon(p.x, p.y, lasso)
        {
            return true;
        }
    }
    for i in 0..4 {
        let a = corners[i];
        let b = corners[(i + 1) % 4];
        if a.x.max(b.x) < lasso_rect.min_x
            || a.x.min(b.x) > lasso_rect.max_x
            || a.y.max(b.y) < lasso_rect.min_y
            || a.y.min(b.y) > lasso_rect.max_y
        {
            continue;
        }
        for j in 0..lasso.len() {
            if segments_meet(a, b, lasso[j], lasso[(j + 1) % lasso.len()]) {
                return true;
            }
        }
    }
    if !lasso.is_empty() && inside_polygon(lasso[0].x, lasso[0].y, corners) {
        return true;
    }
    false
}

/// Select strokes and blocks intersecting or enclosed by a rectangular selection bounds.
pub fn rect_select_page(rect: RectBounds, page: &NotePage) -> PageSelection {
    let norm_rect = RectBounds {
        min_x: rect.min_x.min(rect.max_x),
        min_y: rect.min_y.min(rect.max_y),
        max_x: rect.min_x.max(rect.max_x),
        max_y: rect.min_y.max(rect.max_y),
    };
    let mut stroke_ids = Vec::new();
    for s in &page.strokes {
        if stroke_touches_rect(s, &norm_rect) {
            stroke_ids.push(s.id.clone());
        }
    }
    let mut latex_ids = Vec::new();
    for b in &page.latex_blocks {
        let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
        if box_touches_rect(&cs, &norm_rect) {
            latex_ids.push(b.id.clone());
        }
    }
    let mut text_ids = Vec::new();
    if let Some(text_blocks) = &page.text_blocks {
        for b in text_blocks {
            let h = text_height(b);
            let cs = box_corners(b.x, b.y, b.width, h, b.rotation.unwrap_or(0.0));
            if box_touches_rect(&cs, &norm_rect) {
                text_ids.push(b.id.clone());
            }
        }
    }
    let mut image_ids = Vec::new();
    if let Some(image_blocks) = &page.image_blocks {
        for b in image_blocks {
            let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
            if box_touches_rect(&cs, &norm_rect) {
                image_ids.push(b.id.clone());
            }
        }
    }

    let mut all_ids = Vec::new();
    all_ids.extend(stroke_ids.clone());
    all_ids.extend(latex_ids.clone());
    all_ids.extend(text_ids.clone());
    all_ids.extend(image_ids.clone());
    let bounds = selection_bounds(page, &all_ids);

    PageSelection {
        page_id: page.id.clone(),
        stroke_ids,
        latex_ids,
        text_ids,
        image_ids,
        bounds,
    }
}

/// Select strokes intersecting or enclosed by a rectangular selection bounds.
pub fn rect_select_strokes(rect: RectBounds, page: &NotePage) -> Vec<String> {
    rect_select_page(rect, page).stroke_ids
}

/// Tests whether stroke `s` touches or intersects the lasso polygon.
fn stroke_touches_lasso(s: &Stroke, lasso: &[XY], lasso_rect: &RectBounds) -> bool {
    let b = stroke_bounds(s);
    // Two-stage AABB culling
    if b.max_x < lasso_rect.min_x
        || b.min_x > lasso_rect.max_x
        || b.max_y < lasso_rect.min_y
        || b.min_y > lasso_rect.max_y
    {
        return false;
    }

    let pts = rendered_stroke_points(s);
    if pts.is_empty() {
        return false;
    }

    // Check if any point is inside lasso
    for p in &pts {
        if p.x >= lasso_rect.min_x
            && p.x <= lasso_rect.max_x
            && p.y >= lasso_rect.min_y
            && p.y <= lasso_rect.max_y
            && inside_polygon(p.x, p.y, lasso)
        {
            return true;
        }
    }

    // Check if any segment of the stroke intersects any segment of the lasso
    let n = pts.len();
    let closed = s.closed.unwrap_or(false) && n > 2;
    let seg_count = if closed { n } else { n.saturating_sub(1) };
    for i in 0..seg_count {
        let a = pts[i];
        let b = pts[(i + 1) % n];
        if a.x.max(b.x) < lasso_rect.min_x
            || a.x.min(b.x) > lasso_rect.max_x
            || a.y.max(b.y) < lasso_rect.min_y
            || a.y.min(b.y) > lasso_rect.max_y
        {
            continue;
        }
        for j in 0..lasso.len() {
            if segments_meet(a, b, lasso[j], lasso[(j + 1) % lasso.len()]) {
                return true;
            }
        }
    }

    // Closed filled shapes: lasso drawn entirely inside polygon interior
    let is_filled = (closed
        && s.fill.is_some()
        && s.fill != Some(model::FillType::None)
        && s.fill != Some(model::FillType::Hole))
        || s.fill_only == Some(true);
    if is_filled && n > 2 && inside_polygon(lasso[0].x, lasso[0].y, &pts) {
        return true;
    }

    false
}

/// Tests whether points in a candidate stroke touch or are enclosed by the lasso.
/// Replaces the overly-strict `.all(...)` condition so crossing lines and partial
/// enclosures are selected reliably.
pub fn points_in_lasso(lasso: &[XY], item_points: &[Point]) -> bool {
    if lasso.len() < 3 || item_points.is_empty() {
        return false;
    }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in lasso {
        if p.x < min_x {
            min_x = p.x;
        }
        if p.y < min_y {
            min_y = p.y;
        }
        if p.x > max_x {
            max_x = p.x;
        }
        if p.y > max_y {
            max_y = p.y;
        }
    }
    let lasso_rect = RectBounds {
        min_x,
        min_y,
        max_x,
        max_y,
    };

    let mut inside_count = 0;
    for p in item_points {
        if p.x >= min_x
            && p.x <= max_x
            && p.y >= min_y
            && p.y <= max_y
            && inside_polygon(p.x, p.y, lasso)
        {
            inside_count += 1;
        }
    }
    if inside_count > 0 {
        return true;
    }

    // Check segment intersections
    let n = item_points.len();
    for i in 1..n {
        let a = XY {
            x: item_points[i - 1].x,
            y: item_points[i - 1].y,
        };
        let b = XY {
            x: item_points[i].x,
            y: item_points[i].y,
        };
        if a.x.max(b.x) < lasso_rect.min_x
            || a.x.min(b.x) > lasso_rect.max_x
            || a.y.max(b.y) < lasso_rect.min_y
            || a.y.min(b.y) > lasso_rect.max_y
        {
            continue;
        }
        for j in 0..lasso.len() {
            if segments_meet(a, b, lasso[j], lasso[(j + 1) % lasso.len()]) {
                return true;
            }
        }
    }
    false
}

/// Select strokes and blocks intersecting or enclosed by a freeform lasso polygon.
pub fn lasso_select_page(lasso: &[XY], page: &NotePage) -> PageSelection {
    let mut poly: Vec<XY> = Vec::with_capacity(lasso.len());
    for p in lasso {
        let keep = match poly.last() {
            None => true,
            Some(last) => (p.x - last.x).hypot(p.y - last.y) >= 2.0,
        };
        if keep {
            poly.push(*p);
        }
    }
    if poly.len() < 2 {
        return PageSelection {
            page_id: page.id.clone(),
            ..Default::default()
        };
    }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in &poly {
        if p.x < min_x {
            min_x = p.x;
        }
        if p.y < min_y {
            min_y = p.y;
        }
        if p.x > max_x {
            max_x = p.x;
        }
        if p.y > max_y {
            max_y = p.y;
        }
    }
    let lasso_rect = RectBounds {
        min_x,
        min_y,
        max_x,
        max_y,
    };

    let mut stroke_ids = Vec::new();
    for s in &page.strokes {
        if stroke_touches_lasso(s, &poly, &lasso_rect) {
            stroke_ids.push(s.id.clone());
        }
    }
    let mut latex_ids = Vec::new();
    for b in &page.latex_blocks {
        let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
        if box_touches_lasso(&cs, &poly, &lasso_rect) {
            latex_ids.push(b.id.clone());
        }
    }
    let mut text_ids = Vec::new();
    if let Some(text_blocks) = &page.text_blocks {
        for b in text_blocks {
            let h = text_height(b);
            let cs = box_corners(b.x, b.y, b.width, h, b.rotation.unwrap_or(0.0));
            if box_touches_lasso(&cs, &poly, &lasso_rect) {
                text_ids.push(b.id.clone());
            }
        }
    }
    let mut image_ids = Vec::new();
    if let Some(image_blocks) = &page.image_blocks {
        for b in image_blocks {
            let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
            if box_touches_lasso(&cs, &poly, &lasso_rect) {
                image_ids.push(b.id.clone());
            }
        }
    }

    let mut all_ids = Vec::new();
    all_ids.extend(stroke_ids.clone());
    all_ids.extend(latex_ids.clone());
    all_ids.extend(text_ids.clone());
    all_ids.extend(image_ids.clone());
    let bounds = selection_bounds(page, &all_ids);

    PageSelection {
        page_id: page.id.clone(),
        stroke_ids,
        latex_ids,
        text_ids,
        image_ids,
        bounds,
    }
}

/// Select strokes intersecting or enclosed by a freeform lasso polygon.
pub fn lasso_select_strokes(lasso: &[XY], page: &NotePage) -> Vec<String> {
    lasso_select_page(lasso, page).stroke_ids
}

/// Tight bounding box of selected strokes and blocks on a page.
pub fn selection_bounds(page: &NotePage, ids: &[String]) -> Option<RectBounds> {
    if ids.is_empty() {
        return None;
    }
    let id_set: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut found = false;

    for s in &page.strokes {
        if id_set.contains(s.id.as_str()) {
            let b = stroke_bounds(s);
            if b.min_x < min_x {
                min_x = b.min_x;
            }
            if b.min_y < min_y {
                min_y = b.min_y;
            }
            if b.max_x > max_x {
                max_x = b.max_x;
            }
            if b.max_y > max_y {
                max_y = b.max_y;
            }
            found = true;
        }
    }

    for b in &page.latex_blocks {
        if id_set.contains(b.id.as_str()) {
            let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
            for c in &cs {
                if c.x < min_x {
                    min_x = c.x;
                }
                if c.y < min_y {
                    min_y = c.y;
                }
                if c.x > max_x {
                    max_x = c.x;
                }
                if c.y > max_y {
                    max_y = c.y;
                }
            }
            found = true;
        }
    }

    if let Some(text_blocks) = &page.text_blocks {
        for b in text_blocks {
            if id_set.contains(b.id.as_str()) {
                let h = text_height(b);
                let cs = box_corners(b.x, b.y, b.width, h, b.rotation.unwrap_or(0.0));
                for c in &cs {
                    if c.x < min_x {
                        min_x = c.x;
                    }
                    if c.y < min_y {
                        min_y = c.y;
                    }
                    if c.x > max_x {
                        max_x = c.x;
                    }
                    if c.y > max_y {
                        max_y = c.y;
                    }
                }
                found = true;
            }
        }
    }

    if let Some(image_blocks) = &page.image_blocks {
        for b in image_blocks {
            if id_set.contains(b.id.as_str()) {
                let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
                for c in &cs {
                    if c.x < min_x {
                        min_x = c.x;
                    }
                    if c.y < min_y {
                        min_y = c.y;
                    }
                    if c.x > max_x {
                        max_x = c.x;
                    }
                    if c.y > max_y {
                        max_y = c.y;
                    }
                }
                found = true;
            }
        }
    }

    if found {
        Some(RectBounds {
            min_x,
            min_y,
            max_x,
            max_y,
        })
    } else {
        None
    }
}

/// Scales, rotates, and translates a stroke.
/// Promotes `ShapeKind::Circle` to `ShapeKind::Ellipse` under non-uniform scaling (`scale_x != scale_y`).
pub fn transform_stroke(
    s: &mut Stroke,
    dx: f64,
    dy: f64,
    scale_x: f64,
    scale_y: f64,
    rotation_rad: f64,
    origin: XY,
) {
    if s.shape_kind == Some(ShapeKind::Circle) && (scale_x - scale_y).abs() > 1e-4 {
        s.shape_kind = Some(ShapeKind::Ellipse);
    }
    transform_points(
        &mut s.points,
        dx,
        dy,
        scale_x,
        scale_y,
        rotation_rad,
        origin,
    );
}

pub fn transform_points(
    points: &mut [Point],
    dx: f64,
    dy: f64,
    scale_x: f64,
    scale_y: f64,
    rotation_rad: f64,
    origin: XY,
) {
    let cos_r = rotation_rad.cos();
    let sin_r = rotation_rad.sin();
    for p in points {
        let rx = (p.x - origin.x) * scale_x;
        let ry = (p.y - origin.y) * scale_y;
        let x_rot = rx * cos_r - ry * sin_r;
        let y_rot = rx * sin_r + ry * cos_r;
        p.x = origin.x + x_rot + dx;
        p.y = origin.y + y_rot + dy;
    }
}

/// Applies transformation across all selected strokes and blocks on a page.
pub fn transform_page_items(
    page: &mut NotePage,
    ids: &[String],
    dx: f64,
    dy: f64,
    scale_x: f64,
    scale_y: f64,
    rotation_rad: f64,
    origin: XY,
) {
    let id_set: std::collections::HashSet<&str> = ids.iter().map(|s| s.as_str()).collect();
    for s in &mut page.strokes {
        if id_set.contains(s.id.as_str()) {
            transform_stroke(s, dx, dy, scale_x, scale_y, rotation_rad, origin);
        }
    }
    let cos_r = rotation_rad.cos();
    let sin_r = rotation_rad.sin();
    let transform_box =
        |x: &mut f64, y: &mut f64, w: &mut f64, h: &mut f64, rot: &mut Option<f64>| {
            let cx = *x + *w * 0.5;
            let cy = *y + *h * 0.5;
            let rcx = (cx - origin.x) * scale_x;
            let rcy = (cy - origin.y) * scale_y;
            let new_cx = origin.x + (rcx * cos_r - rcy * sin_r) + dx;
            let new_cy = origin.y + (rcx * sin_r + rcy * cos_r) + dy;
            *w *= scale_x.abs();
            *h *= scale_y.abs();
            *x = new_cx - *w * 0.5;
            *y = new_cy - *h * 0.5;
            let cur_deg = rot.unwrap_or(0.0);
            *rot = Some(cur_deg + rotation_rad.to_degrees());
        };

    for b in &mut page.latex_blocks {
        if id_set.contains(b.id.as_str()) {
            transform_box(
                &mut b.x,
                &mut b.y,
                &mut b.width,
                &mut b.height,
                &mut b.rotation,
            );
        }
    }
    if let Some(text_blocks) = &mut page.text_blocks {
        for b in text_blocks {
            if id_set.contains(b.id.as_str()) {
                let mut h = b.height.unwrap_or(b.font_size * 1.4);
                transform_box(&mut b.x, &mut b.y, &mut b.width, &mut h, &mut b.rotation);
                b.height = Some(h);
            }
        }
    }
    if let Some(image_blocks) = &mut page.image_blocks {
        for b in image_blocks {
            if id_set.contains(b.id.as_str()) {
                transform_box(
                    &mut b.x,
                    &mut b.y,
                    &mut b.width,
                    &mut b.height,
                    &mut b.rotation,
                );
            }
        }
    }
}

pub fn compute_bounds(
    page: &NotePage,
    stroke_ids: &[String],
    latex_ids: &[String],
    text_ids: &[String],
    image_ids: &[String],
    pad: f64,
) -> Option<Rect> {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;

    let mut add = |x0: f64, y0: f64, x1: f64, y1: f64| {
        if x0 < min_x {
            min_x = x0;
        }
        if y0 < min_y {
            min_y = y0;
        }
        if x1 > max_x {
            max_x = x1;
        }
        if y1 > max_y {
            max_y = y1;
        }
    };

    let stroke_set: std::collections::HashSet<&str> =
        stroke_ids.iter().map(|s| s.as_str()).collect();
    for s in &page.strokes {
        if stroke_set.contains(s.id.as_str()) {
            let b = ink::stroke_bounds(s);
            add(b.min_x, b.min_y, b.max_x, b.max_y);
        }
    }

    let latex_set: std::collections::HashSet<&str> = latex_ids.iter().map(|s| s.as_str()).collect();
    for b in &page.latex_blocks {
        if latex_set.contains(b.id.as_str()) {
            let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
            for c in &cs {
                add(c.x, c.y, c.x, c.y);
            }
        }
    }

    if let Some(text_blocks) = &page.text_blocks {
        let text_set: std::collections::HashSet<&str> =
            text_ids.iter().map(|s| s.as_str()).collect();
        for b in text_blocks {
            if text_set.contains(b.id.as_str()) {
                let h = text_height(b);
                let cs = box_corners(b.x, b.y, b.width, h, b.rotation.unwrap_or(0.0));
                for c in &cs {
                    add(c.x, c.y, c.x, c.y);
                }
            }
        }
    }

    if let Some(image_blocks) = &page.image_blocks {
        let img_set: std::collections::HashSet<&str> =
            image_ids.iter().map(|s| s.as_str()).collect();
        for b in image_blocks {
            if img_set.contains(b.id.as_str()) {
                let cs = box_corners(b.x, b.y, b.width, b.height, b.rotation.unwrap_or(0.0));
                for c in &cs {
                    add(c.x, c.y, c.x, c.y);
                }
            }
        }
    }

    if min_x.is_finite() {
        Some(Rect {
            x: min_x - pad,
            y: min_y - pad,
            width: max_x - min_x + pad * 2.0,
            height: max_y - min_y + pad * 2.0,
        })
    } else {
        None
    }
}

pub fn norm_deg(a: f64) -> f64 {
    let mut d = (((a + 180.0) % 360.0 + 360.0) % 360.0) - 180.0;
    if (d - -180.0).abs() < 1e-9 {
        d = 180.0;
    }
    // JS Math.round (halves up, -12.345 -> -12.34): f64::round takes halves away from zero.
    (d * 100.0 + 0.5).floor() / 100.0
}

pub fn transform_selection(
    page: &NotePage,
    stroke_ids: &[String],
    latex_ids: &[String],
    text_ids: &[String],
    image_ids: &[String],
    bounds: Rect,
    dx: f64,
    dy: f64,
    factor: f64,
    rot: f64,
    fy_opt: Option<f64>,
) -> NotePage {
    let fx = factor;
    let fy = fy_opt.unwrap_or(factor);
    let ox = bounds.x;
    let oy = bounds.y;
    let cx = ox + (bounds.width * fx) * 0.5 + dx;
    let cy = oy + (bounds.height * fy) * 0.5 + dy;
    let r = rot.to_radians();
    let c = r.cos();
    let s = r.sin();

    let transform_pt = |x: f64, y: f64| -> XY {
        let big_x = ox + (x - ox) * fx + dx;
        let big_y = oy + (y - oy) * fy + dy;
        if rot.abs() < 1e-9 {
            XY { x: big_x, y: big_y }
        } else {
            let u = big_x - cx;
            let v = big_y - cy;
            XY {
                x: cx + u * c - v * s,
                y: cy + u * s + v * c,
            }
        }
    };

    let turned = |deg: Option<f64>| -> Option<f64> {
        if rot.abs() > 1e-9 {
            Some(norm_deg(deg.unwrap_or(0.0) + rot))
        } else {
            deg
        }
    };

    let transform_box = |bx: f64,
                         by: f64,
                         w: f64,
                         h: f64,
                         nw: f64,
                         nh: f64,
                         rot_deg: Option<f64>|
     -> (f64, f64, Option<f64>) {
        let center = transform_pt(bx + w * 0.5, by + h * 0.5);
        (center.x - nw * 0.5, center.y - nh * 0.5, turned(rot_deg))
    };

    let stroke_set: std::collections::HashSet<&str> =
        stroke_ids.iter().map(|s| s.as_str()).collect();
    let latex_set: std::collections::HashSet<&str> = latex_ids.iter().map(|s| s.as_str()).collect();
    let text_set: std::collections::HashSet<&str> = text_ids.iter().map(|s| s.as_str()).collect();
    let image_set: std::collections::HashSet<&str> = image_ids.iter().map(|s| s.as_str()).collect();

    let ink_scale = (fx * fy).sqrt();

    let mut out_page = page.clone();

    out_page.strokes = page
        .strokes
        .iter()
        .map(|st| {
            if !stroke_set.contains(st.id.as_str()) {
                return st.clone();
            }
            let mut out = st.clone();
            if (ink_scale - 1.0).abs() > 1e-9 {
                out.width *= ink_scale.sqrt();
            }
            out.points = st
                .points
                .iter()
                .map(|p| {
                    let transformed = transform_pt(p.x, p.y);
                    let mut pt = p.clone();
                    pt.x = transformed.x;
                    pt.y = transformed.y;
                    pt
                })
                .collect();
            if st.shape_kind == Some(model::ShapeKind::Circle) && (fx - fy).abs() > 1e-4 {
                out.shape_kind = Some(model::ShapeKind::Ellipse);
            }
            out.rotation = turned(st.rotation);
            out
        })
        .collect();

    out_page.latex_blocks = page
        .latex_blocks
        .iter()
        .map(|b| {
            if !latex_set.contains(b.id.as_str()) {
                return b.clone();
            }
            let nw = b.width * fx;
            let nh = b.height * fy;
            let (nx, ny, nrot) = transform_box(b.x, b.y, b.width, b.height, nw, nh, b.rotation);
            let mut out = b.clone();
            out.x = nx;
            out.y = ny;
            out.width = nw;
            out.height = nh;
            out.scale = Some(b.scale.unwrap_or(1.0) * fy);
            if (fx - fy).abs() > 1e-9 {
                out.stretch_x = Some(b.stretch_x.unwrap_or(1.0) * (fx / fy));
            }
            out.rotation = nrot;
            out
        })
        .collect();

    if let Some(text_blocks) = &page.text_blocks {
        out_page.text_blocks = Some(
            text_blocks
                .iter()
                .map(|t| {
                    if !text_set.contains(t.id.as_str()) {
                        return t.clone();
                    }
                    let th = text_height(t);
                    let nw = t.width * fx;
                    let nh = th * fy;
                    let (nx, ny, nrot) = transform_box(t.x, t.y, t.width, th, nw, nh, t.rotation);
                    let mut out = t.clone();
                    out.x = nx;
                    out.y = ny;
                    out.width = nw;
                    if (fx - fy).abs() < 1e-9 {
                        out.font_size *= fx;
                        if let Some(h) = t.height {
                            out.height = Some(h * fx);
                        }
                    } else {
                        out.height = Some(nh);
                    }
                    out.rotation = nrot;
                    out
                })
                .collect(),
        );
    }

    if let Some(image_blocks) = &page.image_blocks {
        out_page.image_blocks = Some(
            image_blocks
                .iter()
                .map(|im| {
                    if !image_set.contains(im.id.as_str()) {
                        return im.clone();
                    }
                    let nw = im.width * fx;
                    let nh = im.height * fy;
                    let (nx, ny, nrot) =
                        transform_box(im.x, im.y, im.width, im.height, nw, nh, im.rotation);
                    let mut out = im.clone();
                    out.x = nx;
                    out.y = ny;
                    out.width = nw;
                    out.height = nh;
                    out.rotation = nrot;
                    out
                })
                .collect(),
        );
    }

    out_page
}

#[cfg(test)]
mod js_parity {
    use super::*;

    #[test]
    fn angles_and_text_heights_as_the_page_computes_them() {
        // normDeg rounds as Math.round: a half goes up, also below zero.
        // (-0.125 x 100 is exactly -12.5: Math.round gives -12, f64::round -13.)
        assert_eq!(norm_deg(-0.125), -0.12);
        assert_eq!(norm_deg(0.125), 0.13);
        assert_eq!(norm_deg(-180.0), 180.0);
        // textHeight counts UTF-16 units: 20 'é' are 20 (40 bytes), one line at 8 a line... 3.
        let t = model::TextBlock {
            id: "t".into(), x: 0.0, y: 0.0, width: 80.0, height: None, text: "é".repeat(20), font_size: 10.0,
            color: "#000".into(), bold: None, italic: None, underline: None, font_family: None, align: None,
            line_height: Some(1.0), strike: None, spans: None, paras: None, background: None, radius: None,
            padding: None, rotation: None, created_at: 0.0,
        };
        // 16 characters a line: 2 lines of 10 px.
        assert_eq!(text_height(&t), 20.0);
    }
}
