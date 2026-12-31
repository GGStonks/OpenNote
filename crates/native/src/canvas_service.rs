//! The native canvas's one owner: the GPU objects, what the page sends, and what the canvas
//! reports. The shells hold no pointer to any of it.
//!
//! Three threads reach it, and none waits for another's slow work:
//! - the page's bridge (`canvasScene`, `canvasSceneBin`, `canvasFrame`, `canvasStats`, on the
//!   shell's Rust worker thread) builds a scene on its own thread, then writes it, or the frame,
//!   into `PAGE` (a small lock held only to swap a value in) and returns. It never touches `HOST`,
//!   so it never waits for a draw, which waits for the surface's next image.
//! - the render thread (iOS `ONStartCanvasThread`, Android's "opennote-canvas" HandlerThread)
//!   calls `draw_active` every display frame: under `HOST` it takes what changed in `PAGE`,
//!   uploads it, draws and presents.
//! - the surface's lifecycle (iOS layout, Android's SurfaceHolder callbacks on the UI thread)
//!   calls `attach` / `resize` / `detach` under `HOST`; `detach` returns once no draw can use the
//!   surface, and the window is released after the host.
//!
//! A host made later (Android's surface back from the background, a host made again after its
//! device was lost) is given every scene and the last frame at its first draw: `PAGE` keeps them.
//!
//! Errors never panic: the device's validation errors are recorded by its handler (crates/canvas
//! `GpuHealth`) and shown in `canvasStats` (Settings > Diagnostics, the crash report's
//! `canvas-status`); a lost device, or a panic caught here, drops the host, which is made again
//! from the same layer or window at a later tick. On Android a Vulkan driver that fails to make a
//! device, loses it, or reports errors in its first frames is replaced by GLES for the rest of
//! the run (Mali drivers).

use crate::document_service::{self, NativeInk, NativeStroke};
use crate::{clock_ms, f64s};
use canvas::host::{CanvasHost, DragTransform, FrameSpec, PagePlacement};
use canvas::{ImageItem, Library, OpsLayer, Scene};
use model::Stroke;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

/// A lock taken whatever a panicking thread left behind (every value here stays consistent:
/// each is replaced whole).
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ------------------------------------------------------------------------------------------------
// What the page sends: written by the bridge, drained by the draw.

/// A page's scene as the bridge keeps it, and its bytes in memory: the scene and the strokes' ops
/// kept for it (`SCENE_OPS`, estimated from the scene).
struct Held {
    scene: Arc<Scene>,
    bytes: u64,
}

fn held_bytes(s: &Scene) -> u64 {
    // The ops' capsules are f64 (48 bytes), arrowheads and fills a few points each.
    s.cpu_bytes() + s.caps.len() as u64 * 48 + s.flat.len() as u64 * 16
}

struct SelectionState {
    glow: Arc<Scene>,
    drag_scene: Arc<Scene>,
    drag: Option<DragTransform>,
}

#[derive(Default)]
struct Page {
    /// Each page id's scene as last sent (kept for a host made later), within the memory budget:
    /// beyond it the scenes longest away from the view go, and the page sends them again when
    /// they come near (ADR-007).
    scenes: HashMap<String, Held>,
    bytes: u64,
    /// When each scene id was last near the view (the render thread's count), and the ids near
    /// it now (never evicted).
    near_at: HashMap<String, u64>,
    near_now: HashSet<String>,
    near_tick: u64,
    /// Scene ids near the view that the canvas does not have (in view first): the page sends them.
    missing: Vec<String>,
    missing_gen: u64,
    /// Scenes evicted for memory since the run began.
    dropped: u64,
    /// The surface alone moved (the page's frame otherwise the same).
    surface: Option<[f64; 3]>,
    /// Ids whose scene changed (or went) since the last draw took them.
    changed: HashSet<String>,
    /// The page's last frame: what it shows (desk, sheets' paper, the scene's placement) and where
    /// its surface was (`FrameSpec::surface`); while Rust owns the camera every placement is put
    /// at the camera's surface on each tick (ADR-008).
    frame: Option<FrameSpec>,
    frame_changed: bool,
    /// Current selection glow + floating drag scenes and transform.
    selection: Option<SelectionState>,
    selection_scenes_changed: bool,
    selection_drag_changed: bool,
    /// Current procedural HUD vector overlay (laser, lasso, snap guides, reshaped stroke).
    overlay: Option<Arc<Scene>>,
    overlay_changed: bool,
}

static PAGE: Mutex<Option<Page>> = Mutex::new(None);

/// The canvas's screen while casting (device px), its device px per view unit (0: unknown) and
/// the surface's transform there (scale, left, top).
static CAST_SCREEN: Mutex<([f32; 2], f32, [f64; 3])> = Mutex::new(([0.0, 0.0], 0.0, [0.0; 3]));

/// Where the canvas last put the note (scale, left, top; device px), None before it drew any.
pub fn cast_camera() -> Option<[f64; 3]> {
    let (_, _, cam) = *lock(&CAST_SCREEN);
    (cam[0] > 0.0).then_some(cam)
}

/// Placements a cast carries at most (those meeting the device's screen and half a
/// screen around it): bounded by the screen, never by the note's length.
const CAST_PAGES: usize = 24;

/// A placement a cast carries: where it sits on the surface, its own part of it, its paper, its
/// scene, its id.
type CastPick = ([f64; 2], Option<[f64; 4]>, Option<canvas::Paper>, Option<Arc<Scene>>, String);

/// The note as the cast's viewers are to show it (canvas::cast): the pages near the view, their
/// paper and ink. None before the canvas shows one.
pub fn cast_note() -> Option<opennote_remote::Note> {
    let (device, view_px, [k, x, y]) = *lock(&CAST_SCREEN);
    if k.is_nan() || k <= 0.0 {
        return None;
    }
    // The screen on the surface (surface px), half a screen more each way.
    let (w, h) = (device[0] as f64 / k, device[1] as f64 / k);
    let (sx0, sy0) = (-x / k - w / 2.0, -y / k - h / 2.0);
    let (sx1, sy1) = (sx0 + 2.0 * w, sy0 + 2.0 * h);
    let (clear, picked) = with_page(|p| {
        let frame = p.frame.as_ref()?;
        let picked: Vec<CastPick> = frame
            .pages
            .iter()
            .filter(|pl| pl.paper.is_none_or(|q| q.style != canvas::Paper::PAGE_LINE))
            .filter_map(|pl| {
                // A placement of the page's own transform (a note with pictures): where that puts
                // it on the surface.
                let at = pl.at.or_else(|| {
                    let [fk, fx, fy] = frame.surface?;
                    ((pl.tf.a as f64 - fk).abs() < 1e-3 * fk)
                        .then(|| [(pl.tf.ox as f64 - fx) / fk, (pl.tf.oy as f64 - fy) / fk])
                })?;
                // Its box on the surface: the paper's, else the part of the surface it belongs
                // to; one with neither is kept.
                let bx = match (pl.paper, pl.bx) {
                    (Some(pp), _) => Some([0.0, 0.0, pp.width as f64, pp.height as f64]),
                    (None, b) => b,
                };
                if let Some([x0, y0, x1, y1]) = bx {
                    let (px0, py0, px1, py1) = (at[0] + x0, at[1] + y0, at[0] + x1, at[1] + y1);
                    if px1 < sx0 || px0 > sx1 || py1 < sy0 || py0 > sy1 {
                        return None;
                    }
                }
                Some((at, pl.bx, pl.paper, p.scenes.get(&pl.page).map(|h| h.scene.clone()), pl.page.clone()))
            })
            .take(CAST_PAGES)
            .collect();
        Some((frame.clear, picked))
    })?;
    let pages = picked
        .into_iter()
        .map(|(at, part, paper, scene, id)| opennote_remote::NotePage {
            id,
            place: canvas::cast::place(at, part, paper.as_ref()),
            // The scene's address: `ink` keeps the scene, so no other gets it meanwhile.
            version: scene.as_ref().map_or(0, |s| Arc::as_ptr(s) as u64),
            ink: Arc::new(move || scene.as_deref().map(canvas::cast::ink).unwrap_or_default()),
        })
        .collect();
    Some(opennote_remote::Note { head: canvas::cast::head(device, view_px, clear), pages })
}

/// The pictures' files the page sent (`canvasImage`), shared by every host made: a host made
/// again (lost device, Android's surface back) decodes them again as they come into view.
static LIBRARY: OnceLock<Library> = OnceLock::new();

pub fn library() -> &'static Library {
    LIBRARY.get_or_init(|| {
        let lib = Library::new();
        lib.set_max_decode_bytes(decode_budget());
        lib
    })
}

/// Drops the files no page's scene shows any more (a note closed).
fn collect_pictures() {
    let keys: HashSet<u64> = with_page(|p| {
        p.scenes
            .values()
            .flat_map(|s| s.scene.image_keys().collect::<Vec<_>>())
            .collect()
    });
    library().retain(&keys);
}

fn with_page<R>(f: impl FnOnce(&mut Page) -> R) -> R {
    f(lock(&PAGE).get_or_insert_with(Default::default))
}

/// Whether the canvas has a scene of this id.
pub(crate) fn holds_scene(page_id: &str) -> bool {
    with_page(|p| p.scenes.contains_key(page_id))
}

/// Extracts any image items already attached to `page_id`'s scene (e.g. PDF background layers).
pub(crate) fn kept_scene_images(page_id: &str) -> Vec<ImageItem> {
    with_page(|p| {
        p.scenes
            .get(page_id)
            .map(|h| {
                h.scene
                    .ops
                    .iter()
                    .filter_map(|op| match op {
                        canvas::Op::Image { key, quad, uv, rot, opacity, .. } => {
                            let mut it = ImageItem::new(*key, quad[0], quad[1], quad[2], quad[3]);
                            it.crop = *uv;
                            it.rotation = *rot;
                            it.opacity = *opacity;
                            Some(it)
                        }
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default()
    })
}

struct StrokeOpEntry {
    ops: Arc<Vec<renderer::builder::RenderOp>>,
    bytes: u64,
    stamp: u64,
}

#[derive(Default)]
struct StrokeOpCache {
    map: HashMap<u64, StrokeOpEntry>,
    bytes: u64,
    clock: u64,
}

impl StrokeOpCache {
    fn estimate_bytes(ops: &[renderer::builder::RenderOp]) -> u64 {
        use renderer::builder::RenderOpKind as K;
        let mut b = (ops.len() * std::mem::size_of::<renderer::builder::RenderOp>()) as u64;
        for op in ops {
            match &op.kind {
                K::Highlighter { caps } | K::Ink { caps } | K::Glow { caps, .. } => {
                    b += (caps.len() * std::mem::size_of::<renderer::capsule::Capsule>()) as u64;
                }
                K::Fill {
                    area, hatch_caps, ..
                } => {
                    b += (area.len() * std::mem::size_of::<nib::geometry::XY>()) as u64;
                    b += (hatch_caps.len() * std::mem::size_of::<renderer::capsule::Capsule>())
                        as u64;
                }
                K::Arrow { .. } => {}
            }
        }
        b.max(64)
    }

    fn get(&mut self, key: u64) -> Option<Arc<Vec<renderer::builder::RenderOp>>> {
        self.clock += 1;
        let clock = self.clock;
        self.map.get_mut(&key).map(|e| {
            e.stamp = clock;
            Arc::clone(&e.ops)
        })
    }

    fn insert(&mut self, key: u64, ops: Arc<Vec<renderer::builder::RenderOp>>, max_bytes: u64) {
        const MAX_ENTRIES: usize = 8192;
        let bytes = Self::estimate_bytes(&ops);
        self.clock += 1;
        if let Some(old) = self.map.insert(
            key,
            StrokeOpEntry {
                ops,
                bytes,
                stamp: self.clock,
            },
        ) {
            self.bytes = self.bytes.saturating_sub(old.bytes);
        }
        self.bytes += bytes;
        if self.map.len() > MAX_ENTRIES || self.bytes > max_bytes {
            // Smoothly evict the oldest half instead of wiping the whole cache at once.
            let mut order: Vec<(u64, u64)> =
                self.map.iter().map(|(&k, e)| (e.stamp, k)).collect();
            order.sort_unstable();
            let target_len = self.map.len() / 2;
            let target_bytes = max_bytes * 3 / 4;
            for (_, k) in order {
                if self.map.len() <= target_len && self.bytes <= target_bytes {
                    break;
                }
                if let Some(removed) = self.map.remove(&k) {
                    self.bytes = self.bytes.saturating_sub(removed.bytes);
                }
            }
        }
    }
}

static STROKE_OP_CACHE: OnceLock<Mutex<StrokeOpCache>> = OnceLock::new();

fn stroke_op_cache_budget() -> u64 {
    let (_, cpu) = budgets();
    (cpu / 4).clamp(16 << 20, 64 << 20)
}

fn stroke_fingerprint(s: &Stroke) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.id.hash(&mut h);
    s.tool.hash(&mut h);
    s.color.hash(&mut h);
    s.width.to_bits().hash(&mut h);
    s.opacity.to_bits().hash(&mut h);
    s.pen_style.as_ref().map(std::mem::discriminant).hash(&mut h);
    s.line_style.as_ref().map(std::mem::discriminant).hash(&mut h);
    s.shape_kind.as_ref().map(std::mem::discriminant).hash(&mut h);
    s.fill.as_ref().map(std::mem::discriminant).hash(&mut h);
    s.modeled.as_ref().map(std::mem::discriminant).hash(&mut h);
    s.is_shape.hash(&mut h);
    s.closed.hash(&mut h);
    s.arrow.hash(&mut h);
    s.fill_color.hash(&mut h);
    s.fill_opacity.map(f64::to_bits).hash(&mut h);
    s.pen_end.hash(&mut h);
    s.rotation.map(f64::to_bits).hash(&mut h);
    s.highlight_alpha.map(f64::to_bits).hash(&mut h);
    s.dash_offset.map(f64::to_bits).hash(&mut h);
    s.fill_only.hash(&mut h);
    s.points.len().hash(&mut h);
    for p in &s.points {
        p.x.to_bits().hash(&mut h);
        p.y.to_bits().hash(&mut h);
        p.pressure.to_bits().hash(&mut h);
    }
    h.finish()
}

/// Returns cached GPU `RenderOp` tessellation for `s`, computing only newly created/modified strokes.
pub(crate) fn stroke_ops_cached(s: &Stroke) -> Arc<Vec<renderer::builder::RenderOp>> {
    let key = stroke_fingerprint(s);
    let cache = STROKE_OP_CACHE.get_or_init(Default::default);
    if let Some(hit) = lock(cache).get(key) {
        return hit;
    }
    let built = Arc::new(renderer::builder::build_stroke_ops(s));
    lock(cache).insert(key, Arc::clone(&built), stroke_op_cache_budget());
    built
}

/// Batch lookup/insert against `STROKE_OP_CACHE` (2 mutex locks total per page instead of 1-2 per stroke).
pub(crate) fn stroke_ops_cached_batch(
    strokes: &[Stroke],
) -> Vec<Arc<Vec<renderer::builder::RenderOp>>> {
    if strokes.is_empty() {
        return Vec::new();
    }
    let cache = STROKE_OP_CACHE.get_or_init(Default::default);
    let keys: Vec<u64> = strokes.iter().map(stroke_fingerprint).collect();
    let mut out: Vec<Option<Arc<Vec<renderer::builder::RenderOp>>>> = vec![None; strokes.len()];
    let mut misses: Vec<(usize, u64)> = Vec::new();
    {
        let mut g = lock(cache);
        for (i, &key) in keys.iter().enumerate() {
            if let Some(hit) = g.get(key) {
                out[i] = Some(hit);
            } else {
                misses.push((i, key));
            }
        }
    }
    if !misses.is_empty() {
        let built: Vec<(usize, u64, Arc<Vec<renderer::builder::RenderOp>>)> = misses
            .into_iter()
            .map(|(i, key)| (i, key, Arc::new(renderer::builder::build_stroke_ops(&strokes[i]))))
            .collect();
        let max_bytes = stroke_op_cache_budget();
        let mut g = lock(cache);
        for (i, key, ops) in built {
            g.insert(key, Arc::clone(&ops), max_bytes);
            out[i] = Some(ops);
        }
    }
    out.into_iter().map(|o| o.expect("filled")).collect()
}

/// Updates `page_id`'s scene strokes on the GPU while keeping existing image layers (PDF backgrounds,
/// rendered text/latex/photo blocks) beneath the ink. Reuses cached stroke ops for O(1) incremental ink.
pub(crate) fn put_page_strokes(page_id: &str, strokes: &[Stroke]) {
    let mut layers: Vec<OpsLayer<'_>> = Vec::new();
    for it in kept_scene_images(page_id) {
        layers.push(OpsLayer::Image(it));
    }
    let cached = stroke_ops_cached_batch(strokes);
    if !cached.is_empty() {
        let refs: Vec<&[renderer::builder::RenderOp]> =
            cached.iter().map(|c| c.as_slice()).collect();
        layers.push(OpsLayer::Ink(refs));
    }
    let scene = Scene::from_layers(&layers);
    put_scene(page_id, Some(scene));
}

/// Updates the GPU overlay scene from a structured `OverlaySpec` and optional live stroke preview.
pub(crate) fn set_overlay_spec(
    spec: Option<&canvas::OverlaySpec>,
    shape: Option<&Stroke>,
) -> (bool, usize, usize) {
    let empty = spec.is_none_or(canvas::OverlaySpec::is_empty) && shape.is_none();
    if empty {
        with_page(|p| {
            if p.overlay.take().is_some() {
                p.overlay_changed = true;
            }
        });
        return (attached(), 0, 0);
    }
    let mut scene = Scene::default();
    if let Some(s) = shape {
        let ops = renderer::builder::build_stroke_ops(s);
        scene.extend(Scene::from_layers(&[OpsLayer::Ink(vec![ops.as_slice()])]));
    }
    if let Some(sp) = spec {
        scene.extend(sp.build_scene());
    }
    let caps = scene.caps.len();
    let ops = scene.ops.len();
    let arc = Arc::new(scene);
    with_page(|p| {
        p.overlay = Some(arc);
        p.overlay_changed = true;
    });
    (attached(), caps, ops)
}

/// The overlay as a scene of its own (surface px); None: nothing over the notes.
pub(crate) fn set_overlay(scene: Option<Scene>) {
    with_page(|p| {
        p.overlay = scene.map(Arc::new);
        p.overlay_changed = true;
    });
}

/// Clears any GPU selection glow / drag scene.
pub(crate) fn clear_selection() {
    with_page(|p| {
        if p.selection.take().is_some() {
            p.selection_scenes_changed = true;
        }
    });
}

/// Updates only the selection drag transform (120Hz without re-tessellating selection ink).
pub(crate) fn set_selection_drag(drag: Option<DragTransform>) -> bool {
    with_page(|p| {
        let Some(sel) = p.selection.as_mut() else {
            return false;
        };
        if sel.drag != drag {
            sel.drag = drag;
            p.selection_drag_changed = true;
        }
        true
    })
}

/// Uploads the GPU selection halo + dragged ink scene for `strokes`.
pub(crate) fn set_selection_strokes(
    strokes: &[Stroke],
    drag: Option<DragTransform>,
    glow_hex: &str,
    glow_alpha: f32,
    glow_radius: f32,
) -> (bool, usize, usize) {
    if strokes.is_empty() {
        clear_selection();
        return (attached(), 0, 0);
    }
    let glow_rgba = renderer::color::Rgba::parse(glow_hex, glow_alpha.clamp(0.0, 1.0));
    let non_hl: Vec<Stroke> = strokes
        .iter()
        .filter(|s| s.tool != "highlighter")
        .cloned()
        .collect();
    let glow_ops =
        renderer::builder::build_glow_ops(&non_hl, f64::from(glow_radius.clamp(0.5, 48.0)), glow_rgba);
    let glow_refs: Vec<&[renderer::builder::RenderOp]> = (!glow_ops.is_empty())
        .then_some(glow_ops.as_slice())
        .into_iter()
        .collect();
    let glow_scene = Arc::new(Scene::from_layers(&[OpsLayer::Ink(glow_refs)]));

    let stroke_ops: Vec<Vec<renderer::builder::RenderOp>> =
        strokes.iter().map(renderer::builder::build_stroke_ops).collect();
    let mut drag_refs: Vec<&[renderer::builder::RenderOp]> =
        Vec::with_capacity(stroke_ops.len() + usize::from(!glow_ops.is_empty()));
    if !glow_ops.is_empty() {
        drag_refs.push(&glow_ops);
    }
    for op in &stroke_ops {
        drag_refs.push(op.as_slice());
    }
    let drag_scene = Arc::new(Scene::from_layers(&[OpsLayer::Ink(drag_refs)]));
    let glow_caps = glow_scene.caps.len();
    let drag_caps = drag_scene.caps.len();
    with_page(|p| {
        p.selection = Some(SelectionState {
            glow: glow_scene,
            drag_scene,
            drag,
        });
        p.selection_scenes_changed = true;
        p.selection_drag_changed = false;
    });
    (attached(), glow_caps, drag_caps)
}

/// The scene of page `id` (None: it goes). Returns at once.
pub fn put_scene(id: &str, scene: Option<Scene>) {
    put_scene_with(id, scene, None);
}

/// `put_scene`, and with it the overlay from then on (Some): both on the same frame.
fn put_scene_with(id: &str, scene: Option<Scene>, overlay: Option<Option<Scene>>) {
    with_page(|p| {
        if let Some(o) = overlay {
            p.overlay = o.map(Arc::new);
            p.overlay_changed = true;
        }
        let old = match scene {
            Some(s) => {
                let bytes = held_bytes(&s);
                p.bytes += bytes;
                p.scenes.insert(
                    id.to_string(),
                    Held {
                        scene: Arc::new(s),
                        bytes,
                    },
                )
            }
            None => p.scenes.remove(id),
        };
        if let Some(o) = old {
            p.bytes -= o.bytes;
        }
        p.changed.insert(id.to_string());
    });
}

// ------------------------------------------------------------------------------------------------
// Memory (ADR-007): bounded by the device, never by the note's length.

/// The budgets set by a caller (bench, tests), bytes; 0: derived from the device.
static GPU_BUDGET: AtomicU64 = AtomicU64::new(0);
static CPU_BUDGET: AtomicU64 = AtomicU64::new(0);

/// The device's memory (bytes), queried once and cached (zero per-frame syscalls).
fn device_memory() -> Option<u64> {
    static MEM: OnceLock<Option<u64>> = OnceLock::new();
    *MEM.get_or_init(|| {
        #[cfg(unix)]
        {
            // SAFETY: sysconf only reads system values.
            let (pages, size) = unsafe {
                (
                    libc::sysconf(libc::_SC_PHYS_PAGES),
                    libc::sysconf(libc::_SC_PAGESIZE),
                )
            };
            if pages > 0 && size > 0 {
                return Some(pages as u64 * size as u64);
            }
        }
        None
    })
}

/// Decoded picture texture GPU budget (bytes), scaled to system RAM to prevent mobile OOM kills.
pub fn picture_budget() -> u64 {
    const MB: u64 = 1 << 20;
    device_memory()
        .map(|m| (m / 32).clamp(48 * MB, 256 * MB))
        .unwrap_or(128 * MB)
}

/// Maximum transient allocation (bytes) allowed for decoding a single image.
pub fn decode_budget() -> u64 {
    const MB: u64 = 1 << 20;
    device_memory()
        .map(|m| (m / 12).clamp(128 * MB, 640 * MB))
        .unwrap_or(256 * MB)
}

/// The pages' scenes on the GPU: a 48th of the device's memory (iPad and Android GPUs share it
/// with the app), between 32 and 256 MB. What the bridge keeps (scenes and the strokes' ops):
/// twice that.
pub fn budgets() -> (u64, u64) {
    const MB: u64 = 1 << 20;
    let derived = device_memory()
        .map(|m| (m / 48).clamp(32 * MB, 256 * MB))
        .unwrap_or(96 * MB);
    let gpu = match GPU_BUDGET.load(Ordering::Relaxed) {
        0 => derived,
        b => b,
    };
    let cpu = match CPU_BUDGET.load(Ordering::Relaxed) {
        0 => gpu * 2,
        b => b,
    };
    (gpu, cpu)
}

/// Beyond the memory budget, the scenes longest away from the view go (never one near it, nor
/// `keep`), with their strokes' ops; the page is told (`dropped`) and sends them again when they
/// come near. Returns the ids that went.
fn evict_for_memory(keep: &str) -> Vec<String> {
    let (_, budget) = budgets();
    let out = with_page(|p| {
        if p.bytes <= budget || (p.near_now.is_empty() && !p.scenes.is_empty()) {
            return Vec::new();
        }
        let mut cands: Vec<(u64, String)> = p
            .scenes
            .iter()
            .filter(|(id, h)| h.bytes > 1024 && id.as_str() != keep && !p.near_now.contains(*id))
            .map(|(id, _)| (p.near_at.get(id).copied().unwrap_or(0), id.clone()))
            .collect();
        cands.sort();
        let mut out = Vec::new();
        for (_, id) in cands {
            if p.bytes <= budget {
                break;
            }
            if let Some(h) = p.scenes.remove(&id) {
                p.bytes -= h.bytes;
                p.changed.insert(id.clone());
                p.near_at.remove(&id);
                p.dropped += 1;
                out.push(id);
            }
        }
        out
    });
    if !out.is_empty() {
        let mut ops = lock(&SCENE_OPS);
        let map = ops.get_or_insert_with(Default::default);
        for id in &out {
            map.remove(id);
        }
    }
    out
}

/// Scene ids near the view the canvas does not have (in view first), and their generation.
pub fn missing() -> (Vec<String>, u64) {
    with_page(|p| (p.missing.clone(), p.missing_gen))
}

/// Every scene goes.
pub fn clear_scenes() {
    with_page(|p| {
        let ids: Vec<String> = p.scenes.keys().cloned().collect();
        p.changed.extend(ids);
        p.scenes.clear();
        p.bytes = 0;
    });
}

/// The page's frame. Returns at once.
pub fn put_frame(frame: FrameSpec) {
    with_page(|p| {
        p.frame = Some(frame);
        p.frame_changed = true;
    });
}

type SceneUpdates = Vec<(String, Option<Arc<Scene>>)>;
type PageFrame = FrameSpec;

struct ExtraChanges {
    underlay: Option<Option<Arc<Scene>>>,
    drag_layer: Option<(Option<Arc<Scene>>, Option<DragTransform>)>,
    drag_tf: Option<Option<DragTransform>>,
    overlay: Option<Option<Arc<Scene>>>,
}

/// What the draw must give its host: everything for a new host, else what changed (and the
/// surface alone when only it moved).
fn take_changes(all: bool) -> (SceneUpdates, Option<PageFrame>, Option<[f64; 3]>, ExtraChanges) {
    with_page(|p| {
        let frame_changed = std::mem::take(&mut p.frame_changed);
        let sel_scenes_changed = std::mem::take(&mut p.selection_scenes_changed);
        let sel_drag_changed = std::mem::take(&mut p.selection_drag_changed);
        let overlay_changed = std::mem::take(&mut p.overlay_changed);
        let surface = p.surface.take();
        if all {
            p.changed.clear();
            let extra = ExtraChanges {
                underlay: Some(p.selection.as_ref().map(|s| s.glow.clone())),
                drag_layer: Some((
                    p.selection.as_ref().map(|s| s.drag_scene.clone()),
                    p.selection.as_ref().and_then(|s| s.drag),
                )),
                drag_tf: None,
                overlay: Some(p.overlay.clone()),
            };
            (
                p.scenes
                    .iter()
                    .map(|(k, v)| (k.clone(), Some(v.scene.clone())))
                    .collect(),
                p.frame.clone(),
                None,
                extra,
            )
        } else {
            let ids: Vec<String> = p.changed.drain().collect();
            let updates = ids
                .into_iter()
                .map(|id| {
                    let s = p.scenes.get(&id).map(|h| h.scene.clone());
                    (id, s)
                })
                .collect();
            let frame = if frame_changed { p.frame.clone() } else { None };
            let extra = ExtraChanges {
                underlay: sel_scenes_changed
                    .then(|| p.selection.as_ref().map(|s| s.glow.clone())),
                drag_layer: sel_scenes_changed.then(|| {
                    (
                        p.selection.as_ref().map(|s| s.drag_scene.clone()),
                        p.selection.as_ref().and_then(|s| s.drag),
                    )
                }),
                drag_tf: (!sel_scenes_changed && sel_drag_changed)
                    .then(|| p.selection.as_ref().and_then(|s| s.drag)),
                overlay: overlay_changed.then(|| p.overlay.clone()),
            };
            (updates, frame, if frame_changed { None } else { surface }, extra)
        }
    })
}

/// After a draw: what is near the view (kept from eviction) and what it misses (the page sends
/// it). Only when the host's lists changed.
fn note_near(near: &[String], missing: &[String]) {
    with_page(|p| {
        note_near_page(p, near, missing);
    });
}

fn note_near_page(p: &mut Page, near: &[String], missing: &[String]) {
    p.near_tick += 1;
    let t = p.near_tick;
    for id in near {
        p.near_at.insert(id.clone(), t);
    }
    p.near_now = near.iter().cloned().collect();
    if p.missing != missing {
        p.missing = missing.to_vec();
        p.missing_gen += 1;
    }
}

// ------------------------------------------------------------------------------------------------
// What the canvas reports: written by the draw and the lifecycle, read by `canvasStats`.

#[derive(Clone, Debug, Default)]
struct Status {
    attached: bool,
    adapter: Option<String>,
    backend: Option<String>,
    /// The last error: attach, draw, a frame that failed, a lost device.
    error: Option<String>,
    /// Errors recorded in this run (every host's device, attach failures).
    errors: u64,
    /// The current host's frames.
    frames: u64,
    last_draw_ms: f64,
    worst_draw_ms: f64,
    width: u32,
    height: u32,
    failed_frames: u64,
    skipped_frames: u64,
    skipped_pages: u64,
    /// Hosts made again (lost device, a panic caught).
    recreated: u64,
    lost: u64,
    /// Why Android left Vulkan for GLES in this run.
    fallback: Option<String>,
    /// The host's driver, downlevel flags and self-test; the first error of the run.
    diag: Option<String>,
    first_error: Option<String>,
    /// The pages' scenes on the host (ADR-007).
    pages: canvas::pages::PageStats,
    /// Time-to-ink of pages entering the view: samples, p50, p95, max (ms).
    ink: (usize, f64, f64, f64),
    /// The last frame drew all that is in view: every page there, with its ink.
    shown: bool,
    /// When (clock_ms) the view last became complete: every page in view drawn with its ink.
    ink_complete_ms: f64,
    /// How long that took (ms): from the frame being asked for (a note opened, the canvas made)
    /// to the view being complete.
    ink_ready_ms: f64,
    /// The GPU's own time per frame (the PC's stand-in waits for it): last, worst.
    gpu_ms: (f64, f64),
    /// The pictures' textures on the device (count, bytes) and their budget.
    pictures: usize,
    picture_bytes: u64,
    picture_budget: u64,
}

static STATUS: Mutex<Option<Status>> = Mutex::new(None);

fn with_status<R>(f: impl FnOnce(&mut Status) -> R) -> R {
    f(lock(&STATUS).get_or_insert_with(Default::default))
}

fn note_error(e: String) {
    with_status(|s| {
        s.errors += 1;
        if s.first_error.is_none() {
            s.first_error = Some(e.clone());
        }
        s.error = Some(e);
    });
}

/// `canvasStats`: the GPU, frames, errors, never waiting for a draw.
pub fn status_json() -> Value {
    let s = with_status(|s| s.clone());
    let l = library().stats();
    let (scenes, capsules, bytes, missing, dropped, sample) = with_page(|p| {
        // A few ids, for the crash report: what the view misses, and some of what is held.
        let mut sample: Vec<String> = p
            .missing
            .iter()
            .take(4)
            .map(|m| format!("missing {m}"))
            .collect();
        sample.extend(p.scenes.keys().take(4).map(|k| format!("held {k}")));
        (
            p.scenes.len(),
            p.scenes.values().map(|s| s.scene.caps.len()).sum::<usize>(),
            p.bytes,
            p.missing.len(),
            p.dropped,
            sample,
        )
    });
    let rust_ops: usize = lock(&SCENE_OPS)
        .as_ref()
        .map(|m| m.values().map(|v| v.ops.len()).sum())
        .unwrap_or(0);
    let (gpu_budget, cpu_budget) = budgets();

    let (ink_val, telemetry_val, host_stats) =
        lock(&HOST)
            .host
            .as_ref()
            .map_or((s.ink, json!(null), None), |h| {
                let mut w = h.ink_waits();
                w.sort_by(f32::total_cmp);
                let q = |p: f64| {
                    if w.is_empty() {
                        f64::NAN
                    } else {
                        w[((w.len() - 1) as f64 * p).round() as usize] as f64
                    }
                };
                let ink = (
                    w.len(),
                    q(0.5),
                    q(0.95),
                    w.last().map_or(f64::NAN, |v| *v as f64),
                );
                let t = h.stats().telemetry;
                let telem = json!({
                    "p50CpuUs": t.p50_cpu_us,
                    "p95CpuUs": t.p95_cpu_us,
                    "p99CpuUs": t.p99_cpu_us,
                    "maxCpuUs": t.max_cpu_us,
                    "p50DtUs": t.p50_dt_us,
                    "p95DtUs": t.p95_dt_us,
                    "p99DtUs": t.p99_dt_us,
                    "maxDtUs": t.max_dt_us,
                    "avgBytesUploaded": t.avg_bytes_uploaded,
                    "avgDrawCalls": t.avg_draw_calls,
                    "droppedFramePct": t.dropped_frame_pct,
                    "spikesUnder4_2ms": t.spikes_under_4_2_ms,
                    "spikes4_2To8_5ms": t.spikes_4_2_to_8_5_ms,
                    "spikes8_5To12_5ms": t.spikes_8_5_to_12_5_ms,
                    "spikesOver12_5ms": t.spikes_over_12_5_ms,
                });
                (ink, telem, Some(h.stats()))
            });

    let mut pages = pages_json(
        &s, scenes, bytes, missing, dropped, rust_ops, gpu_budget, cpu_budget, ink_val,
    );
    pages["ids"] = json!(sample);
    json!({
        "attached": s.attached,
        "adapter": s.adapter,
        "backend": s.backend,
        "error": s.error,
        "errors": s.errors,
        "frames": s.frames,
        "lastDrawMs": s.last_draw_ms,
        "worstDrawMs": s.worst_draw_ms,
        "width": s.width,
        "height": s.height,
        "scenes": scenes,
        "capsules": capsules,
        "failedFrames": s.failed_frames,
        "skippedFrames": s.skipped_frames,
        "skippedPages": s.skipped_pages,
        "recreated": s.recreated,
        "lost": s.lost,
        "fallback": s.fallback,
        "diag": s.diag,
        "firstError": s.first_error,
        "pictures": json!({
                "files": l.files,
                "drawn": l.drawn,
                "fileBytes": l.file_bytes,
                "pending": l.pending,
                "decodes": l.decodes,
                "decodeMs": l.decode_ms.round(),
                "failed": l.failed,
                "lastFailure": l.last_failure,
                "textures": host_stats.as_ref().map_or(s.pictures, |st| st.pictures),
                "textureBytes": host_stats.as_ref().map_or(s.picture_bytes, |st| st.picture_bytes),
                "budget": host_stats.as_ref().map_or(s.picture_budget, |st| st.picture_budget),
            }),
        "viewport": crate::viewport_service::status(),
        "telemetry": telemetry_val,
        "pages": pages,
    })
}

#[allow(clippy::too_many_arguments)]
fn pages_json(
    s: &Status,
    scenes: usize,
    bytes: u64,
    missing: usize,
    dropped: u64,
    rust_ops: usize,
    gpu_budget: u64,
    cpu_budget: u64,
    ink: (usize, f64, f64, f64),
) -> Value {
    let mb = |b: u64| (b as f64 / 1048576.0 * 100.0).round() / 100.0;
    let pg = &s.pages;
    json!({
            "held": scenes,
            "heldMB": mb(bytes),
            "cpuBudgetMB": mb(cpu_budget),
            "strokesKept": rust_ops,
            "dropped": dropped,
            "missing": missing,
            "onHost": pg.held,
            "resident": pg.resident,
            "gpuMB": mb(pg.gpu_bytes),
            "gpuBudgetMB": mb(gpu_budget),
            "uploads": pg.uploads,
            "evictions": pg.evictions,
            "drawn": pg.drawn,
            "drawnCapsules": pg.drawn_caps,
            "visibleMissing": pg.visible_missing,
            "inkWait": { "n": ink.0, "p50": ink.1, "p95": ink.2, "max": ink.3, "unfilled": pg.ink_unfilled },
            "shown": s.shown,
            "inkCompleteMs": s.ink_complete_ms,
            "inkReadyMs": s.ink_ready_ms,
            "gpuMs": s.gpu_ms.0,
            "worstGpuMs": s.gpu_ms.1,
    })
}

fn attached() -> bool {
    with_status(|s| s.attached)
}

// ------------------------------------------------------------------------------------------------
// The GPU objects: locked by the render thread for a draw and by the surface's lifecycle.

/// What a host draws into, kept to make the host again.
pub enum Surface {
    /// An offscreen texture on the PC's GPU (tests, the JVM test of the JNI library).
    Offscreen,
    /// A `CAMetalLayer` (iOS); the shell keeps it while attached.
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    Layer(std::ptr::NonNull<std::ffi::c_void>),
    /// An `ANativeWindow` (Android) with one reference of ours, released when this goes.
    #[cfg(target_os = "android")]
    Window(std::ptr::NonNull<ndk_sys::ANativeWindow>),
}

// SAFETY: the layer and the window are plain handles the shells hand over; they are only read
// under `HOST`'s lock (one thread at a time), and the window's reference is released once, on drop.
unsafe impl Send for Surface {}

#[cfg(target_os = "android")]
impl Drop for Surface {
    fn drop(&mut self) {
        if let Surface::Window(w) = self {
            // SAFETY: `w` holds the one reference acquired when the window was attached; this
            // drop is its only release, after the host using it was dropped (`drop_host`).
            unsafe { ndk_sys::ANativeWindow_release(w.as_ptr()) };
        }
    }
}

struct Slot {
    host: Option<CanvasHost>,
    surface: Option<Surface>,
    size: (u32, u32),
    /// The host has not had the page's scenes yet.
    fresh: bool,
    /// The host must be made again (lost device, a panic); ticks until the next attempt.
    remake: bool,
    wait: u32,
    attempts: u32,
    /// Frames this host drew, and its errors before them (counted into the status).
    host_frames: u64,
    host_errors: u64,
    /// The host's near / missing lists as last given to `PAGE`, its time-to-ink samples as last
    /// summed up, and whether the view was complete (every page in it with its ink).
    near_gen: u64,
    ink_samples: usize,
    complete: bool,
    shown: bool,
    /// When (clock_ms) the frame now drawn was asked for: the canvas made or a new frame set.
    asked_at: f64,
}

static HOST: Mutex<Slot> = Mutex::new(Slot {
    host: None,
    surface: None,
    size: (0, 0),
    fresh: false,
    remake: false,
    wait: 0,
    attempts: 0,
    host_frames: 0,
    host_errors: 0,
    near_gen: u64::MAX,
    ink_samples: usize::MAX,
    complete: false,
    shown: false,
    asked_at: 0.0,
});

/// The PC's stand-in shell waits for the GPU after each frame (as a surface's next image would).
static GPU_WAIT: AtomicBool = AtomicBool::new(false);
/// The time-to-ink samples start again at the next draw (a bench's run).
static RESET_INK: AtomicBool = AtomicBool::new(false);

pub fn set_gpu_wait(on: bool) {
    GPU_WAIT.store(on, Ordering::Relaxed);
}

/// Android only: Vulkan failed in this run, GLES from now on.
static USE_GL: AtomicBool = AtomicBool::new(false);
const GL_FALLBACK: bool = cfg!(target_os = "android");
/// A Vulkan host reporting errors within its first frames is not trusted.
const TRUST_AFTER_FRAMES: u64 = 3;

fn make_host(surface: &Surface, w: u32, h: u32) -> Result<(CanvasHost, String), String> {
    match surface {
        Surface::Offscreen => CanvasHost::offscreen(w, h),
        #[cfg(any(target_os = "ios", target_os = "macos"))]
        // SAFETY: the shell keeps the CAMetalLayer alive while attached and detaches (synchronously)
        // before releasing it, so the surface never outlives the layer.
        Surface::Layer(layer) => unsafe {
            CanvasHost::attach(
                canvas::wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer.as_ptr()),
                w,
                h,
                canvas::wgpu::Backends::METAL,
            )
        },
        #[cfg(target_os = "android")]
        Surface::Window(win) => {
            use canvas::wgpu::rwh::{
                AndroidDisplayHandle, AndroidNdkWindowHandle, RawDisplayHandle, RawWindowHandle,
            };
            let target = || canvas::wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: RawDisplayHandle::Android(AndroidDisplayHandle::new()),
                raw_window_handle: RawWindowHandle::AndroidNdk(AndroidNdkWindowHandle::new(
                    win.cast(),
                )),
            };
            if !USE_GL.load(Ordering::SeqCst) {
                if let Some(gpu) = fragile_vulkan_gpu() {
                    fall_back_to_gl(format!(
                        "gles chosen at start: Vulkan on {gpu} (Mali before Valhall) draws the canvas wrong"
                    ));
                }
            }
            // SAFETY (both attaches): the window holds our reference until the slot drops the host
            // first and then the window (`drop_host`), so the surface never outlives it.
            if !USE_GL.load(Ordering::SeqCst) {
                match unsafe { CanvasHost::attach(target(), w, h, canvas::wgpu::Backends::VULKAN) }
                {
                    Ok(r) => return Ok(r),
                    Err(e) => fall_back_to_gl(format!("vulkan attach: {e}")),
                }
            }
            unsafe { CanvasHost::attach(target(), w, h, canvas::wgpu::Backends::GL) }
        }
    }
}

/// The device's Vulkan GPU when it is a Mali before Valhall (asked once per run).
///
/// 3.0.8 moved Android off GLES unless the last run ended in a native crash. On a Galaxy Tab A8
/// (Mali-G52, Android 14) the canvas then drew filled shapes black, drew strokes away from where
/// the page put them while scrolling, and the app ended a second after a note opened, with no
/// exit record that named a native crash, so it never fell back. Until 3.0.7 that tablet drew on
/// GLES and was right. Midgard and Bifrost Malis draw on GLES from the start.
#[cfg(target_os = "android")]
fn fragile_vulkan_gpu() -> Option<String> {
    static GPU: OnceLock<Option<String>> = OnceLock::new();
    GPU.get_or_init(|| {
        let vk = canvas::wgpu::Backends::VULKAN;
        let inst = canvas::wgpu::Instance::new(&canvas::wgpu::InstanceDescriptor {
            backends: vk,
            ..Default::default()
        });
        inst.enumerate_adapters(vk)
            .iter()
            .map(|a| a.get_info().name)
            .find(|name| mali_before_valhall(name))
    })
    .clone()
}

/// Midgard (Mali-T…) and Bifrost (Mali-G31, G51, G52, G71, G72, G76). Valhall and later (G57,
/// G68, G77, G78, G310, G510, G610, G710, G615, G715, G720, …) keep Vulkan.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn mali_before_valhall(name: &str) -> bool {
    let Some(rest) = name.trim().strip_prefix("Mali-") else {
        return false;
    };
    if rest.starts_with('T') {
        return true;
    }
    let Some(model) = rest.strip_prefix('G') else {
        return false;
    };
    let digits: String = model.chars().take_while(char::is_ascii_digit).collect();
    matches!(digits.as_str(), "31" | "51" | "52" | "71" | "72" | "76")
}

fn fall_back_to_gl(why: String) {
    if GL_FALLBACK && !USE_GL.swap(true, Ordering::SeqCst) {
        with_status(|s| s.fallback = Some(why.clone()));
        note_error(why);
    }
}

/// Android: GLES from the start of this run (before the first attach). The shell asks for it when
/// a run with the canvas on ended in a crash: a GPU driver's segfault (Mali's Vulkan) ends the
/// process past anything Rust can catch, and would otherwise end every run the same way.
pub fn prefer_gl(why: &str) {
    fall_back_to_gl(format!("gles chosen at start: {why}"));
}

/// Puts a new host in the slot (the old one dropped first: a window takes one producer at a time).
fn install(slot: &mut Slot, w: u32, h: u32) -> bool {
    drop_host(slot);
    let Some(surface) = slot.surface.as_ref() else {
        return false;
    };
    match make_host(surface, w, h) {
        Ok((mut host, name)) => {
            host.set_gpu_budget(budgets().0);
            host.set_picture_budget(picture_budget());
            host.set_library(library().clone());
            let backend = format!("{:?}", host.backend());
            let diag = host.diag().to_string();
            slot.host = Some(host);
            slot.size = (w, h);
            slot.fresh = true;
            slot.remake = false;
            slot.attempts = 0;
            slot.host_frames = 0;
            slot.asked_at = clock_ms();
            slot.host_errors = 0;
            slot.near_gen = u64::MAX;
            slot.ink_samples = usize::MAX;
            slot.complete = false;
            with_status(|s| {
                s.attached = true;
                s.adapter = Some(name);
                s.backend = Some(backend);
                s.diag = Some(diag);
                s.frames = 0;
                s.width = w;
                s.height = h;
            });
            true
        }
        Err(e) => {
            with_status(|s| s.attached = false);
            note_error(format!("attach: {e}"));
            false
        }
    }
}

/// Drops the host, whatever state a panic left it in.
fn drop_host(slot: &mut Slot) {
    if let Some(host) = slot.host.take() {
        if catch_unwind(AssertUnwindSafe(move || drop(host))).is_err() {
            note_error("the host panicked while it was freed".into());
        }
    }
}

/// A host for `surface`, `w` x `h` device px, made the active one (any earlier one goes first).
/// False when no GPU could draw into it (the reason in the status).
pub fn attach(surface: Surface, w: u32, h: u32) -> bool {
    let mut slot = lock(&HOST);
    drop_host(&mut slot);
    slot.surface = None;
    slot.surface = Some(surface);
    let ok = install(&mut slot, w, h);
    if !ok {
        slot.surface = None;
    }
    ok
}

/// An offscreen host (tests).
pub fn attach_offscreen(w: u32, h: u32) -> bool {
    attach(Surface::Offscreen, w, h)
}

/// The surface's new size (device px).
pub fn resize(w: u32, h: u32) {
    let mut slot = lock(&HOST);
    slot.size = (w, h);
    if let Some(host) = slot.host.as_mut() {
        host.resize(w, h);
        let s = host.stats();
        with_status(|st| {
            st.width = s.width;
            st.height = s.height;
        });
    }
}

/// The surface goes: when this returns no draw uses it, and the window is released.
pub fn detach() {
    let mut slot = lock(&HOST);
    drop_host(&mut slot);
    slot.surface = None;
    slot.remake = false;
    with_status(|s| s.attached = false);
}

/// Waits (at most `ms`) until no picture is being decoded (tests, the PC harness's snapshot: a
/// shell draws decoded pictures at its next display frame). True when idle.
pub fn settle_pictures(ms: u64) -> bool {
    library().wait_idle(std::time::Duration::from_millis(ms))
}

/// The offscreen host's pixels (tests): RGBA8, empty when there is none.
pub fn offscreen_pixels() -> Vec<u8> {
    lock(&HOST)
        .host
        .as_mut()
        .map(|h| h.pixels())
        .unwrap_or_default()
}

/// The page's bars drawn as glass (canvas glass.rs), and whether the canvas can.
static GLASS: Mutex<canvas::glass::GlassSpec> = Mutex::new(canvas::glass::GlassSpec {
    bars: Vec::new(),
    scale: 1.0,
    id: 0,
});
/// What lay under them in the last frame drawn (canvas glass.rs `Under::for_labels`): the page's list
/// it is of, the numbers, and how many times they changed. A leaf lock.
static UNDER: Mutex<(u64, Vec<[f32; 6]>, u64)> = Mutex::new((0, Vec::new(), 0));
static CAN_GLASS: AtomicBool = AtomicBool::new(false);

/// `{ rects: [[x, y, w, h]] (CSS px), light: [bool], dpr }`: the bars' places now, and which have light
/// labels. Answers whether they are drawn (`ok`): the page's bars are then clear, else a dense fill.
pub fn canvas_glass(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        rects: Vec<[f32; 4]>,
        dpr: f32,
        #[serde(default)]
        id: u64,
    }
    let req: Req = serde_json::from_str(meta).map_err(|e| format!("canvasGlass: {e}"))?;
    *lock(&GLASS) = canvas::glass::GlassSpec {
        bars: req.rects.iter().map(|r| r.map(|v| v * req.dpr)).collect(),
        scale: req.dpr,
        id: req.id,
    };
    Ok((json!({ "ok": CAN_GLASS.load(Ordering::Relaxed) }).to_string(), Vec::new()))
}

/// What lies under the page's glass bars, for their labels: `{ id, under }`; and its change count.
pub fn glass_under() -> (Value, u64) {
    let u = lock(&UNDER);
    (json!({ "id": u.0, "under": u.1 }), u.2)
}

pub fn glass_under_gen() -> u64 {
    lock(&UNDER).2
}

/// The render thread's draw: what the page changed, then the frame when anything changed.
/// True when a frame was drawn. Without the display's presentation time (the PC's stand-in,
/// tests) the frame is taken as shown a resampling interval from now: the fingers are placed
/// where they are now.
pub fn draw_active() -> bool {
    draw_at(clock_ms() + crate::viewport_service::RESAMPLE_MS)
}

/// The draw of the display frame presented at `present_ms` (the shells' clock: iOS
/// `CADisplayLink.targetTimestamp`, Android Choreographer's frame time plus a vsync period): the
/// camera is advanced to that moment, not to the moment the tick happened to run.
pub fn draw_at(present_ms: f64) -> bool {
    let t = if present_ms.is_finite() {
        present_ms
    } else {
        clock_ms()
    };
    let start = clock_ms();
    TICK_PARTS.with(|p| p.set((0.0, 0.0, Default::default())));
    LOCK_MS.with(|l| l.set(0.0));
    let drawn = catch_unwind(AssertUnwindSafe(|| draw_locked(t))).unwrap_or_else(|_| {
        // Nothing drawn by a host that panicked is trusted: made again at a later tick.
        let mut slot = lock(&HOST);
        drop_host(&mut slot);
        slot.remake = slot.surface.is_some();
        slot.wait = 30;
        with_status(|s| s.attached = false);
        note_error("draw panicked".into());
        false
    });
    let (camera, upload, pace) = TICK_PARTS.with(|p| p.get());
    let lock_ms = LOCK_MS.with(|l| l.get());
    crate::viewport_service::tick_work(clock_ms() - start, camera, upload, lock_ms, pace);
    drawn
}

thread_local! {
    /// This render tick's camera step and scene uploads (ms) and its draw's pacing, for the
    /// gesture's record.
    /// This render tick's wait for the canvas's lock (ms; the page's calls hold it).
    static LOCK_MS: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) };
    static TICK_PARTS: std::cell::Cell<(f64, f64, canvas::host::Pace)> =
        const {
            std::cell::Cell::new((
                0.0,
                0.0,
                canvas::host::Pace {
                    acquire_ms: 0.0,
                    gpu_late: false,
                    drained: false,
                },
            ))
        };
}

fn draw_locked(present_ms: f64) -> bool {
    // An eraser the shell feeds: the ink as it has it by now, on this frame.
    crate::eraser::frame();
    crate::highlight::frame();
    // The camera first (its own lock): advanced to the frame's time whether or not a host draws.
    let t_cam = clock_ms();
    let placed = crate::viewport_service::draw_tick(present_ms);
    let camera_ms = clock_ms() - t_cam;
    TICK_PARTS.with(|p| p.set((camera_ms, 0.0, Default::default())));
    let t_lock = clock_ms();
    let mut guard = lock(&HOST);
    LOCK_MS.with(|l| l.set(clock_ms() - t_lock));
    let slot: &mut Slot = &mut guard;
    if slot.host.is_none() {
        if !slot.remake || slot.surface.is_none() {
            return false;
        }
        if slot.wait > 0 {
            slot.wait -= 1;
            return false;
        }
        let (w, h) = slot.size;
        if !install(slot, w, h) {
            slot.attempts += 1;
            slot.remake = slot.attempts < 10;
            slot.wait = 120;
            return false;
        }
        with_status(|s| s.recreated += 1);
    }
    let fresh = std::mem::take(&mut slot.fresh);
    let Some(host) = slot.host.as_mut() else {
        return false;
    };
    if host.is_lost() {
        let backend = host.backend();
        with_status(|s| s.lost += 1);
        note_error(format!(
            "device lost: {}",
            host.last_error().unwrap_or_default()
        ));
        if backend == canvas::wgpu::Backend::Vulkan {
            fall_back_to_gl("vulkan device lost".into());
        }
        drop_host(slot);
        slot.remake = slot.surface.is_some();
        slot.wait = 0;
        return false;
    }
    let (updates, frame, moved, extra) = take_changes(fresh);
    let t_up = clock_ms();
    for (id, scene) in updates {
        match scene {
            Some(s) => {
                host.put_scene_arc(&id, s);
            }
            None => host.remove_scene(&id),
        }
    }
    if let Some(u) = extra.underlay {
        host.set_underlay(u.as_deref());
    }
    if let Some((d_sc, d_tf)) = extra.drag_layer {
        host.set_drag_layer(d_sc.as_deref(), d_tf);
    } else if let Some(d_tf) = extra.drag_tf {
        host.set_drag_transform(d_tf);
    }
    if let Some(o) = extra.overlay {
        host.set_overlay(o.as_deref());
    }
    if let Some(f) = frame {
        host.set_frame(f);
        if slot.complete {
            slot.asked_at = clock_ms();
        }
        slot.complete = false;
    }
    let upload_ms = clock_ms() - t_up;
    TICK_PARTS.with(|p| p.set((camera_ms, upload_ms, Default::default())));
    if let Some(sf) = moved {
        host.set_surface(sf);
    }
    if RESET_INK.swap(false, Ordering::Relaxed) {
        host.reset_ink_waits();
    }
    host.set_gpu_budget(budgets().0);
    host.set_picture_budget(picture_budget());
    // One transform for everything drawn (ADR-008): the camera's surface while Rust owns the
    // camera, else where the page drew its surface (its own numbers).
    let surface = placed.or(host.frame().surface.map(|[k, x, y]| (k, x, y)));
    if let Some((k, x, y)) = surface {
        host.place(k, x, y);
        // Casting: the viewers place the note as this frame does, on a screen of this size (kept
        // always: a cast that starts while the note is still begins from it).
        let view_px = crate::viewport_service::drawn_zoom().map_or(0.0, |ez| k / ez);
        *lock(&CAST_SCREEN) = ([slot.size.0 as f32, slot.size.1 as f32], view_px as f32, [k, x, y]);
        if crate::remote_service::active() {
            crate::remote_service::broadcast_camera(k, x, y);
        }
    }
    CAN_GLASS.store(true, Ordering::Relaxed);
    host.set_glass(&lock(&GLASS));
    host.frame_ms = crate::viewport_service::frame_ms();
    let result = host.draw();
    let pace = host.pace;
    TICK_PARTS.with(|p| p.set((camera_ms, upload_ms, pace)));
    let mut gpu_ms = None;
    if result == Ok(true) {
        crate::viewport_service::drew(host.paper_gap());
        if GPU_WAIT.load(Ordering::Relaxed) {
            gpu_ms = Some(host.wait_gpu());
        }
    }
    if result == Ok(false) {
        host.rest_glass();
    }
    let (id, under) = host.glass_under();
    let mut u = lock(&UNDER);
    if (u.0, &u.1[..]) != (id, under) {
        *u = (id, under.to_vec(), u.2 + 1);
    }
    drop(u);
    // What is near the view and what it misses, for the bridge (eviction) and the page.
    let gen = host.near_gen();
    if gen != slot.near_gen {
        if !crate::viewport_service::busy() {
            slot.near_gen = gen;
            note_near(host.near(), host.missing());
        } else if let Ok(mut guard) = PAGE.try_lock() {
            slot.near_gen = gen;
            let p = guard.get_or_insert_with(Default::default);
            note_near_page(p, host.near(), host.missing());
        }
    }
    let s = host.stats();
    let complete = result == Ok(true) && s.pages.visible_missing == 0 && s.pages.drawn_caps > 0;
    let became_complete = complete && !slot.complete;
    // Blank paper too: what the page waits for before it takes its cover off a note it opens.
    let shown = result == Ok(true) && s.pages.visible_missing == 0 && s.pages.drawn > 0;
    let mut turned = false;
    if result == Ok(true) {
        slot.complete = complete;
        turned = std::mem::replace(&mut slot.shown, shown) != shown;
    }
    let errors = host.errors();
    let uncaptured = host.uncaptured_errors();
    let backend = host.backend();
    let new_errors = errors.saturating_sub(slot.host_errors);
    slot.host_errors = errors;
    if result == Ok(true) {
        slot.host_frames += 1;
    }
    let last = host.last_error();
    if slot.host_frames <= 2
        || slot.host_frames.is_multiple_of(16)
        || became_complete
        || turned
        || new_errors > 0
        || result.is_err()
    {
        with_status(|st| {
            st.frames = s.frames;
            st.last_draw_ms = s.last_draw_ms;
            st.worst_draw_ms = s.worst_draw_ms;
            st.width = s.width;
            st.height = s.height;
            st.failed_frames = s.failed;
            st.skipped_frames = s.skipped_frames;
            st.skipped_pages = s.skipped_pages;
            st.pages = s.pages.clone();
            if result == Ok(true) {
                st.shown = shown;
            }
            if became_complete {
                let now = clock_ms();
                st.ink_complete_ms = (now * 100.0).round() / 100.0;
                st.ink_ready_ms = ((now - slot.asked_at).max(0.0) * 100.0).round() / 100.0;
            }
            if let Some(g) = gpu_ms {
                st.gpu_ms = (g, st.gpu_ms.1.max(g));
            }
            st.pictures = s.pictures;
            st.picture_bytes = s.picture_bytes;
            st.picture_budget = s.picture_budget;
            st.errors += new_errors;
            if new_errors > 0 {
                st.error = last.clone().map(|e| format!("gpu: {e}"));
            }
        });
    }
    if let Err(e) = &result {
        with_status(|st| st.error = Some(format!("draw: {e}")));
    }
    // A Vulkan driver that reports errors in its first frames: GLES for the rest of the run.
    if GL_FALLBACK
        && backend == canvas::wgpu::Backend::Vulkan
        && uncaptured > 0
        && slot.host_frames < TRUST_AFTER_FRAMES
    {
        fall_back_to_gl(format!(
            "vulkan errors in the first frames: {}",
            last.unwrap_or_default()
        ));
        drop_host(slot);
        slot.remake = slot.surface.is_some();
        slot.wait = 0;
        return false;
    }
    result.unwrap_or(false)
}

// ------------------------------------------------------------------------------------------------
// The page's bridge methods (crates/native `call`).

/// Each page's strokes as the canvas last got them: the page's key for a stroke object
/// (rustCore.ts `itemKey`, the key Rust's copy of the note knows it by too) to its ops (`build_stroke_ops`, its drawn line: the costly part).
/// rs.22-25 rebuilt every stroke of the note at each lift (140-200 ms on the iPad for a
/// 6,000-stroke note, the stroke missing from the screen meanwhile). Used by the bridge alone.
type StrokeOps = Arc<Vec<renderer::builder::RenderOp>>;
type PageOps = Arc<Vec<(u64, StrokeOps)>>;
static SCENE_OPS: Mutex<Option<HashMap<String, PageScene>>> = Mutex::new(None);
/// Held while a scene is put in place, so one the page sends and the native editor's change to it
/// (`show_native_ink`) do not undo each other. Taken before `SCENE_OPS`.
static SCENE_PUT: Mutex<()> = Mutex::new(());

/// A scene as the page sent it: its strokes, and with pictures its layers (None: one ink layer).
#[derive(Clone, Default)]
struct PageScene {
    ops: PageOps,
    z: Option<Arc<Vec<ZLayer>>>,
}

/// One of the page's z-layers as `canvasSceneBin` sends them (rustCore.ts `setCanvasScene`): the
/// next `n` strokes as one ink layer, or a picture (zorder.ts).
#[derive(Clone, Deserialize)]
#[serde(untagged)]
enum ZLayer {
    Ink { n: usize },
    Image { img: ZImage },
}

/// A picture's block (Blocks.tsx `ImageBlockView`): its file's key, box, rotation (degrees,
/// clockwise); crop (u0, v0, u1, v1), flips and opacity when given; `t` when the block was made
/// (0: under everything). A number sent as null (NaN on the page) leaves the picture out.
#[derive(Clone, Deserialize)]
struct ZImage {
    k: u64,
    #[serde(default)]
    t: Option<f64>,
    x: Option<f32>,
    y: Option<f32>,
    w: Option<f32>,
    h: Option<f32>,
    #[serde(default)]
    r: Option<f32>,
    #[serde(default)]
    crop: Option<[f32; 4]>,
    #[serde(default)]
    fh: bool,
    #[serde(default)]
    fv: bool,
    #[serde(default)]
    o: Option<f32>,
}

impl ZImage {
    fn item(&self) -> Option<ImageItem> {
        let mut it = ImageItem::new(self.k, self.x?, self.y?, self.w?, self.h?);
        it.rotation = self.r.unwrap_or(0.0);
        it.crop = self.crop.unwrap_or(it.crop);
        it.flip_h = self.fh;
        it.flip_v = self.fv;
        it.opacity = self.o.unwrap_or(1.0);
        Some(it)
    }
}

/// The scene of a page's strokes (their ops, in z-order) and pictures: `z` the layers (None: the
/// strokes as one layer).
fn scene_of(page: &PageScene) -> Result<Scene, String> {
    let all: Vec<&[renderer::builder::RenderOp]> = page.ops.iter().map(|(_, o)| o.as_slice()).collect();
    let Some(z) = page.z.as_deref() else {
        return Ok(Scene::from_ops(&[all]));
    };
    let mut at = 0;
    let mut layers = Vec::with_capacity(z.len());
    for l in z {
        match l {
            ZLayer::Ink { n } => {
                let end = at + n;
                if end > all.len() {
                    return Err(format!("layers of {end} strokes, {} sent", all.len()));
                }
                layers.push(OpsLayer::Ink(all[at..end].to_vec()));
                at = end;
            }
            ZLayer::Image { img } => {
                if let Some(it) = img.item() {
                    layers.push(OpsLayer::Image(it));
                }
            }
        }
    }
    if at != all.len() {
        return Err(format!("layers of {at} strokes, {} sent", all.len()));
    }
    Ok(Scene::from_layers(&layers))
}

impl PageScene {
    /// This scene (`id`) with the native edits the page has not taken: the strokes they took out of
    /// it, those they brought where the page's order and age (zorder.ts) put them. None when it
    /// has them already. A scene of the whole surface has every stroke, a sheet's its own.
    fn with_native(&self, id: &str, ink: &NativeInk) -> Option<PageScene> {
        let sheet = id.strip_prefix(ink.surface.as_str())?;
        let sheet = if sheet.is_empty() { None } else { Some(sheet.strip_prefix(':')?) };
        let held: HashSet<u64> = self.ops.iter().map(|(k, _)| *k).filter(|k| ink.concerns(*k)).collect();
        let come: Vec<&NativeStroke> = ink
            .strokes
            .iter()
            .filter(|s| !held.contains(&s.key) && (sheet.is_none() || s.sheet.as_deref() == sheet))
            .collect();
        let gone: HashSet<u64> = held.iter().copied().filter(|k| !ink.strokes.iter().any(|s| s.key == *k)).collect();
        if come.is_empty() && gone.is_empty() {
            return None;
        }
        enum Layer {
            Ink(Vec<(u64, StrokeOps)>),
            Image(ZImage),
        }
        let mut left = self.ops.iter().cloned();
        let mut layers: Vec<Layer> = match self.z.as_deref() {
            None => vec![Layer::Ink(left.collect())],
            Some(z) => z
                .iter()
                .map(|l| match l {
                    ZLayer::Ink { n } => Layer::Ink(left.by_ref().take(*n).collect()),
                    ZLayer::Image { img } => Layer::Image(img.clone()),
                })
                .collect(),
        };
        for l in &mut layers {
            if let Layer::Ink(v) = l {
                v.retain(|(k, _)| !gone.contains(k));
            }
        }
        for s in come {
            // Over the pictures older than it, under the newer ones.
            let from = layers
                .iter()
                .rposition(|l| matches!(l, Layer::Image(im) if im.t.unwrap_or(0.0) <= s.time))
                .map_or(0, |i| i + 1);
            let to = layers[from..].iter().position(|l| matches!(l, Layer::Image(_))).map_or(layers.len(), |i| from + i);
            // After the last stroke before it there, else before them all.
            let after = (from..to).rev().find_map(|l| match &layers[l] {
                Layer::Ink(v) => v.iter().rposition(|(k, _)| ink.before(*k, s)).map(|i| (l, i + 1)),
                Layer::Image(_) => None,
            });
            if after.is_none() && from == to {
                layers.insert(from, Layer::Ink(Vec::new()));
            }
            let (l, i) = after.unwrap_or((from, 0));
            if let Layer::Ink(v) = &mut layers[l] {
                v.insert(i, (s.key, Arc::new(renderer::builder::build_stroke_ops(&s.stroke()))));
            }
        }
        let mut ops = Vec::with_capacity(self.ops.len() + ink.strokes.len());
        let mut z = Vec::with_capacity(layers.len());
        for l in layers {
            match l {
                Layer::Ink(v) => {
                    z.push(ZLayer::Ink { n: v.len() });
                    ops.extend(v);
                }
                Layer::Image(img) => z.push(ZLayer::Image { img }),
            }
        }
        Some(PageScene { ops: Arc::new(ops), z: self.z.is_some().then(|| Arc::new(z)) })
    }
}

/// The scenes the page sent, each brought to what the native editor did to Rust's copy of the note
/// (docs/native-editor.md S3 step 8): on the screen with the next frame, not once the page has taken
/// the edit, drawn it and sent the sheets again. Pictures (text boxes, formulas) stay the page's.
pub(crate) fn show_native_ink() {
    let Some(ink) = document_service::native_ink(&crate::viewport_service::sheet_tops()) else {
        return;
    };
    let _put = lock(&SCENE_PUT);
    let held: Vec<(String, PageScene)> = lock(&SCENE_OPS)
        .iter()
        .flatten()
        .filter(|(id, _)| id.starts_with(ink.surface.as_str()))
        .map(|(id, p)| (id.clone(), p.clone()))
        .collect();
    for (id, page) in held {
        let Some(next) = page.with_native(&id, &ink) else {
            continue;
        };
        if let Ok(scene) = scene_of(&next) {
            lock(&SCENE_OPS).get_or_insert_with(Default::default).insert(id.clone(), next);
            put_scene(&id, Some(scene));
        }
    }
    document_service::native_ink_shown();
}

/// A scene the page is sending, with the native edits it was made without.
fn with_native_edits(id: &str, page: PageScene) -> PageScene {
    document_service::native_ink(&crate::viewport_service::sheet_tops())
        .and_then(|ink| page.with_native(id, &ink))
        .unwrap_or(page)
}

/// A scene's strokes (their keys) and pictures (`p` and their key), bottom to top.
#[cfg(test)]
pub(crate) fn scene_order(id: &str) -> String {
    let page = lock(&SCENE_OPS).as_ref().and_then(|m| m.get(id).cloned()).unwrap_or_default();
    let mut keys = page.ops.iter().map(|(k, _)| k.to_string());
    let all = [ZLayer::Ink { n: page.ops.len() }];
    let mut out = Vec::new();
    for l in page.z.as_deref().map_or(&all[..], |z| z) {
        match l {
            ZLayer::Ink { n } => out.extend(keys.by_ref().take(*n)),
            ZLayer::Image { img } => out.push(format!("p{}", img.k)),
        }
    }
    out.join(" ")
}

/// Whether the page sent the scene of `page_id` (else it was made from the native store).
pub(crate) fn page_sent(page_id: &str) -> bool {
    lock(&SCENE_OPS).as_ref().is_some_and(|m| m.contains_key(page_id))
}

/// `canvasScene`: a page's strokes (or z-layers of strokes) as JSON, the scene built here.
pub fn canvas_scene(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        page: String,
        #[serde(default)]
        strokes: Vec<Stroke>,
        #[serde(default)]
        layers: Option<Vec<Vec<Stroke>>>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasScene request: {e}"))?;
    let scene = match &r.layers {
        Some(layers) => Scene::build(&layers.iter().map(|l| l.as_slice()).collect::<Vec<_>>()),
        None => Scene::build(&[&r.strokes]),
    };
    let count = scene.caps.len();
    put_scene(&r.page, Some(scene));
    let attached = attached();
    Ok((
        json!({ "ok": attached, "capsules": count, "attached": attached }).to_string(),
        Vec::new(),
    ))
}

/// `canvasSceneBin`: the scene as the page sends it from a note (rustCore.ts rustSetCanvasScene):
/// meta `{ page, strokes: [{ k, n?, s? }] }` in z-order, `k` each stroke object's key, `s` its
/// style and `n` its point count, sent only for a stroke the canvas does not have yet (else its
/// key `k` alone); data the points of those, f64 x, y, pressure, t (t NaN: none), n per stroke
/// in order. A key the canvas does not hold is looked up in Rust's copy of the note
/// (document_service.rs), which has the open note's strokes already: a note's ink crosses the
/// bridge once. One neither has is answered `missing` (nothing changes; the page sends them all). No strokes: the page's scene goes, unless `keep` (a sheet without ink: known
/// empty, nothing to ask for). The reply's `dropped`: scenes that went for memory meanwhile
/// (ADR-007; the page sends them again when they come near).
pub fn canvas_scene_bin(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Head {
        k: u64,
        #[serde(default)]
        n: usize,
        #[serde(default)]
        s: Option<Stroke>,
    }
    #[derive(Deserialize)]
    struct Req {
        page: String,
        strokes: Vec<Head>,
        #[serde(default)]
        keep: bool,
        #[serde(default)]
        z: Option<Vec<ZLayer>>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasSceneBin request: {e}"))?;
    let vals = f64s(data)?;
    let total: usize = r
        .strokes
        .iter()
        .filter(|h| h.s.is_some())
        .map(|h| h.n)
        .sum();
    if total * 4 != vals.len() {
        return Err(format!(
            "{} points announced, {} values sent",
            total,
            vals.len()
        ));
    }
    let pictures: Vec<u64> =
        r.z.iter()
            .flatten()
            .filter_map(|l| match l {
                ZLayer::Image { img } => Some(img.k),
                _ => None,
            })
            .collect();
    if r.strokes.is_empty() && pictures.is_empty() {
        let _put = lock(&SCENE_PUT);
        let page = r.keep.then(|| with_native_edits(&r.page, PageScene::default()));
        let scene = page.as_ref().map(scene_of).transpose()?;
        let mut ops = lock(&SCENE_OPS);
        let map = ops.get_or_insert_with(Default::default);
        match page {
            Some(p) => map.insert(r.page.clone(), p),
            None => map.remove(&r.page),
        };
        drop(ops);
        put_scene(&r.page, scene);
        collect_pictures();
        let attached = attached();
        return Ok((json!({ "ok": attached, "capsules": 0, "attached": attached, "strokes": 0, "built": 0, "dropped": [] }).to_string(), Vec::new()));
    }
    // Clone only the single Arc under lock; resolve unchanged strokes via sequential cursor
    // (append/erase) and build a fallback HashMap index only if keys appear out of order.
    let held: PageOps = lock(&SCENE_OPS)
        .as_ref()
        .and_then(|m| m.get(&r.page).map(|p| p.ops.clone()))
        .unwrap_or_default();
    let mut cursor = 0usize;
    let mut by_key: Option<HashMap<u64, usize>> = None;
    let mut lookup = |k: u64| -> Option<&StrokeOps> {
        while cursor < held.len() {
            if held[cursor].0 == k {
                let op = &held[cursor].1;
                cursor += 1;
                return Some(op);
            }
            if held[cursor..]
                .iter()
                .take(8)
                .position(|(hk, _)| *hk == k)
                .is_some()
            {
                cursor += 1;
                continue;
            }
            break;
        }
        let map = by_key.get_or_insert_with(|| {
            held.iter()
                .enumerate()
                .map(|(i, (hk, _))| (*hk, i))
                .collect()
        });
        map.get(&k).map(|&i| &held[i].1)
    };
    let mut resolved: Vec<Option<StrokeOps>> = Vec::with_capacity(r.strokes.len());
    let mut unknown: HashSet<u64> = HashSet::new();
    for h in &r.strokes {
        let op = if h.s.is_some() { None } else { lookup(h.k).cloned() };
        if h.s.is_none() && op.is_none() {
            unknown.insert(h.k);
        }
        resolved.push(op);
    }
    let copy = document_service::strokes_by_key(&unknown);
    let missing: Vec<u64> = unknown.into_iter().filter(|k| !copy.contains_key(k)).collect();
    if !missing.is_empty() {
        return Ok((
            json!({ "ok": false, "missing": missing }).to_string(),
            Vec::new(),
        ));
    }
    // The new strokes' ops, built on the bridge's thread and others beside it, no lock held.
    enum From<'a> {
        Held(StrokeOps),
        Sent(&'a Stroke, &'a [f64]),
        Copy(document_service::DocStroke),
    }
    let mut at = 0;
    let from: Vec<(u64, From)> = r
        .strokes
        .iter()
        .zip(resolved)
        .map(|(h, cached)| {
            let f = match (&h.s, cached) {
                (Some(st), _) => {
                    let pts = &vals[at * 4..(at + h.n) * 4];
                    at += h.n;
                    From::Sent(st, pts)
                }
                (None, Some(ops)) => From::Held(ops),
                (None, None) => From::Copy(copy[&h.k].clone()),
            };
            (h.k, f)
        })
        .collect();
    let built = from.iter().filter(|(_, f)| !matches!(f, From::Held(_))).count();
    // Highlighters come: one drawn over the notes until now (highlight.rs) gives way to them.
    let highlighters: Vec<[f64; 2]> = if crate::highlight::waiting() {
        from.iter()
            .filter_map(|(_, f)| match f {
                From::Sent(st, pts) if st.tool == "highlighter" => pts.first_chunk().copied(),
                From::Copy(s) if s.meta().tool == "highlighter" => s.first(),
                _ => None,
            })
            .collect()
    } else {
        Vec::new()
    };
    let ops_vec: Vec<(u64, StrokeOps)> = crate::par::map(
        &from,
        |(_, f)| match f {
            From::Held(_) => 0,
            From::Sent(_, pts) => pts.len() / 4,
            From::Copy(s) => s.len(),
        },
        |(k, f)| {
            let ops = match f {
                From::Held(ops) => ops.clone(),
                From::Sent(st, pts) => {
                    let points = pts
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .map(|c| model::Point {
                            x: c[0],
                            y: c[1],
                            pressure: c[2],
                            t: if c[3].is_nan() { None } else { Some(c[3]) },
                            ..Default::default()
                        })
                        .collect();
                    Arc::new(renderer::builder::build_stroke_ops(&Stroke { points, ..(*st).clone() }))
                }
                From::Copy(s) => Arc::new(renderer::builder::build_stroke_ops(&s.stroke())),
            };
            (*k, ops)
        },
    );
    let strokes = ops_vec.len();
    let pictured = r.z.is_some();
    let put = lock(&SCENE_PUT);
    let page = with_native_edits(&r.page, PageScene { ops: Arc::new(ops_vec), z: r.z.map(Arc::new) });
    let scene = scene_of(&page)?;
    // Pictures whose file the canvas does not hold: the page sends them (`canvasImage`); the scene
    // shows them once they come.
    let lib = library();
    let missing_images: Vec<u64> = pictures.into_iter().filter(|k| !lib.contains(*k)).collect();
    let count = scene.caps.len();
    lock(&SCENE_OPS)
        .get_or_insert_with(Default::default)
        .insert(r.page.clone(), page);
    let overlay = crate::highlight::landed(&highlighters).then(crate::highlight::shown);
    put_scene_with(&r.page, Some(scene), overlay);
    drop(put);
    // A scene with pictures may leave files no scene shows any more: a PDF page drawn again at
    // another zoom replaces the earlier drawing (docs/native-editor.md S1). They go now, not when
    // the note closes.
    if pictured {
        collect_pictures();
    }
    let dropped = evict_for_memory(&r.page);
    let attached = attached();
    Ok((json!({ "ok": attached, "capsules": count, "attached": attached, "strokes": strokes, "built": built, "dropped": dropped, "missingImages": missing_images }).to_string(), Vec::new()))
}

/// `canvasImage`: a picture's file (meta `{ key }`, data the block's data URL as UTF-8, or the
/// file's bytes), kept by the page's key; identical files once. Nothing is decoded here: the
/// render thread asks for it at the size the zoom needs when it comes into view (crates/canvas
/// picture.rs). Replies its size and kind.
pub fn canvas_image(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        key: u64,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasImage request: {e}"))?;
    let src = library().insert(r.key, data)?;
    Ok((
        json!({
            "ok": true,
            "width": src.width,
            "height": src.height,
            "svg": src.kind == canvas::picture::Kind::Svg,
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `canvasImageStatus`: of the page's picture keys (meta `{ keys }`), those the canvas has
/// decoded (`ready`: the page may hide its own `<img>`) and those it cannot decode (`failed`: the
/// page keeps drawing them), the others still on their way.
pub fn canvas_image_status(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        keys: Vec<u64>,
    }
    let r: Req =
        serde_json::from_str(meta).map_err(|e| format!("canvasImageStatus request: {e}"))?;
    let lib = library();
    let (mut ready, mut failed, mut missing) = (Vec::new(), Vec::new(), Vec::new());
    for k in r.keys {
        match lib.source(k).map(|s| lib.decodable(s.id)) {
            None => missing.push(k),
            Some(Some(true)) => ready.push(k),
            Some(Some(false)) => failed.push(k),
            Some(None) => {}
        }
    }
    Ok((
        json!({ "ready": ready, "failed": failed, "missing": missing }).to_string(),
        Vec::new(),
    ))
}

/// `canvasForget`: the scenes of `ids`, or of every id starting with `prefix` (a note's sheets,
/// `prefix:sheet`), go with their strokes' ops (the note closed; sheets changed far from view).
pub fn canvas_forget(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        #[serde(default)]
        prefix: Option<String>,
        #[serde(default)]
        ids: Vec<String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasForget request: {e}"))?;
    let gone = with_page(|p| {
        let mut ids: Vec<String> = r.ids.clone();
        if let Some(pre) = &r.prefix {
            let pre = format!("{pre}:");
            ids.extend(p.scenes.keys().filter(|k| k.starts_with(&pre)).cloned());
        }
        let mut gone = Vec::new();
        for id in ids {
            if let Some(h) = p.scenes.remove(&id) {
                p.bytes -= h.bytes;
                p.changed.insert(id.clone());
                p.near_at.remove(&id);
                gone.push(id);
            }
        }
        gone
    });
    {
        let mut ops = lock(&SCENE_OPS);
        let map = ops.get_or_insert_with(Default::default);
        for id in &r.ids {
            map.remove(id);
        }
        if let Some(pre) = &r.prefix {
            let pre = format!("{pre}:");
            map.retain(|k, _| !k.starts_with(&pre));
        }
    }
    Ok((
        json!({ "ok": true, "forgotten": gone.len() }).to_string(),
        Vec::new(),
    ))
}

/// `canvasBudget`: the memory budgets in MB (`gpuMB`, `cpuMB`; 0 or absent: from the device).
/// For the bench and tests: the budgets are otherwise the device's.
pub fn canvas_budget(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        #[serde(default, rename = "gpuMB")]
        gpu_mb: f64,
        #[serde(default, rename = "cpuMB")]
        cpu_mb: f64,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasBudget request: {e}"))?;
    let b = |mb: f64| {
        if mb.is_finite() && mb > 0.0 {
            (mb * 1048576.0) as u64
        } else {
            0
        }
    };
    GPU_BUDGET.store(b(r.gpu_mb), Ordering::Relaxed);
    CPU_BUDGET.store(b(r.cpu_mb), Ordering::Relaxed);
    let dropped = evict_for_memory("");
    let (g, c) = budgets();
    Ok((json!({ "ok": true, "gpuMB": g as f64 / 1048576.0, "cpuMB": c as f64 / 1048576.0, "dropped": dropped }).to_string(), Vec::new()))
}

/// `canvasFrame`: where the page shows its pages (crates/canvas `FrameSpec::parse`). With `keep`,
/// the surface alone moved (`{ surface, keep: true }`): the frame is otherwise the last one.
pub fn canvas_frame(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Moved {
        keep: bool,
        surface: [f64; 3],
    }
    if let Ok(m) = serde_json::from_str::<Moved>(meta) {
        if m.keep {
            let ok = m.surface.iter().all(|v| v.is_finite()) && m.surface[0] > 0.0;
            let had = ok
                && with_page(|p| match p.frame.as_mut() {
                    Some(f) => {
                        f.surface = Some(m.surface);
                        p.surface = Some(m.surface);
                        true
                    }
                    None => false,
                });
            let attached = attached();
            return Ok((
                json!({ "ok": attached && had, "attached": attached, "frame": had }).to_string(),
                Vec::new(),
            ));
        }
    }
    let frame = FrameSpec::parse(meta);
    let parsed = frame.is_some();
    if let Some(f) = frame {
        put_frame(f);
    }
    let attached = attached();
    Ok((
        json!({ "ok": attached && parsed, "attached": attached }).to_string(),
        Vec::new(),
    ))
}

/// `canvasStats` (`{ resetInk: true }`: the time-to-ink samples start again).
pub fn canvas_stats(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        #[serde(default)]
        reset_ink: bool,
    }
    let r: Req = serde_json::from_str(meta).unwrap_or_default();
    if r.reset_ink {
        RESET_INK.store(true, Ordering::Relaxed);
        with_status(|s| s.ink = (0, f64::NAN, f64::NAN, f64::NAN));
    }
    Ok((status_json().to_string(), Vec::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CanvasRenderReq {
    width: u32,
    height: u32,
    scale: Option<f32>,
    ox: Option<f32>,
    oy: Option<f32>,
    paper_color: Option<String>,
    paper_style: Option<String>,
    strokes: Vec<Stroke>,
}

/// `canvasRender` (tests, the PC harness): strokes drawn by a host of their own, the pixels back.
pub fn canvas_render(meta: &str) -> Result<(String, Vec<u8>), String> {
    let t0 = clock_ms();
    let req: CanvasRenderReq =
        serde_json::from_str(meta).map_err(|e| format!("canvasRender request: {e}"))?;
    if req.width == 0 || req.height == 0 {
        return Err("invalid dimensions".into());
    }
    let (mut host, _gpu_name) = CanvasHost::offscreen(req.width, req.height)?;
    let scene_caps = host.set_scene("page", &req.strokes);
    let scale = req.scale.unwrap_or(1.0);
    let tf = canvas::Transform::scale(scale, req.ox.unwrap_or(0.0), req.oy.unwrap_or(0.0));
    let clear_rgba = req
        .paper_color
        .as_deref()
        .map(|c| renderer::color::Rgba::parse(c, 1.0))
        .unwrap_or(renderer::color::Rgba::WHITE);
    let style_code = req
        .paper_style
        .as_deref()
        .map(canvas::Paper::style_code)
        .unwrap_or(0);
    let paper = (style_code > 0).then(|| canvas::Paper {
        width: req.width as f32 / scale,
        height: req.height as f32 / scale,
        style: style_code,
        base: [clear_rgba.r, clear_rgba.g, clear_rgba.b, clear_rgba.a],
        dark: false,
        pattern: None,
        origin: [0.0, 0.0],
    });
    host.set_frame(FrameSpec {
        surface: None,
        placed: None,
        clear: Some(clear_rgba),
        pages: vec![PagePlacement {
            page: "page".to_string(),
            tf,
            paper,
            at: None,
            bx: None,
        }],
    });
    host.draw()?;
    let px = host.pixels();
    let reply_meta = json!({ "width": req.width, "height": req.height, "capsules": scene_caps, "ms": clock_ms() - t0 });
    Ok((reply_meta.to_string(), px))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DragReq {
    bounds: [f32; 4],
    #[serde(default)]
    dx: f32,
    #[serde(default)]
    dy: f32,
    #[serde(default = "one_f32")]
    fx: f32,
    #[serde(default = "one_f32")]
    fy: f32,
    #[serde(default)]
    rot: f32,
}

fn one_f32() -> f32 {
    1.0
}

impl DragReq {
    fn to_transform(&self) -> Option<DragTransform> {
        let ok = self.bounds.iter().all(|v| v.is_finite())
            && self.dx.is_finite()
            && self.dy.is_finite()
            && self.fx.is_finite()
            && self.fy.is_finite()
            && self.rot.is_finite()
            && self.bounds[2] > 0.0
            && self.bounds[3] > 0.0
            && self.fx.abs() > 1e-4
            && self.fy.abs() > 1e-4;
        ok.then_some(DragTransform {
            bounds: self.bounds,
            dx: self.dx,
            dy: self.dy,
            fx: self.fx,
            fy: self.fy,
            rot: self.rot,
        })
    }
}

/// `canvasSelection`: drives hardware-accelerated selection glow (idle underlay) and floating
/// dragged strokes (`DragTransform`, 120 Hz zero-upload transform updates) directly in Rust.
pub fn canvas_selection(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        #[serde(default)]
        clear: bool,
        #[serde(default)]
        update_drag_only: bool,
        #[serde(default)]
        page_id: String,
        #[serde(default)]
        stroke_ids: Vec<String>,
        #[serde(default)]
        drag: Option<DragReq>,
        #[serde(default)]
        glow_color: Option<String>,
        #[serde(default)]
        glow_radius: Option<f64>,
        #[serde(default)]
        glow_alpha: Option<f32>,
        #[serde(default)]
        strokes: Option<Vec<Stroke>>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasSelection request: {e}"))?;
    if r.clear || (r.stroke_ids.is_empty() && !r.update_drag_only) {
        with_page(|p| {
            if p.selection.take().is_some() {
                p.selection_scenes_changed = true;
            }
        });
        return Ok((json!({ "ok": attached(), "cleared": true }).to_string(), Vec::new()));
    }
    let drag = r.drag.as_ref().and_then(DragReq::to_transform);
    if r.update_drag_only {
        let updated = set_selection_drag(drag);
        return Ok((json!({ "ok": attached(), "updated": updated }).to_string(), Vec::new()));
    }
    let strokes = crate::document_service::strokes_by_ids(&r.page_id, &r.stroke_ids)
        .filter(|list| list.len() == r.stroke_ids.len())
        .or(r.strokes)
        .unwrap_or_default();
    if strokes.is_empty() {
        clear_selection();
        return Ok((json!({ "ok": attached(), "strokes": 0 }).to_string(), Vec::new()));
    }
    let glow_hex = r.glow_color.as_deref().unwrap_or("#2563EB");
    let glow_alpha = r.glow_alpha.unwrap_or(0.9);
    let glow_radius = r.glow_radius.unwrap_or(7.0) as f32;
    let (ok, glow_caps, drag_caps) =
        set_selection_strokes(&strokes, drag, glow_hex, glow_alpha, glow_radius);
    Ok((
        json!({
            "ok": ok,
            "strokes": strokes.len(),
            "glowCaps": glow_caps,
            "dragCaps": drag_caps,
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `canvasOverlay`: updates the GPU procedural vector HUD overlay (lasso marquee, snap dots,
/// guide lines, laser trail + glow, or live reshaped stroke).
pub fn canvas_overlay(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        #[serde(default)]
        clear: bool,
        #[serde(flatten)]
        spec: canvas::OverlaySpec,
        #[serde(default)]
        shape: Option<Stroke>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("canvasOverlay request: {e}"))?;
    if r.clear || (r.spec.is_empty() && r.shape.is_none()) {
        let (ok, _, _) = set_overlay_spec(None, None);
        return Ok((json!({ "ok": ok, "cleared": true }).to_string(), Vec::new()));
    }
    let (ok, caps, ops) = set_overlay_spec(Some(&r.spec), r.shape.as_ref());
    Ok((json!({ "ok": ok, "capsules": caps, "ops": ops }).to_string(), Vec::new()))
}

// ------------------------------------------------------------------------------------------------
// The shells' C ABI (iOS; the JNI functions of lib.rs call the same).

/// Attaches the canvas to a `CAMetalLayer` (iOS). False when no GPU could draw into it.
///
/// # Safety
/// `layer` must be a CAMetalLayer that stays alive until `opennote_canvas_detach` returns.
#[cfg(any(target_os = "ios", target_os = "macos"))]
#[no_mangle]
pub unsafe extern "C" fn opennote_canvas_attach_layer(
    layer: *mut std::ffi::c_void,
    w: u32,
    h: u32,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| match std::ptr::NonNull::new(layer) {
        Some(l) => attach(Surface::Layer(l), w, h),
        None => false,
    }))
    .unwrap_or(false)
}

/// The surface's new size, device px.
#[no_mangle]
pub extern "C" fn opennote_canvas_resize(w: u32, h: u32) {
    let _ = catch_unwind(|| resize(w, h));
}

/// The surface goes: when this returns, no draw uses it.
#[no_mangle]
pub extern "C" fn opennote_canvas_detach() {
    let _ = catch_unwind(detach);
}

/// The render thread's draw (never the main thread: it waits for the surface's next image).
/// The draw of the display frame presented at `present_s` (seconds on the shells' clock:
/// `CADisplayLink.targetTimestamp`). Render thread only.
#[no_mangle]
pub extern "C" fn opennote_canvas_draw_at(present_s: f64) -> bool {
    draw_at(present_s * 1000.0)
}

#[no_mangle]
pub extern "C" fn opennote_canvas_draw_active() -> bool {
    catch_unwind(draw_active).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{canvas_overlay, canvas_selection, mali_before_valhall, with_page};
    use serde_json::Value;

    #[test]
    fn midgard_and_bifrost_malis_draw_on_gles() {
        for name in ["Mali-G52", "Mali-G52 MC2", "Mali-G76", "Mali-G31", "Mali-T880", " Mali-G72 "] {
            assert!(mali_before_valhall(name), "{name}");
        }
        for name in [
            "Mali-G57", "Mali-G68", "Mali-G78", "Mali-G510", "Mali-G610", "Mali-G710", "Mali-G715",
            "Mali-G720", "Adreno (TM) 619", "PowerVR B-Series", "Mali-G5", "",
        ] {
            assert!(!mali_before_valhall(name), "{name}");
        }
    }

    #[test]
    fn canvas_selection_and_overlay_round_trip_cleanly() {
        let _ = canvas_selection(r#"{"clear":true}"#).unwrap();
        let _ = canvas_overlay(r#"{"clear":true}"#).unwrap();

        let sel_json = r##"{
            "pageId": "p1",
            "strokeIds": ["s1"],
            "strokes": [{
                "id": "s1",
                "tool": "pen",
                "color": "#111827",
                "width": 3.0,
                "opacity": 1.0,
                "points": [
                    {"x": 10.0, "y": 20.0, "pressure": 0.5, "t": 0.0},
                    {"x": 80.0, "y": 20.0, "pressure": 0.5, "t": 16.0}
                ]
            }]
        }"##;
        let (reply, _) = canvas_selection(sel_json).unwrap();
        let v: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v["strokes"], 1);
        assert!(v["glowCaps"].as_u64().unwrap_or(0) > 0);
        assert!(v["dragCaps"].as_u64().unwrap_or(0) > 0);

        let drag_json = r#"{"updateDragOnly":true,"drag":{"bounds":[8,18,74,4],"dx":12,"dy":18,"fx":1,"fy":1,"rot":15}}"#;
        let (drag_reply, _) = canvas_selection(drag_json).unwrap();
        let dv: Value = serde_json::from_str(&drag_reply).unwrap();
        assert_eq!(dv["updated"], true);
        let (has_sel, scenes_changed, drag_changed) = with_page(|p| {
            (p.selection.is_some(), p.selection_scenes_changed, p.selection_drag_changed)
        });
        assert!(has_sel && scenes_changed && drag_changed);

        let ov_json = r##"{
            "laser": { "points": [[10, 10], [50, 50]], "down": true, "k": 1.0 },
            "snapDots": [{ "x": 50, "y": 50, "k": 1.0, "locked": true }]
        }"##;
        let (ov_reply, _) = canvas_overlay(ov_json).unwrap();
        let ov: Value = serde_json::from_str(&ov_reply).unwrap();
        assert!(ov["capsules"].as_u64().unwrap_or(0) >= 3);

        let _ = canvas_selection(r#"{"clear":true}"#).unwrap();
        let _ = canvas_overlay(r#"{"clear":true}"#).unwrap();
    }
}
