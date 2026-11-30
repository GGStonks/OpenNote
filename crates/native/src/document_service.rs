//! The open note's document in Rust (docs/native-editor.md S2 steps 1 and 4).
//!
//! The page's editor (src/state/useNoteEditor.ts) hands over each page once (`documentPage`) and
//! then every change it makes, with its kind (`documentChange`), as ordered edits of the page's
//! four lists (strokes, formulas, text boxes, pictures): items removed at their old indices, items
//! added at their new ones (pictures without their pixels). The copy is the page's item for item
//! and in the same order, so tools can ask it (`documentSelect`: the lasso and the rectangle,
//! crates/shapes) instead of carrying the page in every call.
//!
//! Its history follows the editor's rules (step 4, shadow): a commit outside a gesture is one undo
//! step and clears redo; a gesture (begin .. end) is one step; a preview outside a gesture and a
//! cancelled gesture leave no step; a silent change (measured sizes, caches) is patched into the
//! undo steps as the editor patches its snapshots; at most `HISTORY_LIMIT` steps. Undo and redo
//! are done here and then checked against the page's own result (ids in order, and the whole page
//! when the page asks): a difference resets the copy from the page and clears the history, and is
//! reported. Until the history has proven itself, the page's stays the one that counts.

use model::{ImageBlock, LatexBlock, NotePage, Stroke, TextBlock};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

/// The editor's (useNoteEditor.ts `HISTORY_LIMIT`).
pub const HISTORY_LIMIT: usize = 200;

trait Item: Clone + PartialEq {
    fn id(&self) -> &str;
}
impl Item for Stroke {
    fn id(&self) -> &str {
        &self.id
    }
}
impl Item for LatexBlock {
    fn id(&self) -> &str {
        &self.id
    }
}
impl Item for TextBlock {
    fn id(&self) -> &str {
        &self.id
    }
}
impl Item for ImageBlock {
    fn id(&self) -> &str {
        &self.id
    }
}

/// One list's change: items taken out at their old indices, items put in at their new ones (both
/// in ascending order).
#[derive(Clone, Debug)]
struct Diff<T> {
    removed: Vec<(usize, T)>,
    added: Vec<(usize, T)>,
}

impl<T> Default for Diff<T> {
    fn default() -> Self {
        Diff { removed: Vec::new(), added: Vec::new() }
    }
}

impl<T: Item> Diff<T> {
    fn is_empty(&self) -> bool {
        self.removed.is_empty() && self.added.is_empty()
    }
}

/// Takes out `removed` (by index, checking each id) and puts in `added`; the list unchanged and an
/// error when an index or an id does not match.
fn apply_list<T: Item>(v: &mut Vec<T>, remove: &[(usize, String)], add: &[(usize, T)]) -> Result<Diff<T>, String> {
    let mut work = v.clone();
    let mut removed = Vec::with_capacity(remove.len());
    for (i, id) in remove.iter().rev() {
        match work.get(*i) {
            Some(x) if x.id() == id => removed.push((*i, work.remove(*i))),
            _ => return Err(format!("remove {id} at {i}: not there")),
        }
    }
    removed.reverse();
    for (i, item) in add {
        if *i > work.len() {
            return Err(format!("add {} at {i}: past the end", item.id()));
        }
        work.insert(*i, item.clone());
    }
    *v = work;
    Ok(Diff { removed, added: add.to_vec() })
}

/// `d` undone (`back`) or done again on `v`.
fn replay<T: Item>(v: &mut Vec<T>, d: &Diff<T>, back: bool) -> Result<(), String> {
    let (out, inn) = if back { (&d.added, &d.removed) } else { (&d.removed, &d.added) };
    let ids: Vec<(usize, String)> = out.iter().map(|(i, x)| (*i, x.id().to_string())).collect();
    apply_list(v, &ids, inn).map(|_| ())
}

/// Items replaced in place by a silent change (same id out and in): patched into a step.
fn patch<T: Item>(d: &mut Diff<T>, by_id: &HashMap<String, T>) {
    for (_, x) in d.removed.iter_mut().chain(d.added.iter_mut()) {
        if let Some(n) = by_id.get(x.id()) {
            *x = n.clone();
        }
    }
}

#[derive(Clone, Debug)]
struct Change {
    page: String,
    strokes: Diff<Stroke>,
    latex: Diff<LatexBlock>,
    text: Diff<TextBlock>,
    image: Diff<ImageBlock>,
}

impl Change {
    fn is_empty(&self) -> bool {
        self.strokes.is_empty() && self.latex.is_empty() && self.text.is_empty() && self.image.is_empty()
    }
}

/// One undo step: the changes in the order made.
type Step = Vec<Change>;

#[derive(Default)]
struct Doc {
    pages: HashMap<String, NotePage>,
    undo: Vec<Step>,
    redo: Vec<Step>,
    /// A gesture's changes so far (begin .. end).
    gesture: Option<Step>,
    /// Undo / redo results that matched the page's, and those that did not (since the last reset).
    checks: u64,
    differ: u64,
    /// Checks that compared whole pages (not only their ids in order).
    whole: u64,
}

static DOC: Mutex<Option<Doc>> = Mutex::new(None);

fn with_doc<R>(f: impl FnOnce(&mut Doc) -> R) -> R {
    let mut g = DOC.lock().unwrap_or_else(|e| e.into_inner());
    f(g.get_or_insert_with(Doc::default))
}

fn list_mut<'a>(p: &'a mut NotePage) -> (&'a mut Vec<Stroke>, &'a mut Vec<LatexBlock>, &'a mut Vec<TextBlock>, &'a mut Vec<ImageBlock>) {
    (
        &mut p.strokes,
        &mut p.latex_blocks,
        p.text_blocks.get_or_insert_with(Vec::new),
        p.image_blocks.get_or_insert_with(Vec::new),
    )
}

fn replay_change(d: &mut Doc, c: &Change, back: bool) -> Result<(), String> {
    let p = d.pages.get_mut(&c.page).ok_or_else(|| format!("page {} not held", c.page))?;
    let (s, l, t, i) = list_mut(p);
    // All four or none: a failure leaves the page as it was.
    let (mut s2, mut l2, mut t2, mut i2) = (s.clone(), l.clone(), t.clone(), i.clone());
    replay(&mut s2, &c.strokes, back)?;
    replay(&mut l2, &c.latex, back)?;
    replay(&mut t2, &c.text, back)?;
    replay(&mut i2, &c.image, back)?;
    (*s, *l, *t, *i) = (s2, l2, t2, i2);
    Ok(())
}

/// The ids of a page's four lists in order, hashed (FNV-1a over UTF-16 code units, as
/// rustCore.ts `docDigest` computes it on the page): `count:hash` per list.
fn digest(p: &NotePage) -> String {
    fn one<'a>(ids: impl Iterator<Item = &'a str>) -> String {
        let (mut h, mut n) = (0x811c_9dc5u32, 0usize);
        for id in ids {
            for u in id.encode_utf16().chain(std::iter::once(10u16)) {
                h ^= u as u32;
                h = h.wrapping_mul(0x0100_0193);
            }
            n += 1;
        }
        format!("{n}:{h:08x}")
    }
    let empty_t: Vec<TextBlock> = Vec::new();
    let empty_i: Vec<ImageBlock> = Vec::new();
    [
        one(p.strokes.iter().map(|x| x.id.as_str())),
        one(p.latex_blocks.iter().map(|x| x.id.as_str())),
        one(p.text_blocks.as_ref().unwrap_or(&empty_t).iter().map(|x| x.id.as_str())),
        one(p.image_blocks.as_ref().unwrap_or(&empty_i).iter().map(|x| x.id.as_str())),
    ]
    .join("|")
}

#[derive(Deserialize)]
struct PageReq {
    page: NotePage,
    /// Pages of other notes go (one note is open at a time), and the history with them.
    #[serde(default)]
    only: bool,
}

/// `documentPage`: a page as it is now (on open, or when the copy lost track): the history is
/// cleared (its steps no longer apply).
pub fn document_page(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: PageReq = serde_json::from_str(meta).map_err(|e| format!("documentPage: {e}"))?;
    let n = r.page.strokes.len();
    with_doc(|d| {
        if r.only {
            d.pages.clear();
        }
        d.pages.insert(r.page.id.clone(), r.page);
        d.undo.clear();
        d.redo.clear();
        d.gesture = None;
    });
    Ok((json!({ "strokes": n }).to_string(), Vec::new()))
}

/// One list's edit as the page sends it: `remove` [[index, id], …], `add` [[index, item], …].
#[derive(Deserialize)]
#[serde(bound = "T: DeserializeOwned")]
struct ListEdit<T> {
    #[serde(default)]
    remove: Vec<(usize, String)>,
    #[serde(default = "Vec::new")]
    add: Vec<(usize, T)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageEdit {
    page_id: String,
    strokes: Option<ListEdit<Stroke>>,
    latex_blocks: Option<ListEdit<LatexBlock>>,
    text_blocks: Option<ListEdit<TextBlock>>,
    image_blocks: Option<ListEdit<ImageBlock>>,
}

#[derive(Deserialize)]
struct ChangeReq {
    /// commit, begin, preview, end, cancel, silent, undo, redo.
    kind: String,
    #[serde(default)]
    pages: Vec<PageEdit>,
    /// After undo / redo: the page's own result, ids in order (`digest`) and, when checked whole,
    /// the pages themselves.
    digest: Option<HashMap<String, String>>,
    full: Option<Vec<NotePage>>,
    /// `end`: whether the editor made the gesture an undo step (it changed the document, also
    /// where no page held here changed).
    push: Option<bool>,
}

fn edit_page(d: &mut Doc, e: &PageEdit) -> Result<Change, String> {
    let p = d.pages.get_mut(&e.page_id).ok_or("missing")?;
    let (s, l, t, i) = list_mut(p);
    let (mut s2, mut l2, mut t2, mut i2) = (s.clone(), l.clone(), t.clone(), i.clone());
    let strokes = match &e.strokes {
        Some(x) => apply_list(&mut s2, &x.remove, &x.add)?,
        None => Diff::default(),
    };
    let latex = match &e.latex_blocks {
        Some(x) => apply_list(&mut l2, &x.remove, &x.add)?,
        None => Diff::default(),
    };
    let text = match &e.text_blocks {
        Some(x) => apply_list(&mut t2, &x.remove, &x.add)?,
        None => Diff::default(),
    };
    let image = match &e.image_blocks {
        Some(x) => apply_list(&mut i2, &x.remove, &x.add)?,
        None => Diff::default(),
    };
    (*s, *l, *t, *i) = (s2, l2, t2, i2);
    Ok(Change { page: e.page_id.clone(), strokes, latex, text, image })
}

/// Items a silent change replaced in place, patched into the undo steps and the open gesture (the
/// editor patches its undo snapshots and its gesture base, not its redo ones). A silent change
/// that adds or removes items cannot be patched in: the history is cleared (`reset`).
fn patch_history(d: &mut Doc, c: &Change) -> bool {
    fn replaced<T: Item>(x: &Diff<T>) -> Option<HashMap<String, T>> {
        let out: HashSet<&str> = x.removed.iter().map(|(_, v)| v.id()).collect();
        let inn: HashSet<&str> = x.added.iter().map(|(_, v)| v.id()).collect();
        (out == inn).then(|| x.added.iter().map(|(_, v)| (v.id().to_string(), v.clone())).collect())
    }
    let (Some(s), Some(l), Some(t), Some(i)) = (replaced(&c.strokes), replaced(&c.latex), replaced(&c.text), replaced(&c.image)) else {
        return false;
    };
    for step in d.undo.iter_mut().chain(d.gesture.iter_mut()) {
        for ch in step.iter_mut().filter(|ch| ch.page == c.page) {
            patch(&mut ch.strokes, &s);
            patch(&mut ch.latex, &l);
            patch(&mut ch.text, &t);
            patch(&mut ch.image, &i);
        }
    }
    true
}

fn push_undo(d: &mut Doc, step: Step) {
    d.undo.push(step);
    if d.undo.len() > HISTORY_LIMIT {
        d.undo.remove(0);
    }
    d.redo.clear();
}

/// `documentChange`: one change of the editor, with its kind. Replies `{"missing": true}` when
/// the copy cannot follow (a page not held, an edit that does not fit): the page then sends it
/// whole (`documentPage`). After undo / redo: `{"same": bool}`, the copy reset when not.
pub fn document_change(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: ChangeReq = serde_json::from_str(meta).map_err(|e| format!("documentChange: {e}"))?;
    let out = with_doc(|d| {
        match r.kind.as_str() {
            "begin" => {
                d.gesture.get_or_insert_with(Vec::new);
                return json!({});
            }
            "end" => {
                if let Some(g) = d.gesture.take() {
                    if r.push.unwrap_or_else(|| g.iter().any(|c| !c.is_empty())) {
                        push_undo(d, g);
                    }
                }
                return json!({});
            }
            "undo" | "redo" => {
                let back = r.kind == "undo";
                let step = if back { d.undo.pop() } else { d.redo.pop() };
                let mut ok = step.is_some();
                if let Some(step) = step {
                    let res: Result<(), String> = if back {
                        step.iter().rev().try_for_each(|c| replay_change(d, c, true))
                    } else {
                        step.iter().try_for_each(|c| replay_change(d, c, false))
                    };
                    ok &= res.is_ok();
                    if back {
                        d.redo.push(step);
                    } else {
                        d.undo.push(step);
                    }
                }
                // The page's result: ids in order, and the pages whole when given.
                if let Some(want) = &r.digest {
                    ok &= want.iter().all(|(id, h)| d.pages.get(id).is_some_and(|p| &digest(p) == h));
                }
                if let Some(full) = &r.full {
                    ok &= full.iter().all(|p| d.pages.get(&p.id) == Some(p));
                    d.whole += 1;
                }
                d.checks += 1;
                if !ok {
                    d.differ += 1;
                    d.pages.clear();
                    d.undo.clear();
                    d.redo.clear();
                    d.gesture = None;
                    return json!({ "same": false, "missing": true, "checks": d.checks, "differ": d.differ });
                }
                return json!({ "same": true, "checks": d.checks, "differ": d.differ });
            }
            _ => {}
        }
        let mut changes = Vec::new();
        for e in &r.pages {
            match edit_page(d, e) {
                Ok(c) if !c.is_empty() => changes.push(c),
                Ok(_) => {}
                Err(err) => {
                    d.pages.remove(&e.page_id);
                    d.undo.clear();
                    d.redo.clear();
                    d.gesture = None;
                    return json!({ "missing": true, "error": err });
                }
            }
        }
        match r.kind.as_str() {
            // Inside a gesture a commit is part of it, as in the editor; outside, a step of its own
            // even when no page held here changed (the editor makes one for every commit).
            "commit" if d.gesture.is_none() => push_undo(d, changes),
            "commit" | "preview" => {
                if let Some(g) = d.gesture.as_mut() {
                    g.extend(changes);
                }
            }
            "cancel" => d.gesture = None,
            "silent" => {
                if !changes.iter().all(|c| patch_history(d, c)) {
                    d.undo.clear();
                    d.redo.clear();
                    d.gesture = None;
                    return json!({ "historyReset": true });
                }
            }
            other => return json!({ "error": format!("unknown kind {other}") }),
        }
        json!({})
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
        let Some(p) = d.pages.get(&r.page_id) else {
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

/// `documentStatus`: the pages held (digests), the history's depth and its checks so far.
pub fn document_status(_meta: &str) -> Result<(String, Vec<u8>), String> {
    let out = with_doc(|d| {
        let pages: HashMap<&str, String> = d.pages.iter().map(|(k, p)| (k.as_str(), digest(p))).collect();
        json!({ "pages": pages, "undo": d.undo.len(), "redo": d.redo.len(), "gesture": d.gesture.is_some(), "checks": d.checks, "differ": d.differ, "whole": d.whole })
    });
    Ok((out.to_string(), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    static LOCK: Mutex<()> = Mutex::new(());

    fn stroke(id: &str, x0: f64, y: f64) -> Value {
        json!({ "id": id, "tool": "pen", "color": "#000", "width": 2, "opacity": 1, "createdAt": 1,
            "points": (0..10).map(|i| json!({ "x": x0 + i as f64 * 5.0, "y": y, "pressure": 0.5, "t": i })).collect::<Vec<_>>() })
    }

    fn call(f: fn(&str) -> Result<(String, Vec<u8>), String>, v: Value) -> Value {
        serde_json::from_str(&f(&v.to_string()).unwrap().0).unwrap()
    }

    fn ids() -> Vec<String> {
        with_doc(|d| d.pages["p"].strokes.iter().map(|s| s.id.clone()).collect())
    }

    fn change(kind: &str, remove: Value, add: Value) -> Value {
        call(document_change, json!({ "kind": kind, "pages": [{ "pageId": "p", "strokes": { "remove": remove, "add": add } }] }))
    }

    fn setup() {
        let page = json!({ "id": "p", "pageNumber": 1, "strokes": [stroke("a", 10.0, 10.0), stroke("b", 10.0, 200.0), stroke("c", 10.0, 400.0)], "latexBlocks": [] });
        call(document_page, json!({ "page": page, "only": true }));
    }

    #[test]
    fn edits_keep_the_order_and_the_lasso_answers_from_the_copy() {
        let _g = LOCK.lock().unwrap();
        setup();
        // b erased, d written: in their places.
        change("commit", json!([[1, "b"]]), json!([[2, stroke("d", 20.0, 30.0)]]));
        assert_eq!(ids(), ["a", "c", "d"]);
        let around_top = [[0.0, 0.0], [100.0, 0.0], [100.0, 50.0], [0.0, 50.0]];
        let sel = call(document_select, json!({ "pageId": "p", "lasso": around_top, "strokes": 3 }));
        assert_eq!(sel["strokeIds"], json!(["a", "d"]));
        // An edit that does not fit (b is gone): the page must send it whole.
        let r = change("commit", json!([[1, "b"]]), json!([]));
        assert_eq!(r["missing"], json!(true));
    }

    #[test]
    fn undo_and_redo_follow_the_editor_and_are_checked() {
        let _g = LOCK.lock().unwrap();
        setup();
        change("commit", json!([]), json!([[3, stroke("d", 0.0, 0.0)]]));
        // A gesture erasing a and c over two previews: one step.
        call(document_change, json!({ "kind": "begin" }));
        change("preview", json!([[0, "a"]]), json!([]));
        change("preview", json!([[1, "c"]]), json!([]));
        call(document_change, json!({ "kind": "end" }));
        assert_eq!(ids(), ["b", "d"]);
        // A preview outside a gesture and a cancelled gesture leave no step.
        call(document_change, json!({ "kind": "begin" }));
        change("preview", json!([[0, "b"]]), json!([]));
        change("cancel", json!([]), json!([[0, stroke("b", 10.0, 200.0)]]));
        let st = call(document_status, json!({}));
        assert_eq!(st["undo"], json!(2));
        // Undo the gesture: a and c back in their places; the page's digest agrees.
        let want = with_doc(|d| {
            let mut p = d.pages["p"].clone();
            p.strokes = vec![
                serde_json::from_value(stroke("a", 10.0, 10.0)).unwrap(),
                serde_json::from_value(stroke("b", 10.0, 200.0)).unwrap(),
                serde_json::from_value(stroke("c", 10.0, 400.0)).unwrap(),
                serde_json::from_value(stroke("d", 0.0, 0.0)).unwrap(),
            ];
            p
        });
        let r = call(document_change, json!({ "kind": "undo", "digest": { "p": digest(&want) }, "full": [want] }));
        assert_eq!(r["same"], json!(true), "{r}");
        assert_eq!(ids(), ["a", "b", "c", "d"]);
        let r = call(document_change, json!({ "kind": "undo" }));
        assert_eq!(r["same"], json!(true));
        assert_eq!(ids(), ["a", "b", "c"]);
        call(document_change, json!({ "kind": "redo" }));
        call(document_change, json!({ "kind": "redo" }));
        assert_eq!(ids(), ["b", "d"]);
        // A new commit clears redo.
        call(document_change, json!({ "kind": "undo" }));
        change("commit", json!([]), json!([[4, stroke("e", 0.0, 0.0)]]));
        assert_eq!(call(document_status, json!({}))["redo"], json!(0));
        // The page's result differs: the copy is reset and the difference counted.
        let r = call(document_change, json!({ "kind": "undo", "digest": { "p": "0:00000000|0:811c9dc5|0:811c9dc5|0:811c9dc5" } }));
        assert_eq!(r["same"], json!(false));
        assert_eq!(r["missing"], json!(true));
    }

    #[test]
    fn a_silent_change_is_patched_into_the_undo_steps() {
        let _g = LOCK.lock().unwrap();
        setup();
        let page = json!({ "id": "p", "pageNumber": 1, "strokes": [], "latexBlocks": [{ "id": "f", "x": 0, "y": 0, "width": 10, "height": 10, "latexCode": "x", "createdAt": 1 }] });
        call(document_page, json!({ "page": page, "only": true }));
        // The formula moved (a commit), then its measured size (silent): undoing the move brings it
        // back to its place with the measured size, as the editor's patched snapshot does.
        let moved = json!({ "id": "f", "x": 50, "y": 0, "width": 10, "height": 10, "latexCode": "x", "createdAt": 1 });
        call(document_change, json!({ "kind": "commit", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, moved]] } }] }));
        let measured = json!({ "id": "f", "x": 50, "y": 0, "width": 42, "height": 17, "latexCode": "x", "createdAt": 1 });
        let r = call(document_change, json!({ "kind": "silent", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, measured]] } }] }));
        assert!(r.get("historyReset").is_none(), "{r}");
        call(document_change, json!({ "kind": "undo" }));
        with_doc(|d| {
            let f = &d.pages["p"].latex_blocks[0];
            assert_eq!((f.x, f.width), (50.0, 42.0));
        });
        // A silent change that adds an item cannot be patched in: the history goes.
        let r = change("silent", json!([]), json!([[0, stroke("t", 0.0, 0.0)]]));
        assert_eq!(r["historyReset"], json!(true));
    }
}
