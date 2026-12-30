//! The Rust code the TypeScript app calls on the devices.
//!
//! One entry point for both shells: a method name and a request, a reply back. Request and reply
//! are framed the same way: a little-endian u32 length, that many bytes of JSON (`meta`), then
//! binary data. The page sends them through the shell (iOS: the `rust` command of the `opennote`
//! message handler, linked statically; Android: `OpenNoteRustPlugin`, this crate as
//! `libopennote_native.so`), base64 over the bridge; `src/services/rustCore.ts` is the page's side.
//!
//! Methods:
//! - `info`: `{ version, methods }`.
//! - `geometry`: the drawn line of each stroke (`ink::stroke_geometry`, the TypeScript app's
//!   `strokeGeometry` point for point: crates/ink/tests/reference.rs). Request meta
//!   `{ strokes: [{ tool, penStyle, isShape, modeled, penEnd, width, n }] }`, data: every stroke's
//!   points, f64 `x, y, pressure, t` (t NaN when missing). Reply meta
//!   `{ strokes: [{ n, widths, width }], ms }` (ms: time spent here), data: per stroke `n` points
//!   f64 `x, y, t, p`, then `n` widths when `widths`.
//!
//! A failure (bad request, panic) comes back as meta `{ error }` and no data: the page then does
//! the work in TypeScript.

pub mod canvas_service;
pub mod document_service;
pub mod editor_service;
pub mod eraser;
pub mod math_service;
pub mod store_service;
#[cfg(any(target_os = "ios", target_os = "macos"))]
pub use canvas_service::opennote_canvas_attach_layer;
pub use canvas_service::{
    opennote_canvas_detach, opennote_canvas_draw_active, opennote_canvas_resize,
};
pub mod live;
pub mod ota_service;
mod highlight;
mod par;
mod pdf_annotations;
pub mod pdf_service;
pub mod remote_service;
pub mod viewport_service;
pub use ota_service::{
    opennote_ota_active_version, opennote_ota_boot_root, opennote_ota_clear, opennote_ota_confirm,
    opennote_ota_free, opennote_ota_install_zip, opennote_ota_mark_booting,
};
pub use store_service::{
    opennote_store_free, opennote_store_list_notes, opennote_store_open,
    opennote_store_open_note_in_canvas, opennote_store_save_active,
};

use ink::stroke_geometry;
use model::{ModeledKind, PenStyle, Point, Stroke};
use serde::Deserialize;
use serde_json::{json, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};

/// Milliseconds on the shells' own monotonic clock, so that the times they stamp on touches and
/// display frames are on the same line as Rust's: iOS `CLOCK_UPTIME_RAW` (mach_absolute_time:
/// `UITouch.timestamp`, `CADisplayLink.targetTimestamp`, `CACurrentMediaTime`), Android and Linux
/// `CLOCK_MONOTONIC` (`MotionEvent.getEventTime`, Choreographer's frame time, Node's hrtime: the
/// PC's bench). Elsewhere a clock of its own; WebAssembly has none here (the page times the call
/// itself, and `ms` is 0).
#[cfg(any(
    target_os = "ios",
    target_os = "macos",
    target_os = "android",
    target_os = "linux"
))]
pub fn clock_ms() -> f64 {
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    const CLOCK: libc::clockid_t = libc::CLOCK_UPTIME_RAW;
    #[cfg(not(any(target_os = "ios", target_os = "macos")))]
    const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC;
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `ts` is a valid timespec for the call to fill.
    unsafe { libc::clock_gettime(CLOCK, &mut ts) };
    ts.tv_sec as f64 * 1000.0 + ts.tv_nsec as f64 / 1e6
}
#[cfg(not(any(
    target_os = "ios",
    target_os = "macos",
    target_os = "android",
    target_os = "linux",
    target_arch = "wasm32"
)))]
pub fn clock_ms() -> f64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static T0: OnceLock<Instant> = OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}
#[cfg(target_arch = "wasm32")]
pub fn clock_ms() -> f64 {
    0.0
}

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Splits a framed message into its meta JSON and data.
pub fn unframe(bytes: &[u8]) -> Result<(&str, &[u8]), String> {
    if bytes.len() < 4 {
        return Err("message shorter than its header".into());
    }
    let n = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let rest = &bytes[4..];
    if rest.len() < n {
        return Err("meta longer than the message".into());
    }
    let meta = std::str::from_utf8(&rest[..n]).map_err(|_| "meta is not UTF-8".to_string())?;
    Ok((meta, &rest[n..]))
}

pub fn frame(meta: &str, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + meta.len() + data.len());
    out.extend_from_slice(&(meta.len() as u32).to_le_bytes());
    out.extend_from_slice(meta.as_bytes());
    out.extend_from_slice(data);
    out
}

/// Runs `method` on a framed request and returns the framed reply; never panics.
pub fn call_framed(method: &str, request: &[u8]) -> Vec<u8> {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let (meta, data) = unframe(request)?;
        call(method, meta, data)
    }));
    match result {
        Ok(Ok((meta, data))) => frame(&meta, &data),
        Ok(Err(e)) => frame(&json!({ "error": e }).to_string(), &[]),
        Err(_) => frame(
            &json!({ "error": format!("{method} panicked") }).to_string(),
            &[],
        ),
    }
}

pub fn call(method: &str, meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    match method {
        "info" => Ok((info(), Vec::new())),
        "geometry" => geometry(meta, data),
        "liveReplay" => live_replay(meta),
        "liveShell" => live_shell(meta),
        "renderThumbnail" => render_thumbnail(meta),
        "canvasRender" => canvas_service::canvas_render(meta),
        "canvasScene" => canvas_service::canvas_scene(meta),
        "canvasSceneBin" => canvas_service::canvas_scene_bin(meta, data),
        "canvasFrame" => canvas_service::canvas_frame(meta),
        "canvasSelection" => canvas_service::canvas_selection(meta),
        "canvasOverlay" => canvas_service::canvas_overlay(meta),
        "canvasImage" => canvas_service::canvas_image(meta, data),
        "canvasImageStatus" => canvas_service::canvas_image_status(meta),
        "canvasStats" => canvas_service::canvas_stats(meta),
        "canvasForget" => canvas_service::canvas_forget(meta),
        "canvasBudget" => canvas_service::canvas_budget(meta),
        "viewportLayout" => viewport_service::viewport_layout(meta),
        "viewportSet" => viewport_service::viewport_set(meta),
        "viewportCamera" => viewport_service::viewport_camera(meta),
        "viewportTouch" => viewport_service::viewport_touch(meta),
        "viewportPen" => viewport_service::viewport_pen(meta),
        "viewportShown" => viewport_service::viewport_shown(meta),
        "viewportTrace" => viewport_service::viewport_trace(meta),
        "documentPage" => document_service::document_page(meta, data),
        "documentNote" => document_service::document_note(meta),
        "documentChange" => document_service::document_change(meta, data),
        "documentStatus" => document_service::document_status(meta),
        "documentEraseCheck" => document_service::document_erase_check(meta),
        "documentErase" => document_service::document_erase(meta),
        "documentTake" => document_service::document_take(meta),
        "documentTransform" => document_service::document_transform(meta),
        "documentTransformCheck" => document_service::document_transform_check(meta),
        "documentSnapCheck" => document_service::document_snap_check(meta),
        "documentDrawCheck" => document_service::document_draw_check(meta),
        "documentDraw" => document_service::document_draw(meta),
        "documentSnap" => document_service::document_snap(meta),
        "documentPen" => document_service::document_pen(meta),
        "documentHandle" => document_service::document_handle(meta),
        "fontCensus" => font_census(meta),
        "pdfRegister" => pdf_service::pdf_register(meta, data),
        "pdfPicture" => pdf_service::pdf_picture(meta),
        "pdfImage" => pdf_service::pdf_image(meta),
        "pdfForget" => pdf_service::pdf_forget(meta),
        "mathPicture" => math_service::math_picture(meta),
        "editorConfig" => editor_service::editor_config(meta),
        "editorTouch" => editor_service::editor_touch(meta),
        "editorKey" => editor_service::editor_key(meta),
        "editorUndo" => editor_service::editor_undo(meta),
        "editorRedo" => editor_service::editor_redo(meta),
        "editorState" => editor_service::editor_state(meta),
        "storeOpen" => store_service::store_open(meta),
        "storeListNotes" => store_service::store_list_notes(meta),
        "storeGetNote" => store_service::store_get_note(meta),
        "storeSaveNote" => store_service::store_save_note(meta),
        "storeDeleteNote" => store_service::store_delete_note(meta),
        "storeSaveFolders" => store_service::store_save_folders(meta),
        "storeSaveTags" => store_service::store_save_tags(meta),
        "storePutFile" => store_service::store_put_file(meta, data),
        "storeGetFile" => store_service::store_get_file(meta),
        "storeOpenNoteInCanvas" => store_service::store_open_note_in_canvas(meta),
        "storeSaveActive" => store_service::store_save_active(meta),
        #[cfg(feature = "text")]
        "textLayout" => text_layout(meta),
        #[cfg(feature = "text")]
        "textRender" => text_render(meta),
        #[cfg(feature = "text")]
        "textPicture" => text_picture(meta),
        #[cfg(feature = "text")]
        "textCheck" => text_check(meta),
        #[cfg(feature = "text")]
        "textHit" => text_hit(meta),
        #[cfg(feature = "text")]
        "textCaret" => text_caret(meta),
        #[cfg(feature = "text")]
        "textEdit" => text_edit(meta),
        "documentSelect" => document_service::document_select(meta),
        "selectInRect" => select_in_rect(meta),
        "selectInLasso" => select_in_lasso(meta),
        "selectionBounds" => selection_bounds(meta),
        "transformPageItems" => transform_page_items(meta),
        "shapeHandles" => shape_handles(meta),
        "moveShapeHandle" => move_shape_handle(meta),
        "snapStroke" => snap_stroke(meta),
        "uiThemeTokens" => ui_theme_tokens(meta),
        "uiLayoutCompute" => ui_layout_compute(meta),
        "uiFormatPill" => ui_format_pill(meta),
        "mirrorStart" => remote_service::mirror_start(meta),
        "mirrorStop" => remote_service::mirror_stop(meta),
        "mirrorStatus" => remote_service::mirror_status(meta),
        "canvasGlass" => canvas_service::canvas_glass(meta),
        "mirrorWake" => remote_service::mirror_wake(meta),
        "mirrorLaser" => remote_service::mirror_laser(meta),
        "mirrorInk" => remote_service::mirror_ink(meta),
        "shellErase" => eraser::shell_erase(meta),
        "mirrorClean" => remote_service::mirror_clean(meta),
        _ => Err(format!("unknown method {method}")),
    }
}

/// `liveReplay` (tests: bench:ui --native --only rustlive): a whole stroke through a live session,
/// as the shells run it. Meta `{ params: [13 numbers as for opennote_live_new], samples: [[x, y,
/// force, t], ...] }`; reply `{ settled, line: [[x, y, radius], ...] }` (the settled points first).
fn live_replay(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        params: Vec<f64>,
        samples: Vec<[f64; 4]>,
        /// The pen's style and stored width: also the finished line (`f`).
        #[serde(default, rename = "penStyle")]
        pen_style: Option<PenStyle>,
        #[serde(default)]
        width: Option<f64>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("liveReplay request: {e}"))?;
    if r.params.len() < 13 {
        return Err("liveReplay needs 13 params".into());
    }
    let v = &r.params;
    let mut l = live::Live::new(live::LiveParams {
        left: v[0],
        top: v[1],
        w: v[2],
        rw: v[3],
        h: v[4],
        rh: v[5],
        offset: v[6],
        start: v[7],
        ox: v[8],
        oy: v[9],
        k: v[10],
        width: v[11],
        variable: v[12] != 0.0,
    });
    for s in &r.samples {
        l.add(s[0], s[1], s[2], s[3]);
    }
    let mut out = Vec::new();
    let settled = l.update(&mut out);
    let line: Vec<[f64; 3]> = out.chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let points: Vec<[f64; 4]> = l.points().iter().map(|q| [q.x, q.y, q.pressure, q.t.unwrap_or(f64::NAN)]).collect();
    Ok((
        json!({
            "settled": settled,
            "line": line,
            "points": points,
            "finished": r.pen_style.map(|ps| l.finished("pen", ps, r.width.unwrap_or(2.0))),
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `liveShell` (tests: bench:ui --native --only castlive): a live session driven call by call, as the
/// shells drive theirs (the cast's viewers hear of it from there). Meta `{ op: "new", params }`,
/// `{ op: "add", samples }` (then the line, as a shell draws it), `{ op: "end", penStyle, width }` (the
/// lift: the finished line, the session freed), `{ op: "free" }`.
fn live_shell(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        op: String,
        #[serde(default)]
        params: Vec<f64>,
        #[serde(default)]
        samples: Vec<[f64; 4]>,
        #[serde(default, rename = "penStyle")]
        pen_style: String,
        #[serde(default)]
        width: f64,
    }
    static SHELL: std::sync::Mutex<usize> = std::sync::Mutex::new(0);
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("liveShell request: {e}"))?;
    let mut at = SHELL.lock().unwrap_or_else(|e| e.into_inner());
    let mut n = 0usize;
    // SAFETY: the handle is this function's alone (under its lock), made by opennote_live_new and
    // dropped from SHELL when freed.
    unsafe {
        if r.op == "new" || r.op == "free" {
            opennote_live_free(*at as *mut LiveHandle);
            *at = 0;
        }
        if r.op == "new" {
            *at = opennote_live_new(r.params.as_ptr(), r.params.len()) as usize;
        }
        let h = *at as *mut LiveHandle;
        if !h.is_null() {
            for s in &r.samples {
                opennote_live_add(h, s[0], s[1], s[2], s[3]);
            }
            let mut fresh = 0usize;
            opennote_live_update(h, &mut fresh, &mut n);
            if r.op == "end" {
                let style = std::ffi::CString::new(r.pen_style).map_err(|e| e.to_string())?;
                opennote_live_finished(h, style.as_ptr(), r.width, &mut n);
                opennote_live_free(h);
                *at = 0;
            }
        }
    }
    Ok((json!({ "points": n }).to_string(), Vec::new()))
}

#[derive(Deserialize)]
struct RenderThumbReq {
    width: usize,
    height: usize,
    #[serde(rename = "paperStyle")]
    paper_style: Option<String>,
    #[serde(rename = "paperColor")]
    paper_color: Option<String>,
    strokes: Vec<Stroke>,
}

fn render_thumbnail(meta: &str) -> Result<(String, Vec<u8>), String> {
    let t0 = clock_ms();
    let req: RenderThumbReq =
        serde_json::from_str(meta).map_err(|e| format!("renderThumbnail request: {e}"))?;
    if req.width == 0 || req.height == 0 {
        return Err("invalid dimensions".into());
    }

    let p_style = match req.paper_style.as_deref() {
        Some("ruled") => Some(model::PaperStyle::Ruled),
        Some("lines") => Some(model::PaperStyle::Lines),
        Some("grid") => Some(model::PaperStyle::Grid),
        Some("graph") => Some(model::PaperStyle::Graph),
        Some("dots") => Some(model::PaperStyle::Dots),
        Some("blank") | None => Some(model::PaperStyle::Blank),
        _ => Some(model::PaperStyle::Ruled),
    };

    let p_color = req
        .paper_color
        .map(|c| {
            if c.starts_with('#') {
                model::PaperColor::Hex(c)
            } else {
                model::PaperColor::Name(c)
            }
        })
        .unwrap_or_else(|| model::PaperColor::Name("white".to_string()));

    let mut buf = renderer::PixelBuffer::new(req.width, req.height);
    let scale = (req.width as f64 / 816.0).min(req.height as f64 / 1056.0);
    let renderer = renderer::Renderer::new(scale, 0.0, 0.0);

    let mut ops = Vec::new();
    for s in &req.strokes {
        ops.extend(renderer::builder::build_stroke_ops(s));
    }

    renderer.render_scene(&mut buf, &ops, p_style, Some(&p_color));

    let reply_meta = json!({
        "width": req.width,
        "height": req.height,
        "ms": clock_ms() - t0,
    });

    Ok((reply_meta.to_string(), buf.data))
}

fn select_in_rect(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        rect: [f64; 4],
        page: model::NotePage,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("selectInRect request: {e}"))?;
    let bounds = ink::RectBounds {
        min_x: r.rect[0],
        min_y: r.rect[1],
        max_x: r.rect[2],
        max_y: r.rect[3],
    };
    let sel = shapes::selection::rect_select_page(bounds, &r.page);
    Ok((
        json!({
            "strokeIds": sel.stroke_ids,
            "latexIds": sel.latex_ids,
            "textIds": sel.text_ids,
            "imageIds": sel.image_ids,
            "bounds": sel.bounds
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `fontCensus`: the system's font folders as this process can read them (docs/native-editor.md
/// S3 step 3: Rust lays text out with the device's own fonts, which its font database does not
/// find by itself on iOS or Android): per folder whether it opens, its font files (by walking it),
/// their size, a sample of their names, and whether one of them can be read. For the crash report.
fn font_census(_meta: &str) -> Result<(String, Vec<u8>), String> {
    fn walk(dir: &std::path::Path, depth: u32, out: &mut Vec<(std::path::PathBuf, u64)>) -> bool {
        let Ok(rd) = std::fs::read_dir(dir) else { return false };
        for e in rd.flatten() {
            let p = e.path();
            let Ok(md) = e.metadata() else { continue };
            if md.is_dir() && depth < 4 {
                walk(&p, depth + 1, out);
            } else if p.extension().and_then(|x| x.to_str()).is_some_and(|x| matches!(x.to_ascii_lowercase().as_str(), "ttf" | "otf" | "ttc" | "otc")) {
                out.push((p, md.len()));
            }
        }
        true
    }
    let t0 = clock_ms();
    let dirs = ["/System/Library/Fonts", "/System/Library/PrivateFrameworks/FontServices.framework", "/system/fonts", "/product/fonts", "/usr/share/fonts"];
    let list: Vec<_> = dirs
        .iter()
        .map(|d| {
            let mut files = Vec::new();
            let readable = walk(std::path::Path::new(d), 0, &mut files);
            files.sort();
            let bytes: u64 = files.iter().map(|f| f.1).sum();
            let opens = files.first().is_some_and(|f| std::fs::File::open(&f.0).and_then(|mut h| { let mut b = [0u8; 4]; std::io::Read::read_exact(&mut h, &mut b) }).is_ok());
            let sample: Vec<String> = files.iter().filter_map(|f| f.0.file_name().and_then(|n| n.to_str()).map(String::from)).take(60).collect();
            json!({ "dir": d, "readable": readable, "files": files.len(), "mb": (bytes as f64 / 1048576.0 * 10.0).round() / 10.0, "opens": opens, "sample": sample })
        })
        .filter(|v| v["readable"] == json!(true))
        .collect();
    // How the page's font stacks resolve in the text engine's database (its own fonts loaded).
    #[cfg(feature = "text")]
    let resolved: serde_json::Map<String, Value> = serde_json::from_str::<Value>(_meta)
        .ok()
        .and_then(|m| m.get("stacks").and_then(|s| s.as_array()).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|s| s.as_str())
        .map(|s| (s.to_string(), json!(text::resolve_family(s))))
        .collect();
    #[cfg(not(feature = "text"))]
    let resolved = serde_json::Map::new();
    Ok((json!({ "dirs": list, "resolved": resolved, "ms": (clock_ms() - t0).round() }).to_string(), Vec::new()))
}

/// `textRender` (feature `text`, the bench): one box drawn by crates/text at `scale` device px per
/// CSS px. Meta `{ box: BoxText, scale, fonts }`; reply `{ width, height }`, data its RGBA.
#[cfg(feature = "text")]
fn text_render(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        #[serde(rename = "box")]
        b: text::BoxText,
        scale: f32,
        /// The box's corner's fraction of a device px on the screen (x, y).
        #[serde(default)]
        origin: [f32; 2],
        #[serde(default)]
        fonts: Vec<String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textRender request: {e}"))?;
    text::load_fonts(&r.fonts)?;
    let img = text::render(&r.b, r.scale, (r.origin[0], r.origin[1]));
    Ok((json!({ "width": img.width, "height": img.height }).to_string(), img.rgba))
}

/// `info`: the library's version and the methods it answers (`textPicture` only with the
/// `text` feature: the page asks before handing Rust its text boxes).
fn info() -> String {
    #[allow(unused_mut)]
    let mut methods = vec!["info", "liveHighlighter", "geometry", "liveReplay", "renderThumbnail", "canvasRender", "canvasScene", "canvasSceneBin", "canvasFrame", "canvasSelection", "canvasOverlay", "shellErase", "canvasImage", "canvasImageStatus", "canvasStats", "canvasForget", "canvasBudget", "viewportLayout", "viewportSet", "viewportCamera", "viewportTouch", "viewportPen", "viewportShown", "viewportTrace", "documentPage", "documentNote", "documentChange", "documentSelect", "documentStatus", "documentEraseCheck", "documentErase", "documentTake", "documentTransform", "documentTransformCheck", "documentSnapCheck", "documentDrawCheck", "documentDraw", "documentSnap", "documentPen", "documentHandle", "fontCensus", "pdfRegister", "pdfPicture", "pdfImage", "pdfForget", "mathPicture", "editorConfig", "editorTouch", "editorKey", "editorUndo", "editorRedo", "editorState", "storeOpen", "storeListNotes", "storeGetNote", "storeSaveNote", "storeDeleteNote", "storeSaveFolders", "storeSaveTags", "storePutFile", "storeGetFile", "storeOpenNoteInCanvas", "storeSaveActive", "selectInRect", "selectInLasso", "selectionBounds", "transformPageItems", "shapeHandles", "moveShapeHandle", "snapStroke", "uiThemeTokens", "uiLayoutCompute", "uiFormatPill"];
    #[cfg(feature = "text")]
    methods.extend(["textPicture", "textCheck", "textHit", "textCaret", "textEdit"]);
    json!({ "version": VERSION, "methods": methods }).to_string()
}

/// `textPicture` (feature `text`; docs/native-editor.md S3 step 4): a text box of Rust's copy of
/// the note drawn by crates/text as the canvas's picture `key`, at whatever size the zoom needs
/// (picture.rs `Kind::Drawn`: drawn again, sharp, as the zoom changes; no bitmap from the page).
/// Meta `{ key, pageId, id, ink, box: [x, y, w, h], fonts: { id: css } }`: the picture's box in
/// page px (whole px wide and high, the block's corner inside it), the colour its ink is shown
/// in, the CSS stacks of the typefaces it uses (TEXT_FONTS). Replies `{ ok, height }` (the
/// box's height as laid out, page px), `{ ok: false }` when the copy lacks it.
#[cfg(feature = "text")]
pub(crate) fn insert_text_picture(
    key: u64,
    t: &model::TextBlock,
    ink: &str,
    bx: [f64; 4],
    fonts: &std::collections::HashMap<String, String>,
) -> Result<f32, String> {
    use std::hash::{Hash, Hasher};
    let b = box_text(t, ink, fonts);
    let [x, y, w, h] = bx;
    if !(w >= 1.0 && h >= 1.0 && w.is_finite() && h.is_finite()) {
        return Err(format!("textPicture: a box of {w} x {h}"));
    }
    let height = text::lay_out(&b).height + 2.0 * b.padding.map_or(0.0, |p| p[1]);
    let hash = {
        let mut hs = std::collections::hash_map::DefaultHasher::new();
        ("textPicture", serde_json::to_string(&t).unwrap_or_default(), ink, bx.map(f64::to_bits), serde_json::to_string(&b.family).unwrap_or_default()).hash(&mut hs);
        hs.finish()
    };
    let at = ((t.x - x) as f32, (t.y - y) as f32);
    let (wu, hu) = (w.ceil() as u32, h.ceil() as u32);
    let draw = canvas::picture::Drawer(std::sync::Arc::new(move |size: canvas::picture::Size| {
        let scale = size.w as f32 / wu as f32;
        let img = text::render(&b, scale, (at.0 * scale, at.1 * scale));
        let mut rgba = vec![0u8; (size.w * size.h * 4) as usize];
        for row in 0..img.height.min(size.h) {
            for col in 0..img.width.min(size.w) {
                let i = ((row * img.width + col) * 4) as usize;
                let o = ((row * size.w + col) * 4) as usize;
                let a = u16::from(img.rgba[i + 3]);
                for c in 0..3 {
                    rgba[o + c] = ((u16::from(img.rgba[i + c]) * a + 127) / 255) as u8;
                }
                rgba[o + 3] = a as u8;
            }
        }
        Ok(canvas::picture::Level { w: size.w, h: size.h, rgba })
    }));
    canvas_service::library().insert_drawn(key, wu, hu, hash, draw);
    Ok(height)
}

#[cfg(feature = "text")]
fn text_picture(meta: &str) -> Result<(String, Vec<u8>), String> {
    use std::collections::HashMap;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        key: u64,
        page_id: String,
        id: String,
        ink: String,
        #[serde(rename = "box")]
        bx: [f64; 4],
        #[serde(default)]
        fonts: HashMap<String, String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textPicture request: {e}"))?;
    let Some(t) = document_service::text_block(&r.page_id, &r.id) else {
        return Ok((json!({ "ok": false }).to_string(), Vec::new()));
    };
    let height = insert_text_picture(r.key, &t, &r.ink, r.bx, &r.fonts)?;
    Ok((json!({ "ok": true, "height": height }).to_string(), Vec::new()))
}

/// A text box as crates/text lays it out: the page's TextBlock with its CSS (textStyle.ts
/// `textCss`): the stacks of its typefaces resolved in the font database, lines wrapping inside
/// its padding, 1.35 its line height unless its own, its ink in `ink`.
#[cfg(feature = "text")]
pub(crate) fn box_text(t: &model::TextBlock, ink: &str, fonts: &std::collections::HashMap<String, String>) -> text::BoxText {
    let family = |id: Option<&str>| text::resolve_family(fonts.get(id.unwrap_or("sans")).map_or("sans-serif", String::as_str));
    let padding = t.padding.map(|p| [p[0] as f32, p[1] as f32]);
    text::BoxText {
        text: t.text.clone(),
        width: (t.width - 2.0 * t.padding.map_or(0.0, |p| p[0])).max(0.0) as f32,
        font_size: t.font_size as f32,
        line_height: t.line_height.unwrap_or(1.35) as f32,
        family: family(t.font_family.as_deref()),
        weight: if t.bold == Some(true) { 700 } else { 400 },
        italic: t.italic == Some(true),
        align: t.align.clone(),
        paras: t
            .paras
            .iter()
            .flatten()
            .map(|p| text::ParaStyle {
                list: p.list.clone(),
                level: p.level.map(|l| l.min(u8::MAX as usize) as u8),
                checked: p.checked,
                num: p.num.map(|n| n as u32),
                align: p.align.clone(),
            })
            .collect(),
        spans: t
            .spans
            .iter()
            .flatten()
            .map(|s| text::SpanStyle {
                start: s.start,
                end: s.end,
                bold: s.bold,
                italic: s.italic,
                size: s.size.map(|v| v as f32),
                family: s.font.as_deref().map(|f| family(Some(f))),
                color: s.color.clone(),
                underline: s.underline,
                strike: s.strike,
            })
            .collect(),
        color: Some(ink.to_string()),
        background: t.background.clone(),
        radius: t.radius.map(|v| v as f32),
        padding,
        underline: t.underline == Some(true),
        strike: t.strike == Some(true),
    }
}

/// `textCheck` (feature `text`; docs/native-editor.md S3 step 3): a text box of Rust's copy laid
/// out by crates/text with the device's fonts, against where WebKit started its lines (the page
/// measures its own element). Meta `{ pageId, id, fonts, lines }` (`lines`: per paragraph, each
/// line's first character as a UTF-16 offset); replies `{ same, rust, font }`, or `{ held: false }`
/// when the copy lacks the box.
#[cfg(feature = "text")]
fn text_check(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        page_id: String,
        id: String,
        #[serde(default)]
        fonts: std::collections::HashMap<String, String>,
        lines: Vec<Vec<usize>>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textCheck request: {e}"))?;
    let Some(t) = document_service::text_block(&r.page_id, &r.id) else {
        return Ok((json!({ "held": false }).to_string(), Vec::new()));
    };
    let laid = text::lay_out(&box_text(&t, "#000", &r.fonts));
    Ok((json!({ "same": laid.lines == r.lines, "rust": laid.lines, "font": laid.font }).to_string(), Vec::new()))
}

#[cfg(feature = "text")]
fn box_local_coords(t: &model::TextBlock, b: &text::BoxText, x_page: f32, y_page: f32) -> (f32, f32) {
    let rot = t.rotation.unwrap_or(0.0) as f32;
    let lx = x_page - t.x as f32;
    let ly = y_page - t.y as f32;
    if rot.abs() < 1e-4 {
        return (lx, ly);
    }
    let [_, pady] = b.padding.unwrap_or([0.0, 0.0]);
    let h = t.height.unwrap_or_else(|| f64::from(text::lay_out(b).height + 2.0 * pady)) as f32;
    let cx = t.width as f32 * 0.5;
    let cy = h * 0.5;
    let rad = -rot.to_radians();
    let (s, c) = rad.sin_cos();
    let dx = lx - cx;
    let dy = ly - cy;
    (cx + dx * c - dy * s, cy + dx * s + dy * c)
}

/// `textHit` (feature `text`; docs/native-editor.md S3 step 5): hit-tests a text box of Rust's
/// copy at page coordinates `(x, y)` (inverse-rotating around the box centre when rotated).
/// Meta `{ pageId, id, x, y, fonts }`; replies `{ ok, held, offset, para, line, trailing, checkboxPara }`.
#[cfg(feature = "text")]
fn text_hit(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        page_id: String,
        id: String,
        x: f32,
        y: f32,
        #[serde(default)]
        fonts: std::collections::HashMap<String, String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textHit request: {e}"))?;
    let Some(t) = document_service::text_block(&r.page_id, &r.id) else {
        return Ok((json!({ "ok": false, "held": false }).to_string(), Vec::new()));
    };
    let b = box_text(&t, "#000", &r.fonts);
    let (lx, ly) = box_local_coords(&t, &b, r.x, r.y);
    let hit = text::hit_test(&b, lx, ly);
    Ok((
        json!({
            "ok": true,
            "held": true,
            "offset": hit.offset,
            "para": hit.para,
            "line": hit.line,
            "trailing": hit.trailing,
            "checkboxPara": hit.checkbox_para
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `textCaret` (feature `text`; docs/native-editor.md S3 step 5): computes box-local CSS caret and
/// selection highlight rectangles for a text box of Rust's copy.
/// Meta `{ pageId, id, offset, start?, end?, fonts }`.
#[cfg(feature = "text")]
fn text_caret(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        page_id: String,
        id: String,
        offset: usize,
        start: Option<usize>,
        end: Option<usize>,
        #[serde(default)]
        fonts: std::collections::HashMap<String, String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textCaret request: {e}"))?;
    let Some(t) = document_service::text_block(&r.page_id, &r.id) else {
        return Ok((json!({ "ok": false, "held": false }).to_string(), Vec::new()));
    };
    let b = box_text(&t, "#000", &r.fonts);
    let caret = text::caret_rect(&b, r.offset);
    let rects = match (r.start, r.end) {
        (Some(s), Some(e)) => text::selection_rects(&b, s, e),
        _ => Vec::new(),
    };
    Ok((json!({ "ok": true, "held": true, "caret": caret, "rects": rects }).to_string(), Vec::new()))
}

/// `textEdit` (feature `text`; docs/native-editor.md S3 step 5): applies a rich-text range edit,
/// caret movement, or checkbox toggle on Rust's copy of a text box and returns canonical updated
/// `{ text, spans, paras, caret, goalX, rects, height }` for commit via `documentChange`.
#[cfg(feature = "text")]
fn text_edit(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        page_id: String,
        id: String,
        start: usize,
        end: usize,
        #[serde(default)]
        insert: Option<String>,
        #[serde(default)]
        move_dir: Option<text::MoveDir>,
        #[serde(default)]
        goal_x: Option<f32>,
        #[serde(default)]
        toggle_check: Option<usize>,
        #[serde(default)]
        fonts: std::collections::HashMap<String, String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textEdit request: {e}"))?;
    let Some(t) = document_service::text_block(&r.page_id, &r.id) else {
        return Ok((json!({ "ok": false, "held": false }).to_string(), Vec::new()));
    };
    // Preserve raw font IDs (e.g. "sans", "serif", "mono") across span adjustment, then shape with resolved stacks.
    let mut raw_box = box_text(&t, "#000", &r.fonts);
    for (sp, orig) in raw_box.spans.iter_mut().zip(t.spans.iter().flatten()) {
        sp.family = orig.font.clone();
    }
    let mut caret = r.start;
    let mut goal_x = r.goal_x;
    if let Some(p_idx) = r.toggle_check {
        let _ = text::toggle_checkbox(&mut raw_box, p_idx);
    }
    if let Some(ins) = &r.insert {
        caret = text::replace_range(&mut raw_box, r.start, r.end, ins);
        goal_x = None;
    }
    let mut shaped = raw_box.clone();
    shaped.spans = raw_box
        .spans
        .iter()
        .map(|sp| text::SpanStyle {
            family: sp.family.as_deref().map(|f| text::resolve_family(r.fonts.get(f).map_or("sans-serif", String::as_str))),
            ..sp.clone()
        })
        .collect();
    if let Some(dir) = r.move_dir {
        let (next_c, next_gx) = text::move_caret(&shaped, caret, dir, goal_x);
        caret = next_c;
        goal_x = next_gx;
    }
    let laid = text::lay_out(&shaped);
    let height = laid.height + 2.0 * shaped.padding.map_or(0.0, |p| p[1]);
    let caret_rect = text::caret_rect(&shaped, caret);
    let spans: Vec<Value> = raw_box
        .spans
        .iter()
        .map(|sp| {
            json!({
                "start": sp.start,
                "end": sp.end,
                "bold": sp.bold,
                "italic": sp.italic,
                "size": sp.size,
                "font": sp.family,
                "color": sp.color,
                "underline": sp.underline,
                "strike": sp.strike,
            })
        })
        .collect();
    let paras: Vec<Value> = raw_box
        .paras
        .iter()
        .map(|p| {
            json!({
                "list": p.list,
                "level": p.level,
                "checked": p.checked,
                "num": p.num,
                "align": p.align,
            })
        })
        .collect();
    Ok((
        json!({
            "ok": true,
            "held": true,
            "text": raw_box.text,
            "spans": spans,
            "paras": paras,
            "caret": caret,
            "goalX": goal_x,
            "caretRect": caret_rect,
            "height": height,
        })
        .to_string(),
        Vec::new(),
    ))
}

/// `textLayout` (feature `text`, the bench's stand-in shell): where each box's lines start, laid
/// out by crates/text. Meta `{ boxes: [BoxText] }`.
#[cfg(feature = "text")]
fn text_layout(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        boxes: Vec<text::BoxText>,
        /// Font files to add first (the bench's test fonts).
        #[serde(default)]
        fonts: Vec<String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("textLayout request: {e}"))?;
    text::load_fonts(&r.fonts)?;
    let out: Vec<text::Laid> = r.boxes.iter().map(text::lay_out).collect();
    Ok((json!({ "boxes": out }).to_string(), Vec::new()))
}

fn select_in_lasso(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        lasso: Vec<[f64; 2]>,
        page: model::NotePage,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("selectInLasso request: {e}"))?;
    let pts: Vec<nib::geometry::XY> = r
        .lasso
        .into_iter()
        .map(|p| nib::geometry::XY { x: p[0], y: p[1] })
        .collect();
    let sel = shapes::selection::lasso_select_page(&pts, &r.page);
    Ok((
        json!({
            "strokeIds": sel.stroke_ids,
            "latexIds": sel.latex_ids,
            "textIds": sel.text_ids,
            "imageIds": sel.image_ids,
            "bounds": sel.bounds
        })
        .to_string(),
        Vec::new(),
    ))
}

fn selection_bounds(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        page: model::NotePage,
        ids: Vec<String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("selectionBounds request: {e}"))?;
    let b = shapes::selection::selection_bounds(&r.page, &r.ids);
    let bounds =
        b.map(|r| json!({ "minX": r.min_x, "minY": r.min_y, "maxX": r.max_x, "maxY": r.max_y }));
    Ok((json!({ "bounds": bounds }).to_string(), Vec::new()))
}

fn transform_page_items(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        page: model::NotePage,
        ids: Vec<String>,
        dx: f64,
        dy: f64,
        scale_x: f64,
        scale_y: f64,
        rotation_rad: f64,
        origin: [f64; 2],
    }
    let mut r: Req =
        serde_json::from_str(meta).map_err(|e| format!("transformPageItems request: {e}"))?;
    shapes::selection::transform_page_items(
        &mut r.page,
        &r.ids,
        r.dx,
        r.dy,
        r.scale_x,
        r.scale_y,
        r.rotation_rad,
        nib::geometry::XY {
            x: r.origin[0],
            y: r.origin[1],
        },
    );
    Ok((json!({ "page": r.page }).to_string(), Vec::new()))
}

fn shape_handles(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        stroke: model::Stroke,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("shapeHandles request: {e}"))?;
    let handles = shapes::edit::shape_handles(&r.stroke);
    Ok((json!({ "handles": handles }).to_string(), Vec::new()))
}

fn move_shape_handle(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        stroke: model::Stroke,
        handle: shapes::edit::ShapeHandle,
        target: [f64; 2],
        page: Option<model::NotePage>,
        options: Option<shapes::recognition::SnapOptions>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("moveShapeHandle request: {e}"))?;
    let target_xy = nib::geometry::XY {
        x: r.target[0],
        y: r.target[1],
    };
    let (st, guide) = shapes::edit::move_shape_handle(
        &r.stroke,
        &r.handle,
        target_xy,
        r.page.as_ref(),
        r.options.as_ref(),
    );
    Ok((
        json!({ "stroke": st, "guide": guide }).to_string(),
        Vec::new(),
    ))
}

fn snap_stroke(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        stroke: model::Stroke,
        page: Option<model::NotePage>,
        options: Option<shapes::recognition::SnapOptions>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("snapStroke request: {e}"))?;
    let opts = r.options.unwrap_or_default();
    let (st, guides) =
        shapes::recognition::snap_stroke_with_context(&r.stroke, r.page.as_ref(), opts);
    Ok((
        json!({ "stroke": st, "guides": guides }).to_string(),
        Vec::new(),
    ))
}

fn ui_theme_tokens(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        platform: Option<String>,
        #[serde(default)]
        dark: bool,
    }
    let r: Req = if meta.trim().is_empty() {
        Req {
            platform: None,
            dark: false,
        }
    } else {
        serde_json::from_str(meta).map_err(|e| format!("uiThemeTokens request: {e}"))?
    };
    let tokens = match r.platform.as_deref() {
        Some("apple") | Some("ios") | Some("macos") => {
            if r.dark {
                ui::ThemeTokens::apple_dark()
            } else {
                ui::ThemeTokens::apple_light()
            }
        }
        Some("android") => {
            if r.dark {
                ui::ThemeTokens::android_expressive_dark()
            } else {
                ui::ThemeTokens::android_expressive_light()
            }
        }
        _ => ui::ThemeProvider::default_for_target(r.dark),
    };
    Ok((
        serde_json::to_string(&tokens).map_err(|e| e.to_string())?,
        Vec::new(),
    ))
}

fn ui_layout_compute(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        width: f32,
        height: f32,
        #[serde(default)]
        sidebar_collapsed: bool,
        platform: Option<String>,
        #[serde(default)]
        dark: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("uiLayoutCompute request: {e}"))?;
    let tokens = match r.platform.as_deref() {
        Some("apple") | Some("ios") | Some("macos") => {
            if r.dark {
                ui::ThemeTokens::apple_dark()
            } else {
                ui::ThemeTokens::apple_light()
            }
        }
        Some("android") => {
            if r.dark {
                ui::ThemeTokens::android_expressive_dark()
            } else {
                ui::ThemeTokens::android_expressive_light()
            }
        }
        _ => ui::ThemeProvider::default_for_target(r.dark),
    };
    let mut shell = ui::LayoutShell::new(r.width, r.height);
    shell.sidebar.set_collapsed(r.sidebar_collapsed);
    let geom = shell.compute_geometry(&tokens);
    Ok((
        serde_json::to_string(&geom).map_err(|e| e.to_string())?,
        Vec::new(),
    ))
}

fn ui_format_pill(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        selection: Option<ui::TextSelection>,
        viewport_width: f32,
        viewport_height: f32,
        platform: Option<String>,
        #[serde(default)]
        dark: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("uiFormatPill request: {e}"))?;
    let tokens = match r.platform.as_deref() {
        Some("apple") | Some("ios") | Some("macos") => {
            if r.dark {
                ui::ThemeTokens::apple_dark()
            } else {
                ui::ThemeTokens::apple_light()
            }
        }
        Some("android") => {
            if r.dark {
                ui::ThemeTokens::android_expressive_dark()
            } else {
                ui::ThemeTokens::android_expressive_light()
            }
        }
        _ => ui::ThemeProvider::default_for_target(r.dark),
    };
    let mut pill = ui::FloatingSelectionPill::default();
    pill.update_selection(
        r.selection.as_ref(),
        r.viewport_width,
        r.viewport_height,
        &tokens,
    );
    Ok((
        serde_json::to_string(&pill).map_err(|e| e.to_string())?,
        Vec::new(),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StrokeHead {
    tool: String,
    pen_style: Option<PenStyle>,
    #[serde(default)]
    is_shape: bool,
    modeled: Option<ModeledKind>,
    #[serde(default)]
    pen_end: bool,
    width: f64,
    n: usize,
}

#[derive(Deserialize)]
struct GeometryRequest {
    strokes: Vec<StrokeHead>,
}

pub(crate) fn f64s(data: &[u8]) -> Result<Vec<f64>, String> {
    let (chunks, rest) = data.as_chunks::<8>();
    if !rest.is_empty() {
        return Err("data is not a list of f64".into());
    }
    Ok(chunks.iter().map(|c| f64::from_le_bytes(*c)).collect())
}

fn geometry(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    let start = clock_ms();
    let req: GeometryRequest =
        serde_json::from_str(meta).map_err(|e| format!("geometry request: {e}"))?;
    let vals = f64s(data)?;
    let total: usize = req.strokes.iter().map(|s| s.n).sum();
    if total * 4 != vals.len() {
        return Err(format!(
            "{} points announced, {} values sent",
            total,
            vals.len()
        ));
    }
    let mut out_meta: Vec<Value> = Vec::with_capacity(req.strokes.len());
    let mut out: Vec<u8> = Vec::with_capacity(total * 40);
    let mut at = 0;
    let mut strokes = Vec::with_capacity(req.strokes.len());
    for h in req.strokes {
        let points: Vec<Point> = vals[at * 4..(at + h.n) * 4]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| Point {
                x: c[0],
                y: c[1],
                pressure: c[2],
                t: if c[3].is_nan() { None } else { Some(c[3]) },
                alt: None,
                az: None,
            })
            .collect();
        at += h.n;
        strokes.push(Stroke {
            tool: h.tool,
            width: h.width,
            opacity: 1.0,
            points,
            pen_style: h.pen_style,
            is_shape: h.is_shape.then_some(true),
            modeled: h.modeled,
            pen_end: h.pen_end.then_some(true),
            ..Default::default()
        });
    }
    for g in par::map(&strokes, |s| s.points.len(), stroke_geometry) {
        for p in &g.pts {
            for v in [p.x, p.y, p.t, p.p] {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        if let Some(w) = &g.widths {
            for v in w {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
        out_meta.push(json!({ "n": g.pts.len(), "widths": g.widths.is_some(), "width": g.width }));
    }
    let ms = clock_ms() - start;
    Ok((json!({ "strokes": out_meta, "ms": ms }).to_string(), out))
}

// ------------------------------------------------------------------------------------------------
// C entry points (iOS shell).

/// Runs `method` (NUL-terminated) on the framed request `input[..len]`. The reply is allocated
/// here: its length goes to `out_len`, and it must be given back to `opennote_rs_free`.
///
/// # Safety
/// `method` must be a valid C string, `input` valid for `len` bytes, `out_len` writable.
#[no_mangle]
pub unsafe extern "C" fn opennote_rs_call(
    method: *const std::os::raw::c_char,
    input: *const u8,
    len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    let method = if method.is_null() {
        ""
    } else {
        std::ffi::CStr::from_ptr(method).to_str().unwrap_or("")
    };
    let request = if input.is_null() {
        &[][..]
    } else {
        std::slice::from_raw_parts(input, len)
    };
    let reply = call_framed(method, request).into_boxed_slice();
    *out_len = reply.len();
    Box::into_raw(reply) as *mut u8
}

/// Frees a reply of `opennote_rs_call`.
///
/// # Safety
/// `ptr` and `len` must be exactly a reply and its length, not freed before.
#[no_mangle]
pub unsafe extern "C" fn opennote_rs_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

/// Memory for a request (WebAssembly: the page writes the method name and the request here, then
/// calls `opennote_rs_call`, and gives both back to `opennote_rs_free`).
#[no_mangle]
pub extern "C" fn opennote_rs_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

// ------------------------------------------------------------------------------------------------
// Native live ink (live.rs): one session per stroke, driven by the shell's own pen samples.

/// The session behind a shell's handle: the line's state and the last update's points.
pub struct LiveHandle {
    live: live::Live,
    out: Vec<f64>,
    /// For the cast's viewers, and surface px to the line's view units (left, top, scale).
    cast: remote_service::CastStroke,
    view: [f64; 3],
    /// A highlighter's: the canvas shows it, the shell gets no points to draw.
    highlight: Option<highlight::Highlight>,
}

/// A session for the stroke `r` announced. `params` (13): left, top, w, rw, h, rh, offset, start,
/// ox, oy, k, width, variable (0 / 1; 2: a highlighter, which the canvas draws, highlight.rs: the
/// shell's `opennote_live_update` has no points then, `opennote_live_finished` is null); then the
/// pen's colour (17: red, green, blue 0..255, alpha 0..1; without it a dark ink), for the cast's
/// viewers and the highlighter. Null on a bad call.
///
/// # Safety
/// `params` must be valid for `n` f64.
#[no_mangle]
pub unsafe extern "C" fn opennote_live_new(params: *const f64, n: usize) -> *mut LiveHandle {
    if params.is_null() || n < 13 {
        return std::ptr::null_mut();
    }
    let v = std::slice::from_raw_parts(params, n);
    let p = live::LiveParams {
        left: v[0],
        top: v[1],
        w: v[2],
        rw: v[3],
        h: v[4],
        rh: v[5],
        offset: v[6],
        start: v[7],
        ox: v[8],
        oy: v[9],
        k: v[10],
        width: v[11],
        variable: v[12] == 1.0,
    };
    let color = match v.get(13..17) {
        Some(c) => u32::from_be_bytes([c[0] as u8, c[1] as u8, c[2] as u8, (c[3] * 255.0).round() as u8]),
        None => 0x1118_27FF,
    };
    Box::into_raw(Box::new(LiveHandle {
        live: live::Live::new(p),
        out: Vec::new(),
        cast: remote_service::CastStroke::new(color),
        view: [p.ox, p.oy, p.k],
        highlight: (v[12] == 2.0).then(|| highlight::Highlight::new(color)),
    }))
}

/// One pen sample (view position, force as sent, shell time in s). False if the session broke.
///
/// # Safety
/// `h` must come from `opennote_live_new` and not be freed.
#[no_mangle]
pub unsafe extern "C" fn opennote_live_add(
    h: *mut LiveHandle,
    x: f64,
    y: f64,
    force: f64,
    t: f64,
) -> bool {
    let Some(h) = h.as_mut() else { return false };
    catch_unwind(AssertUnwindSafe(|| h.live.add(x, y, force, t))).is_ok()
}

/// The line now: `*n` points (x, y, radius in view units), the first `*fresh` of them settled since
/// the last call, then the rest. The points stay valid until the next call; null if it broke.
///
/// # Safety
/// `h` must come from `opennote_live_new`; `fresh` and `n` must be writable.
#[no_mangle]
pub unsafe extern "C" fn opennote_live_update(
    h: *mut LiveHandle,
    fresh: *mut usize,
    n: *mut usize,
) -> *const f64 {
    let Some(h) = h.as_mut() else {
        return std::ptr::null();
    };
    let LiveHandle { live, out, cast, view, highlight } = h;
    match catch_unwind(AssertUnwindSafe(|| live.update(out))) {
        Ok(mut f) => {
            cast.line(out, f, *view);
            if let Some(hl) = highlight {
                hl.line(out, f, *view, live.first());
                out.clear();
                f = 0;
            }
            *fresh = f;
            *n = out.len() / 3;
            out.as_ptr()
        }
        Err(_) => std::ptr::null(),
    }
}

/// The finished line at the lift (x, y, radius per point, view units: the page's `f` message's
/// numbers before their rounding) for a pen of `pen_style` ("fountain", "ballpoint") and stored
/// `width`: the shell shows it at once instead of waiting for `f` (docs/native-editor.md S2 step
/// 2). `n` points; null on a bad call. The memory is the session's until its next call.
///
/// # Safety
/// `h` must come from `opennote_live_new`; `pen_style` a valid C string; `n` writable.
#[no_mangle]
pub unsafe extern "C" fn opennote_live_finished(
    h: *mut LiveHandle,
    pen_style: *const std::os::raw::c_char,
    width: f64,
    n: *mut usize,
) -> *const f64 {
    let Some(h) = h.as_mut() else {
        return std::ptr::null();
    };
    if pen_style.is_null() {
        return std::ptr::null();
    }
    let name = std::ffi::CStr::from_ptr(pen_style).to_string_lossy().into_owned();
    let Ok(ps) = serde_json::from_value::<PenStyle>(Value::String(name)) else {
        return std::ptr::null();
    };
    let LiveHandle { live, out, cast, view, highlight } = h;
    let tool = if highlight.is_some() { "highlighter" } else { "pen" };
    match catch_unwind(AssertUnwindSafe(|| live.finished(tool, ps, width))) {
        Ok(line) if !line.is_empty() && width.is_finite() => {
            out.clear();
            out.extend(line.iter().flatten());
            *n = line.len();
            cast.finished(out, *view);
            if let Some(hl) = highlight {
                hl.finished(out, *view);
                return std::ptr::null();
            }
            out.as_ptr()
        }
        _ => std::ptr::null(),
    }
}
/// Ends a session.
///
/// # Safety
/// `h` must come from `opennote_live_new`, not freed before.
#[no_mangle]
pub unsafe extern "C" fn opennote_live_free(h: *mut LiveHandle) {
    if !h.is_null() {
        drop(Box::from_raw(h));
    }
}

/// The laser the shell draws from its own pen samples (the page's `L` message): one sample (x, y
/// as the shell sends them to the page, client px), `params` (6) the page's left, top, w, rw, h, rh
/// for the gesture; `on` while the pen is down. Mirrored to the cast as the page's `mirrorLaser`
/// was (remote_service `laser_from_shell`); the sample's page point written to `out` (2 f64, may
/// be null). False on a bad call.
///
/// # Safety
/// `params` must be valid for `n` f64; `out`, when not null, writable for 2 f64.
#[no_mangle]
pub unsafe extern "C" fn opennote_laser(
    params: *const f64,
    n: usize,
    x: f64,
    y: f64,
    on: bool,
    out: *mut f64,
) -> bool {
    if params.is_null() || n < 6 {
        return false;
    }
    let v = std::slice::from_raw_parts(params, 6);
    let p = [v[0], v[1], v[2], v[3], v[4], v[5]];
    let Ok((px, py)) = catch_unwind(|| remote_service::laser_from_shell(&p, x, y, on)) else {
        return false;
    };
    if !out.is_null() {
        *out = px;
        *out.add(1) = py;
    }
    true
}

/// The eraser the shell feeds from its own pen samples (the page's `E` message; eraser.rs):
/// `params` (8) the page's left, top, w, rw, h, rh for the gesture, the eraser's radius (page px)
/// and the zoom; `partial` the precision eraser, `hold` whether holding it still snaps. False when
/// Rust cannot take it (the page erases itself then).
///
/// # Safety
/// `params` must be valid for `n` f64.
#[no_mangle]
pub unsafe extern "C" fn opennote_shell_erase_begin(params: *const f64, n: usize, partial: bool, hold: bool) -> bool {
    if params.is_null() || n < 8 {
        return false;
    }
    let mut p = [0.0; 8];
    p.copy_from_slice(std::slice::from_raw_parts(params, 8));
    catch_unwind(|| eraser::shell_begin(p, partial, hold)).unwrap_or(false)
}

/// One sample of it (x, y as the shell sends them to the page, client px): 0 no such gesture, 1
/// taken, 2 taken and the eraser has snapped to a shape since the last one.
#[no_mangle]
pub extern "C" fn opennote_shell_erase_add(x: f64, y: f64) -> i32 {
    catch_unwind(|| eraser::shell_add(x, y)).unwrap_or(0)
}

/// Its pen lifted: `out` (2 u32, may be null) its samples and those that erased something. False
/// when there was no such gesture. The page then takes the edit (`__opennoteNativeEdits`).
///
/// # Safety
/// `out`, when not null, must be writable for 2 u32.
#[no_mangle]
pub unsafe extern "C" fn opennote_shell_erase_end(out: *mut u32) -> bool {
    let Some([calls, hits]) = catch_unwind(eraser::shell_end).ok().flatten() else {
        return false;
    };
    if !out.is_null() {
        *out = calls;
        *out.add(1) = hits;
    }
    true
}

/// The shells' crash file (iOS ONInstallCrashCapture, Android OpenNoteCrashCapture): a Rust panic is appended there with its
/// thread, message, place and backtrace, before it unwinds or aborts, and the next start puts it
/// in the crash report. Panics `catch_unwind` stops are written too.
///
/// # Safety
/// `path` must be a valid C string.
#[no_mangle]
pub unsafe extern "C" fn opennote_set_crash_file(path: *const std::os::raw::c_char) {
    if path.is_null() {
        return;
    }
    let Ok(p) = std::ffi::CStr::from_ptr(path).to_str().map(str::to_string) else {
        return;
    };
    // Once per process: a shell that sets it again (an activity made again) would chain a second
    // hook writing each panic twice.
    static SET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if SET.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(&p)
        {
            let thread = std::thread::current();
            let bt = std::backtrace::Backtrace::force_capture();
            let _ = writeln!(
                f,
                "\nrust panic on thread {}: {info}\n{bt}",
                thread.name().unwrap_or("?")
            );
        }
        prev(info);
    }));
}

// Pure-Rust canvas editor C ABI (iOS/macOS shells drive tools directly with zero JS).

/// Updates the active tool configuration (`EditorConfig` JSON).
///
/// # Safety
/// `json_ptr` must be a valid NUL-terminated UTF-8 C string.
#[no_mangle]
pub unsafe extern "C" fn opennote_editor_config(json_ptr: *const std::os::raw::c_char) -> bool {
    if json_ptr.is_null() {
        return false;
    }
    let Ok(s) = std::ffi::CStr::from_ptr(json_ptr).to_str() else {
        return false;
    };
    catch_unwind(AssertUnwindSafe(|| editor_service::editor_config(s).is_ok()))
        .unwrap_or(false)
}

/// Sends a pointer/stylus event (`phase`: 0 down, 1 move, 2 up, 3 cancel) directly into Rust's
/// editor loop. Returns `-1` on error, or `1` when handled (`0` when pass-through).
///
/// # Safety
/// No raw buffers required; safe to call from shell UI threads.
#[no_mangle]
pub unsafe extern "C" fn opennote_editor_touch(
    phase: i32,
    x: f64,
    y: f64,
    force: f64,
    t_ms: f64,
) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        editor_service::editor_touch_raw(phase, x, y, force, t_ms, true)
    }))
    .unwrap_or(-1)
}

/// Applies keyboard / text editing action (`insert`, `backspace`, `delete`, `moveDir`) directly.
///
/// # Safety
/// `json_ptr` must be a valid NUL-terminated UTF-8 C string.
#[no_mangle]
pub unsafe extern "C" fn opennote_editor_key(json_ptr: *const std::os::raw::c_char) -> bool {
    if json_ptr.is_null() {
        return false;
    }
    let Ok(s) = std::ffi::CStr::from_ptr(json_ptr).to_str() else {
        return false;
    };
    catch_unwind(AssertUnwindSafe(|| editor_service::editor_key(s).is_ok())).unwrap_or(false)
}

/// Undoes the last native editor mutation (`opennote_editor_undo`).
#[no_mangle]
pub extern "C" fn opennote_editor_undo() -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        editor_service::editor_undo("{}")
            .ok()
            .and_then(|(s, _)| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["ok"].as_bool())
            .unwrap_or(false)
    }))
    .unwrap_or(false)
}

/// Redoes the last undone native editor mutation (`opennote_editor_redo`).
#[no_mangle]
pub extern "C" fn opennote_editor_redo() -> bool {
    catch_unwind(AssertUnwindSafe(|| {
        editor_service::editor_redo("{}")
            .ok()
            .and_then(|(s, _)| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["ok"].as_bool())
            .unwrap_or(false)
    }))
    .unwrap_or(false)
}

// ------------------------------------------------------------------------------------------------
// JNI entry point (Android: com.opennote.app.OpenNoteRustPlugin.nativeCall).

#[cfg(feature = "jni")]
mod android {
    use jni::objects::{JByteArray, JClass, JDoubleArray, JString};
    use jni::sys::{jboolean, jbyteArray, jdouble, jdoubleArray, jlong, JNI_FALSE, JNI_TRUE};
    use jni::JNIEnv;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    // Native live ink (live.rs) for InkOverlay: a session's handle is its pointer as a long.

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_liveNew<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        params: JDoubleArray<'l>,
    ) -> jlong {
        let n = env.get_array_length(&params).unwrap_or(0) as usize;
        let mut v = vec![0.0; n];
        if n < 13 || env.get_double_array_region(&params, 0, &mut v).is_err() {
            return 0;
        }
        unsafe { super::opennote_live_new(v.as_ptr(), n) as jlong }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_liveAdd<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        h: jlong,
        x: jdouble,
        y: jdouble,
        force: jdouble,
        t: jdouble,
    ) -> jboolean {
        if unsafe { super::opennote_live_add(h as *mut super::LiveHandle, x, y, force, t) } {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// The finished line at the lift (opennote_live_finished): x, y, radius per point; null when
    /// it cannot be made.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_liveFinished<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        h: jlong,
        pen_style: JString<'l>,
        width: jdouble,
    ) -> jdoubleArray {
        let Ok(name) = env.get_string(&pen_style).map(String::from) else {
            return std::ptr::null_mut();
        };
        let Ok(c) = std::ffi::CString::new(name) else {
            return std::ptr::null_mut();
        };
        let mut n = 0usize;
        let p = unsafe { super::opennote_live_finished(h as *mut super::LiveHandle, c.as_ptr(), width, &mut n) };
        if p.is_null() {
            return std::ptr::null_mut();
        }
        let pts = unsafe { std::slice::from_raw_parts(p, n * 3) };
        let Ok(arr) = env.new_double_array(pts.len() as i32) else {
            return std::ptr::null_mut();
        };
        if env.set_double_array_region(&arr, 0, pts).is_err() {
            return std::ptr::null_mut();
        }
        arr.into_raw()
    }

    /// [fresh, x, y, radius, ...] (view units), or null if the session broke.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_liveUpdate<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        h: jlong,
    ) -> jdoubleArray {
        let (mut fresh, mut n) = (0usize, 0usize);
        let p =
            unsafe { super::opennote_live_update(h as *mut super::LiveHandle, &mut fresh, &mut n) };
        if p.is_null() {
            return std::ptr::null_mut();
        }
        let pts = unsafe { std::slice::from_raw_parts(p, n * 3) };
        let mut out = Vec::with_capacity(1 + pts.len());
        out.push(fresh as f64);
        out.extend_from_slice(pts);
        let Ok(arr) = env.new_double_array(out.len() as i32) else {
            return std::ptr::null_mut();
        };
        if env.set_double_array_region(&arr, 0, &out).is_err() {
            return std::ptr::null_mut();
        }
        arr.into_raw()
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_liveFree<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        h: jlong,
    ) {
        unsafe { super::opennote_live_free(h as *mut super::LiveHandle) }
    }

    /// The laser drawn by InkOverlay from its own stylus samples (opennote_laser): `params` the
    /// page's left, top, w, rw, h, rh; returns the sample's page point [x, y], null on a bad call.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_laser<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        params: JDoubleArray<'l>,
        x: jdouble,
        y: jdouble,
        on: jboolean,
    ) -> jdoubleArray {
        let mut p = [0.0; 6];
        if env.get_array_length(&params).unwrap_or(0) < 6
            || env.get_double_array_region(&params, 0, &mut p).is_err()
        {
            return std::ptr::null_mut();
        }
        let mut out = [0.0; 2];
        if !unsafe { super::opennote_laser(p.as_ptr(), 6, x, y, on != JNI_FALSE, out.as_mut_ptr()) } {
            return std::ptr::null_mut();
        }
        let Ok(arr) = env.new_double_array(2) else {
            return std::ptr::null_mut();
        };
        if env.set_double_array_region(&arr, 0, &out).is_err() {
            return std::ptr::null_mut();
        }
        arr.into_raw()
    }

    /// The eraser fed by InkOverlay (opennote_shell_erase_begin).
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_eraseBegin<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        params: JDoubleArray<'l>,
        partial: jboolean,
        hold: jboolean,
    ) -> jboolean {
        let mut p = [0.0; 8];
        if env.get_array_length(&params).unwrap_or(0) < 8 || env.get_double_array_region(&params, 0, &mut p).is_err() {
            return JNI_FALSE;
        }
        jboolean::from(unsafe { super::opennote_shell_erase_begin(p.as_ptr(), 8, partial != JNI_FALSE, hold != JNI_FALSE) })
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_eraseAdd<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        x: jdouble,
        y: jdouble,
    ) -> jni::sys::jint {
        super::opennote_shell_erase_add(x, y)
    }

    /// Its samples << 32 | those that erased something; -1 when there was no such gesture.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_eraseEnd<'l>(_env: JNIEnv<'l>, _class: JClass<'l>) -> jlong {
        let mut out = [0u32; 2];
        if unsafe { super::opennote_shell_erase_end(out.as_mut_ptr()) } {
            i64::from(out[0]) << 32 | i64::from(out[1])
        } else {
            -1
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_editorConfig<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        json: JString<'l>,
    ) -> jboolean {
        let s: String = env.get_string(&json).map(Into::into).unwrap_or_default();
        if super::editor_service::editor_config(&s).is_ok() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_editorTouch<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        phase: jni::sys::jint,
        x: jdouble,
        y: jdouble,
        force: jdouble,
        t_ms: jdouble,
    ) -> jni::sys::jint {
        unsafe { super::opennote_editor_touch(phase, x, y, force, t_ms) }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_editorKey<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        json: JString<'l>,
    ) -> jboolean {
        let s: String = env.get_string(&json).map(Into::into).unwrap_or_default();
        if super::editor_service::editor_key(&s).is_ok() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_editorUndo<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if super::opennote_editor_undo() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_editorRedo<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if super::opennote_editor_redo() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_storeOpen<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        path: JString<'l>,
    ) -> jboolean {
        let p: String = env.get_string(&path).map(Into::into).unwrap_or_default();
        let req = serde_json::json!({ "path": p }).to_string();
        if super::store_service::store_open(&req).is_ok() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_storeListNotes<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jni::sys::jstring {
        let s = super::store_service::store_list_notes("{}").map(|(m, _)| m).unwrap_or_default();
        env.new_string(s).map_or(std::ptr::null_mut(), |js| js.into_raw())
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_storeOpenNoteInCanvas<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        id: JString<'l>,
        width: jdouble,
        height: jdouble,
        dpr: jdouble,
        dark_desk: jboolean,
    ) -> jni::sys::jstring {
        let id: String = env.get_string(&id).map(Into::into).unwrap_or_default();
        let req = serde_json::json!({
            "id": id,
            "width": width,
            "height": height,
            "dpr": dpr,
            "darkDesk": dark_desk != JNI_FALSE
        })
        .to_string();
        let s = super::store_service::store_open_note_in_canvas(&req)
            .map(|(m, _)| m)
            .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e }).to_string());
        env.new_string(s).map_or(std::ptr::null_mut(), |js| js.into_raw())
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_storeSaveActive<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if super::opennote_store_save_active() { JNI_TRUE } else { JNI_FALSE }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_nativeCall<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        method: JString<'l>,
        input: JByteArray<'l>,
    ) -> jbyteArray {
        let method: String = env.get_string(&method).map(Into::into).unwrap_or_default();
        let request = env.convert_byte_array(&input).unwrap_or_default();
        let reply = super::call_framed(&method, &request);
        env.byte_array_from_slice(&reply)
            .map(|a| a.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }

    /// The SurfaceView's surface is there (`surfaceChanged`, with its size): the canvas draws
    /// into its window (Vulkan, or GLES where Vulkan failed in this run). On the PC (the JVM test)
    /// there is no window: an offscreen host. False when no GPU could draw into it.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasSurfaceCreated<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        surface: jni::objects::JObject<'l>,
        w: jni::sys::jint,
        h: jni::sys::jint,
    ) -> jboolean {
        let (w, h) = (w.max(1) as u32, h.max(1) as u32);
        let ok = catch_unwind(AssertUnwindSafe(|| {
            #[cfg(target_os = "android")]
            {
                // One reference of ours, released by the service after the host that uses it.
                let window = unsafe {
                    ndk_sys::ANativeWindow_fromSurface(
                        env.get_raw() as *mut _,
                        surface.as_raw() as *mut _,
                    )
                };
                match std::ptr::NonNull::new(window) {
                    Some(win) => crate::canvas_service::attach(
                        crate::canvas_service::Surface::Window(win),
                        w,
                        h,
                    ),
                    None => false,
                }
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (env, surface);
                crate::canvas_service::attach_offscreen(w, h)
            }
        }))
        .unwrap_or(false);
        if ok {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasSurfaceChanged<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        w: jni::sys::jint,
        h: jni::sys::jint,
    ) {
        let _ = catch_unwind(|| crate::canvas_service::resize(w.max(1) as u32, h.max(1) as u32));
    }

    /// The surface goes (`surfaceDestroyed`, UI thread): when this returns no draw uses the
    /// window, and it is released.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasSurfaceDestroyed<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) {
        let _ = catch_unwind(crate::canvas_service::detach);
    }

    /// Rust panics go to the Android shell's crash file (OpenNoteCrashCapture), read at the next start.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_setCrashFile<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        path: JString<'l>,
    ) {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            let Ok(p) = env.get_string(&path).map(String::from) else {
                return;
            };
            let Ok(c) = std::ffi::CString::new(p) else {
                return;
            };
            unsafe { super::opennote_set_crash_file(c.as_ptr()) };
        }));
    }

    /// GLES instead of Vulkan for this run (OpenNoteRustPlugin, before the surface exists).
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasPreferGl<'l>(
        mut env: JNIEnv<'l>,
        _class: JClass<'l>,
        why: JString<'l>,
    ) {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            let why = env.get_string(&why).map(String::from).unwrap_or_default();
            crate::canvas_service::prefer_gl(&why);
        }));
    }

    /// A finger for the camera (OpenNoteRustPlugin.onTouch, UI thread): phase 0 began, 1 moved,
    /// 2 ended, 3 cancelled; (x, y) WebView CSS px. True when the camera holds it.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportTouch<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        id: jlong,
        phase: jni::sys::jint,
        x: jdouble,
        y: jdouble,
    ) -> jboolean {
        if crate::viewport_service::opennote_viewport_touch(id, phase, x, y) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// The display's best refresh rate (Hz), for the gestures' record.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportDisplayHz<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        hz: jdouble,
    ) {
        crate::viewport_service::opennote_viewport_display_hz(hz);
    }

    /// The camera for the page when due (render thread, after each tick), else null.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportPoll<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jni::sys::jstring {
        let polled = catch_unwind(|| crate::viewport_service::poll(crate::clock_ms()))
            .ok()
            .flatten();
        match polled.and_then(|s| env.new_string(s).ok()) {
            Some(s) => s.into_raw(),
            None => std::ptr::null_mut(),
        }
    }

    /// The stylus touched the glass (`down`) or lifted (OpenNoteRustPlugin.onTouch, UI thread):
    /// the camera pinned while it is down; the camera for the page when that changed it, else null.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportPen<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        down: jboolean,
    ) -> jni::sys::jstring {
        let cam = catch_unwind(|| crate::viewport_service::pen(down != JNI_FALSE))
            .ok()
            .flatten();
        match cam.and_then(|s| env.new_string(s).ok()) {
            Some(s) => s.into_raw(),
            None => std::ptr::null_mut(),
        }
    }

    /// The render thread's draw (OpenNoteRustPlugin's "opennote-canvas" thread).
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasDrawActive<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if catch_unwind(crate::canvas_service::draw_active).unwrap_or(false) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// The draw of the display frame presented at `present_ms` (CLOCK_MONOTONIC ms:
    /// Choreographer's frame time plus a vsync period). Render thread only.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_canvasDrawAt<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
        present_ms: jdouble,
    ) -> jboolean {
        if catch_unwind(|| crate::canvas_service::draw_at(present_ms)).unwrap_or(false) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// The fingers of one MotionEvent, historical samples first: `n` x [id, phase, x, y, t,
    /// radius] (WebView CSS px, `t` seconds of CLOCK_MONOTONIC: getEventTime / 1000). UI thread.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportTouches<'l>(
        env: JNIEnv<'l>,
        _class: JClass<'l>,
        samples: JDoubleArray<'l>,
        n: jni::sys::jint,
    ) -> jni::sys::jint {
        let len = (n.max(0) as usize) * 6;
        let mut buf = [0f64; 6 * 64];
        if len == 0 || len > buf.len() {
            return 0;
        }
        if env
            .get_double_array_region(&samples, 0, &mut buf[..len])
            .is_err()
        {
            return 0;
        }
        catch_unwind(|| crate::viewport_service::touches(&buf[..len])).unwrap_or(0)
    }

    /// Whether the camera moves or holds fingers (the render thread asks for the display's best
    /// rate then).
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportBusy<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if catch_unwind(crate::viewport_service::busy).unwrap_or(false) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// True only when viewport_service has a new camera update pending for the page mirror.
    #[no_mangle]
    pub extern "system" fn Java_com_opennote_app_OpenNoteRustPlugin_viewportHasPush<'l>(
        _env: JNIEnv<'l>,
        _class: JClass<'l>,
    ) -> jboolean {
        if catch_unwind(|| crate::viewport_service::has_push(crate::clock_ms())).unwrap_or(false) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }
}
