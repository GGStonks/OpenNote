//! The open note's document in Rust (docs/native-editor.md S2 step 1).
//!
//! The page hands over each page of the open note once (`documentPage`) and then only what each
//! commit changed (`documentEdit`: strokes added and removed by id, a kind of block replaced whole
//! when it changed; pictures without their pixels). Tools then ask this copy instead of carrying
//! the page in every call: `documentSelect` answers the lasso and the rectangle with crates/shapes
//! (`lasso_select_page`, `rect_select_page`, checked against the page's selection.ts). The page
//! still owns undo and saving; this is the copy the native tools grow on.

use model::{ImageBlock, LatexBlock, NotePage, Stroke, TextBlock};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

static DOC: Mutex<Option<HashMap<String, NotePage>>> = Mutex::new(None);

fn with_doc<R>(f: impl FnOnce(&mut HashMap<String, NotePage>) -> R) -> R {
    let mut g = DOC.lock().unwrap_or_else(|e| e.into_inner());
    f(g.get_or_insert_with(HashMap::new))
}

#[derive(Deserialize)]
struct PageReq {
    page: NotePage,
    /// Pages of other notes go (one note is open at a time).
    #[serde(default)]
    only: bool,
}

/// `documentPage`: a page as it is now (on open, or when the page lost track of what it sent).
pub fn document_page(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: PageReq = serde_json::from_str(meta).map_err(|e| format!("documentPage: {e}"))?;
    let n = r.page.strokes.len();
    with_doc(|d| {
        if r.only {
            d.clear();
        }
        d.insert(r.page.id.clone(), r.page);
    });
    Ok((json!({ "strokes": n }).to_string(), Vec::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditReq {
    page_id: String,
    #[serde(default)]
    add: Vec<Stroke>,
    #[serde(default)]
    remove: Vec<String>,
    latex_blocks: Option<Vec<LatexBlock>>,
    text_blocks: Option<Vec<TextBlock>>,
    image_blocks: Option<Vec<ImageBlock>>,
}

/// `documentEdit`: what one commit changed. Unknown page: `{"missing": true}` (the page sends it
/// whole).
pub fn document_edit(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: EditReq = serde_json::from_str(meta).map_err(|e| format!("documentEdit: {e}"))?;
    let out = with_doc(|d| {
        let Some(p) = d.get_mut(&r.page_id) else {
            return json!({ "missing": true });
        };
        if !r.remove.is_empty() {
            let gone: HashSet<&str> = r.remove.iter().map(String::as_str).collect();
            p.strokes.retain(|s| !gone.contains(s.id.as_str()));
        }
        // Added in the page's order (z-order: later strokes on top); an id already held is
        // replaced in place (a stroke changed: recoloured, moved).
        for s in r.add {
            match p.strokes.iter_mut().find(|x| x.id == s.id) {
                Some(x) => *x = s,
                None => p.strokes.push(s),
            }
        }
        if let Some(b) = r.latex_blocks {
            p.latex_blocks = b;
        }
        if let Some(b) = r.text_blocks {
            p.text_blocks = Some(b);
        }
        if let Some(b) = r.image_blocks {
            p.image_blocks = Some(b);
        }
        json!({ "strokes": p.strokes.len() })
    });
    Ok((out.to_string(), Vec::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectReq {
    page_id: String,
    lasso: Option<Vec<[f64; 2]>>,
    rect: Option<shapes::selection::RectBounds>,
    /// The page's stroke count: a copy that differs is not answered from (`stale`).
    strokes: Option<usize>,
}

/// `documentSelect`: the items a lasso (or a rectangle) takes on a page held here.
pub fn document_select(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: SelectReq = serde_json::from_str(meta).map_err(|e| format!("documentSelect: {e}"))?;
    let out = with_doc(|d| {
        let Some(p) = d.get(&r.page_id) else {
            return json!({ "missing": true });
        };
        if r.strokes.is_some_and(|n| n != p.strokes.len()) {
            return json!({ "stale": true, "strokes": p.strokes.len() });
        }
        let sel = if let Some(l) = &r.lasso {
            let pts: Vec<nib::geometry::XY> = l.iter().map(|q| nib::geometry::XY { x: q[0], y: q[1] }).collect();
            shapes::selection::lasso_select_page(&pts, p)
        } else if let Some(rect) = r.rect {
            shapes::selection::rect_select_page(rect, p)
        } else {
            return json!({ "error": "no lasso or rect" });
        };
        json!({
            "strokeIds": sel.stroke_ids,
            "latexIds": sel.latex_ids,
            "textIds": sel.text_ids,
            "imageIds": sel.image_ids,
        })
    });
    Ok((out.to_string(), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn stroke(id: &str, x0: f64, y: f64) -> Value {
        json!({ "id": id, "tool": "pen", "color": "#000", "width": 2, "opacity": 1, "createdAt": 1,
            "points": (0..10).map(|i| json!({ "x": x0 + i as f64 * 5.0, "y": y, "pressure": 0.5, "t": i })).collect::<Vec<_>>() })
    }

    fn select(lasso: &[[f64; 2]], n: Option<usize>) -> Value {
        let (m, _) = document_select(&json!({ "pageId": "p", "lasso": lasso, "strokes": n }).to_string()).unwrap();
        serde_json::from_str(&m).unwrap()
    }

    #[test]
    fn edits_keep_the_copy_and_the_lasso_answers_from_it() {
        let page = json!({ "id": "p", "pageNumber": 1, "strokes": [stroke("a", 10.0, 10.0), stroke("b", 10.0, 200.0)], "latexBlocks": [] });
        document_page(&json!({ "page": page, "only": true }).to_string()).unwrap();
        let around_top = [[0.0, 0.0], [100.0, 0.0], [100.0, 50.0], [0.0, 50.0]];
        assert_eq!(select(&around_top, Some(2))["strokeIds"], json!(["a"]));
        // A stroke added under the lasso, one removed: the copy follows.
        document_edit(&json!({ "pageId": "p", "add": [stroke("c", 20.0, 30.0)], "remove": ["a"] }).to_string()).unwrap();
        assert_eq!(select(&around_top, Some(2))["strokeIds"], json!(["c"]));
        // The page counts another number of strokes: not answered.
        assert_eq!(select(&around_top, Some(3))["stale"], json!(true));
        // A text box replaced whole.
        document_edit(&json!({ "pageId": "p", "textBlocks": [{ "id": "t", "x": 10, "y": 10, "width": 60, "text": "hi", "fontSize": 16, "color": "#000", "createdAt": 1 }] }).to_string()).unwrap();
        assert_eq!(select(&around_top, None)["textIds"], json!(["t"]));
        let (m, _) = document_edit(&json!({ "pageId": "nope" }).to_string()).unwrap();
        assert!(m.contains("missing"));
    }
}
