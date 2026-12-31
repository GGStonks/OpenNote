//! Pure-Rust SQLite note & asset persistence (`crates/store` wired into `opennote_native`).
//!
//! Opens notes directly from SQLite into `document_service`, `pdf_service`, `viewport_service`,
//! and `canvas_service` without touching WebKit or IndexedDB, and persists live edits back.

use crate::{canvas_service, document_service, pdf_service, viewport_service};
use canvas::frame::{FrameSpec, PagePlacement};
use canvas::{OpsLayer, Paper, Scene, Transform};
use model::{Folder, NoteDocument, NotePage, PageOrientation, PageSheet, PageSize, Tag};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::ffi::{CStr, CString};
use std::hash::{Hash, Hasher};
use std::os::raw::c_char;
use std::sync::{Condvar, Mutex, OnceLock};
use store::SqliteStore;
use viewport::Layout;

struct StoreState {
    db: Option<SqliteStore>,
    active_note: Option<NoteDocument>,
}

struct BgSaveSlot {
    queue: Mutex<Option<NoteDocument>>,
    cv: Condvar,
}

static BG_SAVE: OnceLock<BgSaveSlot> = OnceLock::new();

fn bg_saver() -> &'static BgSaveSlot {
    BG_SAVE.get_or_init(|| {
        let slot = BgSaveSlot {
            queue: Mutex::new(None),
            cv: Condvar::new(),
        };
        let _ = std::thread::Builder::new()
            .name("opennote-sqlite-saver".into())
            .spawn(|| loop {
                let pending = {
                    let s = BG_SAVE.get().expect("initialized");
                    let mut g = s.queue.lock().unwrap_or_else(|e| e.into_inner());
                    while g.is_none() {
                        g = s.cv.wait(g).unwrap_or_else(|e| e.into_inner());
                    }
                    g.take()
                };
                if let Some(note) = pending {
                    let _ = with_store(|st| {
                        if let Some(db) = st.db.as_ref() {
                            let _ = db.save_note(&note);
                        }
                        Ok(())
                    });
                }
            });
        slot
    })
}

static STORE: Mutex<StoreState> = Mutex::new(StoreState {
    db: None,
    active_note: None,
});

fn with_store<R>(f: impl FnOnce(&mut StoreState) -> Result<R, String>) -> Result<R, String> {
    let mut g = STORE.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut g)
}

pub(crate) fn stable_key(tag: &str) -> u64 {
    let mut h = DefaultHasher::new();
    tag.hash(&mut h);
    h.finish()
}

fn sheet_dimensions(doc: &NoteDocument, sh: &PageSheet) -> (f64, f64) {
    if let (Some(w), Some(h)) = (sh.width, sh.height) {
        return (w.max(100.0), h.max(100.0));
    }
    let size = sh.size.or(doc.page_size).unwrap_or(PageSize::Letter);
    let orient = sh.orientation.or(doc.orientation).unwrap_or(PageOrientation::Portrait);
    let (w, h) = match size {
        PageSize::Letter => (816.0, 1056.0),
        PageSize::Legal => (816.0, 1344.0),
        PageSize::A3 => (1123.0, 1587.0),
        PageSize::A4 => (794.0, 1123.0),
        PageSize::A5 => (559.0, 794.0),
        PageSize::B5 => (665.0, 945.0),
    };
    match orient {
        PageOrientation::Landscape => (h, w),
        PageOrientation::Portrait => (w, h),
    }
}

fn parse_pattern_color(hex: Option<&str>) -> Option<[f32; 3]> {
    let h = hex?.trim().trim_start_matches('#');
    if h.len() < 6 {
        return None;
    }
    let r = u8::from_str_radix(&h[0..2], 16).ok()?;
    let g = u8::from_str_radix(&h[2..4], 16).ok()?;
    let b = u8::from_str_radix(&h[4..6], 16).ok()?;
    Some([r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0])
}

/// `storeOpen`: `{ path? }` (omitted or `":memory:"` opens in-memory SQLite).
pub fn store_open(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Req {
        path: Option<String>,
    }
    let r: Req = serde_json::from_str(meta).unwrap_or_default();
    let db = match r.path.as_deref() {
        Some(p) if !p.is_empty() && p != ":memory:" => {
            SqliteStore::open(p).map_err(|e| format!("storeOpen: {e}"))?
        }
        _ => SqliteStore::open_in_memory().map_err(|e| format!("storeOpen: {e}"))?,
    };
    let notes = db.get_all_notes().map_err(|e| e.to_string())?.len();
    with_store(|st| {
        st.db = Some(db);
        Ok(())
    })?;
    Ok((json!({ "ok": true, "notes": notes }).to_string(), Vec::new()))
}

/// `storeListNotes`: returns note summaries, folders, and tags.
pub fn store_list_notes(_meta: &str) -> Result<(String, Vec<u8>), String> {
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        let notes: Vec<Value> = db
            .get_all_notes()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|n| {
                json!({
                    "id": n.id,
                    "title": n.title,
                    "folderId": n.folder_id,
                    "tagIds": n.tag_ids,
                    "createdAt": n.created_at,
                    "updatedAt": n.updated_at,
                    "pageCount": n.pages.len().max(n.sheets.len()),
                })
            })
            .collect();
        let folders = db.get_all_folders().map_err(|e| e.to_string())?;
        let tags = db.get_all_tags().map_err(|e| e.to_string())?;
        Ok((
            json!({ "ok": true, "notes": notes, "folders": folders, "tags": tags }).to_string(),
            Vec::new(),
        ))
    })
}

/// `storeGetNote`: `{ id }`.
pub fn store_get_note(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        id: String,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("storeGetNote: {e}"))?;
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        let note = db.get_note(&r.id).map_err(|e| e.to_string())?;
        Ok((json!({ "ok": note.is_some(), "note": note }).to_string(), Vec::new()))
    })
}

/// `storeSaveNote`: full `NoteDocument` JSON (or `{ note }`).
pub fn store_save_note(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Req {
        Wrapped { note: NoteDocument },
        Direct(NoteDocument),
    }
    let note = match serde_json::from_str::<Req>(meta).map_err(|e| format!("storeSaveNote: {e}"))? {
        Req::Wrapped { note } => note,
        Req::Direct(note) => note,
    };
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        db.save_note(&note).map_err(|e| e.to_string())?;
        if st.active_note.as_ref().is_some_and(|cur| cur.id == note.id) {
            st.active_note = Some(note.clone());
        }
        Ok((json!({ "ok": true, "id": note.id }).to_string(), Vec::new()))
    })
}

/// `storeDeleteNote`: `{ id }`.
pub fn store_delete_note(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        id: String,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("storeDeleteNote: {e}"))?;
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        let deleted = db.delete_note(&r.id).map_err(|e| e.to_string())?;
        Ok((json!({ "ok": true, "deleted": deleted }).to_string(), Vec::new()))
    })
}

/// `storeSaveFolder`: `{ folders: [...] }` or single `Folder`.
pub fn store_save_folders(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Req {
        Many { folders: Vec<Folder> },
        One(Folder),
    }
    let folders = match serde_json::from_str::<Req>(meta).map_err(|e| format!("storeSaveFolders: {e}"))? {
        Req::Many { folders } => folders,
        Req::One(f) => vec![f],
    };
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        db.save_folders(&folders).map_err(|e| e.to_string())?;
        Ok((json!({ "ok": true, "count": folders.len() }).to_string(), Vec::new()))
    })
}

/// `storeSaveTags`: `{ tags: [...] }` or single `Tag`.
pub fn store_save_tags(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Req {
        Many { tags: Vec<Tag> },
        One(Tag),
    }
    let tags = match serde_json::from_str::<Req>(meta).map_err(|e| format!("storeSaveTags: {e}"))? {
        Req::Many { tags } => tags,
        Req::One(t) => vec![t],
    };
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        db.save_tags(&tags).map_err(|e| e.to_string())?;
        Ok((json!({ "ok": true, "count": tags.len() }).to_string(), Vec::new()))
    })
}

/// `storePutFile`: `{ id, name, mime, password? }` + raw binary bytes.
pub fn store_put_file(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        id: String,
        name: String,
        mime: String,
        #[serde(default)]
        password: Option<String>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("storePutFile: {e}"))?;
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        db.put_file(&r.id, &r.name, &r.mime, data, r.password.as_deref())
            .map_err(|e| e.to_string())?;
        Ok((json!({ "ok": true, "id": r.id, "bytes": data.len() }).to_string(), Vec::new()))
    })
}

/// `storeGetFile`: `{ id }` -> binary reply.
pub fn store_get_file(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        id: String,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("storeGetFile: {e}"))?;
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        match db.get_file(&r.id).map_err(|e| e.to_string())? {
            Some(f) => Ok((
                json!({ "ok": true, "id": f.id, "name": f.name, "mime": f.mime, "password": f.password }).to_string(),
                f.bytes,
            )),
            None => Ok((json!({ "ok": false }).to_string(), Vec::new())),
        }
    })
}

/// `storeOpenNoteInCanvas`: opens `id` directly from SQLite into Rust document, PDF, viewport, and GPU canvas.
/// Meta `{ id, width, height, dpr?, darkDesk? }` (width/height in logical CSS px).
pub fn store_open_note_in_canvas(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        id: String,
        width: f64,
        height: f64,
        #[serde(default = "default_dpr")]
        dpr: f64,
        #[serde(default)]
        dark_desk: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("storeOpenNoteInCanvas: {e}"))?;
    let (note, pdf_bytes_map) = with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        let note = db
            .get_note(&r.id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("note {} not found", r.id))?;
        let mut pdfs = std::collections::HashMap::new();
        for sh in &note.sheets {
            if let Some(pdf) = &sh.pdf {
                if !pdfs.contains_key(&pdf.file) {
                    if let Some(stored) = db.get_file(&pdf.file).map_err(|e| e.to_string())? {
                        if stored.password.is_none() {
                            pdfs.insert(pdf.file.clone(), stored.bytes);
                        }
                    }
                }
            }
        }
        st.active_note = Some(note.clone());
        Ok((note, pdfs))
    })?;

    document_service::load_native_document(&note);

    let pad = 24.0;
    let gap = 18.0;
    let mut sheet_boxes = Vec::new();
    let mut placements = Vec::new();
    let mut max_w = 100.0f64;
    let mut cur_y = 0.0f64;

    let sheets: Vec<PageSheet> = if note.sheets.is_empty() {
        note.pages
            .iter()
            .map(|p| PageSheet {
                id: p.id.clone(),
                paper_style: None,
                paper_color: None,
                pattern_color: None,
                size: None,
                orientation: None,
                width: None,
                height: None,
                pdf: None,
                bookmarked: None,
            })
            .collect()
    } else {
        note.sheets.clone()
    };

    for (idx, sh) in sheets.iter().enumerate() {
        let (sw, sh_h) = sheet_dimensions(&note, sh);
        max_w = max_w.max(sw);
        cur_y += sh_h + if idx + 1 < sheets.len() { gap } else { 0.0 };
    }

    let mut y = 0.0f64;
    for (idx, sh) in sheets.iter().enumerate() {
        let (sw, sh_h) = sheet_dimensions(&note, sh);
        let sx = (max_w - sw) * 0.5;
        sheet_boxes.push([sx, y, sw, sh_h]);
        let style = sh.paper_style.unwrap_or(note.paper_style);
        let pcol = sh.paper_color.as_ref().unwrap_or(&note.paper_color);
        let pat = parse_pattern_color(sh.pattern_color.as_deref().or(note.pattern_color.as_deref()));
        let paper = Paper::from_style_and_color(style, pcol, sw as f32, sh_h as f32, [sx as f32, y as f32], pat);

        let page = note.pages.get(idx).or_else(|| note.pages.iter().find(|p| p.id == sh.id));
        let pid = page.map(|p| p.id.clone()).unwrap_or_else(|| sh.id.clone());

        let mut layers: Vec<OpsLayer<'_>> = Vec::new();
        if let Some(pdf_ref) = &sh.pdf {
            if let Some(bytes) = pdf_bytes_map.get(&pdf_ref.file) {
                let pkey = stable_key(&format!("sqlite-pdf:{}:{}", pdf_ref.file, pdf_ref.page));
                let pw = (sw * r.dpr).clamp(64.0, 2400.0) as u32;
                let ph = (sh_h * r.dpr).clamp(64.0, 3200.0) as u32;
                if pdf_service::register_and_insert_picture(
                    pkey,
                    &pdf_ref.file,
                    bytes,
                    pdf_ref.page,
                    pw,
                    ph,
                    Some(pcol.hex().to_string()),
                    Some([sw, sh_h]),
                ) {
                    layers.push(OpsLayer::Image(canvas::ImageItem::new(
                        pkey,
                        0.0,
                        0.0,
                        sw as f32,
                        sh_h as f32,
                    )));
                }
            }
        }
        let cached_ops: Vec<std::sync::Arc<Vec<renderer::builder::RenderOp>>> = page
            .map(|pg| pg.strokes.iter().map(canvas_service::stroke_ops_cached).collect())
            .unwrap_or_default();
        if !cached_ops.is_empty() {
            layers.push(OpsLayer::Ink(cached_ops.iter().map(|c| c.as_slice()).collect()));
        }
        canvas_service::put_scene(&pid, Some(Scene::from_layers(&layers)));

        placements.push(PagePlacement {
            page: pid,
            tf: Transform::scale((r.dpr) as f32, (sx * r.dpr) as f32, (y * r.dpr) as f32),
            paper: Some(paper),
            at: Some([sx, y]),
            bx: Some([0.0, 0.0, sw, sh_h]),
        });
        y += sh_h + gap;
    }

    let layout = Layout {
        view: [0.0, 0.0, r.width.max(100.0), r.height.max(100.0)],
        content: [max_w + 2.0 * pad, cur_y + 2.0 * pad],
        surface: [pad, pad],
        sheets: sheet_boxes,
        pull: true,
        single: false,
        holes: Vec::new(),
        grips: Vec::new(),
        grip_line: None,
        dpr: r.dpr.max(1.0),
        frame_ms: 1000.0 / 120.0,
        owned: true,
        vv: [0.0, 0.0, 1.0],
        follow: false,
    };
    let cam = viewport_service::set_native_layout(layout);
    let ez = cam["ez"].as_f64().unwrap_or(1.0) * r.dpr;
    let cx = cam["x"].as_f64().unwrap_or(0.0);
    let cy = cam["y"].as_f64().unwrap_or(0.0);
    let desk = if r.dark_desk {
        renderer::color::Rgba::parse("#161618", 1.0)
    } else {
        renderer::color::Rgba::parse("#FAF9F6", 1.0)
    };
    let mut frame = FrameSpec {
        clear: Some(desk),
        pages: placements,
        surface: Some([ez, (cx + pad * cam["ez"].as_f64().unwrap_or(1.0)) * r.dpr, (cy + pad * cam["ez"].as_f64().unwrap_or(1.0)) * r.dpr]),
        placed: None,
    };
    if let Some(s) = frame.surface {
        frame.place(s[0], s[1], s[2]);
    }
    canvas_service::put_frame(frame);

    Ok((
        json!({ "ok": true, "id": note.id, "title": note.title, "sheets": sheets.len(), "camera": cam }).to_string(),
        Vec::new(),
    ))
}

fn default_dpr() -> f64 {
    2.0
}

/// `storeSaveActive`: synchronously persists the active in-memory `document_service` note pages to SQLite.
pub fn store_save_active(_meta: &str) -> Result<(String, Vec<u8>), String> {
    if let Some(bg) = BG_SAVE.get() {
        *bg.queue.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    let pages = document_service::export_native_pages();
    with_store(|st| {
        let db = st.db.as_ref().ok_or("store not opened")?;
        let note = st.active_note.as_mut().ok_or("no active note")?;
        note.pages = pages;
        note.updated_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64;
        db.save_note(note).map_err(|e| e.to_string())?;
        Ok((json!({ "ok": true, "id": note.id, "pages": note.pages.len() }).to_string(), Vec::new()))
    })
}

/// Enqueues a non-blocking coalesced SQLite persistence snapshot off the 120Hz/240Hz input thread.
pub(crate) fn save_page_snapshot(page: &NotePage) -> Result<(), String> {
    let snapshot = with_store(|st| {
        if st.db.is_none() {
            return Ok(None);
        }
        let Some(note) = st.active_note.as_mut() else {
            return Ok(None);
        };
        if let Some(slot) = note.pages.iter_mut().find(|p| p.id == page.id) {
            *slot = page.clone();
        }
        note.updated_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64;
        Ok(Some(note.clone()))
    })?;
    if let Some(note) = snapshot {
        let bg = bg_saver();
        *bg.queue.lock().unwrap_or_else(|e| e.into_inner()) = Some(note);
        bg.cv.notify_one();
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------------
// Native shell C ABI helpers (iOS / Android)

fn alloc_c_string(s: &str) -> *mut c_char {
    CString::new(s).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// Opens SQLite store at `path_ptr` (null/empty opens in-memory).
///
/// # Safety
/// `path_ptr` must be null or a valid NUL-terminated UTF-8 C string.
#[no_mangle]
pub unsafe extern "C" fn opennote_store_open(path_ptr: *const c_char) -> bool {
    let path = if path_ptr.is_null() {
        ""
    } else {
        CStr::from_ptr(path_ptr).to_str().unwrap_or("")
    };
    store_open(&json!({ "path": path }).to_string()).is_ok()
}

/// Returns JSON `{ ok, notes, folders, tags }` allocated for the native shell (`opennote_store_free`).
#[no_mangle]
pub extern "C" fn opennote_store_list_notes() -> *mut c_char {
    match store_list_notes("{}") {
        Ok((s, _)) => alloc_c_string(&s),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Opens note `id_ptr` from SQLite straight into the GPU canvas & viewport; returns reply JSON.
///
/// # Safety
/// `id_ptr` must be a valid NUL-terminated UTF-8 C string.
#[no_mangle]
pub unsafe extern "C" fn opennote_store_open_note_in_canvas(
    id_ptr: *const c_char,
    width: f64,
    height: f64,
    dpr: f64,
    dark_desk: bool,
) -> *mut c_char {
    if id_ptr.is_null() {
        return std::ptr::null_mut();
    }
    let Ok(id) = CStr::from_ptr(id_ptr).to_str() else {
        return std::ptr::null_mut();
    };
    match store_open_note_in_canvas(
        &json!({ "id": id, "width": width, "height": height, "dpr": dpr, "darkDesk": dark_desk })
            .to_string(),
    ) {
        Ok((s, _)) => alloc_c_string(&s),
        Err(e) => alloc_c_string(&json!({ "ok": false, "error": e }).to_string()),
    }
}

/// Saves the currently open Rust canvas note back into SQLite.
#[no_mangle]
pub extern "C" fn opennote_store_save_active() -> bool {
    store_save_active("{}").is_ok()
}

/// Frees any C string allocated by `opennote_store_*`.
///
/// # Safety
/// `ptr` must come from `opennote_store_*` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn opennote_store_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor_service::{editor_config, editor_touch};
    use model::{PaperColor, PaperStyle};

    #[test]
    fn sqlite_store_opens_note_into_native_canvas_edits_and_persists() {
        let _guard = document_service::test_lock();
        let _view = viewport_service::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (open_res, _) = store_open(r#"{"path":":memory:"}"#).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&open_res).unwrap()["ok"], true);

        let note = NoteDocument {
            id: "sql_n1".into(),
            title: "Linear Algebra".into(),
            subject_id: None,
            folder_id: None,
            tag_ids: None,
            created_at: 100.0,
            updated_at: 100.0,
            paper_style: PaperStyle::Dots,
            paper_color: PaperColor::Name("cream".into()),
            pattern_color: None,
            page_size: Some(PageSize::Letter),
            orientation: Some(PageOrientation::Portrait),
            pages: vec![NotePage {
                id: "sql_p1".into(),
                page_number: 0,
                strokes: Vec::new(),
                latex_blocks: Vec::new(),
                text_blocks: None,
                image_blocks: None,
            }],
            sheets: vec![PageSheet {
                id: "sql_s1".into(),
                paper_style: None,
                paper_color: None,
                pattern_color: None,
                size: Some(PageSize::Letter),
                orientation: Some(PageOrientation::Portrait),
                width: Some(816.0),
                height: Some(1056.0),
                pdf: None,
                bookmarked: None,
            }],
            schema_version: Some(3),
        };
        store_save_note(&serde_json::to_string(&note).unwrap()).unwrap();

        let (opened, _) = store_open_note_in_canvas(
            r#"{"id":"sql_n1","width":800.0,"height":1000.0,"dpr":2.0,"darkDesk":false}"#,
        )
        .unwrap();
        let ov: Value = serde_json::from_str(&opened).unwrap();
        assert_eq!(ov["ok"], true);
        assert_eq!(ov["sheets"], 1);

        // Edit in Rust directly without JS and save back to SQLite
        editor_config(r##"{"tool":"pen","color":"#1D1D1F","width":3.0,"activePage":"sql_p1"}"##).unwrap();
        editor_touch(r#"{"phase":0,"x":120.0,"y":120.0,"force":0.6,"t":10.0,"pageId":"sql_p1"}"#).unwrap();
        editor_touch(r#"{"phase":2,"x":240.0,"y":160.0,"force":0.0,"t":30.0,"pageId":"sql_p1"}"#).unwrap();

        let (saved, _) = store_save_active("{}").unwrap();
        assert_eq!(serde_json::from_str::<Value>(&saved).unwrap()["ok"], true);

        let (fetched, _) = store_get_note(r#"{"id":"sql_n1"}"#).unwrap();
        let fv: Value = serde_json::from_str(&fetched).unwrap();
        assert_eq!(fv["note"]["pages"][0]["strokes"].as_array().unwrap().len(), 1);
    }
}
