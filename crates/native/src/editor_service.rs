//! Pure-Rust interactive canvas editor & tool controller (`editorConfig`, `editorTouch`, `editorKey`, `editorState`).
//!
//! Unifies `document_service`, `viewport_service`, `canvas_service`, `remote_service`, `live`, `ink`,
//! `shapes`, and (with `feature = "text"`) `text` so the entire pen / highlighter / eraser / lasso /
//! shape / laser / selection / text editing loop executes natively on GPU + Rust state with zero
//! WebKit or TypeScript dependency in the pointer or render path.

use crate::live::{Live, LiveParams};
use crate::{canvas_service, document_service, math_service, remote_service, store_service, viewport_service};
use canvas::host::DragTransform;
#[cfg(feature = "text")]
use canvas::overlay::CaretOverlay;
use canvas::overlay::{
    EraserOverlay, GuideLineOverlay, HandleOverlay, LaserOverlay, LassoOverlay, RectOverlay,
    SnapDotOverlay,
};
use canvas::{ImageItem, OpsLayer, OverlaySpec, Scene};
#[cfg(feature = "text")]
use model::TextBlock;
use model::{FillType, LineStyle, PenStyle, Point, Stroke};
use nib::geometry::XY;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use shapes::draw_tool::{DrawOptions, DrawPen};
use shapes::edit::{angle_snap, drag_handle, shape_handles, ShapeHandle};
use shapes::selection::{
    compute_bounds, lasso_select_page, transform_selection, PageSelection, Rect,
};
use shapes::smart_pen::{build_snap_cache, find_snap_kind, ShapeMode};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

static EDITOR: Mutex<Option<EditorState>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn gen_id(prefix: &str) -> String {
    let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_rs_{n:x}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolKind {
    Pen,
    Highlighter,
    Eraser,
    Lasso,
    Shape,
    Laser,
    Text,
    Hand,
}

impl Default for ToolKind {
    fn default() -> Self {
        Self::Pen
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorConfig {
    pub tool: ToolKind,
    pub color: String,
    pub width: f64,
    pub opacity: f64,
    pub pen_style: PenStyle,
    pub eraser_mode: String,
    pub eraser_radius: f64,
    pub shape_mode: ShapeMode,
    pub shape_fill: FillType,
    pub shape_arrow: bool,
    pub line_style: LineStyle,
    pub snap: bool,
    pub grid: Option<f64>,
    pub active_page: Option<String>,
    pub fonts: HashMap<String, String>,
}

impl Default for EditorConfig {
    fn default() -> Self {
        Self {
            tool: ToolKind::Pen,
            color: "#1E293B".into(),
            width: 2.2,
            opacity: 1.0,
            pen_style: PenStyle::Fountain,
            eraser_mode: "partial".into(),
            eraser_radius: 12.0,
            shape_mode: ShapeMode::Curve,
            shape_fill: FillType::None,
            shape_arrow: false,
            line_style: LineStyle::Solid,
            snap: true,
            grid: None,
            active_page: None,
            fonts: HashMap::new(),
        }
    }
}

#[derive(Clone, Debug)]
struct ActiveSelection {
    page_id: String,
    stroke_ids: Vec<String>,
    latex_ids: Vec<String>,
    text_ids: Vec<String>,
    image_ids: Vec<String>,
    bounds: Rect,
    shape_handles: Option<(String, Vec<ShapeHandle>)>,
}

#[derive(Clone, Copy, Debug)]
enum DragKind {
    Move { start: [f64; 2] },
    Resize { corner: usize, anchor: [f64; 2], start: [f64; 2] },
    Rotate { center: [f64; 2], start_angle: f64 },
    ShapeHandle { index: usize },
}

#[cfg(feature = "text")]
#[derive(Clone, Debug)]
struct ActiveText {
    page_id: String,
    id: String,
    anchor: usize,
    focus: usize,
    goal_x: Option<f32>,
}

enum ActiveGesture {
    Ink {
        page_id: String,
        sheet_idx: Option<usize>,
        stroke_num: u32,
        live: Live,
        is_highlighter: bool,
        preview: Stroke,
    },
    Erase {
        page_id: String,
        sheet_idx: Option<usize>,
        stroke_seq: usize,
        made_fills: HashSet<String>,
        zoom: f64,
        last_pt: [f64; 2],
        before: Option<model::NotePage>,
        changed: bool,
    },
    Lasso {
        page_id: String,
        sheet_idx: Option<usize>,
        zoom: f64,
        points: Vec<[f64; 2]>,
    },
    DragSelection {
        page_id: String,
        sheet_idx: Option<usize>,
        zoom: f64,
        kind: DragKind,
        base: ActiveSelection,
        orig_page: model::NotePage,
    },
    Shape {
        page_id: String,
        sheet_idx: Option<usize>,
        zoom: f64,
        pen: DrawPen,
    },
    Laser {
        sheet_idx: Option<usize>,
        zoom: f64,
        points: Vec<[f64; 2]>,
    },
}

#[derive(Default)]
struct EditorState {
    cfg: EditorConfig,
    gesture: Option<ActiveGesture>,
    selection: Option<ActiveSelection>,
    #[cfg(feature = "text")]
    text: Option<ActiveText>,
    last_zoom: f64,
    undo_stack: Vec<(String, model::NotePage)>,
    redo_stack: Vec<(String, model::NotePage)>,
}

const MAX_UNDO: usize = 100;

fn push_undo_snapshot(st: &mut EditorState, page_id: &str, snap: model::NotePage) {
    st.undo_stack.push((page_id.to_string(), snap));
    if st.undo_stack.len() > MAX_UNDO {
        st.undo_stack.remove(0);
    }
    st.redo_stack.clear();
}

/// Rebuilds `page_id`'s complete GPU `Scene` directly from `document_service` using `shapes::zorder`,
/// preserving background PDF images while rendering ink, math formulas (`math_service`), and text (`text`).
pub(crate) fn sync_full_page_scene(page_id: &str, cfg: &EditorConfig) {
    let Some(snap) = document_service::page_snapshot(page_id) else {
        return;
    };
    let zlayers = shapes::zorder::z_layers(&snap);
    let mut dynamic_keys = HashSet::new();
    for b in snap.text_blocks.iter().flatten() {
        dynamic_keys.insert(store_service::stable_key(&format!("editor-text:{page_id}:{}", b.id)));
    }
    for b in &snap.latex_blocks {
        dynamic_keys.insert(store_service::stable_key(&format!("editor-math:{page_id}:{}", b.id)));
    }

    let kept_bg: Vec<ImageItem> = canvas_service::kept_scene_images(page_id)
        .into_iter()
        .filter(|it| !dynamic_keys.contains(&it.key))
        .collect();

    let mut prepared_inks: Vec<Vec<std::sync::Arc<Vec<renderer::builder::RenderOp>>>> = Vec::new();
    enum BuiltLayer {
        Ink(usize),
        Image(ImageItem),
    }
    let mut seq: Vec<BuiltLayer> = Vec::with_capacity(kept_bg.len() + zlayers.len());
    for bg in kept_bg {
        seq.push(BuiltLayer::Image(bg));
    }

    for zl in zlayers {
        match zl {
            shapes::zorder::ZLayer::Ink { strokes, .. } => {
                let ops: Vec<std::sync::Arc<Vec<renderer::builder::RenderOp>>> =
                    strokes.iter().map(canvas_service::stroke_ops_cached).collect();
                if !ops.is_empty() {
                    let idx = prepared_inks.len();
                    prepared_inks.push(ops);
                    seq.push(BuiltLayer::Ink(idx));
                }
            }
            shapes::zorder::ZLayer::Latex { block, .. } => {
                if block.is_tikz != Some(true) && !block.latex_code.is_empty() {
                    let key = store_service::stable_key(&format!("editor-math:{page_id}:{}", block.id));
                    let col = block.color.as_deref().unwrap_or(&cfg.color);
                    let w = (block.width * 2.0).clamp(16.0, 2048.0).ceil() as u32;
                    let h = (block.height * 2.0).clamp(16.0, 2048.0).ceil() as u32;
                    math_service::insert_math_picture(key, &block.latex_code, col, w, h);
                    let mut it = ImageItem::new(key, block.x as f32, block.y as f32, block.width as f32, block.height as f32);
                    it.rotation = block.rotation.unwrap_or(0.0) as f32;
                    seq.push(BuiltLayer::Image(it));
                }
            }
            #[cfg(feature = "text")]
            shapes::zorder::ZLayer::Text { block, .. } => {
                let key = store_service::stable_key(&format!("editor-text:{page_id}:{}", block.id));
                let box_h = block.height.unwrap_or(40.0).max(block.font_size * 1.35);
                let bw = (block.width * 2.0).clamp(16.0, 4096.0).ceil();
                let bh = (box_h * 2.0).clamp(16.0, 4096.0).ceil();
                if crate::insert_text_picture(key, &block, &block.color, [block.x, block.y, bw * 0.5, bh * 0.5], &cfg.fonts).is_ok() {
                    let mut it = ImageItem::new(key, block.x as f32, block.y as f32, block.width as f32, (bh * 0.5) as f32);
                    it.rotation = block.rotation.unwrap_or(0.0) as f32;
                    seq.push(BuiltLayer::Image(it));
                }
            }
            #[cfg(not(feature = "text"))]
            shapes::zorder::ZLayer::Text { .. } => {}
            shapes::zorder::ZLayer::Image { block, .. } => {
                let key = store_service::stable_key(&block.data_url);
                if canvas_service::library().source(key).is_some() {
                    let mut it = ImageItem::new(key, block.x as f32, block.y as f32, block.width as f32, block.height as f32);
                    it.rotation = block.rotation.unwrap_or(0.0) as f32;
                    seq.push(BuiltLayer::Image(it));
                }
            }
        }
    }

    let mut ops_layers: Vec<OpsLayer<'_>> = Vec::with_capacity(seq.len());
    for entry in seq {
        match entry {
            BuiltLayer::Ink(idx) => {
                let refs: Vec<&[renderer::builder::RenderOp]> = prepared_inks[idx].iter().map(|c| c.as_slice()).collect();
                ops_layers.push(OpsLayer::Ink(refs));
            }
            BuiltLayer::Image(it) => ops_layers.push(OpsLayer::Image(it)),
        }
    }
    canvas_service::put_scene(page_id, Some(Scene::from_layers(&ops_layers)));
    let _ = store_service::save_page_snapshot(&snap);
}

impl EditorState {
    fn zoom_k(&self) -> f32 {
        (1.0 / self.last_zoom.max(0.25)) as f32
    }

    fn clear_selection_state(&mut self) {
        self.selection = None;
        canvas_service::clear_selection();
    }

    fn refresh_idle_overlay(&self) {
        let mut spec = OverlaySpec::default();
        let k = self.zoom_k();
        if let Some(sel) = &self.selection {
            let b = &sel.bounds;
            spec.rects.push(RectOverlay {
                x: b.x as f32,
                y: b.y as f32,
                w: b.width as f32,
                h: b.height as f32,
                k,
                stroke: Some("#3B82F6".into()),
                stroke_alpha: Some(0.95),
                stroke_width: Some(1.4),
                dash: Some([5.0, 4.0]),
                ..Default::default()
            });
            for [hx, hy] in box_handle_coords(b) {
                spec.handles.push(HandleOverlay {
                    x: hx as f32,
                    y: hy as f32,
                    r: 5.5,
                    k,
                    ..Default::default()
                });
            }
            // Rotation handle above top-center
            let top_cx = b.x + b.width * 0.5;
            let rot_y = b.y - 22.0 / self.last_zoom.max(0.25);
            spec.handles.push(HandleOverlay {
                x: top_cx as f32,
                y: rot_y as f32,
                r: 5.5,
                k,
                stem_to: Some([top_cx as f32, b.y as f32]),
                ..Default::default()
            });
            if let Some((_, shs)) = &sel.shape_handles {
                for h in shs {
                    spec.handles.push(HandleOverlay {
                        x: h.x as f32,
                        y: h.y as f32,
                        r: 5.0,
                        k,
                        square: true,
                        stroke: Some("#10B981".into()),
                        ..Default::default()
                    });
                }
            }
        }
        #[cfg(feature = "text")]
        if let Some(at) = &self.text {
            if let Some(tb) = document_service::text_block(&at.page_id, &at.id) {
                let b = crate::box_text(&tb, "#000", &self.cfg.fonts);
                let pad = tb.padding.unwrap_or([0.0, 0.0]);
                let laid_h = text::lay_out(&b).height as f64 + 2.0 * pad[1];
                let box_h = tb.height.unwrap_or(0.0).max(laid_h).max(tb.font_size * 1.35);
                spec.rects.push(RectOverlay {
                    x: tb.x as f32,
                    y: tb.y as f32,
                    w: tb.width as f32,
                    h: box_h as f32,
                    k,
                    stroke: Some("#3B82F6".into()),
                    stroke_alpha: Some(0.8),
                    stroke_width: Some(1.2),
                    ..Default::default()
                });
                let ox = (tb.x + pad[0]) as f32;
                let oy = (tb.y + pad[1]) as f32;
                let lo = at.anchor.min(at.focus);
                let hi = at.anchor.max(at.focus);
                if lo < hi {
                    for r in text::selection_rects(&b, lo, hi) {
                        spec.rects.push(RectOverlay {
                            x: ox + r.x,
                            y: oy + r.y,
                            w: r.width,
                            h: r.height,
                            k,
                            fill: Some("#3B82F6".into()),
                            fill_alpha: Some(0.22),
                            ..Default::default()
                        });
                    }
                }
                let c = text::caret_rect(&b, at.focus);
                spec.caret = Some(CaretOverlay {
                    x: ox + c.x,
                    y: oy + c.y,
                    h: c.height.max(10.0),
                    k,
                    color: Some("#2563EB".into()),
                });
            }
        }
        canvas_service::set_overlay_spec((!spec.is_empty()).then_some(&spec), None);
    }
}

fn box_handle_coords(b: &Rect) -> [[f64; 2]; 8] {
    let x0 = b.x;
    let xm = b.x + b.width * 0.5;
    let x1 = b.x + b.width;
    let y0 = b.y;
    let ym = b.y + b.height * 0.5;
    let y1 = b.y + b.height;
    [
        [x0, y0], [xm, y0], [x1, y0],
        [x1, ym], [x1, y1], [xm, y1],
        [x0, y1], [x0, ym],
    ]
}

fn parse_color_u32(hex: &str) -> u32 {
    let r = renderer::color::Rgba::parse(hex, 1.0);
    let to_u8 = |v: f32| -> u32 { (v.clamp(0.0, 1.0) * 255.0).round() as u32 };
    (to_u8(r.r) << 24) | (to_u8(r.g) << 16) | (to_u8(r.b) << 8) | to_u8(r.a)
}

fn resolved_target(
    explicit_page: Option<&str>,
    vx: f64,
    vy: f64,
    is_web: bool,
    cfg: &EditorConfig,
) -> Option<(String, Option<usize>, f64, f64, f64)> {
    if explicit_page.is_none() {
        if let Some((sheet_idx, px, py, zoom)) = viewport_service::hit_page_at(vx, vy, is_web) {
            if let Some(pid) = document_service::resolve_page_id(sheet_idx, cfg.active_page.as_deref()) {
                return Some((pid, Some(sheet_idx), px, py, zoom));
            }
        }
    }
    let pid = explicit_page
        .map(str::to_string)
        .or_else(|| cfg.active_page.clone())
        .or_else(|| document_service::resolve_page_id(0, None))?;
    Some((pid, None, vx, vy, 1.0))
}

fn current_page_xy(sheet_idx: Option<usize>, vx: f64, vy: f64, is_web: bool, fallback_zoom: f64) -> (f64, f64, f64) {
    match sheet_idx {
        Some(idx) => viewport_service::sheet_page_coords(idx, vx, vy, is_web)
            .unwrap_or((vx, vy, fallback_zoom.max(0.25))),
        None => (vx, vy, fallback_zoom.max(0.25)),
    }
}

fn hit_selection_drag(sel: &ActiveSelection, px: f64, py: f64, zoom: f64) -> Option<DragKind> {
    let hit_r = 14.0 / zoom.max(0.25);
    if let Some((_, shs)) = &sel.shape_handles {
        for (i, h) in shs.iter().enumerate() {
            if (px - h.x).hypot(py - h.y) <= hit_r {
                return Some(DragKind::ShapeHandle { index: i });
            }
        }
    }
    let b = &sel.bounds;
    let rot_y = b.y - 22.0 / zoom.max(0.25);
    let top_cx = b.x + b.width * 0.5;
    if (px - top_cx).hypot(py - rot_y) <= hit_r {
        let cy = b.y + b.height * 0.5;
        return Some(DragKind::Rotate {
            center: [top_cx, cy],
            start_angle: (py - cy).atan2(px - top_cx),
        });
    }
    let corners = box_handle_coords(b);
    for (i, [hx, hy]) in corners.iter().enumerate() {
        if (px - hx).hypot(py - hy) <= hit_r {
            let opp = corners[(i + 4) % 8];
            return Some(DragKind::Resize {
                corner: i,
                anchor: opp,
                start: [px, py],
            });
        }
    }
    if px >= b.x && px <= b.x + b.width && py >= b.y && py <= b.y + b.height {
        return Some(DragKind::Move { start: [px, py] });
    }
    None
}

fn compute_drag_params(kind: DragKind, base: &Rect, px: f64, py: f64) -> (f64, f64, f64, Option<f64>, f64) {
    match kind {
        DragKind::Move { start } => (px - start[0], py - start[1], 1.0, None, 0.0),
        DragKind::Rotate { center, start_angle } => {
            let deg = ((py - center[1]).atan2(px - center[0]) - start_angle).to_degrees();
            (0.0, 0.0, 1.0, None, deg)
        }
        DragKind::Resize { corner, anchor, start } => {
            let min_sz = 10.0;
            let dx = px - start[0];
            let dy = py - start[1];
            let nw = match corner {
                1 | 5 => base.width,
                0 | 6 | 7 => (base.width - dx).max(min_sz),
                _ => (base.width + dx).max(min_sz),
            };
            let nh = match corner {
                3 | 7 => base.height,
                0 | 1 | 2 => (base.height - dy).max(min_sz),
                _ => (base.height + dy).max(min_sz),
            };
            let fx = (nw / base.width.max(min_sz)).clamp(0.05, 20.0);
            let fy = (nh / base.height.max(min_sz)).clamp(0.05, 20.0);
            let tx = match corner {
                0 | 6 | 7 => anchor[0] - base.width * fx - base.x,
                _ => 0.0,
            };
            let ty = match corner {
                0 | 1 | 2 => anchor[1] - base.height * fy - base.y,
                _ => 0.0,
            };
            (tx, ty, fx, Some(fy), 0.0)
        }
        DragKind::ShapeHandle { .. } => (0.0, 0.0, 1.0, None, 0.0),
    }
}

fn with_editor<R>(f: impl FnOnce(&mut EditorState) -> R) -> R {
    let mut g = EDITOR.lock().unwrap_or_else(|e| e.into_inner());
    let st = g.get_or_insert_with(|| EditorState {
        last_zoom: 1.0,
        ..Default::default()
    });
    f(st)
}

fn live_params_page(width: f64, variable: bool, start_ms: f64) -> LiveParams {
    LiveParams {
        left: 0.0,
        top: 0.0,
        w: 1.0,
        rw: 1.0,
        h: 1.0,
        rh: 1.0,
        offset: 0.0,
        start: start_ms,
        ox: 0.0,
        oy: 0.0,
        k: 1.0,
        width,
        variable,
    }
}

/// Applies configuration updates (`editorConfig`).
pub fn editor_config(meta: &str) -> Result<(String, Vec<u8>), String> {
    let cfg: EditorConfig = serde_json::from_str(meta).map_err(|e| format!("editorConfig: {e}"))?;
    with_editor(|st| {
        if cfg.tool != st.cfg.tool {
            st.gesture = None;
            if cfg.tool != ToolKind::Lasso && cfg.tool != ToolKind::Hand {
                st.clear_selection_state();
            }
            if cfg.tool != ToolKind::Text {
                #[cfg(feature = "text")]
                {
                    st.text = None;
                }
            }
        }
        st.cfg = cfg;
        st.refresh_idle_overlay();
        Ok((json!({ "ok": true, "tool": st.cfg.tool }).to_string(), Vec::new()))
    })
}

/// Returns current editor state summary (`editorState`).
pub fn editor_state(_meta: &str) -> Result<(String, Vec<u8>), String> {
    with_editor(|st| {
        let sel = st.selection.as_ref().map(|s| {
            json!({
                "pageId": s.page_id,
                "strokeIds": s.stroke_ids,
                "latexIds": s.latex_ids,
                "textIds": s.text_ids,
                "imageIds": s.image_ids,
                "bounds": s.bounds,
            })
        });
        #[cfg(feature = "text")]
        let text = st.text.as_ref().map(|t| {
            json!({
                "pageId": t.page_id,
                "id": t.id,
                "anchor": t.anchor,
                "focus": t.focus,
            })
        });
        #[cfg(not(feature = "text"))]
        let text: Option<Value> = None;
        Ok((
            json!({
                "tool": st.cfg.tool,
                "activePage": st.cfg.active_page,
                "selection": sel,
                "text": text,
                "gestureActive": st.gesture.is_some(),
            })
            .to_string(),
            Vec::new(),
        ))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchInput {
    pub phase: i32,
    pub x: f64,
    pub y: f64,
    #[serde(default = "default_force")]
    pub force: f64,
    #[serde(default)]
    pub t: f64,
    #[serde(default)]
    pub page_id: Option<String>,
    #[serde(default)]
    pub web: bool,
    #[serde(default)]
    pub alt: Option<f64>,
    #[serde(default)]
    pub az: Option<f64>,
}

fn default_force() -> f64 {
    0.5
}

fn erase_batched(
    page_id: &str,
    pts: &[[f64; 2]],
    radius: f64,
    mode: &str,
    seq: &mut usize,
    made: &mut HashSet<String>,
) -> bool {
    if let Some(updated) =
        document_service::erase_page_strokes_in_place(page_id, radius, mode, pts, seq, made)
    {
        canvas_service::put_page_strokes(page_id, &updated);
        true
    } else {
        false
    }
}

fn handle_down(st: &mut EditorState, inp: &TouchInput) -> Value {
    let Some((page_id, sheet_idx, px, py, zoom)) =
        resolved_target(inp.page_id.as_deref(), inp.x, inp.y, inp.web, &st.cfg)
    else {
        return json!({ "handled": false });
    };
    st.last_zoom = zoom;

    // Clicking a handle or inside the active selection drags/resizes/rotates regardless of lasso/hand tool.
    if matches!(st.cfg.tool, ToolKind::Lasso | ToolKind::Hand) {
        if let Some(sel) = st.selection.clone() {
            if sel.page_id == page_id {
                if let Some(kind) = hit_selection_drag(&sel, px, py, zoom) {
                    if let Some(orig_page) = document_service::page_snapshot(&page_id) {
                        st.gesture = Some(ActiveGesture::DragSelection {
                            page_id,
                            sheet_idx,
                            zoom,
                            kind,
                            base: sel,
                            orig_page,
                        });
                        return json!({ "handled": true, "action": "selectionDragBegin" });
                    }
                }
            }
        }
    }

    match st.cfg.tool {
        ToolKind::Pen | ToolKind::Highlighter => {
            st.clear_selection_state();
            #[cfg(feature = "text")]
            {
                st.text = None;
            }
            let is_hl = st.cfg.tool == ToolKind::Highlighter;
            let variable = !is_hl && st.cfg.pen_style == PenStyle::Fountain;
            let mut live = Live::new(live_params_page(st.cfg.width, variable, inp.t));
            let til = inp.alt.zip(inp.az);
            live.add_at(px, py, inp.force, inp.t, til);
            let snum = NEXT_ID.fetch_add(1, Ordering::Relaxed) as u32;
            remote_service::broadcast_live_point(
                snum,
                px as f32,
                py as f32,
                inp.force as f32,
                inp.t as f32,
                st.cfg.width as f32,
            );
            let preview = Stroke {
                id: "live".into(),
                tool: if is_hl { "highlighter" } else { "pen" }.into(),
                color: st.cfg.color.clone(),
                width: st.cfg.width,
                opacity: if is_hl { 0.4 } else { st.cfg.opacity },
                points: live.points().to_vec(),
                pen_style: Some(st.cfg.pen_style),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(None, Some(&preview));
            st.gesture = Some(ActiveGesture::Ink {
                page_id: page_id.clone(),
                sheet_idx,
                stroke_num: snum,
                live,
                is_highlighter: is_hl,
                preview,
            });
            json!({ "handled": true, "pageId": page_id, "action": "penBegin" })
        }
        ToolKind::Eraser => {
            st.clear_selection_state();
            #[cfg(feature = "text")]
            {
                st.text = None;
            }
            let before = document_service::page_snapshot(&page_id);
            let mut seq = NEXT_ID.fetch_add(100, Ordering::Relaxed) as usize;
            let mut made = HashSet::new();
            let r = st.cfg.eraser_radius / zoom.max(0.25);
            let erased = erase_batched(&page_id, &[[px, py]], r, &st.cfg.eraser_mode, &mut seq, &mut made);
            let ov = OverlaySpec {
                eraser: Some(EraserOverlay { x: px as f32, y: py as f32, r: r as f32, k: st.zoom_k() }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            st.gesture = Some(ActiveGesture::Erase {
                page_id: page_id.clone(),
                sheet_idx,
                stroke_seq: seq,
                made_fills: made,
                zoom,
                last_pt: [px, py],
                before,
                changed: erased,
            });
            json!({ "handled": true, "pageId": page_id, "erased": erased })
        }
        ToolKind::Lasso => {
            st.clear_selection_state();
            #[cfg(feature = "text")]
            {
                st.text = None;
            }
            let pts = vec![[px as f32, py as f32]];
            st.gesture = Some(ActiveGesture::Lasso {
                page_id: page_id.clone(),
                sheet_idx,
                zoom,
                points: vec![[px, py]],
            });
            let ov = OverlaySpec {
                lasso: Some(LassoOverlay {
                    points: pts,
                    rect: None,
                    k: st.zoom_k(),
                    closed: false,
                    color: None,
                }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            json!({ "handled": true, "pageId": page_id, "action": "lassoBegin" })
        }
        ToolKind::Shape => {
            st.clear_selection_state();
            #[cfg(feature = "text")]
            {
                st.text = None;
            }
            let Some(snap) = document_service::page_snapshot(&page_id) else {
                return json!({ "handled": false });
            };
            let opts = draw_options(&st.cfg);
            let raw = Point { x: px, y: py, pressure: inp.force, t: Some(inp.t), ..Default::default() };
            let mut pen = DrawPen::begin(&raw, &opts, &snap.strokes, zoom);
            let shape = pen.stroke(&opts, "live_shape");
            let mut ov = OverlaySpec::default();
            if let Some(d) = pen.snap_dot {
                ov.snap_dots.push(SnapDotOverlay {
                    x: d.x as f32,
                    y: d.y as f32,
                    k: st.zoom_k(),
                    locked: pen.snap_kind.is_some(),
                });
            }
            canvas_service::set_overlay_spec(Some(&ov), shape.as_ref());
            st.gesture = Some(ActiveGesture::Shape { page_id: page_id.clone(), sheet_idx, zoom, pen });
            json!({ "handled": true, "pageId": page_id, "action": "shapeBegin" })
        }
        ToolKind::Laser => {
            st.clear_selection_state();
            let pts = vec![[px as f32, py as f32]];
            remote_service::broadcast_laser(px as f32, py as f32, 1.0, parse_color_u32(&st.cfg.color));
            let ov = OverlaySpec {
                laser: Some(LaserOverlay {
                    points: pts,
                    down: true,
                    k: st.zoom_k(),
                    color: Some(st.cfg.color.clone()),
                }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            st.gesture = Some(ActiveGesture::Laser { sheet_idx, zoom, points: vec![[px, py]] });
            json!({ "handled": true, "pageId": page_id, "action": "laserBegin" })
        }
        ToolKind::Text => {
            st.clear_selection_state();
            handle_text_down(st, &page_id, px, py)
        }
        ToolKind::Hand => json!({ "handled": false }),
    }
}

#[cfg(feature = "text")]
fn handle_text_down(st: &mut EditorState, page_id: &str, px: f64, py: f64) -> Value {
    let Some(snap) = document_service::page_snapshot(page_id) else {
        return json!({ "handled": false });
    };
    for tb in snap.text_blocks.iter().flatten().rev() {
        let mut b = crate::box_text(tb, "#000", &st.cfg.fonts);
        let pad = tb.padding.unwrap_or([0.0, 0.0]);
        let laid_h = text::lay_out(&b).height as f64 + 2.0 * pad[1];
        let h = tb.height.unwrap_or(0.0).max(laid_h).max(tb.font_size * 1.35);
        if px >= tb.x && px <= tb.x + tb.width && py >= tb.y && py <= tb.y + h {
            let hit = text::hit_test(&b, (px - tb.x - pad[0]) as f32, (py - tb.y - pad[1]) as f32);
            if let Some(cp) = hit.checkbox_para {
                let mut edited = tb.clone();
                for (sp, orig) in b.spans.iter_mut().zip(tb.spans.iter().flatten()) {
                    sp.family = orig.font.clone();
                }
                if text::toggle_checkbox(&mut b, cp) {
                    push_undo_snapshot(st, page_id, snap.clone());
                    sync_box_to_text_block(&b, &mut edited);
                    document_service::update_text_block(page_id, edited.clone());
                    sync_full_page_scene(page_id, &st.cfg);
                }
                st.refresh_idle_overlay();
                return json!({
                    "handled": true,
                    "pageId": page_id,
                    "checkboxToggled": { "id": tb.id, "para": cp, "paras": edited.paras },
                });
            }
            st.text = Some(ActiveText {
                page_id: page_id.to_string(),
                id: tb.id.clone(),
                anchor: hit.offset,
                focus: hit.offset,
                goal_x: None,
            });
            st.refresh_idle_overlay();
            return json!({
                "handled": true,
                "pageId": page_id,
                "textFocus": { "id": tb.id, "offset": hit.offset },
            });
        }
    }
    st.text = None;
    st.refresh_idle_overlay();
    json!({ "handled": false })
}

#[cfg(not(feature = "text"))]
fn handle_text_down(st: &mut EditorState, _page_id: &str, _px: f64, _py: f64) -> Value {
    st.refresh_idle_overlay();
    json!({ "handled": false, "reason": "text feature disabled" })
}

#[cfg(feature = "text")]
fn sync_box_to_text_block(b: &text::BoxText, tb: &mut TextBlock) {
    tb.text = b.text.clone();
    tb.spans = Some(
        b.spans
            .iter()
            .map(|sp| model::TextSpan {
                start: sp.start,
                end: sp.end,
                bold: sp.bold,
                italic: sp.italic,
                size: sp.size.map(f64::from),
                font: sp.family.clone(),
                color: sp.color.clone(),
                underline: sp.underline,
                strike: sp.strike,
            })
            .collect(),
    );
    tb.paras = Some(
        b.paras
            .iter()
            .map(|p| model::TextPara {
                list: p.list.clone(),
                level: p.level.map(usize::from),
                checked: p.checked,
                num: p.num.map(|n| n as usize),
                align: p.align.clone(),
            })
            .collect(),
    );
}

fn draw_options(cfg: &EditorConfig) -> DrawOptions {
    DrawOptions {
        mode: cfg.shape_mode,
        color: cfg.color.clone(),
        width: cfg.width,
        fill: cfg.shape_fill,
        arrow: cfg.shape_arrow,
        line_style: cfg.line_style,
        snap: cfg.snap,
        grid: cfg.grid,
    }
}

#[derive(Clone, Copy)]
enum MoveOutcome {
    Ignored,
    Ink(usize),
    Erase(bool),
    Lasso(usize),
    ShapeHandleDrag,
    SelectionDrag,
    ShapeMove,
    Laser(usize),
}

impl MoveOutcome {
    fn is_handled(self) -> bool {
        !matches!(self, MoveOutcome::Ignored)
    }

    fn into_json(self) -> Value {
        match self {
            MoveOutcome::Ignored => json!({ "handled": false }),
            MoveOutcome::Ink(points) => json!({ "handled": true, "points": points }),
            MoveOutcome::Erase(erased) => json!({ "handled": true, "erased": erased }),
            MoveOutcome::Lasso(points) => json!({ "handled": true, "points": points }),
            MoveOutcome::ShapeHandleDrag => json!({ "handled": true, "action": "shapeHandleDrag" }),
            MoveOutcome::SelectionDrag => json!({ "handled": true, "action": "selectionDrag" }),
            MoveOutcome::ShapeMove => json!({ "handled": true, "action": "shapeMove" }),
            MoveOutcome::Laser(points) => json!({ "handled": true, "points": points }),
        }
    }
}

fn handle_move_core(st: &mut EditorState, inp: &TouchInput) -> MoveOutcome {
    let k = st.zoom_k();
    let last_zoom = st.last_zoom;
    let Some(g) = st.gesture.as_mut() else {
        return MoveOutcome::Ignored;
    };
    match g {
        ActiveGesture::Ink { sheet_idx, stroke_num, live, preview, .. } => {
            let (px, py, zoom) =
                current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, last_zoom);
            st.last_zoom = zoom;
            live.add_at(px, py, inp.force, inp.t, inp.alt.zip(inp.az));
            remote_service::broadcast_live_point(
                *stroke_num,
                px as f32,
                py as f32,
                inp.force as f32,
                inp.t as f32,
                st.cfg.width as f32,
            );
            preview.points.clear();
            preview.points.extend_from_slice(live.points());
            canvas_service::set_overlay_spec(None, Some(preview));
            MoveOutcome::Ink(preview.points.len())
        }
        ActiveGesture::Erase { page_id, sheet_idx, stroke_seq, made_fills, zoom, last_pt, changed, .. } => {
            let (px, py, z) = current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, *zoom);
            *zoom = z;
            st.last_zoom = z;
            let r = st.cfg.eraser_radius / z.max(0.25);
            let step = (r * 0.45).max(1.0);
            let dist = (px - last_pt[0]).hypot(py - last_pt[1]);
            let steps = ((dist / step).ceil() as usize).clamp(1, 24);
            let mut pts = [[0.0f64; 2]; 24];
            for (i, slot) in pts[..steps].iter_mut().enumerate() {
                let u = (i + 1) as f64 / steps as f64;
                *slot = [last_pt[0] + (px - last_pt[0]) * u, last_pt[1] + (py - last_pt[1]) * u];
            }
            let any = erase_batched(page_id, &pts[..steps], r, &st.cfg.eraser_mode, stroke_seq, made_fills);
            *changed |= any;
            *last_pt = [px, py];
            let ov = OverlaySpec {
                eraser: Some(EraserOverlay { x: px as f32, y: py as f32, r: r as f32, k }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            MoveOutcome::Erase(any)
        }
        ActiveGesture::Lasso { sheet_idx, zoom, points, .. } => {
            let (px, py, z) = current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, *zoom);
            *zoom = z;
            if points.last().is_none_or(|p| (px - p[0]).hypot(py - p[1]) >= 2.0) {
                points.push([px, py]);
            }
            let pts: Vec<[f32; 2]> = points.iter().map(|&[x, y]| [x as f32, y as f32]).collect();
            let ov = OverlaySpec {
                lasso: Some(LassoOverlay { points: pts, rect: None, k, closed: false, color: None }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            MoveOutcome::Lasso(points.len())
        }
        ActiveGesture::DragSelection { page_id, sheet_idx, zoom, kind, base, orig_page } => {
            let (px, py, z) = current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, *zoom);
            *zoom = z;
            if let DragKind::ShapeHandle { index } = *kind {
                if let Some((sid, shs)) = &base.shape_handles {
                    let opts = draw_options(&st.cfg);
                    if let (Some(h), Some(orig_s)) = (shs.get(index), orig_page.strokes.iter().find(|s| s.id == *sid)) {
                        let others: Vec<Stroke> = orig_page.strokes.iter().filter(|s| s.id != *sid).cloned().collect();
                        let cache = (opts.snap || opts.grid.is_some()).then(|| build_snap_cache(if opts.snap { &others } else { &[] }, opts.grid));
                        let at = XY { x: px, y: py };
                        let mut guides = Vec::new();
                        let mut dots = Vec::new();
                        let to = match cache.as_ref().and_then(|c| find_snap_kind(c, at, z, None)) {
                            Some(sn) => {
                                dots.push(SnapDotOverlay { x: sn.at.x as f32, y: sn.at.y as f32, k, locked: true });
                                sn.at
                            }
                            None => match angle_snap(orig_s, h, at) {
                                Some((q, anchor)) => {
                                    guides.push(GuideLineOverlay { a: [anchor.x as f32, anchor.y as f32], b: [q.x as f32, q.y as f32], k, color: None });
                                    q
                                }
                                None => at,
                            },
                        };
                        let made = drag_handle(orig_s, h, to);
                        let ov = OverlaySpec { guides, snap_dots: dots, ..Default::default() };
                        canvas_service::set_overlay_spec(Some(&ov), Some(&made));
                    }
                }
                return MoveOutcome::ShapeHandleDrag;
            }
            let (dx, dy, fx, fy_opt, rot_deg) = compute_drag_params(*kind, &base.bounds, px, py);
            let fy = fy_opt.unwrap_or(fx);
            let rad = (rot_deg as f32).to_radians();
            let tf = DragTransform {
                bounds: [
                    base.bounds.x as f32,
                    base.bounds.y as f32,
                    base.bounds.width as f32,
                    base.bounds.height as f32,
                ],
                dx: dx as f32,
                dy: dy as f32,
                fx: fx as f32,
                fy: fy as f32,
                rot: rot_deg as f32,
            };
            canvas_service::set_selection_drag(Some(tf));
            let ov = OverlaySpec {
                rects: vec![RectOverlay {
                    x: (base.bounds.x + dx) as f32,
                    y: (base.bounds.y + dy) as f32,
                    w: (base.bounds.width * fx) as f32,
                    h: (base.bounds.height * fy) as f32,
                    angle: rad,
                    k,
                    stroke: Some("#3B82F6".into()),
                    stroke_width: Some(1.5),
                    dash: Some([5.0, 4.0]),
                    ..Default::default()
                }],
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            let _ = page_id;
            MoveOutcome::SelectionDrag
        }
        ActiveGesture::Shape { sheet_idx, zoom, pen, .. } => {
            let (px, py, z) = current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, *zoom);
            *zoom = z;
            pen.move_to(&Point { x: px, y: py, pressure: inp.force, t: Some(inp.t), ..Default::default() });
            let opts = draw_options(&st.cfg);
            let shape = pen.stroke(&opts, "live_shape");
            let mut ov = OverlaySpec::default();
            if let Some(d) = pen.snap_dot {
                ov.snap_dots.push(SnapDotOverlay {
                    x: d.x as f32,
                    y: d.y as f32,
                    k,
                    locked: pen.snap_kind.is_some(),
                });
            }
            canvas_service::set_overlay_spec(Some(&ov), shape.as_ref());
            MoveOutcome::ShapeMove
        }
        ActiveGesture::Laser { sheet_idx, zoom, points } => {
            let (px, py, z) = current_page_xy(*sheet_idx, inp.x, inp.y, inp.web, *zoom);
            *zoom = z;
            points.push([px, py]);
            if points.len() > 64 {
                points.remove(0);
            }
            remote_service::broadcast_laser(px as f32, py as f32, 1.0, parse_color_u32(&st.cfg.color));
            let pts: Vec<[f32; 2]> = points.iter().map(|&[x, y]| [x as f32, y as f32]).collect();
            let ov = OverlaySpec {
                laser: Some(LaserOverlay { points: pts, down: true, k, color: Some(st.cfg.color.clone()) }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            MoveOutcome::Laser(points.len())
        }
    }
}

fn handle_move(st: &mut EditorState, inp: &TouchInput) -> Value {
    handle_move_core(st, inp).into_json()
}

fn handle_up(st: &mut EditorState, inp: &TouchInput) -> Value {
    let Some(g) = st.gesture.take() else {
        return json!({ "handled": false });
    };
    let cfg = st.cfg.clone();
    let k = st.zoom_k();
    match g {
        ActiveGesture::Ink { page_id, sheet_idx, stroke_num, mut live, is_highlighter, mut preview } => {
            let (px, py, _) = current_page_xy(sheet_idx, inp.x, inp.y, inp.web, st.last_zoom);
            live.add_at(px, py, 0.0, inp.t, inp.alt.zip(inp.az));
            let id = gen_id("st");
            preview.id = id.clone();
            preview.tool = if is_highlighter { "highlighter" } else { "pen" }.into();
            preview.color = cfg.color.clone();
            preview.width = cfg.width;
            preview.opacity = if is_highlighter { 0.4 } else { cfg.opacity };
            preview.pen_style = Some(cfg.pen_style);
            preview.points.clear();
            preview.points.extend_from_slice(live.points());
            let stroke = preview;
            let bb = ink::eraser::stroke_bounds(&stroke);
            remote_service::broadcast_stroke_commit(
                stroke_num,
                &page_id,
                0,
                [bb.min_x as f32, bb.min_y as f32, bb.max_x as f32, bb.max_y as f32],
            );
            canvas_service::set_overlay_spec(None, None);
            if let Some(before) = document_service::page_snapshot(&page_id) {
                push_undo_snapshot(st, &page_id, before);
            }
            if let Some(all) = document_service::append_stroke(&page_id, stroke) {
                sync_full_page_scene(&page_id, &cfg);
                return json!({ "handled": true, "pageId": page_id, "committed": id, "strokes": all.len() });
            }
            json!({ "handled": false, "reason": "page missing" })
        }
        ActiveGesture::Erase { page_id, before, changed, .. } => {
            canvas_service::set_overlay_spec(None, None);
            if changed {
                if let Some(b) = before {
                    push_undo_snapshot(st, &page_id, b);
                }
                sync_full_page_scene(&page_id, &cfg);
            }
            let n = document_service::page_snapshot(&page_id).map_or(0, |p| p.strokes.len());
            json!({ "handled": true, "pageId": page_id, "strokes": n })
        }
        ActiveGesture::Lasso { page_id, points, .. } => {
            canvas_service::set_overlay_spec(None, None);
            let Some(snap) = document_service::page_snapshot(&page_id) else {
                return json!({ "handled": false });
            };
            let poly: Vec<XY> = points.into_iter().map(|[x, y]| XY { x, y }).collect();
            let PageSelection { stroke_ids, latex_ids, text_ids, image_ids, .. } =
                lasso_select_page(&poly, &snap);
            let total = stroke_ids.len() + latex_ids.len() + text_ids.len() + image_ids.len();
            if total == 0 {
                st.clear_selection_state();
                return json!({ "handled": true, "selected": 0 });
            }
            let Some(bounds) = compute_bounds(&snap, &stroke_ids, &latex_ids, &text_ids, &image_ids, 6.0) else {
                return json!({ "handled": true, "selected": 0 });
            };
            let shs = if stroke_ids.len() == 1 && latex_ids.is_empty() && text_ids.is_empty() && image_ids.is_empty() {
                snap.strokes
                    .iter()
                    .find(|s| s.id == stroke_ids[0])
                    .and_then(shape_handles)
                    .map(|hs| (stroke_ids[0].clone(), hs))
            } else {
                None
            };
            let sel_strokes = document_service::strokes_by_ids(&page_id, &stroke_ids).unwrap_or_default();
            canvas_service::set_selection_strokes(&sel_strokes, None, "#2563EB", 0.9, 7.0);
            st.selection = Some(ActiveSelection {
                page_id: page_id.clone(),
                stroke_ids: stroke_ids.clone(),
                latex_ids,
                text_ids,
                image_ids,
                bounds,
                shape_handles: shs,
            });
            st.refresh_idle_overlay();
            json!({ "handled": true, "pageId": page_id, "selected": total, "strokeIds": stroke_ids, "bounds": bounds })
        }
        ActiveGesture::DragSelection { page_id, sheet_idx, zoom, kind, base, orig_page } => {
            let (px, py, z) = current_page_xy(sheet_idx, inp.x, inp.y, inp.web, zoom);
            let next_page = if let DragKind::ShapeHandle { index } = kind {
                let mut edited = orig_page.clone();
                if let Some((sid, shs)) = &base.shape_handles {
                    if let Some(h) = shs.get(index) {
                        if let Some(slot) = edited.strokes.iter_mut().find(|s| s.id == *sid) {
                            let others: Vec<Stroke> = orig_page.strokes.iter().filter(|s| s.id != *sid).cloned().collect();
                            let cache = (cfg.snap || cfg.grid.is_some()).then(|| build_snap_cache(if cfg.snap { &others } else { &[] }, cfg.grid));
                            let at = XY { x: px, y: py };
                            let to = cache
                                .as_ref()
                                .and_then(|c| find_snap_kind(c, at, z, None))
                                .map(|s| s.at)
                                .unwrap_or_else(|| angle_snap(slot, h, at).map_or(at, |(q, _)| q));
                            *slot = drag_handle(slot, h, to);
                        }
                    }
                }
                edited
            } else {
                let (dx, dy, fx, fy_opt, rot_deg) = compute_drag_params(kind, &base.bounds, px, py);
                transform_selection(
                    &orig_page,
                    &base.stroke_ids,
                    &base.latex_ids,
                    &base.text_ids,
                    &base.image_ids,
                    base.bounds,
                    dx,
                    dy,
                    fx,
                    rot_deg,
                    fy_opt,
                )
            };
            push_undo_snapshot(st, &page_id, orig_page);
            document_service::apply_page_snapshot(&page_id, &next_page);
            sync_full_page_scene(&page_id, &cfg);
            let new_bounds = compute_bounds(&next_page, &base.stroke_ids, &base.latex_ids, &base.text_ids, &base.image_ids, 6.0)
                .unwrap_or(base.bounds);
            let shs = base.shape_handles.as_ref().and_then(|(sid, _)| {
                next_page.strokes.iter().find(|s| s.id == *sid).and_then(shape_handles).map(|hs| (sid.clone(), hs))
            });
            let sel_strokes = document_service::strokes_by_ids(&page_id, &base.stroke_ids).unwrap_or_default();
            canvas_service::set_selection_strokes(&sel_strokes, None, "#2563EB", 0.9, 7.0);
            st.selection = Some(ActiveSelection {
                bounds: new_bounds,
                shape_handles: shs,
                ..base
            });
            st.refresh_idle_overlay();
            json!({ "handled": true, "pageId": page_id, "bounds": new_bounds })
        }
        ActiveGesture::Shape { page_id, sheet_idx, zoom, mut pen } => {
            let (px, py, _) = current_page_xy(sheet_idx, inp.x, inp.y, inp.web, zoom);
            pen.move_to(&Point { x: px, y: py, pressure: 0.5, t: Some(inp.t), ..Default::default() });
            let opts = draw_options(&cfg);
            let id = gen_id("sh");
            canvas_service::set_overlay_spec(None, None);
            if let Some(stroke) = pen.stroke(&opts, &id) {
                if let Some(before) = document_service::page_snapshot(&page_id) {
                    push_undo_snapshot(st, &page_id, before);
                }
                if let Some(all) = document_service::append_stroke(&page_id, stroke) {
                    sync_full_page_scene(&page_id, &cfg);
                    return json!({ "handled": true, "pageId": page_id, "committed": id, "strokes": all.len() });
                }
            }
            json!({ "handled": true, "committed": null })
        }
        ActiveGesture::Laser { points, .. } => {
            let pts: Vec<[f32; 2]> = points.iter().map(|&[x, y]| [x as f32, y as f32]).collect();
            let ov = OverlaySpec {
                laser: Some(LaserOverlay { points: pts, down: false, k, color: Some(cfg.color) }),
                ..Default::default()
            };
            canvas_service::set_overlay_spec(Some(&ov), None);
            json!({ "handled": true, "action": "laserEnd" })
        }
    }
}

fn dispatch_touch_value(st: &mut EditorState, inp: &TouchInput) -> Value {
    match inp.phase {
        0 => handle_down(st, inp),
        1 => handle_move(st, inp),
        2 => handle_up(st, inp),
        _ => {
            st.gesture = None;
            st.refresh_idle_overlay();
            json!({ "handled": true, "cancelled": true })
        }
    }
}

/// Zero-JSON hot-path pointer dispatcher used directly by C ABI (iOS 240Hz) and JNI (Android).
pub(crate) fn editor_touch_raw(
    phase: i32,
    x: f64,
    y: f64,
    force: f64,
    t: f64,
    web: bool,
) -> i32 {
    let inp = TouchInput {
        phase,
        x,
        y,
        force,
        t,
        page_id: None,
        web,
        alt: None,
        az: None,
    };
    with_editor(|st| {
        if inp.phase == 1 {
            return i32::from(handle_move_core(st, &inp).is_handled());
        }
        let v = dispatch_touch_value(st, &inp);
        i32::from(v["handled"].as_bool().unwrap_or(false))
    })
}

/// Dispatches a pointer touch event (`phase`: 0 down, 1 move, 2 up, 3 cancel) directly into Rust.
pub fn editor_touch(meta: &str) -> Result<(String, Vec<u8>), String> {
    let inp: TouchInput = serde_json::from_str(meta).map_err(|e| format!("editorTouch: {e}"))?;
    let val = with_editor(|st| dispatch_touch_value(st, &inp));
    Ok((val.to_string(), Vec::new()))
}

/// Applies keyboard / rich-text editing directly on the active text block (`editorKey`).
#[cfg(feature = "text")]
pub fn editor_key(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        #[serde(default)]
        insert: Option<String>,
        #[serde(default)]
        backspace: bool,
        #[serde(default)]
        delete: bool,
        #[serde(default)]
        move_dir: Option<text::MoveDir>,
        #[serde(default)]
        select: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("editorKey: {e}"))?;
    with_editor(|st| {
        let Some(at) = st.text.as_mut() else {
            return Ok((json!({ "ok": false, "reason": "no active text block" }).to_string(), Vec::new()));
        };
        let Some(snap) = document_service::page_snapshot(&at.page_id) else {
            return Ok((json!({ "ok": false, "reason": "page missing" }).to_string(), Vec::new()));
        };
        let Some(tb) = document_service::text_block(&at.page_id, &at.id) else {
            return Ok((json!({ "ok": false, "reason": "text block missing" }).to_string(), Vec::new()));
        };
        let mut raw_box = crate::box_text(&tb, "#000", &st.cfg.fonts);
        for (sp, orig) in raw_box.spans.iter_mut().zip(tb.spans.iter().flatten()) {
            sp.family = orig.font.clone();
        }
        let lo = at.anchor.min(at.focus);
        let hi = at.anchor.max(at.focus);
        let mut mutated = false;
        if let Some(ins) = &r.insert {
            let next = text::replace_range(&mut raw_box, lo, hi, ins);
            at.anchor = next;
            at.focus = next;
            at.goal_x = None;
            mutated = true;
        } else if r.backspace {
            let (s, e) = if lo < hi { (lo, hi) } else { (lo.saturating_sub(1), lo) };
            let next = text::replace_range(&mut raw_box, s, e, "");
            at.anchor = next;
            at.focus = next;
            at.goal_x = None;
            mutated = true;
        } else if r.delete {
            let utf16_len: usize = raw_box.text.chars().map(char::len_utf16).sum();
            let (s, e) = if lo < hi { (lo, hi) } else { (lo, (lo + 1).min(utf16_len)) };
            let next = text::replace_range(&mut raw_box, s, e, "");
            at.anchor = next;
            at.focus = next;
            at.goal_x = None;
            mutated = true;
        } else if let Some(dir) = r.move_dir {
            let shaped = crate::box_text(&{
                let mut tmp = tb.clone();
                sync_box_to_text_block(&raw_box, &mut tmp);
                tmp
            }, "#000", &st.cfg.fonts);
            let (next_c, next_gx) = text::move_caret(&shaped, at.focus, dir, at.goal_x);
            at.focus = next_c;
            if !r.select {
                at.anchor = next_c;
            }
            at.goal_x = next_gx;
        }
        let mut updated = tb.clone();
        sync_box_to_text_block(&raw_box, &mut updated);
        let focus = at.focus;
        let anchor = at.anchor;
        let page_id = at.page_id.clone();
        if mutated {
            push_undo_snapshot(st, &page_id, snap);
            document_service::update_text_block(&page_id, updated.clone());
            sync_full_page_scene(&page_id, &st.cfg);
        }
        st.refresh_idle_overlay();
        Ok((
            json!({
                "ok": true,
                "pageId": page_id,
                "id": updated.id,
                "text": updated.text,
                "anchor": anchor,
                "focus": focus,
            })
            .to_string(),
            Vec::new(),
        ))
    })
}

#[cfg(not(feature = "text"))]
pub fn editor_key(_meta: &str) -> Result<(String, Vec<u8>), String> {
    Ok((json!({ "ok": false, "reason": "text feature disabled" }).to_string(), Vec::new()))
}

/// Undoes the last native editor mutation (`editorUndo`).
pub fn editor_undo(_meta: &str) -> Result<(String, Vec<u8>), String> {
    with_editor(|st| {
        let Some((page_id, prev)) = st.undo_stack.pop() else {
            return Ok((json!({ "ok": false, "undoDepth": 0, "redoDepth": st.redo_stack.len() }).to_string(), Vec::new()));
        };
        if let Some(cur) = document_service::page_snapshot(&page_id) {
            st.redo_stack.push((page_id.clone(), cur));
        }
        document_service::apply_page_snapshot(&page_id, &prev);
        sync_full_page_scene(&page_id, &st.cfg);
        st.clear_selection_state();
        st.refresh_idle_overlay();
        Ok((
            json!({
                "ok": true,
                "pageId": page_id,
                "undoDepth": st.undo_stack.len(),
                "redoDepth": st.redo_stack.len(),
            })
            .to_string(),
            Vec::new(),
        ))
    })
}

/// Redoes the last undone native editor mutation (`editorRedo`).
pub fn editor_redo(_meta: &str) -> Result<(String, Vec<u8>), String> {
    with_editor(|st| {
        let Some((page_id, next)) = st.redo_stack.pop() else {
            return Ok((json!({ "ok": false, "undoDepth": st.undo_stack.len(), "redoDepth": 0 }).to_string(), Vec::new()));
        };
        if let Some(cur) = document_service::page_snapshot(&page_id) {
            st.undo_stack.push((page_id.clone(), cur));
        }
        document_service::apply_page_snapshot(&page_id, &next);
        sync_full_page_scene(&page_id, &st.cfg);
        st.clear_selection_state();
        st.refresh_idle_overlay();
        Ok((
            json!({
                "ok": true,
                "pageId": page_id,
                "undoDepth": st.undo_stack.len(),
                "redoDepth": st.redo_stack.len(),
            })
            .to_string(),
            Vec::new(),
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use canvas::host::CanvasHost;
    use canvas::frame::{FrameSpec, PagePlacement};
    use renderer::color::Rgba;

    #[test]
    fn pure_rust_editor_multi_tool_end_to_end_workflow() {
        let _guard = document_service::test_lock();
        let page_id = "ed_p1_e2e";
        let page_json = json!({
            "only": false,
            "page": {
                "id": page_id,
                "pageNumber": 99,
                "strokes": [],
                "latexBlocks": [],
                "textBlocks": [{
                    "id": "tb1",
                    "x": 20.0,
                    "y": 240.0,
                    "width": 200.0,
                    "height": 40.0,
                    "text": "Todo item",
                    "fontSize": 16.0,
                    "fontFamily": "sans",
                    "color": "#1E293B",
                    "createdAt": 1.0,
                    "paras": [{ "list": "check", "checked": false }]
                }],
                "imageBlocks": []
            }
        });
        document_service::document_page(&page_json.to_string(), &[]).unwrap();

        // 1. Draw a pen stroke purely in Rust
        editor_config(&json!({ "tool": "pen", "color": "#1E293B", "width": 4.0, "activePage": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 0, "x": 40.0, "y": 40.0, "force": 0.6, "t": 100.0, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 1, "x": 120.0, "y": 60.0, "force": 0.6, "t": 116.0, "pageId": page_id }).to_string()).unwrap();
        let up_res: Value = serde_json::from_str(&editor_touch(&json!({ "phase": 2, "x": 180.0, "y": 50.0, "force": 0.0, "t": 132.0, "pageId": page_id }).to_string()).unwrap().0).unwrap();
        assert_eq!(up_res["strokes"], 1);

        // Verify the committed scene renders crisp dark ink pixels on GPU
        let (mut gpu, _) = CanvasHost::offscreen(300, 300).expect("GPU host");
        let snap1 = document_service::page_snapshot(page_id).unwrap();
        gpu.set_scene(page_id, &snap1.strokes);
        gpu.set_frame(FrameSpec {
            surface: Some([1.0, 0.0, 0.0]),
            placed: None,
            clear: Some(Rgba::WHITE),
            pages: vec![PagePlacement {
                page: page_id.into(),
                tf: canvas::Transform::scale(1.0, 0.0, 0.0),
                at: Some([0.0, 0.0]),
                paper: None,
                bx: None,
            }],
        });
        assert!(gpu.draw().unwrap());
        assert!(gpu.pixels().chunks_exact(4).any(|p| p[0] < 80 && p[3] == 255), "expected rendered stroke ink");

        // 2. Lasso-select that stroke and drag it +40px
        editor_config(&json!({ "tool": "lasso", "activePage": page_id }).to_string()).unwrap();
        for (ph, x, y) in [(0, 20.0, 20.0), (1, 200.0, 20.0), (1, 200.0, 100.0), (1, 20.0, 100.0), (2, 20.0, 20.0)] {
            editor_touch(&json!({ "phase": ph, "x": x, "y": y, "pageId": page_id }).to_string()).unwrap();
        }
        let st_val: Value = serde_json::from_str(&editor_state("{}").unwrap().0).unwrap();
        assert_eq!(st_val["selection"]["strokeIds"].as_array().unwrap().len(), 1);
        let cx = st_val["selection"]["bounds"]["x"].as_f64().unwrap() + st_val["selection"]["bounds"]["width"].as_f64().unwrap() * 0.5;
        let cy = st_val["selection"]["bounds"]["y"].as_f64().unwrap() + st_val["selection"]["bounds"]["height"].as_f64().unwrap() * 0.5;
        editor_touch(&json!({ "phase": 0, "x": cx, "y": cy, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 1, "x": cx + 40.0, "y": cy, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 2, "x": cx + 40.0, "y": cy, "pageId": page_id }).to_string()).unwrap();
        let snap_after_move = document_service::page_snapshot(page_id).unwrap();
        assert!(snap_after_move.strokes[0].points[0].x > 75.0, "expected moved stroke > 75, got {}", snap_after_move.strokes[0].points[0].x);

        // 3. Draw a Rectangle via DrawTool purely in Rust
        editor_config(&json!({ "tool": "shape", "shapeMode": "rectangle", "color": "#EF4444", "width": 3.0, "activePage": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 0, "x": 40.0, "y": 140.0, "t": 200.0, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 1, "x": 140.0, "y": 190.0, "t": 230.0, "pageId": page_id }).to_string()).unwrap();
        let sh_res: Value = serde_json::from_str(&editor_touch(&json!({ "phase": 2, "x": 140.0, "y": 190.0, "t": 260.0, "pageId": page_id }).to_string()).unwrap().0).unwrap();
        assert_eq!(sh_res["strokes"], 2);

        // 4. Precision erase cuts across the first stroke
        editor_config(&json!({ "tool": "eraser", "eraserMode": "partial", "eraserRadius": 18.0, "activePage": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 0, "x": 150.0, "y": 55.0, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 2, "x": 150.0, "y": 55.0, "pageId": page_id }).to_string()).unwrap();
        let snap_after_erase = document_service::page_snapshot(page_id).unwrap();
        assert!(snap_after_erase.strokes.len() >= 2, "precision erase split or kept rectangle");

        // 5. Render Laser trail
        editor_config(&json!({ "tool": "laser", "color": "#EF4444", "activePage": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 0, "x": 200.0, "y": 200.0, "pageId": page_id }).to_string()).unwrap();
        editor_touch(&json!({ "phase": 1, "x": 260.0, "y": 210.0, "pageId": page_id }).to_string()).unwrap();
        let l_up: Value = serde_json::from_str(&editor_touch(&json!({ "phase": 2, "x": 260.0, "y": 210.0, "pageId": page_id }).to_string()).unwrap().0).unwrap();
        assert_eq!(l_up["action"], "laserEnd");

        // 6. Text checkbox toggle + caret edit under `feature = "text"`
        #[cfg(feature = "text")]
        {
            editor_config(&json!({ "tool": "text", "activePage": page_id }).to_string()).unwrap();
            let cb_res: Value = serde_json::from_str(
                &editor_touch(&json!({ "phase": 0, "x": 28.0, "y": 250.0, "pageId": page_id }).to_string())
                    .unwrap()
                    .0,
            )
            .unwrap();
            assert_eq!(cb_res["checkboxToggled"]["paras"][0]["checked"], true);

            let tap_res: Value = serde_json::from_str(
                &editor_touch(&json!({ "phase": 0, "x": 80.0, "y": 250.0, "pageId": page_id }).to_string())
                    .unwrap()
                    .0,
            )
            .unwrap();
            assert_eq!(tap_res["textFocus"]["id"], "tb1");
            let key_res: Value = serde_json::from_str(
                &editor_key(&json!({ "insert": "!" }).to_string()).unwrap().0,
            )
            .unwrap();
            assert_eq!(key_res["ok"], true);
            assert!(key_res["text"].as_str().unwrap().contains('!'));
        }
        let _ = gpu;
    }
}
