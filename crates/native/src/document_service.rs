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
//!
//! Points travel and are kept packed (`DocStroke`): the stroke's other fields as JSON with its
//! point count `n`, every point as 6 little-endian f64 (x, y, pressure, t, alt, az; NaN when
//! absent: the layout of the app's storage, storage/packedPoints.ts) in the call's data, in the
//! order the strokes come. A 2,000-page note as JSON was 272 MB and 1.2 s to encode on a desktop
//! PC; kept as `Stroke`s, every point a struct. Kept packed with its bounds, a stroke is turned
//! back into a `Stroke` only when a lasso or rectangle meets its bounds.

use model::{ImageBlock, LatexBlock, NotePage, Point, Stroke, TextBlock};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Numbers per point in the call's data (storage/packedPoints.ts `PACKED_STRIDE`).
pub const STRIDE: usize = 6;
/// Room around a stroke's points for the line it draws (its smoothing, a curve's overshoot) when
/// a lasso's bounds are met against it, besides its width.
const SELECT_PAD: f64 = 24.0;

/// A stroke as kept here: its fields without points, its points packed, their bounds.
#[derive(Clone, Debug)]
pub(crate) struct DocStroke {
    meta: Stroke,
    pts: Arc<[f64]>,
    bounds: [f64; 4],
}

impl PartialEq for DocStroke {
    fn eq(&self, o: &Self) -> bool {
        // Bit for bit (NaN is "absent" and equal to itself here).
        self.meta == o.meta && (Arc::ptr_eq(&self.pts, &o.pts) || self.pts.len() == o.pts.len() && self.pts.iter().zip(o.pts.iter()).all(|(a, b)| a.to_bits() == b.to_bits()))
    }
}

impl DocStroke {
    fn new(mut meta: Stroke, pts: &[f64]) -> DocStroke {
        meta.points.clear();
        let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
        for q in pts.chunks_exact(STRIDE) {
            if q[0].is_finite() && q[1].is_finite() {
                b = [b[0].min(q[0]), b[1].min(q[1]), b[2].max(q[0]), b[3].max(q[1])];
            }
        }
        DocStroke { meta, pts: pts.into(), bounds: b }
    }

    /// Its fields (no points).
    pub fn meta(&self) -> &Stroke {
        &self.meta
    }

    /// Its first point.
    pub fn first(&self) -> Option<[f64; 2]> {
        self.pts.first_chunk().copied()
    }

    /// Its number of points.
    pub fn len(&self) -> usize {
        self.pts.len() / STRIDE
    }

    pub fn stroke(&self) -> Stroke {
        let opt = |v: f64| v.is_finite().then_some(v);
        let mut s = self.meta.clone();
        s.points = self
            .pts
            .chunks_exact(STRIDE)
            .map(|q| Point { x: q[0], y: q[1], pressure: q[2], t: opt(q[3]), alt: opt(q[4]), az: opt(q[5]), ..Default::default() })
            .collect();
        s
    }

    /// Whether the line it draws can reach into `r` (min x, min y, max x, max y).
    fn may_meet(&self, r: [f64; 4]) -> bool {
        let pad = self.meta.width.max(0.0) + SELECT_PAD;
        self.bounds[0] - pad <= r[2] && self.bounds[2] + pad >= r[0] && self.bounds[1] - pad <= r[3] && self.bounds[3] + pad >= r[1]
    }
}

/// An item as kept here, and the page's object it stands for: `v`, the page's key for that object
/// (rustCore.ts `itemKey`; 0 when the page gave none), and the fields silent changes have set on
/// this copy since (the editor patches its undo snapshots' copies: `{ ...object, ...fields }`).
/// Undo and redo hand the page these (`result`), so it puts back its own objects, with every field
/// they have, not objects made again from what Rust's types hold.
#[derive(Clone, Debug)]
struct K<T> {
    v: u64,
    item: T,
    fields: Option<serde_json::Map<String, Value>>,
}

impl<T: PartialEq> PartialEq for K<T> {
    fn eq(&self, o: &Self) -> bool {
        self.item == o.item
    }
}

impl<T> std::ops::Deref for K<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.item
    }
}

impl<T> K<T> {
    fn new(v: u64, x: T) -> Self {
        K { v, item: x, fields: None }
    }
}

/// An item as the page sends it: its fields and its object's key `v`.
#[derive(Deserialize)]
#[serde(bound = "T: DeserializeOwned")]
struct Ved<T> {
    #[serde(default)]
    v: u64,
    #[serde(flatten)]
    item: T,
}

impl<T> From<Ved<T>> for K<T> {
    fn from(w: Ved<T>) -> Self {
        K::new(w.v, w.item)
    }
}

/// A page as kept here.
#[derive(Clone, Debug, PartialEq)]
struct DocPage {
    id: String,
    page_number: usize,
    strokes: Vec<K<DocStroke>>,
    latex: Vec<K<LatexBlock>>,
    text: Vec<K<TextBlock>>,
    image: Vec<K<ImageBlock>>,
}

impl DocPage {
    /// The page for crates/shapes, with only the strokes that may meet `r` (all blocks).
    fn page_for(&self, r: [f64; 4]) -> NotePage {
        NotePage {
            id: self.id.clone(),
            page_number: self.page_number,
            strokes: self.strokes.iter().filter(|s| s.may_meet(r)).map(|s| s.stroke()).collect(),
            latex_blocks: self.latex.iter().map(|x| x.item.clone()).collect(),
            text_blocks: Some(self.text.iter().map(|x| x.item.clone()).collect()),
            image_blocks: Some(self.image.iter().map(|x| x.item.clone()).collect()),
        }
    }

}

/// A stroke's fields as the page sends them: without points, with their number.
#[derive(Deserialize)]
struct StrokeMeta {
    #[serde(flatten)]
    s: Stroke,
    n: usize,
    /// The page's key for the stroke object (`K::v`).
    #[serde(default)]
    v: u64,
}

/// A page as the page sends it (strokes without points).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageMeta {
    id: String,
    #[serde(default)]
    page_number: usize,
    #[serde(default)]
    strokes: Vec<StrokeMeta>,
    #[serde(default)]
    latex_blocks: Vec<Ved<LatexBlock>>,
    #[serde(default)]
    text_blocks: Option<Vec<Ved<TextBlock>>>,
    #[serde(default)]
    image_blocks: Option<Vec<Ved<ImageBlock>>>,
}

/// The call's data as f64s, taken in order by the strokes that come.
struct Points<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Points<'a> {
    fn take(&mut self, n: usize) -> Result<Vec<f64>, String> {
        let bytes = n * STRIDE * 8;
        let end = self.at + bytes;
        let chunk = self.data.get(self.at..end).ok_or_else(|| format!("points: {} bytes short", end - self.data.len().min(end)))?;
        self.at = end;
        Ok(chunk.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().unwrap_or([0; 8]))).collect())
    }

    fn stroke(&mut self, m: StrokeMeta) -> Result<K<DocStroke>, String> {
        let pts = self.take(m.n)?;
        Ok(K::new(m.v, DocStroke::new(m.s, &pts)))
    }

    fn page(&mut self, m: PageMeta) -> Result<DocPage, String> {
        let strokes = m.strokes.into_iter().map(|s| self.stroke(s)).collect::<Result<Vec<_>, _>>()?;
        Ok(DocPage {
            id: m.id,
            page_number: m.page_number,
            strokes,
            latex: m.latex_blocks.into_iter().map(K::from).collect(),
            text: m.text_blocks.unwrap_or_default().into_iter().map(K::from).collect(),
            image: m.image_blocks.unwrap_or_default().into_iter().map(K::from).collect(),
        })
    }
}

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
impl Item for DocStroke {
    fn id(&self) -> &str {
        &self.meta.id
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
/// A page of the note (PageSheet), kept as the page has it.
impl Item for Value {
    fn id(&self) -> &str {
        self.get("id").and_then(Value::as_str).unwrap_or("")
    }
}
impl<T: Item> Item for K<T> {
    fn id(&self) -> &str {
        self.item.id()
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

/// What a silent change set on an item (by id): the fields it changed and their new values, as
/// the editor's updater sets them on each snapshot's copy (`{ ...x, ...patch }`), the item's other
/// fields (its place in that snapshot) kept.
type Fields = HashMap<String, serde_json::Map<String, serde_json::Value>>;

trait Patchable: Sized {
    fn patched(&self, f: &serde_json::Map<String, serde_json::Value>) -> Option<Self>;
}

fn patched_json<T: serde::Serialize + DeserializeOwned>(x: &T, f: &serde_json::Map<String, Value>) -> Option<T> {
    let mut v = serde_json::to_value(x).ok()?;
    let o = v.as_object_mut()?;
    for (k, x) in f {
        o.insert(k.clone(), x.clone());
    }
    serde_json::from_value(v).ok()
}

macro_rules! patchable {
    ($($t:ty),*) => {$(
        impl Patchable for $t {
            fn patched(&self, f: &serde_json::Map<String, Value>) -> Option<Self> {
                patched_json(self, f)
            }
        }
    )*};
}
patchable!(Stroke, LatexBlock, TextBlock, ImageBlock, Value);

/// The copy patched, and the fields it was patched with kept for the page (`K::fields`).
impl<T: Patchable> Patchable for K<T> {
    fn patched(&self, f: &serde_json::Map<String, Value>) -> Option<Self> {
        let item = self.item.patched(f)?;
        let mut fields = self.fields.clone().unwrap_or_default();
        fields.extend(f.iter().map(|(k, v)| (k.clone(), v.clone())));
        Some(K { v: self.v, item, fields: Some(fields) })
    }
}

impl Patchable for DocStroke {
    fn patched(&self, f: &serde_json::Map<String, serde_json::Value>) -> Option<Self> {
        // A stroke's points never change silently (a stroke with new points is a new object).
        Some(DocStroke { meta: self.meta.patched(f)?, ..self.clone() })
    }
}

/// The fields a silent change set on each item it replaced in place (same id out and in); `json`
/// gives an item's fields.
fn changed_fields<T: Item>(x: &Diff<T>, json: impl Fn(&T) -> Option<Value>) -> Option<Fields> {
    let out: HashMap<&str, &T> = x.removed.iter().map(|(_, v)| (v.id(), v)).collect();
    let inn: HashSet<&str> = x.added.iter().map(|(_, v)| v.id()).collect();
    if out.len() != inn.len() || !inn.iter().all(|id| out.contains_key(id)) {
        return None;
    }
    let mut f = Fields::new();
    for (_, n) in &x.added {
        let (Some(Value::Object(a)), Some(Value::Object(b))) = (json(out[n.id()]), json(n)) else {
            return None;
        };
        let mut m = serde_json::Map::new();
        for (k, v) in &b {
            if a.get(k) != Some(v) {
                m.insert(k.clone(), v.clone());
            }
        }
        // A field the change removed: not a patch the editor's updaters make.
        if a.keys().any(|k| !b.contains_key(k)) {
            return None;
        }
        f.insert(n.id().to_string(), m);
    }
    Some(f)
}

fn patch<T: Item + Patchable>(d: &mut Diff<T>, f: &Fields) {
    for (_, x) in d.removed.iter_mut().chain(d.added.iter_mut()) {
        if let Some(p) = f.get(x.id()).and_then(|m| x.patched(m)) {
            *x = p;
        }
    }

}

/// A note field's change: its name, its value before and after (None: absent).
type NoteField = (String, Option<Value>, Option<Value>);

/// One change: a page's four lists (`page` empty when none), the note's pages (sheets) and its
/// fields.
#[derive(Clone, Debug, Default)]
struct Change {
    page: String,
    strokes: Diff<K<DocStroke>>,
    latex: Diff<K<LatexBlock>>,
    text: Diff<K<TextBlock>>,
    image: Diff<K<ImageBlock>>,
    sheets: Diff<K<Value>>,
    note: Vec<NoteField>,
}

impl Change {
    fn is_empty(&self) -> bool {
        self.strokes.is_empty() && self.latex.is_empty() && self.text.is_empty() && self.image.is_empty() && self.sheets.is_empty() && self.note.is_empty()
    }

    /// The change as the page applies it (rustCore.ts `applyResult`): undone (`back`) or done
    /// again. Each list's items out at their indices (with their ids, checked) and in at theirs,
    /// as the page's objects (`v`) with the fields silent changes set since; the note's fields set
    /// or taken away.
    fn result(&self, back: bool) -> Value {
        fn list<T: Item>(d: &Diff<K<T>>, back: bool) -> Value {
            if d.is_empty() {
                return Value::Null;
            }
            let (out, inn) = if back { (&d.added, &d.removed) } else { (&d.removed, &d.added) };
            json!({
                "remove": out.iter().map(|(i, x)| json!([i, x.id()])).collect::<Vec<_>>(),
                "add": inn.iter().map(|(i, x)| json!([i, x.v, x.fields])).collect::<Vec<_>>(),
            })
        }
        let mut set = serde_json::Map::new();
        let mut unset = Vec::new();
        for (k, before, after) in &self.note {
            match if back { before } else { after } {
                Some(v) => {
                    set.insert(k.clone(), v.clone());
                }
                None => unset.push(k.clone()),
            }
        }
        json!({
            "page": self.page,
            "strokes": list(&self.strokes, back),
            "latexBlocks": list(&self.latex, back),
            "textBlocks": list(&self.text, back),
            "imageBlocks": list(&self.image, back),
            "sheets": list(&self.sheets, back),
            "note": if self.note.is_empty() { Value::Null } else { json!({ "set": set, "unset": unset }) },
        })
    }
}

/// One undo step: the changes in the order made.
type Step = Vec<Change>;

#[derive(Default)]
struct Doc {
    pages: HashMap<String, DocPage>,
    /// The note's fields (all but its content pages and its sheets) and its pages (PageSheet), as
    /// the page has them (`documentNote`); `has_note` once given.
    note: serde_json::Map<String, Value>,
    sheets: Vec<K<Value>>,
    has_note: bool,
    undo: Vec<Step>,
    redo: Vec<Step>,
    /// A gesture's changes so far (begin .. end).
    gesture: Option<Step>,
    /// Whether the newest undo step is the last change made (a commit, a gesture's end; not
    /// after an undo, a redo or a gesture that changed nothing): what the checks take back.
    last_step: bool,
    /// Eraser gestures redone by Rust from the page as it was before them (`documentEraseCheck`):
    /// those that came out as the page's, and those that did not.
    erase_checks: u64,
    erase_differ: u64,
    /// Selection transforms redone the same way (`documentTransformCheck`).
    transform_checks: u64,
    transform_differ: u64,
    snap_checks: u64,
    snap_differ: u64,
    draw_checks: u64,
    draw_differ: u64,
    /// Undo / redo results that matched the page's, and those that did not (since the last reset).
    checks: u64,
    differ: u64,
    /// Checks that compared whole pages (not only their ids in order).
    whole: u64,
    /// What the native editor did that the page has not taken yet (`documentTake`), oldest first:
    /// until it has, the page's own changes are not (they are edits of the note before these).
    native: Vec<(u64, Value)>,
    /// A native gesture is changing the copy as it goes (an eraser): not a change to take yet.
    native_open: bool,
    /// Strokes (`K::v`) native edits took or brought that the page's scenes may not know of yet
    /// (`native_ink`), until the page has taken the edits.
    native_ink: HashSet<u64>,
    /// Strokes the canvas leaves out of their scenes while a native gesture drags them.
    native_hidden: HashSet<u64>,
}

impl Doc {
    /// The page must take the native editor's changes first: its answer to anything it sends.
    fn behind(&self) -> Option<Value> {
        (self.native_open || !self.native.is_empty()).then(|| json!({ "native": true, "busy": self.native_open }))
    }

    /// The strokes `c` takes and brings: the page's scenes are behind on them (`native_ink`).
    fn mark_ink(&mut self, c: &Change) {
        self.native_ink.extend(c.strokes.removed.iter().chain(&c.strokes.added).map(|(_, k)| k.v));
    }

    /// The page has every native edit: its scenes are its own again.
    fn forget_ink(&mut self) {
        if self.native.is_empty() && !self.native_open && self.native_hidden.is_empty() {
            self.native_ink.clear();
        }
    }

    fn tell_page(&mut self, kind: &str, changes: Vec<Value>, made: Vec<Value>) {
        let seq = NATIVE_SEQ.fetch_add(1, Ordering::Relaxed);
        self.native.push((seq, json!({ "kind": kind, "changes": changes, "made": made })));
    }
}

static NATIVE_SEQ: AtomicU64 = AtomicU64::new(1);
/// Keys (`K::v`) of the objects Rust makes, far beyond those the page counts up from 1; unique for
/// the library's life (a page loaded again starts its own count over).
static NATIVE_KEY: AtomicU64 = AtomicU64::new(1 << 40);

static DOC: Mutex<Option<Doc>> = Mutex::new(None);

fn with_doc<R>(f: impl FnOnce(&mut Doc) -> R) -> R {
    let mut g = DOC.lock().unwrap_or_else(|e| e.into_inner());
    f(g.get_or_insert_with(Doc::default))
}

/// A stroke of a picture: by the page's key where this copy holds it, else whole.
#[derive(Deserialize)]
#[serde(untagged)]
enum Drawn {
    Held(u64),
    Whole(Box<StrokeMeta>),
}

#[derive(Deserialize)]
struct InkPictureReq {
    /// In their order.
    strokes: Vec<Drawn>,
    /// The part of the surface shown (its corner, page px), the picture's px per page px, its size.
    x: f64,
    y: f64,
    scale: f64,
    width: usize,
    height: usize,
}

/// A page preview's ink (renderer `picture`) as a PNG, see-through where there is none. `missing`:
/// this copy does not hold every stroke named, and the page sends them whole.
pub fn ink_picture(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    let r: InkPictureReq = serde_json::from_str(meta).map_err(|e| format!("inkPicture request: {e}"))?;
    if r.width == 0 || r.height == 0 || r.width * r.height > 4_000_000 || r.scale <= 0.0 {
        return Err(format!("inkPicture: {} x {} at {}", r.width, r.height, r.scale));
    }
    let keys = r.strokes.iter().filter_map(|s| if let Drawn::Held(k) = s { Some(*k) } else { None }).collect();
    let mut held = strokes_by_key(&keys);
    if held.len() < keys.len() {
        return Ok((json!({ "missing": keys.len() - held.len() }).to_string(), Vec::new()));
    }
    let mut pts = Points { data, at: 0 };
    let mut strokes = Vec::with_capacity(r.strokes.len());
    for s in r.strokes {
        match s {
            Drawn::Held(k) => strokes.extend(held.remove(&k)),
            Drawn::Whole(m) => strokes.push(pts.stroke(*m)?.item),
        }
    }
    let ops: Vec<renderer::RenderOp> =
        crate::par::map(&strokes, DocStroke::len, |s| renderer::build_stroke_ops(&s.stroke())).into_iter().flatten().collect();
    let view = renderer::picture::View { x: r.x, y: r.y, scale: r.scale, width: r.width, height: r.height };
    let png = crate::pdf_service::png(&renderer::picture::draw(view, &ops), r.width as u32, r.height as u32)?;
    Ok((json!({ "ok": true }).to_string(), png))
}

/// The strokes the page calls `keys` (rustCore.ts `itemKey`), those the copy has.
pub(crate) fn strokes_by_key(keys: &HashSet<u64>) -> HashMap<u64, DocStroke> {
    if keys.is_empty() {
        return HashMap::new();
    }
    with_doc(|d| d.pages.values().flat_map(|p| &p.strokes).filter(|k| keys.contains(&k.v)).map(|k| (k.v, k.item.clone())).collect())
}

#[allow(clippy::type_complexity)]
fn list_mut(p: &mut DocPage) -> (&mut Vec<K<DocStroke>>, &mut Vec<K<LatexBlock>>, &mut Vec<K<TextBlock>>, &mut Vec<K<ImageBlock>>) {
    (&mut p.strokes, &mut p.latex, &mut p.text, &mut p.image)
}

fn replay_change(d: &mut Doc, c: &Change, back: bool) -> Result<(), String> {
    // All or none: a failure leaves the copy as it was.
    let mut sheets = d.sheets.clone();
    replay(&mut sheets, &c.sheets, back)?;
    if !c.page.is_empty() {
        let p = d.pages.get_mut(&c.page).ok_or_else(|| format!("page {} not held", c.page))?;
        let (s, l, t, i) = list_mut(p);
        let (mut s2, mut l2, mut t2, mut i2) = (s.clone(), l.clone(), t.clone(), i.clone());
        replay(&mut s2, &c.strokes, back)?;
        replay(&mut l2, &c.latex, back)?;
        replay(&mut t2, &c.text, back)?;
        replay(&mut i2, &c.image, back)?;
        (*s, *l, *t, *i) = (s2, l2, t2, i2);
    }
    d.sheets = sheets;
    for (k, before, after) in &c.note {
        match if back { before } else { after } {
            Some(v) => d.note.insert(k.clone(), v.clone()),
            None => d.note.remove(k),
        };
    }
    Ok(())
}

/// The ids of a page's four lists in order, hashed (FNV-1a over UTF-16 code units, as
/// rustCore.ts `docDigest` computes it on the page): `count:hash` per list.
fn digest(p: &DocPage) -> String {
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
    [
        one(p.strokes.iter().map(|x| x.meta.id.as_str())),
        one(p.latex.iter().map(|x| x.id.as_str())),
        one(p.text.iter().map(|x| x.id.as_str())),
        one(p.image.iter().map(|x| x.id.as_str())),
    ]
    .join("|")
}

#[derive(Deserialize)]
struct PageReq {
    page: PageMeta,
    /// Pages of other notes go (one note is open at a time), and the history with them.
    #[serde(default)]
    only: bool,
    /// The page's next strokes, after those it was sent with: a long page comes in parts.
    #[serde(default)]
    more: bool,
}

/// `documentPage`: a page as it is now (on open, or when the copy lost track), its points in the
/// data: the history is cleared (its steps no longer apply).
pub fn document_page(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    let r: PageReq = serde_json::from_str(meta).map_err(|e| format!("documentPage: {e}"))?;
    let page = Points { data, at: 0 }.page(r.page)?;
    let n = page.strokes.len();
    let out = with_doc(|d| {
        if d.pages.contains_key(&page.id) {
            if let Some(b) = d.behind() {
                return b;
            }
        }
        if r.more {
            let Some(held) = d.pages.get_mut(&page.id) else { return json!({ "missing": true }) };
            held.strokes.extend(page.strokes);
            return json!({ "strokes": held.strokes.len(), "dropped": 0 });
        }
        let mut dropped = 0;
        if r.only {
            d.pages.clear();
            d.has_note = false;
            // Another note's: its page took them as they were made (rustCore.ts documentNative).
            dropped = d.native.len();
            d.native.clear();
            d.native_open = false;
            d.native_ink.clear();
            d.native_hidden.clear();
        }
        d.pages.insert(page.id.clone(), page);
        d.last_step = false;
        d.undo.clear();
        d.redo.clear();
        d.gesture = None;
        json!({ "strokes": n, "dropped": dropped })
    });
    Ok((out.to_string(), Vec::new()))
}

#[derive(Deserialize)]
struct NoteReq {
    note: serde_json::Map<String, Value>,
    #[serde(default)]
    sheets: Vec<Ved<Value>>,
}

/// `documentNote`: the note's fields (all but its content pages and its sheets) and its pages
/// (PageSheet, each with its object's key `v`), as they are now (on open, or when the copy lost
/// track): the history is cleared.
pub fn document_note(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: NoteReq = serde_json::from_str(meta).map_err(|e| format!("documentNote: {e}"))?;
    with_doc(|d| {
        if let Some(b) = d.behind() {
            return Ok((b.to_string(), Vec::new()));
        }
        d.note = r.note;
        d.sheets = r.sheets.into_iter().map(K::from).collect();
        d.has_note = true;
        d.last_step = false;
        d.undo.clear();
        d.redo.clear();
        d.gesture = None;
        Ok((json!({ "sheets": d.sheets.len() }).to_string(), Vec::new()))
    })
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
    strokes: Option<ListEdit<StrokeMeta>>,
    latex_blocks: Option<ListEdit<Ved<LatexBlock>>>,
    text_blocks: Option<ListEdit<Ved<TextBlock>>>,
    image_blocks: Option<ListEdit<Ved<ImageBlock>>>,
}

/// The note's fields a change set (`set`, their new values) and took away (`unset`).
#[derive(Deserialize, Default)]
struct NoteEdit {
    #[serde(default)]
    set: serde_json::Map<String, Value>,
    #[serde(default)]
    unset: Vec<String>,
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
    full: Option<Vec<PageMeta>>,
    /// `end`: whether the editor made the gesture an undo step (it changed the document, also
    /// where no page held here changed).
    push: Option<bool>,
    /// The note's pages (sheets) and fields, edited.
    sheets: Option<ListEdit<Ved<Value>>>,
    note: Option<NoteEdit>,
}

fn edit_page(d: &mut Doc, e: PageEdit, pts: &mut Points) -> Result<Change, String> {
    // The added strokes' points, in the order they come (also for an edit that fails after).
    let (remove, add) = match e.strokes {
        Some(x) => (x.remove, x.add.into_iter().map(|(i, m)| pts.stroke(m).map(|s| (i, s))).collect::<Result<Vec<_>, _>>()?),
        None => (Vec::new(), Vec::new()),
    };
    let p = d.pages.get_mut(&e.page_id).ok_or("missing")?;
    let (s, l, t, i) = list_mut(p);
    let (mut s2, mut l2, mut t2, mut i2) = (s.clone(), l.clone(), t.clone(), i.clone());
    let strokes = apply_list(&mut s2, &remove, &add)?;
    let latex = edit_list(&mut l2, e.latex_blocks)?;
    let text = edit_list(&mut t2, e.text_blocks)?;
    let image = edit_list(&mut i2, e.image_blocks)?;
    (*s, *l, *t, *i) = (s2, l2, t2, i2);
    Ok(Change { page: e.page_id.clone(), strokes, latex, text, image, ..Default::default() })
}

/// A list's edit as the page sent it, made on `v` (nothing when none came).
fn edit_list<T: Item>(v: &mut Vec<K<T>>, e: Option<ListEdit<Ved<T>>>) -> Result<Diff<K<T>>, String> {
    match e {
        Some(x) => {
            let add: Vec<(usize, K<T>)> = x.add.into_iter().map(|(i, w)| (i, K::from(w))).collect();
            apply_list(v, &x.remove, &add)
        }
        None => Ok(Diff::default()),
    }
}

/// The note's pages and fields edited (an empty change when neither came).
fn edit_note(d: &mut Doc, sheets: Option<ListEdit<Ved<Value>>>, note: Option<NoteEdit>) -> Result<Change, String> {
    if sheets.is_none() && note.is_none() {
        return Ok(Change::default());
    }
    if !d.has_note {
        return Err("note not held".into());
    }
    let mut list = d.sheets.clone();
    let sheets = edit_list(&mut list, sheets)?;
    d.sheets = list;
    let mut fields = Vec::new();
    let n = note.unwrap_or_default();
    for (k, v) in n.set {
        let before = d.note.insert(k.clone(), v.clone());
        fields.push((k, before, Some(v)));
    }
    for k in n.unset {
        if let Some(before) = d.note.remove(&k) {
            fields.push((k, Some(before), None));
        }
    }

    Ok(Change { sheets, note: fields, ..Default::default() })
}

/// Items a silent change replaced in place, patched into the undo steps and the open gesture (the
/// editor patches its undo snapshots and its gesture base, not its redo ones). A silent change
/// that adds or removes items cannot be patched in: the history is cleared (`reset`).
fn patch_history(d: &mut Doc, c: &Change) -> bool {
    // A stroke's fields (its points kept: a stroke with other points is a new stroke).
    let strokes = {
        let as_meta = |x: &Diff<K<DocStroke>>| Diff {
            removed: x.removed.iter().map(|(i, s)| (*i, s.meta.clone())).collect(),
            added: x.added.iter().map(|(i, s)| (*i, s.meta.clone())).collect(),
        };
        let same_points = c.strokes.added.iter().all(|(_, n)| c.strokes.removed.iter().any(|(_, o)| o.meta.id == n.meta.id && o.pts == n.pts));
        changed_fields(&as_meta(&c.strokes), |m| serde_json::to_value(m).ok()).filter(|_| same_points)
    };
    if !c.sheets.is_empty() || !c.note.is_empty() {
        return false;
    }
    let (Some(s), Some(l), Some(t), Some(i)) = (
        strokes,
        changed_fields(&c.latex, |k| serde_json::to_value(&k.item).ok()),
        changed_fields(&c.text, |k| serde_json::to_value(&k.item).ok()),
        changed_fields(&c.image, |k| serde_json::to_value(&k.item).ok()),
    ) else {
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

/// The same object of the page's: its key (or, without one, what it holds), its id and the fields
/// silent changes set on it.
fn same_object<T: Item>(a: &K<T>, b: &K<T>) -> bool {
    a.id() == b.id() && a.v == b.v && (a.v != 0 || a.item == b.item) && a.fields == b.fields
}

/// The edit from `a` to `b`: objects not in `b` out, objects not in `a` in; kept objects that
/// changed order are taken out and put back (those off the longest run still in order), as the
/// page's listEdit makes them.
fn net_diff<T: Item>(a: &[K<T>], b: &[K<T>]) -> Diff<K<T>> {
    let mut by_id: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, x) in a.iter().enumerate() {
        by_id.entry(x.id()).or_default().push(i);
    }
    let mut used = vec![false; a.len()];
    let mut kept: Vec<(usize, usize)> = Vec::new();
    for (j, y) in b.iter().enumerate() {
        if let Some(c) = by_id.get(y.id()) {
            if let Some(&i) = c.iter().find(|&&i| !used[i] && same_object(&a[i], y)) {
                used[i] = true;
                kept.push((i, j));
            }
        }
    }

    // A longest increasing run of the kept objects' places in `a`, in `b`'s order.
    let mut tails: Vec<usize> = Vec::new();
    let mut prev = vec![usize::MAX; kept.len()];
    for k in 0..kept.len() {
        let x = kept[k].0;
        let at = tails.partition_point(|&t| kept[t].0 < x);
        prev[k] = if at > 0 { tails[at - 1] } else { usize::MAX };
        if at == tails.len() {
            tails.push(k);
        } else {
            tails[at] = k;
        }
    }

    let (mut stay_a, mut stay_b) = (vec![false; a.len()], vec![false; b.len()]);
    let mut k = tails.last().copied().unwrap_or(usize::MAX);
    while k != usize::MAX {
        stay_a[kept[k].0] = true;
        stay_b[kept[k].1] = true;
        k = prev[k];
    }
    Diff {
        removed: a.iter().enumerate().filter(|(i, _)| !stay_a[*i]).map(|(i, x)| (i, x.clone())).collect(),
        added: b.iter().enumerate().filter(|(j, _)| !stay_b[*j]).map(|(j, x)| (j, x.clone())).collect(),
    }
}

/// A gesture's changes as one per page and one for the note, from before it to after it: the
/// objects its previews made and took away again in between are not in it (undo puts back only
/// what the page had before or after: the page's own objects).
fn net(d: &Doc, changes: Step) -> Result<Step, String> {
    let mut out = Vec::new();
    let mut pages: Vec<&str> = Vec::new();
    for c in &changes {
        if !c.page.is_empty() && !pages.contains(&c.page.as_str()) {
            pages.push(&c.page);
        }
    }

    for id in pages {
        let after = d.pages.get(id).ok_or_else(|| format!("page {id} not held"))?;
        let mut before = after.clone();
        for c in changes.iter().rev().filter(|c| c.page == id) {
            let (s, l, t, i) = list_mut(&mut before);
            replay(s, &c.strokes, true)?;
            replay(l, &c.latex, true)?;
            replay(t, &c.text, true)?;
            replay(i, &c.image, true)?;
        }
        out.push(Change {
            page: id.to_string(),
            strokes: net_diff(&before.strokes, &after.strokes),
            latex: net_diff(&before.latex, &after.latex),
            text: net_diff(&before.text, &after.text),
            image: net_diff(&before.image, &after.image),
            ..Default::default()
        });
    }
    let mut sheets = d.sheets.clone();
    let mut note: Vec<NoteField> = Vec::new();
    for c in changes.iter().rev() {
        replay(&mut sheets, &c.sheets, true)?;
        for (k, before, after) in c.note.iter().rev() {
            match note.iter_mut().find(|f| &f.0 == k) {
                Some(f) => f.1 = before.clone(),
                None => note.push((k.clone(), before.clone(), after.clone())),
            }
        }
    }

    note.retain(|f| f.1 != f.2);
    out.push(Change { sheets: net_diff(&sheets, &d.sheets), note, ..Default::default() });
    out.retain(|c| !c.is_empty());
    Ok(out)
}

fn push_undo(d: &mut Doc, step: Step) {
    d.undo.push(step);
    d.last_step = true;
    if d.undo.len() > HISTORY_LIMIT {
        d.undo.remove(0);
    }
    d.redo.clear();
}

/// The newest step undone (`back`) or the last undone done again, in the copy: whether it could be,
/// and what the page applies to have the same (the step's changes in the order they are made again,
/// taken back last first).
fn step_history(d: &mut Doc, back: bool) -> (bool, Vec<Value>) {
    let Some(step) = (if back { d.undo.pop() } else { d.redo.pop() }) else {
        return (false, Vec::new());
    };
    let mut result = Vec::new();
    let order: Vec<&Change> = if back { step.iter().rev().collect() } else { step.iter().collect() };
    let res: Result<(), String> = order.iter().try_for_each(|c| {
        result.push(c.result(back));
        replay_change(d, c, back)
    });
    if back {
        d.redo.push(step);
    } else {
        d.undo.push(step);
    }
    (res.is_ok(), result)
}

/// `documentChange`: one change of the editor, with its kind; the added strokes' points (or,
/// after undo / redo, the whole pages' given in `full`) in the data. Replies `{"missing": true}`
/// when the copy cannot follow (a page not held, an edit that does not fit): the page then sends
/// it whole (`documentPage`). After undo / redo: `{"same": bool}`, the copy reset when not.
pub fn document_change(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    let r: ChangeReq = serde_json::from_str(meta).map_err(|e| format!("documentChange: {e}"))?;
    let mut pts = Points { data, at: 0 };
    let out = with_doc(|d| {
        if let Some(b) = d.behind() {
            return b;
        }
        if matches!(r.kind.as_str(), "end" | "undo" | "redo") || (r.kind == "commit" && d.gesture.is_none()) {
            d.last_step = false;
        }
        match r.kind.as_str() {
            "begin" => {
                d.gesture.get_or_insert_with(Vec::new);
                return json!({});
            }
            "end" => {
                if let Some(g) = d.gesture.take() {
                    if r.push.unwrap_or_else(|| g.iter().any(|c| !c.is_empty())) {
                        match net(d, g) {
                            Ok(step) => push_undo(d, step),
                            Err(err) => {
                                d.undo.clear();
                                d.redo.clear();
                                return json!({ "historyReset": true, "error": err });
                            }
                        }
                    }
                }
                return json!({});
            }
            "undo" | "redo" => {
                let (mut ok, result) = step_history(d, r.kind == "undo");
                // The page's result: ids in order, and the pages whole when given.
                if let Some(want) = &r.digest {
                    ok &= want.iter().all(|(id, h)| d.pages.get(id).is_some_and(|p| &digest(p) == h));
                }
                if let Some(full) = r.full {
                    for m in full {
                        let page = pts.page(m);
                        ok &= page.is_ok_and(|p| d.pages.get(&p.id) == Some(&p));
                    }
                    d.whole += 1;
                }
                d.checks += 1;
                if !ok {
                    d.differ += 1;
                    d.pages.clear();
                    d.has_note = false;
                    d.undo.clear();
                    d.redo.clear();
                    d.gesture = None;
                    return json!({ "same": false, "missing": true, "checks": d.checks, "differ": d.differ });
                }
                return json!({ "same": true, "checks": d.checks, "differ": d.differ, "result": result });
            }
            _ => {}
        }
        let mut changes = Vec::new();
        for e in r.pages {
            let id = e.page_id.clone();
            match edit_page(d, e, &mut pts) {
                Ok(c) if !c.is_empty() => changes.push(c),
                Ok(_) => {}
                Err(err) => {
                    d.pages.remove(&id);
                    d.undo.clear();
                    d.redo.clear();
                    d.gesture = None;
                    return json!({ "missing": true, "error": err });
                }
            }
        }
        match edit_note(d, r.sheets, r.note) {
            Ok(c) if !c.is_empty() => changes.push(c),
            Ok(_) => {}
            Err(err) => {
                d.has_note = false;
                d.undo.clear();
                d.redo.clear();
                d.gesture = None;
                return json!({ "missing": true, "note": true, "error": err });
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
            // A change of the whole note no undo step holds (the editor's `silent`: the blank
            // page added after writing reached the last one). The editor's undo puts back the
            // snapshot taken before the newest step, so it goes with that step.
            "silentDoc" => {
                if let Some(top) = d.undo.last_mut() {
                    top.extend(changes);
                }
            }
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
        // Only the strokes whose bounds the lasso's (or the rectangle's) meet become strokes.
        let sel = if let Some(l) = &r.lasso {
            let pts: Vec<nib::geometry::XY> = l.iter().map(|q| nib::geometry::XY { x: q[0], y: q[1] }).collect();
            let b = pts.iter().fold([f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY], |b, q| [b[0].min(q.x), b[1].min(q.y), b[2].max(q.x), b[3].max(q.y)]);
            shapes::selection::lasso_select_page(&pts, &p.page_for(b))
        } else if let Some(rect) = r.rect {
            shapes::selection::rect_select_page(rect, &p.page_for([rect.min_x, rect.min_y, rect.max_x, rect.max_y]))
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

/// A text box of Rust's copy (`page`, its id): what the canvas draws it from
/// (`textPicture`).
pub fn text_block(page: &str, id: &str) -> Option<TextBlock> {
    with_doc(|d| d.pages.get(page)?.text.iter().find(|t| t.id == id).map(|t| t.item.clone()))
}

fn pack_doc_stroke(s: Stroke) -> K<DocStroke> {
    let mut pts = Vec::with_capacity(s.points.len() * STRIDE);
    for p in &s.points {
        pts.push(p.x);
        pts.push(p.y);
        pts.push(p.pressure);
        pts.push(p.t.unwrap_or(f64::NAN));
        pts.push(p.alt.unwrap_or(f64::NAN));
        pts.push(p.az.unwrap_or(f64::NAN));
    }
    K::new(0, DocStroke::new(s, &pts))
}

/// The page holding the note's content: one continuous surface (types.ts `NoteDocument.pages`,
/// `pages[0]`) the sheets are cut from.
pub(crate) fn surface_page() -> Option<String> {
    with_doc(|d| d.pages.values().min_by(|a, b| a.page_number.cmp(&b.page_number).then_with(|| a.id.cmp(&b.id))).map(|p| p.id.clone()))
}

/// Clones a full `NotePage` from `document_service` for hit-testing, lasso, and transform tools.
pub(crate) fn page_snapshot(page: &str) -> Option<NotePage> {
    let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
    with_doc(|d| d.pages.get(page).map(|p| p.page_for(all)))
}

/// The copy as a native edit found it (`native_before`), for `native_commit` or `native_cancel`.
#[derive(Clone)]
pub(crate) struct Before(DocPage);

/// A native edit begins on `page`: None when the copy does not hold it, or while the page is in a
/// gesture of its own (the two would undo each other's steps). `open`: the edit changes the copy as
/// it goes, so the page's changes wait for its end.
pub(crate) fn native_before(page: &str, open: bool) -> Option<Before> {
    with_doc(|d| {
        if d.gesture.is_some() {
            return None;
        }
        let b = d.pages.get(page).cloned().map(Before)?;
        d.native_open = open;
        Some(b)
    })
}

/// Whether `native_before` would find `page` free.
pub(crate) fn native_free(page: &str) -> bool {
    with_doc(|d| d.gesture.is_none() && d.pages.contains_key(page))
}

/// An open native edit starts over: the copy as it was before it, the edit still open.
pub(crate) fn native_restart(before: &Before) {
    with_doc(|d| {
        d.pages.insert(before.0.id.clone(), before.0.clone());
    });
}

/// A native edit ended: what it changed is one undo step of the note's history, beside the page's
/// own, and is put aside for the page to take (`documentTake`). False when it changed nothing.
pub(crate) fn native_commit(before: Before) -> bool {
    /// Objects left as they were are the page's own; those changed or new get keys of Rust's.
    fn settle<T: Item + Clone + PartialEq>(before: &[K<T>], after: &mut [K<T>]) {
        let was: HashMap<&str, &K<T>> = before.iter().map(|k| (k.id(), k)).collect();
        for k in after {
            *k = match was.get(k.item.id()) {
                Some(b) if b.item == k.item => (*b).clone(),
                // Made as the gesture went (an eraser's pieces), with a key already.
                None if k.v != 0 => k.clone(),
                _ => K::new(NATIVE_KEY.fetch_add(1, Ordering::Relaxed), k.item.clone()),
            };
        }
    }
    /// The objects Rust made, for the page to make its own of: a new one whole, a changed one as
    /// the fields set and taken away (the page's object may hold more than Rust's types do, and a
    /// picture's pixels are only there).
    fn made<T: Item>(d: &Diff<K<T>>, json: impl Fn(&T) -> Value, out: &mut Vec<Value>) {
        for (_, k) in &d.added {
            let old = d.removed.iter().map(|(_, o)| o).find(|o| o.id() == k.id());
            match old {
                Some(o) if o.v == k.v => {}
                Some(o) => {
                    let (Value::Object(a), Value::Object(b)) = (json(&o.item), json(&k.item)) else { continue };
                    let set: serde_json::Map<String, Value> = b.iter().filter(|(f, x)| !x.is_null() && a.get(*f) != Some(x)).map(|(f, x)| (f.clone(), x.clone())).collect();
                    let unset: Vec<&String> = a.iter().filter(|(f, x)| !x.is_null() && b.get(*f).is_none_or(Value::is_null)).map(|(f, _)| f).collect();
                    out.push(json!({ "v": k.v, "id": k.id(), "set": set, "unset": unset }));
                }
                None => out.push(json!({ "v": k.v, "item": json(&k.item) })),
            }
        }
    }
    with_doc(|d| {
        d.native_open = false;
        let Some(after) = d.pages.get_mut(&before.0.id) else {
            return false;
        };
        settle(&before.0.strokes, &mut after.strokes);
        settle(&before.0.latex, &mut after.latex);
        settle(&before.0.text, &mut after.text);
        settle(&before.0.image, &mut after.image);
        let c = Change {
            page: before.0.id.clone(),
            strokes: net_diff(&before.0.strokes, &after.strokes),
            latex: net_diff(&before.0.latex, &after.latex),
            text: net_diff(&before.0.text, &after.text),
            image: net_diff(&before.0.image, &after.image),
            ..Default::default()
        };
        if c.is_empty() {
            return false;
        }
        let mut objects = Vec::new();
        made(&c.strokes, |s| json!(s.stroke()), &mut objects);
        made(&c.latex, |x| json!(x), &mut objects);
        made(&c.text, |x| json!(x), &mut objects);
        made(&c.image, |x| json!(x), &mut objects);
        d.mark_ink(&c);
        d.tell_page("commit", vec![c.result(false)], objects);
        push_undo(d, vec![c]);
        true
    })
}

/// A native edit given up (a touch the system took back): the copy as it was before it.
pub(crate) fn native_cancel(before: Before) {
    with_doc(|d| {
        d.native_open = false;
        d.pages.insert(before.0.id.clone(), before.0);
    });
}

/// Undo or redo asked of the native editor: the note's one history (the page's steps too). The
/// pages it changed; None when there was nothing to do.
pub(crate) fn native_history(back: bool) -> Option<Vec<String>> {
    with_doc(|d| {
        if d.gesture.is_some() || d.native_open || (if back { d.undo.is_empty() } else { d.redo.is_empty() }) {
            return None;
        }
        d.last_step = false;
        let step = if back { d.undo.last() } else { d.redo.last() }.cloned().unwrap_or_default();
        let (ok, result) = step_history(d, back);
        step.iter().for_each(|c| d.mark_ink(c));
        if !ok {
            // The copy may hold half a step: the page's note is the one that counts.
            d.undo.clear();
            d.redo.clear();
            d.tell_page("lost", Vec::new(), Vec::new());
            return None;
        }
        let pages = result.iter().filter_map(|c| c["page"].as_str()).filter(|p| !p.is_empty()).map(str::to_string).collect();
        d.tell_page(if back { "undo" } else { "redo" }, result, Vec::new());
        Some(pages)
    })
}

/// The strokes `ids` of `page` leave their scenes (a selection being dragged, drawn over the page
/// meanwhile) and those left out before come back.
pub(crate) fn native_hide(page: &str, ids: &[String]) {
    with_doc(|d| {
        let ids: HashSet<&str> = ids.iter().map(String::as_str).collect();
        let hide: HashSet<u64> = d.pages.get(page).into_iter().flat_map(|p| &p.strokes).filter(|k| ids.contains(k.id())).map(|k| k.v).collect();
        let before = std::mem::replace(&mut d.native_hidden, hide);
        d.native_ink.extend(before);
        let Doc { native_ink, native_hidden, .. } = d;
        native_ink.extend(native_hidden.iter());
    });
}

/// A stroke native edits brought, for the scene it belongs to.
pub(crate) struct NativeStroke {
    pub key: u64,
    /// Its place among the page's strokes, and when it was made (zorder.rs `item_time`).
    pub index: usize,
    pub time: f64,
    /// The sheet that owns it; None when the sheets' places are not known.
    pub sheet: Option<String>,
    item: DocStroke,
}

impl NativeStroke {
    pub fn stroke(&self) -> Stroke {
        self.item.stroke()
    }
}

/// What the scenes the page sent must show of the native edits it has not taken yet
/// (canvas_service `show_native_ink`).
pub(crate) struct NativeInk {
    pub surface: String,
    /// The strokes these edits took or brought: each is in its scene when it is in `strokes`, in
    /// none when it is not. Every other stroke stays as the page sent it.
    keys: HashSet<u64>,
    /// In the page's order.
    pub strokes: Vec<NativeStroke>,
    /// Every stroke's place on the page; None when `strokes` are the page's last.
    order: Option<HashMap<u64, usize>>,
}

impl NativeInk {
    pub fn concerns(&self, key: u64) -> bool {
        self.keys.contains(&key)
    }

    /// Whether the stroke `key` of a scene lies before `s` on the page.
    pub fn before(&self, key: u64, s: &NativeStroke) -> bool {
        match &self.order {
            Some(o) => o.get(&key).is_some_and(|&i| i < s.index),
            None => self.strokes.iter().find(|x| x.key == key).is_none_or(|x| x.index < s.index),
        }
    }
}

/// See `NativeInk`; `tops`: where each of the note's sheets begins on the surface. None when the
/// page's scenes have everything.
pub(crate) fn native_ink(tops: &[f64]) -> Option<NativeInk> {
    let surface = surface_page()?;
    with_doc(|d| {
        if d.native_ink.is_empty() {
            return None;
        }
        let page = d.pages.get(&surface)?;
        // As canvasPages.ts `sheetOf`: the sheet holding the middle of the stroke's height.
        let sheet = |s: &DocStroke| {
            let y = (s.bounds[1] + s.bounds[3]) / 2.0;
            let k = tops.partition_point(|t| *t <= y).saturating_sub(1);
            (tops.len() == d.sheets.len()).then(|| d.sheets.get(k)?.get("id")?.as_str().map(str::to_string)).flatten()
        };
        let strokes: Vec<NativeStroke> = page
            .strokes
            .iter()
            .enumerate()
            .filter(|(_, k)| d.native_ink.contains(&k.v) && !d.native_hidden.contains(&k.v))
            .map(|(index, k)| NativeStroke {
                key: k.v,
                index,
                time: shapes::zorder::item_time(&k.item.meta.id, k.item.meta.created_at),
                sheet: sheet(&k.item),
                item: k.item.clone(),
            })
            .collect();
        let last = strokes.first().is_none_or(|s| s.index + strokes.len() == page.strokes.len());
        let order = (!last).then(|| page.strokes.iter().enumerate().map(|(i, k)| (k.v, i)).collect());
        Some(NativeInk { surface, keys: d.native_ink.clone(), strokes, order })
    })
}

/// Every scene shows `native_ink`: with nothing for the page to take (a gesture given up, a
/// selection let go where it was) they are as the page sent them again.
pub(crate) fn native_ink_shown() {
    with_doc(Doc::forget_ink);
}

/// How many steps can be undone and done again.
pub(crate) fn history_depth() -> (usize, usize) {
    with_doc(|d| (d.undo.len(), d.redo.len()))
}

#[derive(Deserialize)]
struct TakeReq {
    /// The last change the page has (0: none): it and those before it are let go.
    #[serde(default)]
    seq: u64,
}

/// `documentTake`: the native editor's changes the page does not have yet, in order, each kept
/// until a later call names it (`seq`) as taken.
pub fn document_take(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: TakeReq = serde_json::from_str(meta).map_err(|e| format!("documentTake: {e}"))?;
    Ok(with_doc(|d| {
        d.native.retain(|(seq, _)| *seq > r.seq);
        d.forget_ink();
        let edits: Vec<&Value> = d.native.iter().map(|(_, v)| v).collect();
        let last = d.native.last().map_or(r.seq, |(seq, _)| *seq);
        (json!({ "edits": edits, "seq": last, "busy": d.native_open }).to_string(), Vec::new())
    }))
}

/// Appends one stroke directly in Rust's document copy: how many the page has then.
pub(crate) fn append_stroke(page_id: &str, stroke: Stroke) -> Option<usize> {
    with_doc(|d| {
        let p = d.pages.get_mut(page_id)?;
        p.strokes.push(pack_doc_stroke(stroke));
        Some(p.strokes.len())
    })
}

/// What an eraser of `radius` going through `pts` in turn leaves of one stroke (None: untouched).
/// Only the places near it are tried: a sweep has hundreds, and a page thousands of strokes.
/// `made`: the pieces this gesture made, `make_id` their names.
fn erase_one(
    k: &K<DocStroke>,
    pts: impl Iterator<Item = [f64; 2]>,
    radius: f64,
    partial: bool,
    made: &mut HashSet<String>,
    mut make_id: impl FnMut() -> String,
) -> Option<Vec<Stroke>> {
    // A highlighter's line is up to 3 times its width around its points (crates/ink `stroke_bounds`).
    let pad = radius + k.item.meta.width.max(0.0) * 3.0 + SELECT_PAD;
    let b = k.item.bounds;
    let mut near = pts.filter(|p| p[0] >= b[0] - pad && p[0] <= b[2] + pad && p[1] >= b[1] - pad && p[1] <= b[3] + pad).peekable();
    near.peek()?;
    let mut left = vec![k.stroke()];
    let mut changed = false;
    for [x, y] in near {
        if partial {
            let mut ids = Vec::new();
            let (next, ch) = ink::eraser::erase_strokes_partial(
                &left,
                x,
                y,
                radius,
                || {
                    let id = make_id();
                    ids.push(id.clone());
                    id
                },
                Some(made),
            );
            made.extend(ids);
            if ch {
                left = next;
                changed = true;
            }
        } else if ink::eraser::stroke_hit_test(&left[0], x, y, radius) {
            return Some(Vec::new());
        }
        if left.is_empty() {
            break;
        }
    }
    changed.then_some(left)
}

/// Erases along `pts` (surface px) in the copy, a native eraser's gesture as it goes: only strokes
/// whose bounds meet the eraser are looked at, and what is left of one takes its place. False when
/// nothing was erased.
pub(crate) fn erase_page_strokes_in_place(
    page_id: &str,
    radius: f64,
    mode: &str,
    pts: &[[f64; 2]],
    seq: &mut usize,
    made: &mut HashSet<String>,
) -> bool {
    // The pieces' ids: `seq` starts over with the app, the time does not.
    let started = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();

    with_doc(|d| {
        let Doc { pages, native_ink, .. } = d;
        let Some(p) = pages.get_mut(page_id) else {
            return false;
        };
        // Each stroke erased: its place, and what is left of it.
        let mut cut: Vec<(usize, Vec<K<DocStroke>>)> = Vec::new();
        for (i, k) in p.strokes.iter().enumerate() {
            let left = erase_one(k, pts.iter().copied(), radius, mode == "partial", made, || {
                *seq += 1;
                format!("erase_rs_{started:x}_{:x}", *seq)
            });
            if let Some(left) = left {
                let pieces = left.into_iter().map(|s| K { v: NATIVE_KEY.fetch_add(1, Ordering::Relaxed), ..pack_doc_stroke(s) }).collect();
                cut.push((i, pieces));
            }
        }
        for (i, pieces) in cut.iter_mut().rev() {
            native_ink.insert(p.strokes[*i].v);
            native_ink.extend(pieces.iter().map(|k| k.v));
            p.strokes.splice(*i..=*i, pieces.drain(..));
        }
        !cut.is_empty()
    })
}

/// Commits transformed items (`strokes`, `latex`, `text`, `image`) back into `document_service`, preserving keys `v`.
pub(crate) fn apply_page_snapshot(page_id: &str, snap: &NotePage) -> bool {
    with_doc(|d| {
        let Some(p) = d.pages.get_mut(page_id) else {
            return false;
        };
        let prev_v: HashMap<&str, u64> = p
            .strokes
            .iter()
            .map(|k| (k.item.meta.id.as_str(), k.v))
            .collect();
        let next_strokes: Vec<K<DocStroke>> = snap
            .strokes
            .iter()
            .cloned()
            .map(|s| {
                let v = prev_v.get(s.id.as_str()).copied().unwrap_or(0);
                let mut k = pack_doc_stroke(s);
                k.v = v;
                k
            })
            .collect();
        p.strokes = next_strokes;
        for b in &snap.latex_blocks {
            if let Some(cur) = p.latex.iter_mut().find(|x| x.id == b.id) {
                cur.item = b.clone();
            }
        }
        if let Some(ts) = &snap.text_blocks {
            for b in ts {
                if let Some(cur) = p.text.iter_mut().find(|x| x.id == b.id) {
                    cur.item = b.clone();
                }
            }
        }
        if let Some(ims) = &snap.image_blocks {
            for b in ims {
                if let Some(cur) = p.image.iter_mut().find(|x| x.id == b.id) {
                    cur.item = b.clone();
                }
            }
        }
        true
    })
}

/// Updates a single text block in Rust's document copy.
#[cfg(feature = "text")]
pub(crate) fn update_text_block(page_id: &str, block: TextBlock) -> bool {
    with_doc(|d| {
        let Some(p) = d.pages.get_mut(page_id) else {
            return false;
        };
        let Some(cur) = p.text.iter_mut().find(|t| t.id == block.id) else {
            return false;
        };
        cur.item = block;
        true
    })
}

/// Loads an entire `NoteDocument` (from `SqliteStore`) into `document_service` directly in Rust.
pub(crate) fn load_native_document(note: &model::NoteDocument) {
    with_doc(|d| {
        d.pages.clear();
        d.undo.clear();
        d.redo.clear();
        d.gesture = None;
        d.native.clear();
        d.native_open = false;
        d.native_ink.clear();
        d.native_hidden.clear();
        d.last_step = false;
        d.has_note = true;
        if let Value::Object(map) = serde_json::to_value(note).unwrap_or(Value::Null) {
            d.note = map;
            d.note.remove("pages");
            d.note.remove("sheets");
        }
        d.sheets = note
            .sheets
            .iter()
            .filter_map(|sh| serde_json::to_value(sh).ok().map(|v| K::new(0, v)))
            .collect();
        for p in &note.pages {
            let strokes = p.strokes.iter().cloned().map(pack_doc_stroke).collect();
            let latex = p.latex_blocks.iter().cloned().map(|x| K::new(0, x)).collect();
            let text = p.text_blocks.iter().flatten().cloned().map(|x| K::new(0, x)).collect();
            let image = p.image_blocks.iter().flatten().cloned().map(|x| K::new(0, x)).collect();
            d.pages.insert(
                p.id.clone(),
                DocPage {
                    id: p.id.clone(),
                    page_number: p.page_number,
                    strokes,
                    latex,
                    text,
                    image,
                },
            );
        }
    });
}

/// Exports all pages currently held in `document_service` (ordered by `page_number`) for SQLite persistence.
pub(crate) fn export_native_pages() -> Vec<NotePage> {
    let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
    with_doc(|d| {
        let mut out: Vec<NotePage> = d.pages.values().map(|p| p.page_for(all)).collect();
        out.sort_by_key(|p| p.page_number);
        out
    })
}

/// Strokes on `page` matching `ids`, in the page's z-order.
pub fn strokes_by_ids(page: &str, ids: &[String]) -> Option<Vec<Stroke>> {
    if ids.is_empty() {
        return Some(Vec::new());
    }
    let want: HashSet<&str> = ids.iter().map(String::as_str).collect();
    with_doc(|d| {
        let p = d.pages.get(page)?;
        Some(
            p.strokes
                .iter()
                .filter(|s| want.contains(s.id()))
                .map(|s| s.stroke())
                .collect(),
        )
    })
}

/// The eraser gesture to redo (`documentEraseCheck`): its tool's mode (`partial`: the precision
/// eraser; else whole strokes), its radius (page px) and the places it erased at, in order (each
/// of the page's `eraseAlong` calls one list).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EraseReq {
    page_id: String,
    mode: String,
    radius: f64,
    at: Vec<Vec<[f64; 2]>>,
}

/// Ids Rust gives the pieces it cuts (never the page's: compared by what they hold).
const PIECE: &str = "\u{1}piece:";

/// The eraser's work on `strokes`, as the page's CanvasPage `eraseAlong` does it: the precision
/// eraser cuts at each place in turn (crates/ink `erase_strokes_partial`, the gesture's own fill
/// pieces kept), the stroke eraser removes every stroke any place hits. For each stroke what is
/// left of it (None: it stays as it is).
fn erase(strokes: &[K<DocStroke>], r: &EraseReq) -> Vec<Option<Vec<Stroke>>> {
    let n = std::sync::atomic::AtomicUsize::new(0);
    crate::par::map(
        strokes,
        |k| k.item.pts.len() / STRIDE,
        |k| {
            erase_one(k, r.at.iter().flatten().copied(), r.radius, r.mode == "partial", &mut HashSet::new(), || format!("{PIECE}{}", n.fetch_add(1, Ordering::Relaxed)))
        },
    )
}

/// Two JSON values alike, numbers within `tol`.
fn close(a: &serde_json::Value, b: &serde_json::Value, tol: f64) -> bool {
    use serde_json::Value as V;
    match (a, b) {
        (V::Number(x), V::Number(y)) => (x.as_f64().unwrap_or(f64::NAN) - y.as_f64().unwrap_or(f64::NAN)).abs() <= tol,
        (V::Array(x), V::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| close(p, q, tol)),
        (V::Object(x), V::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| close(v, w, tol))),
        _ => a == b,
    }
}

/// Where Rust's erased strokes and the page's first differ (None: alike; a piece Rust cut is
/// matched by what it holds, its id aside).
fn first_difference(rust: &[Stroke], page: &[Stroke]) -> Option<serde_json::Value> {
    let pts = |s: &Stroke| -> Vec<[f64; 3]> { s.points.iter().map(|p| [p.x, p.y, p.pressure]).collect() };
    for i in 0..rust.len().max(page.len()) {
        let (Some(a), Some(b)) = (rust.get(i), page.get(i)) else {
            return Some(json!({ "at": i, "rust": rust.len(), "page": page.len() }));
        };
        let mut a = a.clone();
        if a.id.starts_with(PIECE) {
            a.id = b.id.clone();
        }
        let (pa, pb) = (pts(&a), pts(b));
        let (mut ma, mut mb) = (a.clone(), b.clone());
        ma.points.clear();
        mb.points.clear();
        let (ja, jb) = (serde_json::to_value(&ma).unwrap_or_default(), serde_json::to_value(&mb).unwrap_or_default());
        let same_pts = pa.len() == pb.len() && pa.iter().zip(&pb).all(|(p, q)| (0..3).all(|k| (p[k] - q[k]).abs() <= 1e-6));
        if !close(&ja, &jb, 1e-6) || !same_pts {
            return Some(json!({ "at": i, "id": b.id, "points": [pa.len(), pb.len()], "rust": ja, "page": jb }));
        }
    }

    None
}

/// A page now, and as it was before the last change made (the newest undo step taken back, as
/// silent changes patched it; the page itself when that change made no step).
fn before_last<'a>(d: &'a Doc, page: &str) -> Result<(&'a DocPage, DocPage), String> {
    let p = d.pages.get(page).ok_or_else(|| format!("page {page} not held"))?;
    let mut before = p.clone();
    if d.last_step {
        for c in d.undo.last().into_iter().flatten().rev().filter(|c| c.page == page) {
            let (s, l, t, i) = list_mut(&mut before);
            replay(s, &c.strokes, true)?;
            replay(l, &c.latex, true)?;
            replay(t, &c.text, true)?;
            replay(i, &c.image, true)?;
        }
    }

    Ok((p, before))
}

/// `documentEraseCheck` (with `opennote_doc_check`; docs/native-editor.md S2 step 3, shadow):
/// the last eraser gesture redone by Rust (crates/ink) on the page as it was before it (the
/// gesture's changes taken back), compared with the page's own result, which Rust's copy holds.
/// Replies `{ same, strokes, rust, pieces, diff }` (`pieces`: those Rust cut).
pub fn document_erase_check(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: EraseReq = serde_json::from_str(meta).map_err(|e| format!("documentEraseCheck: {e}"))?;
    with_doc(|d| {
        let (p, before) = before_last(d, &r.page_id)?;
        let page: Vec<Stroke> = p.strokes.iter().map(|s| s.stroke()).collect();
        let left = erase(&before.strokes, &r);
        let rust: Vec<Stroke> = before.strokes.iter().zip(left).flat_map(|(k, left)| left.unwrap_or_else(|| vec![k.stroke()])).collect();
        let diff = first_difference(&rust, &page);
        d.erase_checks += 1;
        d.erase_differ += u64::from(diff.is_some());
        let pieces = rust.iter().filter(|s| s.id.starts_with(PIECE)).count();
        Ok((json!({ "same": diff.is_none(), "strokes": page.len(), "rust": rust.len(), "pieces": pieces, "diff": diff }).to_string(), Vec::new()))
    })
}

/// `documentErase` (docs/native-editor.md S2 step 3): the open eraser gesture done by Rust
/// (crates/ink, as `documentEraseCheck`) on the page as it was before the gesture (the gesture's
/// changes so far taken back; the page itself with no gesture open), before the editor ends it.
/// Replies the page's strokes after it, in order: `[v, fields]` for a stroke kept (the page's
/// object by its key, with the fields silent changes set since) and `{ s }` for a piece Rust cut
/// (the stroke whole, its id Rust's own). The page applies it when it is its own result.
pub fn document_erase(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: EraseReq = serde_json::from_str(meta).map_err(|e| format!("documentErase: {e}"))?;
    with_doc(|d| {
        let mut before = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?.clone();
        for c in d.gesture.iter().flatten().rev().filter(|c| c.page == r.page_id) {
            let (s, l, t, i) = list_mut(&mut before);
            replay(s, &c.strokes, true)?;
            replay(l, &c.latex, true)?;
            replay(t, &c.text, true)?;
            replay(i, &c.image, true)?;
        }
        let mut strokes = Vec::with_capacity(before.strokes.len());
        for (k, left) in before.strokes.iter().zip(erase(&before.strokes, &r)) {
            match left {
                None => strokes.push(json!([k.v, k.fields])),
                Some(pieces) => strokes.extend(pieces.iter().map(|s| json!({ "s": s }))),
            }
        }
        Ok((json!({ "strokes": strokes }).to_string(), Vec::new()))
    })
}

/// A selection's transform to redo (`documentTransformCheck`): as the page's selection.ts
/// `transformSelection` takes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransformReq {
    page_id: String,
    #[serde(default)]
    stroke_ids: Vec<String>,
    #[serde(default)]
    latex_ids: Vec<String>,
    #[serde(default)]
    text_ids: Vec<String>,
    #[serde(default)]
    image_ids: Vec<String>,
    bounds: shapes::selection::Rect,
    dx: f64,
    dy: f64,
    fx: f64,
    fy: f64,
    rot: f64,
}

/// `documentTransformCheck` (with `opennote_doc_check`; docs/native-editor.md S2 step 5, shadow):
/// the selection's move, resize or turn just committed redone by Rust (crates/shapes
/// `transform_selection`) on the page as it was before it, compared with the page's own result,
/// list by list (numbers within 1e-6). Replies `{ same, diff }`.
pub fn document_transform_check(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: TransformReq = serde_json::from_str(meta).map_err(|e| format!("documentTransformCheck: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let (p, before) = before_last(d, &r.page_id)?;
        let page = p.page_for(all);
        let rust = shapes::selection::transform_selection(&before.page_for(all), &r.stroke_ids, &r.latex_ids, &r.text_ids, &r.image_ids, r.bounds, r.dx, r.dy, r.fx, r.rot, Some(r.fy));
        let lists = |np: &NotePage| -> [serde_json::Value; 4] {
            [json!(np.strokes), json!(np.latex_blocks), json!(np.text_blocks.clone().unwrap_or_default()), json!(np.image_blocks.clone().unwrap_or_default())]
        };
        let (a, b) = (lists(&rust), lists(&page));
        let mut diff = None;
        for (k, name) in ["strokes", "latexBlocks", "textBlocks", "imageBlocks"].iter().enumerate() {
            let (x, y) = (a[k].as_array().cloned().unwrap_or_default(), b[k].as_array().cloned().unwrap_or_default());
            if let Some(i) = (0..x.len().max(y.len())).find(|&i| !matches!((x.get(i), y.get(i)), (Some(u), Some(v)) if close(u, v, 1e-6))) {
                let short = |v: Option<&serde_json::Value>| v.map(|v| { let mut v = v.clone(); if let Some(o) = v.as_object_mut() { o.remove("points"); } v });
                diff = Some(json!({ "list": name, "at": i, "rust": short(x.get(i)), "page": short(y.get(i)) }));
                break;
            }
        }
        d.transform_checks += 1;
        d.transform_differ += u64::from(diff.is_some());
        Ok((json!({ "same": diff.is_none(), "diff": diff }).to_string(), Vec::new()))
    })
}

/// One list of a page as Rust answers it: `[v, fields]` for an item it left as it was (the page's
/// object by its key, with the fields silent changes set since), `{ s }` for one it made anew.
fn answer_list<T: Item>(held: &[K<T>], out: &[impl serde::Serialize + Item], changed: &HashSet<&str>) -> Vec<Value> {
    let by_id: HashMap<&str, &K<T>> = held.iter().map(|k| (k.id(), k)).collect();
    out.iter()
        .map(|x| match by_id.get(x.id()) {
            Some(k) if !changed.contains(x.id()) => json!([k.v, k.fields]),
            _ => json!({ "s": x }),
        })
        .collect()
}

/// `documentTransform` (docs/native-editor.md S2 step 5): a selection's move, resize, stretch or
/// turn done by Rust (crates/shapes `transform_selection`) on its copy of the page, before the
/// page commits it. Replies the page's four lists after it (`answer_list`): the selected items
/// made anew, the others by their keys. The page applies it when it is its own result.
pub fn document_transform(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: TransformReq = serde_json::from_str(meta).map_err(|e| format!("documentTransform: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let p = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?;
        let out = shapes::selection::transform_selection(&p.page_for(all), &r.stroke_ids, &r.latex_ids, &r.text_ids, &r.image_ids, r.bounds, r.dx, r.dy, r.fx, r.rot, Some(r.fy));
        let changed: HashSet<&str> = r.stroke_ids.iter().chain(&r.latex_ids).chain(&r.text_ids).chain(&r.image_ids).map(String::as_str).collect();
        let strokes = {
            let by_id: HashMap<String, &K<DocStroke>> = p.strokes.iter().map(|k| (k.stroke().id, k)).collect();
            out.strokes
                .iter()
                .map(|x| match by_id.get(&x.id) {
                    Some(k) if !changed.contains(x.id.as_str()) => json!([k.v, k.fields]),
                    _ => json!({ "s": x }),
                })
                .collect::<Vec<_>>()
        };
        let text = out.text_blocks.clone().unwrap_or_default();
        let image = out.image_blocks.clone().unwrap_or_default();
        Ok((
            json!({
                "strokes": strokes,
                "latexBlocks": answer_list(&p.latex, &out.latex_blocks, &changed),
                "textBlocks": answer_list(&p.text, &text, &changed),
                "imageBlocks": answer_list(&p.image, &image, &changed),
            })
            .to_string(),
            Vec::new(),
        ))
    })
}

/// The fields of two strokes (as JSON) that differ, points by their first differing index.
fn field_diff(a: &serde_json::Value, b: &serde_json::Value) -> serde_json::Value {
    let (ao, bo) = (a.as_object().cloned().unwrap_or_default(), b.as_object().cloned().unwrap_or_default());
    let mut keys: Vec<&String> = ao.keys().chain(bo.keys()).collect();
    keys.sort();
    keys.dedup();
    let mut out = serde_json::Map::new();
    for k in keys {
        let (u, v) = (ao.get(k).unwrap_or(&serde_json::Value::Null), bo.get(k).unwrap_or(&serde_json::Value::Null));
        if close(u, v, 1e-6) {
            continue;
        }
        out.insert(k.clone(), if k == "points" {
            let (x, y) = (u.as_array().cloned().unwrap_or_default(), v.as_array().cloned().unwrap_or_default());
            let i = (0..x.len().max(y.len())).find(|&i| !matches!((x.get(i), y.get(i)), (Some(p), Some(q)) if close(p, q, 1e-6))).unwrap_or(0);
            json!({ "rust": x.len(), "page": y.len(), "at": i, "rustAt": x.get(i), "pageAt": y.get(i) })
        } else {
            json!({ "rust": u, "page": v })
        });
    }
    serde_json::Value::Object(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DrawReq {
    page_id: String,
    /// The stroke the page committed.
    id: String,
    opts: shapes::draw_tool::DrawOptions,
    zoom: f64,
    /// Every sample the tool was fed, the first where the pen came down.
    samples: Vec<Point>,
    /// The page's time for the stroke (`documentDraw`: Rust's stroke carries it).
    #[serde(default)]
    created_at: Option<f64>,
}

/// The Draw tool's stroke made by Rust from the request's samples, snapping to `strokes` (the page
/// as it was before the stroke); none when the tool makes none.
fn draw_stroke(r: &DrawReq, strokes: &[Stroke]) -> Result<Option<Stroke>, String> {
    let first = r.samples.first().ok_or("draw: no samples")?;
    let mut pen = shapes::draw_tool::DrawPen::begin(first, &r.opts, strokes, r.zoom);
    for q in &r.samples[1..] {
        pen.move_to(q);
    }
    Ok(pen.stroke(&r.opts, &r.id))
}

/// `documentDrawCheck` (S2 step 5, shadow): a Draw tool stroke made again by Rust
/// (crates/shapes `draw_tool`) from the samples the page's tool was fed, snapping to the page as
/// it was before the stroke, and compared with the stroke as Rust's copy holds it.
pub fn document_draw_check(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: DrawReq = serde_json::from_str(meta).map_err(|e| format!("documentDrawCheck: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let (p, before) = before_last(d, &r.page_id)?;
        let page = p.page_for(all);
        let stored = page.strokes.iter().find(|s| s.id == r.id).ok_or("documentDrawCheck: stroke not in the copy")?;
        let diff = match draw_stroke(&r, &before.page_for(all).strokes)? {
            None => Some(json!({ "stroke": null })),
            Some(mut rust) => {
                rust.created_at = stored.created_at;
                let (a, b) = (json!(rust), json!(stored));
                (!close(&a, &b, 1e-6)).then(|| field_diff(&a, &b))
            }
        };
        d.draw_checks += 1;
        d.draw_differ += u64::from(diff.is_some());
        Ok((json!({ "same": diff.is_none(), "kind": stored.shape_kind, "diff": diff }).to_string(), Vec::new()))
    })
}

/// `documentDraw` (S2 step 5): a Draw tool stroke made by Rust (crates/shapes `draw_tool`) from
/// the samples the page's tool was fed, snapping to its copy of the page, before the page commits
/// it. Replies the page's strokes after it: those held by their keys, Rust's stroke whole at the
/// end. The page applies it when it is its own result.
pub fn document_draw(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: DrawReq = serde_json::from_str(meta).map_err(|e| format!("documentDraw: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let p = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?;
        let Some(mut made) = draw_stroke(&r, &p.page_for(all).strokes)? else {
            return Ok((json!({ "error": "documentDraw: the tool made no stroke" }).to_string(), Vec::new()));
        };
        made.created_at = r.created_at;
        let strokes: Vec<Value> = p.strokes.iter().map(|k| json!([k.v, k.fields])).chain([json!({ "s": made })]).collect();
        Ok((json!({ "strokes": strokes }).to_string(), Vec::new()))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapReq {
    page_id: String,
    /// The stroke the page committed.
    id: String,
    /// The pen's points when the hold snapped them (the shape is found in these).
    points: Vec<Point>,
    /// The pen's plain width (the snapped shape keeps the handwriting's drawn width).
    width: f64,
    /// Where the pen last sized the shape after it snapped (none: it did not move).
    pen: Option<[f64; 2]>,
}

/// `documentSnapCheck` (S2 step 5, shadow): a pen stroke snapped by holding the pen, made again
/// by Rust (crates/shapes `detect_shape`, `snap_width`, `adjust_snapped_shape`) from the points the
/// hold snapped and compared with the stroke the page committed, as Rust's copy holds it.
pub fn document_snap_check(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: SnapReq = serde_json::from_str(meta).map_err(|e| format!("documentSnapCheck: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let page = d.pages.get(&r.page_id).ok_or("documentSnapCheck: page not held")?.page_for(all);
        let stored = page.strokes.iter().find(|s| s.id == r.id).ok_or("documentSnapCheck: stroke not in the copy")?;
        let diff = match snap_stroke(stored, &r.points, r.width, r.pen, true, None)? {
            None => Some(json!({ "shape": null })),
            Some(rust) => {
                let (a, b) = (json!(rust), json!(stored));
                (!close(&a, &b, 1e-6)).then(|| field_diff(&a, &b))
            }
        };
        d.snap_checks += 1;
        d.snap_differ += u64::from(diff.is_some());
        Ok((json!({ "same": diff.is_none(), "kind": stored.shape_kind, "diff": diff }).to_string(), Vec::new()))
    })
}

/// A stroke snapped by holding the pen, as Rust makes it: the shape found in the points the hold
/// snapped (`detect_shape`), sized where the pen last moved it (`pen`) from where it was at the
/// snap (`pen0`, else the points' last). Its width is the handwriting's drawn width (`snap_width`,
/// from `width`, the pen's plain width) when `size_width` (the pen), else `width` (the
/// highlighter, the Draw tool). `style` gives the other fields (id, colour, time, ...). None when
/// no shape is found.
fn snap_stroke(style: &Stroke, points: &[Point], width: f64, pen: Option<[f64; 2]>, size_width: bool, pen0: Option<[f64; 2]>) -> Result<Option<Stroke>, String> {
    use shapes::smart_pen::{adjust_snapped_shape, snap_width, SnapAdjust};
    let Some(shape) = shapes::recognition::detect_shape(points) else { return Ok(None) };
    let mut hand = style.clone();
    hand.points = points.to_vec();
    hand.width = width;
    hand.is_shape = None;
    hand.closed = None;
    hand.shape_kind = None;
    let mut out = style.clone();
    out.width = if size_width { snap_width(&hand) } else { width };
    out.is_shape = Some(true);
    out.closed = Some(shape.closed);
    out.shape_kind = Some(shape.kind);
    out.points = match pen {
        Some([x, y]) => {
            let last = points.last().ok_or("snap: no points")?;
            let [x0, y0] = pen0.unwrap_or([last.x, last.y]);
            let a = SnapAdjust { kind: shape.kind, base: shape.points, closed: shape.closed, pen0: nib::geometry::XY { x: x0, y: y0 }, regular: shape.regular.unwrap_or(false) };
            adjust_snapped_shape(&a, nib::geometry::XY { x, y })
        }
        None => shape.points,
    };
    Ok(Some(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapMakeReq {
    page_id: String,
    /// The stroke the page is about to commit: Rust keeps its other fields and makes its shape.
    stroke: Stroke,
    points: Vec<Point>,
    width: f64,
    pen: Option<[f64; 2]>,
    /// The pen's width is the handwriting's (absent: yes).
    #[serde(default)]
    size_width: Option<bool>,
    /// Where the pen was when the hold snapped (absent: the points' last).
    #[serde(default)]
    pen0: Option<[f64; 2]>,
}

/// `documentSnap` (S2 step 5): a stroke snapped by holding the pen (pen, highlighter, the Draw
/// tool), made by Rust before the page commits it (`snap_stroke`). Replies the page's strokes after it: those held by their keys,
/// Rust's stroke whole at the end. The page applies it when it is its own result.
pub fn document_snap(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: SnapMakeReq = serde_json::from_str(meta).map_err(|e| format!("documentSnap: {e}"))?;
    with_doc(|d| {
        let p = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?;
        let Some(made) = snap_stroke(&r.stroke, &r.points, r.width, r.pen, r.size_width.unwrap_or(true), r.pen0)? else {
            return Ok((json!({ "error": "documentSnap: no shape in the points" }).to_string(), Vec::new()));
        };
        let strokes: Vec<Value> = p.strokes.iter().map(|k| json!([k.v, k.fields])).chain([json!({ "s": made })]).collect();
        Ok((json!({ "strokes": strokes }).to_string(), Vec::new()))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PenReq {
    page_id: String,
    /// The stroke the page is about to commit: Rust keeps its other fields and makes its points.
    stroke: Stroke,
    /// The placement the page read the shell's samples with: the canvas's rect (left, top, page
    /// width, rect width, page height, rect height) and the stroke's first sample's time (ms).
    at: [f64; 7],
    /// The shell's samples as it sent them: x, y (view px), force (unclamped), the time nativePencil
    /// gave it on the page's clock (ms), altitude, azimuth.
    samples: Vec<[f64; 6]>,
}

/// `documentPen` (docs/native-editor.md S2 step 2): a pen or highlighter stroke's points made by
/// Rust from the shell's own samples, as the shell's live session (live.rs) keeps them: the
/// first sample, then the densifier's points. Replies the page's strokes after it: those held by
/// their keys, the stroke whole at the end. The page applies it when it is its own result.
pub fn document_pen(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: PenReq = serde_json::from_str(meta).map_err(|e| format!("documentPen: {e}"))?;
    if r.samples.is_empty() {
        return Err("documentPen: no samples".into());
    }
    let [left, top, w, rw, h, rh, start] = r.at;
    let mut live = crate::live::Live::new(crate::live::LiveParams { left, top, w, rw, h, rh, offset: 0.0, start, ox: 0.0, oy: 0.0, k: 1.0, width: r.stroke.width, variable: false });
    for q in &r.samples {
        live.add_at(q[0], q[1], q[2], q[3], Some((q[4], q[5])));
    }
    let mut made = r.stroke;
    made.points = live.points().to_vec();
    with_doc(|d| {
        let p = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?;
        let strokes: Vec<Value> = p.strokes.iter().map(|k| json!([k.v, k.fields])).chain([json!({ "s": made })]).collect();
        Ok((json!({ "strokes": strokes }).to_string(), Vec::new()))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandleReq {
    page_id: String,
    /// The shape whose handle was dragged.
    id: String,
    handle: shapes::edit::ShapeHandle,
    /// Where the pen or finger left the handle (page px), before any snapping.
    target: [f64; 2],
    zoom: f64,
    /// Snapping to other shapes (the tool's option) and the paper's lattice (none: no grid).
    snap: bool,
    grid: Option<f64>,
}

/// `documentHandle` (S2 step 5): a shape's handle dragged, done by Rust on its copy of the page
/// before the page commits it, as CanvasPage `moveHandle` does: the handle snaps to other shapes
/// and the lattice (`find_snap_kind`), else along 45° from its anchor (`angle_snap`), and the shape
/// follows (`drag_handle`). Replies the page's strokes after it: the shape whole, the others by
/// their keys. The page applies it when it is its own result.
pub fn document_handle(meta: &str) -> Result<(String, Vec<u8>), String> {
    use shapes::smart_pen::{build_snap_cache, find_snap_kind};
    let r: HandleReq = serde_json::from_str(meta).map_err(|e| format!("documentHandle: {e}"))?;
    with_doc(|d| {
        let all = [f64::NEG_INFINITY, f64::NEG_INFINITY, f64::INFINITY, f64::INFINITY];
        let p = d.pages.get(&r.page_id).ok_or_else(|| format!("page {} not held", r.page_id))?;
        let page = p.page_for(all);
        let orig = page.strokes.iter().find(|s| s.id == r.id).ok_or("documentHandle: shape not in the copy")?;
        let others: Vec<Stroke> = page.strokes.iter().filter(|s| s.id != r.id).cloned().collect();
        let at = nib::geometry::XY { x: r.target[0], y: r.target[1] };
        let cache = (r.snap || r.grid.is_some()).then(|| build_snap_cache(if r.snap { &others } else { &[] }, r.grid));
        let to = match cache.as_ref().and_then(|c| find_snap_kind(c, at, r.zoom, None)) {
            Some(s) => s.at,
            None => shapes::edit::angle_snap(orig, &r.handle, at).map_or(at, |(q, _)| q),
        };
        let made = shapes::edit::drag_handle(orig, &r.handle, to);
        let strokes: Vec<Value> = p.strokes.iter().map(|k| if k.stroke().id == r.id { json!({ "s": made }) } else { json!([k.v, k.fields]) }).collect();
        Ok((json!({ "strokes": strokes }).to_string(), Vec::new()))
    })
}

/// `documentStatus`: the pages held (digests), the history's depth and its checks so far.
pub fn document_status(_meta: &str) -> Result<(String, Vec<u8>), String> {
    let out = with_doc(|d| {
        let pages: HashMap<&str, String> = d.pages.iter().map(|(k, p)| (k.as_str(), digest(p))).collect();
        json!({ "pages": pages, "note": d.has_note, "sheets": d.sheets.len(), "undo": d.undo.len(), "redo": d.redo.len(), "gesture": d.gesture.is_some(), "checks": d.checks, "differ": d.differ, "whole": d.whole, "eraseChecks": d.erase_checks, "eraseDiffer": d.erase_differ, "transformChecks": d.transform_checks, "transformDiffer": d.transform_differ, "snapChecks": d.snap_checks, "snapDiffer": d.snap_differ, "drawChecks": d.draw_checks, "drawDiffer": d.draw_differ })
    });
    Ok((out.to_string(), Vec::new()))
}

#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    tests::lock()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    static LOCK: Mutex<()> = Mutex::new(());
    pub(super) fn lock() -> std::sync::MutexGuard<'static, ()> {
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A stroke as the page sends it: fields with `n`, and its points (10, along x at y).
    fn stroke(id: &str, x0: f64, y: f64) -> (Value, Vec<f64>) {
        let meta = json!({ "id": id, "tool": "pen", "color": "#000", "width": 2, "opacity": 1, "createdAt": 1, "n": 10 });
        let pts = (0..10).flat_map(|i| [x0 + i as f64 * 5.0, y, 0.5, i as f64, f64::NAN, f64::NAN]).collect();
        (meta, pts)
    }

    fn bytes(pts: &[f64]) -> Vec<u8> {
        pts.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    fn call(f: fn(&str, &[u8]) -> Result<(String, Vec<u8>), String>, v: Value, data: &[f64]) -> Value {
        serde_json::from_str(&f(&v.to_string(), &bytes(data)).unwrap().0).unwrap()
    }

    fn select(v: Value) -> Value {
        serde_json::from_str(&document_select(&v.to_string()).unwrap().0).unwrap()
    }

    fn status() -> Value {
        serde_json::from_str(&document_status("{}").unwrap().0).unwrap()
    }

    fn ids() -> Vec<String> {
        with_doc(|d| d.pages["p"].strokes.iter().map(|s| s.meta.id.clone()).collect())
    }

    /// A change of strokes: `remove` [[index, id]], `add` (index, stroke).
    fn change(kind: &str, remove: Value, add: Vec<(usize, (Value, Vec<f64>))>) -> Value {
        let pts: Vec<f64> = add.iter().flat_map(|(_, (_, p))| p.clone()).collect();
        let add: Vec<Value> = add.into_iter().map(|(i, (m, _))| json!([i, m])).collect();
        call(document_change, json!({ "kind": kind, "pages": [{ "pageId": "p", "strokes": { "remove": remove, "add": add } }] }), &pts)
    }

    fn kind(k: &str) -> Value {
        call(document_change, json!({ "kind": k }), &[])
    }

    fn setup(strokes: Vec<(Value, Vec<f64>)>, extra: Value) {
        let pts: Vec<f64> = strokes.iter().flat_map(|(_, p)| p.clone()).collect();
        let mut page = json!({ "id": "p", "pageNumber": 1, "strokes": strokes.iter().map(|(m, _)| m.clone()).collect::<Vec<_>>(), "latexBlocks": [] });
        if let Value::Object(e) = extra {
            page.as_object_mut().unwrap().extend(e);
        }
        call(document_page, json!({ "page": page, "only": true }), &pts);
    }

    fn abc() {
        setup(vec![stroke("a", 10.0, 10.0), stroke("b", 10.0, 200.0), stroke("c", 10.0, 400.0)], json!({}));
    }

    #[test]
    fn edits_keep_the_order_and_the_lasso_answers_from_the_copy() {
        let _g = lock();
        abc();
        // b erased, d written: in their places.
        change("commit", json!([[1, "b"]]), vec![(2, stroke("d", 20.0, 30.0))]);
        assert_eq!(ids(), ["a", "c", "d"]);
        let around_top = [[0.0, 0.0], [100.0, 0.0], [100.0, 50.0], [0.0, 50.0]];
        let sel = select(json!({ "pageId": "p", "lasso": around_top, "strokes": 3 }));
        assert_eq!(sel["strokeIds"], json!(["a", "d"]));
        // A stroke far from the lasso is not even turned back into a stroke; the rectangle too.
        let sel = select(json!({ "pageId": "p", "rect": { "minX": 0, "minY": 390, "maxX": 100, "maxY": 410 } }));
        assert_eq!(sel["strokeIds"], json!(["c"]));
        // Its points come back bit for bit (absent t / alt / az included).
        with_doc(|d| {
            let s = d.pages["p"].strokes[0].stroke();
            assert_eq!((s.points.len(), s.points[3].x, s.points[3].t, s.points[3].alt), (10, 25.0, Some(3.0), None));
        });
        // An edit that does not fit (b is gone): the page must send it whole.
        let r = change("commit", json!([[1, "b"]]), vec![]);
        assert_eq!(r["missing"], json!(true));
        // Points short of what the strokes announce: refused.
        let short = document_page(&json!({ "page": { "id": "q", "strokes": [stroke("z", 0.0, 0.0).0] } }).to_string(), &bytes(&[1.0; 6]));
        assert!(short.is_err());
    }

    #[test]
    fn a_long_page_comes_in_parts() {
        let _g = lock();
        abc();
        let (d, pts) = stroke("d", 10.0, 600.0);
        let more = |id: &str| {
            let r = document_page(&json!({ "more": true, "page": { "id": id, "strokes": [d.clone()] } }).to_string(), &bytes(&pts)).unwrap();
            serde_json::from_str::<Value>(&r.0).unwrap()
        };
        assert_eq!(more("p")["strokes"], json!(4));
        assert_eq!(ids(), ["a", "b", "c", "d"]);
        // The page it belongs to is gone (another note opened): said, not made up.
        assert_eq!(more("elsewhere")["missing"], json!(true));
    }

    #[test]
    fn undo_and_redo_follow_the_editor_and_are_checked() {
        let _g = lock();
        abc();
        change("commit", json!([]), vec![(3, stroke("d", 0.0, 0.0))]);
        // A gesture erasing a and c over two previews: one step.
        kind("begin");
        change("preview", json!([[0, "a"]]), vec![]);
        change("preview", json!([[1, "c"]]), vec![]);
        kind("end");
        assert_eq!(ids(), ["b", "d"]);
        // A cancelled gesture leaves no step.
        kind("begin");
        change("preview", json!([[0, "b"]]), vec![]);
        change("cancel", json!([]), vec![(0, stroke("b", 10.0, 200.0))]);
        assert_eq!(status()["undo"], json!(2));
        // Undo the gesture: a and c back in their places; the page's result, whole, agrees.
        let want = [stroke("a", 10.0, 10.0), stroke("b", 10.0, 200.0), stroke("c", 10.0, 400.0), stroke("d", 0.0, 0.0)];
        let pts: Vec<f64> = want.iter().flat_map(|(_, p)| p.clone()).collect();
        let full = json!([{ "id": "p", "pageNumber": 1, "strokes": want.iter().map(|(m, _)| m.clone()).collect::<Vec<_>>(), "latexBlocks": [], "textBlocks": [], "imageBlocks": [] }]);
        let dg = with_doc(|d| {
            let mut p = d.pages["p"].clone();
            p.strokes = want.iter().map(|(m, q)| K::new(0, DocStroke::new(serde_json::from_value::<StrokeMeta>(m.clone()).unwrap().s, q))).collect();
            digest(&p)
        });
        let r = call(document_change, json!({ "kind": "undo", "digest": { "p": dg }, "full": full }), &pts);
        assert_eq!(r["same"], json!(true), "{r}");
        assert_eq!(ids(), ["a", "b", "c", "d"]);
        assert_eq!(kind("undo")["same"], json!(true));
        assert_eq!(ids(), ["a", "b", "c"]);
        kind("redo");
        kind("redo");
        assert_eq!(ids(), ["b", "d"]);
        // A new commit clears redo; a commit no held page shows is a step too.
        kind("undo");
        change("commit", json!([]), vec![]);
        assert_eq!(status()["redo"], json!(0));
        // The editor's stack then: d's commit, the empty one (the gesture went with redo).
        assert_eq!(status()["undo"], json!(2));
        // The page's result differs: the copy is reset and the difference counted.
        let r = call(document_change, json!({ "kind": "undo", "digest": { "p": "0:00000000|0:811c9dc5|0:811c9dc5|0:811c9dc5" } }), &[]);
        assert_eq!(r["same"], json!(false));
        assert_eq!(r["missing"], json!(true));
    }

    #[test]
    fn a_silent_change_is_patched_into_the_undo_steps() {
        let _g = lock();
        setup(vec![], json!({ "latexBlocks": [{ "id": "f", "x": 0, "y": 0, "width": 10, "height": 10, "latexCode": "x", "createdAt": 1 }] }));
        // The formula moved (a commit), then its measured size (silent): undoing the move brings it
        // back to its place with the measured size, as the editor's patched snapshot does.
        let moved = json!({ "id": "f", "x": 50, "y": 0, "width": 10, "height": 10, "latexCode": "x", "createdAt": 1 });
        call(document_change, json!({ "kind": "commit", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, moved]] } }] }), &[]);
        let measured = json!({ "id": "f", "x": 50, "y": 0, "width": 42, "height": 17, "latexCode": "x", "createdAt": 1 });
        let r = call(document_change, json!({ "kind": "silent", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, measured]] } }] }), &[]);
        assert!(r.get("historyReset").is_none(), "{r}");
        kind("undo");
        with_doc(|d| {
            let f = &d.pages["p"].latex[0];
            assert_eq!((f.x, f.width), (0.0, 42.0));
        });
        // A silent change that adds an item cannot be patched in: the history goes.
        let r = change("silent", json!([]), vec![(0, stroke("t", 0.0, 0.0))]);
        assert_eq!(r["historyReset"], json!(true));
    }

    /// The whole note in the copy and its history: its fields and its pages (sheets) beside the
    /// content; undo and redo answer with what the page applies to have their result, the page's
    /// own objects named by their keys (`v`) and the fields silent changes set on them since; the
    /// blank page the editor adds after a commit (`silentDoc`) goes with that commit's step.
    #[test]
    fn undo_and_redo_answer_with_the_page_objects_and_cover_the_whole_note() {
        let _g = lock();
        let f = |x: f64, w: f64, v: u64| json!({ "id": "f", "x": x, "y": 0, "width": w, "height": 10, "latexCode": "x", "createdAt": 1, "v": v });
        setup(vec![], json!({ "latexBlocks": [f(0.0, 10.0, 21)] }));
        document_note(&json!({ "note": { "title": "T", "paperStyle": "lined" }, "sheets": [{ "id": "s1", "v": 11 }, { "id": "s2", "v": 12 }] }).to_string()).unwrap();
        // A commit: the formula moved, the title changed, a page added.
        call(
            document_change,
            json!({ "kind": "commit", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, f(50.0, 10.0, 22)]] } }],
                    "note": { "set": { "title": "U" } }, "sheets": { "remove": [], "add": [[2, { "id": "s3", "v": 13 }]] } }),
            &[],
        );
        // The formula measured (silent: patched into the step), a blank page after it (silentDoc).
        let mut measured = f(50.0, 42.0, 23);
        measured["height"] = json!(17);
        let r = call(document_change, json!({ "kind": "silent", "pages": [{ "pageId": "p", "latexBlocks": { "remove": [[0, "f"]], "add": [[0, measured]] } }] }), &[]);
        assert!(r.get("historyReset").is_none(), "{r}");
        call(document_change, json!({ "kind": "silentDoc", "sheets": { "remove": [], "add": [[3, { "id": "s4", "v": 14 }]] } }), &[]);
        assert_eq!(status()["sheets"], json!(4));
        let r = kind("undo");
        assert_eq!(r["same"], json!(true), "{r}");
        let res = r["result"].as_array().unwrap();
        // Last made first: the blank page, then the note's change, then the page's.
        assert_eq!(res[0]["sheets"], json!({ "remove": [[3, "s4"]], "add": [] }));
        assert_eq!(res[1]["sheets"], json!({ "remove": [[2, "s3"]], "add": [] }));
        assert_eq!(res[1]["note"], json!({ "set": { "title": "T" }, "unset": [] }));
        assert_eq!(res[2]["page"], json!("p"));
        assert_eq!(res[2]["latexBlocks"], json!({ "remove": [[0, "f"]], "add": [[0, 21, { "width": 42.0, "height": 17.0 }]] }));
        with_doc(|d| {
            assert_eq!((d.note["title"].clone(), d.sheets.len(), d.pages["p"].latex[0].x, d.pages["p"].latex[0].width), (json!("T"), 2, 0.0, 42.0));
        });
        let r = kind("redo");
        let res = r["result"].as_array().unwrap();
        assert_eq!(res[0]["latexBlocks"]["add"], json!([[0, 22, { "width": 42.0, "height": 17.0 }]]));
        assert_eq!(res[1]["note"]["set"], json!({ "title": "U" }));
        assert_eq!(res[2]["sheets"]["add"], json!([[3, 14, null]]));
        // A note edit before the note was given: the page must send it whole.
        setup(vec![], json!({}));
        let r = call(document_change, json!({ "kind": "commit", "note": { "set": { "title": "V" } } }), &[]);
        assert_eq!((r["missing"].clone(), r["note"].clone()), (json!(true), json!(true)));
    }

    /// A gesture's step holds only what was there before it and after it: pieces a precision
    /// eraser's previews cut and cut again in between are not in it (the page no longer has them
    /// to put back), and undo answers with the objects from before.
    #[test]
    fn a_gesture_step_leaves_out_what_its_previews_made_and_took_away() {
        let _g = lock();
        let keyed = |id: &str, y: f64, v: u64| {
            let (mut m, p) = stroke(id, 10.0, y);
            m["v"] = json!(v);
            (m, p)
        };
        setup(vec![keyed("a", 10.0, 1), keyed("b", 200.0, 2)], json!({}));
        kind("begin");
        // a cut in two, then the first piece cut again.
        change("preview", json!([[0, "a"]]), vec![(0, keyed("p1", 10.0, 10)), (1, keyed("p2", 12.0, 11))]);
        change("preview", json!([[0, "p1"]]), vec![(0, keyed("p3", 10.0, 12))]);
        kind("end");
        with_doc(|d| {
            let step = d.undo.last().unwrap();
            assert_eq!(step.len(), 1);
            let ids = |x: &Vec<(usize, K<DocStroke>)>| x.iter().map(|(i, s)| (*i, s.v)).collect::<Vec<_>>();
            assert_eq!((ids(&step[0].strokes.removed), ids(&step[0].strokes.added)), (vec![(0, 1)], vec![(0, 12), (1, 11)]));
        });
        let r = kind("undo");
        assert_eq!(r["result"][0]["strokes"], json!({ "remove": [[0, "p3"], [1, "p2"]], "add": [[0, 1, null]] }));
        assert_eq!(ids(), ["a", "b"]);
        // Kept objects that changed order (a z-order change): out and back in, the rest kept.
        kind("redo");
        assert_eq!(ids(), ["p3", "p2", "b"]);
        kind("begin");
        change("preview", json!([[2, "b"]]), vec![(0, keyed("b", 200.0, 2))]);
        kind("end");
        with_doc(|d| {
            let st = &d.undo.last().unwrap()[0].strokes;
            assert_eq!((st.removed.len(), st.added.len(), st.added[0].0), (1, 1, 0));
        });
    }

    /// A text box of the copy drawn as the canvas's picture (`textPicture`): its ink inside the
    /// box, in its colour, at the size the zoom asks; again at another size; a box the copy lacks
    /// is refused.
    #[cfg(feature = "text")]
    #[test]
    fn a_text_box_of_the_copy_is_drawn_as_a_picture() {
        let _l = lock();
        let tb = json!({ "id": "t1", "x": 108, "y": 208, "width": 200, "text": "Hello world, drawn by Rust", "fontSize": 20, "color": "#111827", "createdAt": 1 });
        setup(vec![], json!({ "textBlocks": [tb] }));
        let req = |id: &str| json!({ "key": 9001, "pageId": "p", "id": id, "ink": "#ff0000", "box": [100, 200, 216, 80], "fonts": { "sans": "sans-serif" } });
        let missing = call(|m, _| crate::text_picture(m), req("nope"), &[]);
        assert_eq!(missing["ok"], json!(false));
        let r = call(|m, _| crate::text_picture(m), req("t1"), &[]);
        assert_eq!(r["ok"], json!(true), "{r}");
        let h = r["height"].as_f64().unwrap();
        assert!(h > 40.0 && h < 80.0, "two lines of 20 px: {h}");
        let lib = crate::canvas_service::library();
        let src = lib.source(9001).expect("the picture");
        assert_eq!((src.kind, src.width, src.height), (canvas::picture::Kind::Drawn, 216, 80));
        for k in [1u32, 2] {
            let size = canvas::picture::Size { w: 216 * k, h: 80 * k };
            let lv = &canvas::picture::decode(&src, size).unwrap()[0];
            let (mut n, mut red, mut outside) = (0, 0, 0);
            for (i, p) in lv.rgba.chunks_exact(4).enumerate() {
                if p[3] < 128 {
                    continue;
                }
                n += 1;
                // Premultiplied: the colour is the channel over the alpha.
                red += usize::from(u32::from(p[0]) * 255 / u32::from(p[3]) > 200 && u32::from(p[1]) * 255 / u32::from(p[3]) < 60);
                let (x, y) = ((i as u32 % lv.w) / k, (i as u32 / lv.w) / k);
                // The box: 8 px in from the picture's corner, 200 px wide.
                outside += usize::from(x < 7 || x > 209 || y < 7);
            }
            assert!(n > 200 * k as usize * k as usize, "ink drawn at {k}x: {n}");
            assert!(red * 10 >= n * 9, "in the ink's colour: {red} of {n}");
            assert_eq!(outside, 0, "ink outside the box at {k}x");
        }
    }

    /// `textHit`, `textCaret`, and `textEdit` on a text box of Rust's copy (`crates/text` cursor
    /// & editing geometry through the bridge).
    #[cfg(feature = "text")]
    #[test]
    fn text_hit_caret_and_edit_work_through_the_bridge() {
        let _l = lock();
        let tb = json!({
            "id": "t_edit",
            "x": 100,
            "y": 200,
            "width": 220,
            "text": "First line\nCheck item",
            "fontSize": 18,
            "color": "#111827",
            "paras": [{}, { "list": "check", "checked": false }],
            "spans": [{ "start": 0, "end": 5, "bold": true, "font": "serif" }],
            "padding": [8, 6],
            "createdAt": 1
        });
        setup(vec![], json!({ "textBlocks": [tb] }));
        let fonts = json!({ "sans": "sans-serif", "serif": "serif" });

        // 1. Caret rect at offset 6 ('l' in "First line") & round-trip through textHit.
        let caret = call(
            |m, _| crate::text_caret(m),
            json!({ "pageId": "p", "id": "t_edit", "offset": 6, "start": 0, "end": 16, "fonts": fonts }),
            &[],
        );
        assert_eq!(caret["ok"], json!(true), "{caret}");
        assert!(caret["rects"].as_array().unwrap().len() >= 2, "multi-para selection: {caret}");
        let cx = caret["caret"]["x"].as_f64().unwrap();
        let cy = caret["caret"]["y"].as_f64().unwrap() + caret["caret"]["height"].as_f64().unwrap() * 0.5;
        let hit = call(
            |m, _| crate::text_hit(m),
            json!({ "pageId": "p", "id": "t_edit", "x": 100.0 + cx, "y": 200.0 + cy, "fonts": fonts }),
            &[],
        );
        assert_eq!(hit["ok"], json!(true), "{hit}");
        assert_eq!(hit["offset"], json!(6), "{hit}");
        assert_eq!(hit["para"], json!(0), "{hit}");

        // 2. Checkbox tap in paragraph 1 is detected via checkboxPara & toggled via textEdit.
        let cb_hit = call(
            |m, _| crate::text_hit(m),
            json!({ "pageId": "p", "id": "t_edit", "x": 114.0, "y": 200.0 + cy + 26.0, "fonts": fonts }),
            &[],
        );
        assert_eq!(cb_hit["checkboxPara"], json!(1), "{cb_hit}");

        let edited = call(
            |m, _| crate::text_edit(m),
            json!({
                "pageId": "p",
                "id": "t_edit",
                "start": 5,
                "end": 5,
                "insert": "ly",
                "toggleCheck": 1,
                "fonts": fonts
            }),
            &[],
        );
        assert_eq!(edited["ok"], json!(true), "{edited}");
        assert_eq!(edited["text"], json!("Firstly line\nCheck item"));
        assert_eq!(edited["caret"], json!(7));
        assert_eq!(edited["spans"][0]["font"], json!("serif"), "preserves raw font id: {edited}");
        assert_eq!(edited["paras"][1]["checked"], json!(true));
    }

    /// An eraser gesture redone by Rust from the page before it: the stroke eraser and the
    /// precision eraser (pieces matched by what they hold, their ids the page's own) come out as
    /// the page's; an eraser elsewhere does not.
    #[test]
    fn an_eraser_gesture_redone_by_rust_comes_out_as_the_page() {
        let _l = lock();
        let check = |mode: &str, at: Value| call(|m, _| document_erase_check(m), json!({ "pageId": "p", "mode": mode, "radius": 6, "at": at }), &[]);
        // The stroke eraser over b.
        abc();
        kind("begin");
        change("preview", json!([[1, "b"]]), vec![]);
        kind("end");
        assert_eq!(check("stroke", json!([[[30, 200]]]))["same"], json!(true));
        assert_eq!(check("stroke", json!([[[30, 400]]]))["same"], json!(false));
        // The precision eraser through b's middle: the page's pieces, under its own ids.
        abc();
        let b = with_doc(|d| d.pages["p"].strokes[1].stroke());
        let mut n = 0;
        let (pieces, changed) = ink::eraser::erase_strokes_partial(&[b], 32.0, 200.0, 6.0, || { n += 1; format!("page-{n}") }, None);
        assert!(changed && pieces.len() == 2, "{pieces:?}");
        let sent: Vec<(usize, (Value, Vec<f64>))> = pieces
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let mut m = serde_json::to_value(s).unwrap();
                m.as_object_mut().unwrap().remove("points");
                m["n"] = json!(s.points.len());
                let pts = s.points.iter().flat_map(|q| [q.x, q.y, q.pressure, q.t.unwrap_or(f64::NAN), q.alt.unwrap_or(f64::NAN), q.az.unwrap_or(f64::NAN)]).collect();
                (1 + i, (m, pts))
            })
            .collect();
        kind("begin");
        change("preview", json!([[1, "b"]]), sent);
        kind("end");
        let r = check("partial", json!([[[32, 200]]]));
        assert_eq!(r["same"], json!(true), "{r}");
        assert_eq!(r["rust"], json!(4));
        assert_eq!(check("partial", json!([[[20, 200]]]))["same"], json!(false));
        let st = status();
        assert_eq!((st["eraseChecks"].as_u64(), st["eraseDiffer"].as_u64()), (Some(4), Some(2)));
    }

    /// The open eraser gesture done by Rust, before the editor ends it: the page's kept strokes
    /// by their keys, the pieces it cut whole; with no gesture open, from the page as it is.
    #[test]
    fn an_open_eraser_gesture_is_answered_with_the_page_keys_and_the_pieces() {
        let _l = lock();
        let erase = |mode: &str, at: Value| call(|m, _| document_erase(m), json!({ "pageId": "p", "mode": mode, "radius": 6, "at": at }), &[]);
        abc();
        let keys: Vec<u64> = with_doc(|d| d.pages["p"].strokes.iter().map(|k| k.v).collect());
        // The stroke eraser over b, its preview already in the copy: a and c, by their keys.
        kind("begin");
        change("preview", json!([[1, "b"]]), vec![]);
        let r = erase("stroke", json!([[[30, 200]]]));
        assert_eq!(r["strokes"], json!([[keys[0], null], [keys[2], null]]), "{r}");
        kind("end");
        // The precision eraser through b's middle, no gesture open: a, two pieces of b, c.
        abc();
        let r = erase("partial", json!([[[32, 200]]]));
        let got = r["strokes"].as_array().unwrap();
        assert_eq!(got.len(), 4, "{r}");
        assert_eq!((got[0].clone(), got[3].clone()), (json!([keys[0], null]), json!([keys[2], null])));
        assert!(got[1]["s"]["points"].as_array().is_some_and(|p| !p.is_empty()) && got[2]["s"]["id"].as_str().is_some_and(|id| id.starts_with(PIECE)), "{r}");
    }

    /// A selection's move committed by the page, redone by Rust from the page before it: the
    /// same; another move is not.
    #[test]
    fn a_selection_transform_redone_by_rust_comes_out_as_the_page() {
        let _l = lock();
        abc();
        let a = with_doc(|d| d.pages["p"].strokes[0].stroke());
        let mut moved = a.clone();
        for q in &mut moved.points {
            q.x += 10.0;
            q.y += 5.0;
        }
        let mut m = serde_json::to_value(&moved).unwrap();
        m.as_object_mut().unwrap().remove("points");
        m["n"] = json!(moved.points.len());
        let pts: Vec<f64> = moved.points.iter().flat_map(|q| [q.x, q.y, q.pressure, q.t.unwrap_or(f64::NAN), q.alt.unwrap_or(f64::NAN), q.az.unwrap_or(f64::NAN)]).collect();
        change("commit", json!([[0, "a"]]), vec![(0, (m, pts))]);
        let check = |dx: f64| call(|m, _| document_transform_check(m), json!({ "pageId": "p", "strokeIds": ["a"], "bounds": { "x": 10, "y": 10, "width": 45, "height": 0 }, "dx": dx, "dy": 5, "fx": 1, "fy": 1, "rot": 0 }), &[]);
        assert_eq!(check(10.0)["same"], json!(true), "{}", check(10.0));
        assert_eq!(check(12.0)["same"], json!(false));
    }

    /// A selection's move done by Rust before the page commits it: the selected stroke made anew,
    /// moved; the others by their keys.
    #[test]
    fn a_selection_transform_is_answered_with_the_moved_items_whole_and_the_rest_by_key() {
        let _l = lock();
        abc();
        let (keys, a) = with_doc(|d| (d.pages["p"].strokes.iter().map(|k| k.v).collect::<Vec<u64>>(), d.pages["p"].strokes[0].stroke()));
        let r = call(|m, _| document_transform(m), json!({ "pageId": "p", "strokeIds": ["a"], "bounds": { "x": 10, "y": 10, "width": 45, "height": 0 }, "dx": 10, "dy": 5, "fx": 1, "fy": 1, "rot": 0 }), &[]);
        let got = r["strokes"].as_array().unwrap();
        assert_eq!(got.len(), 3, "{r}");
        assert_eq!((got[1].clone(), got[2].clone()), (json!([keys[1], null]), json!([keys[2], null])));
        assert_eq!(got[0]["s"]["id"], json!("a"));
        let pts = got[0]["s"]["points"].as_array().unwrap();
        assert_eq!(pts.len(), a.points.len());
        for (p, q) in pts.iter().zip(&a.points) {
            assert!((p["x"].as_f64().unwrap() - q.x - 10.0).abs() < 1e-9 && (p["y"].as_f64().unwrap() - q.y - 5.0).abs() < 1e-9, "{p} {q:?}");
        }
        assert_eq!((r["latexBlocks"].clone(), r["textBlocks"].clone(), r["imageBlocks"].clone()), (json!([]), json!([]), json!([])));
    }

    /// A Draw tool stroke asked of Rust before the page commits it: the page's strokes by their
    /// keys, Rust's stroke whole at the end, with the page's id and time.
    #[test]
    fn a_draw_stroke_is_answered_with_the_page_by_key_and_rusts_stroke_whole() {
        let _l = lock();
        abc();
        let keys = with_doc(|d| d.pages["p"].strokes.iter().map(|k| k.v).collect::<Vec<u64>>());
        let samples: Vec<Value> = (0..30).map(|i| json!({ "x": 300.0 + i as f64 * 4.0, "y": 500.0 + (i as f64 * 0.4).sin() * 20.0, "pressure": 0.5, "t": i as f64 * 8.0 })).collect();
        let opts = json!({ "mode": "curve", "color": "#123456", "width": 3, "fill": "none", "arrow": false, "lineStyle": "solid", "snap": false, "grid": null });
        let r = call(|m, _| document_draw(m), json!({ "pageId": "p", "id": "d", "opts": opts, "zoom": 1, "samples": samples, "createdAt": 7 }), &[]);
        let got = r["strokes"].as_array().unwrap_or_else(|| panic!("{r}"));
        assert_eq!(got.len(), keys.len() + 1, "{r}");
        for (g, k) in got.iter().zip(&keys) {
            assert_eq!(g, &json!([k, null]));
        }
        let made = &got[keys.len()]["s"];
        assert_eq!((made["id"].clone(), made["createdAt"].clone(), made["color"].clone()), (json!("d"), json!(7.0), json!("#123456")));
        assert!(made["points"].as_array().is_some_and(|p| p.len() >= 2), "{made}");
        // The copy is not changed by the question.
        assert_eq!(with_doc(|d| d.pages["p"].strokes.len()), keys.len());
    }

    /// A held pen stroke asked of Rust before the page commits it: the page's strokes by key, the
    /// snapped shape whole at the end, with the page's own fields.
    #[test]
    fn a_snapped_pen_stroke_is_answered_with_the_shape_whole() {
        let _l = lock();
        abc();
        let keys = with_doc(|d| d.pages["p"].strokes.iter().map(|k| k.v).collect::<Vec<u64>>());
        let raw: Vec<Value> = (0..40).map(|i| json!({ "x": 100.0 + i as f64 * 5.0, "y": 300.0 + (i as f64 * 0.7).sin(), "pressure": 0.4, "t": i as f64 * 8.0 })).collect();
        let stroke = json!({ "id": "s", "tool": "pen", "color": "#f00", "width": 2, "opacity": 1, "createdAt": 5, "points": [] });
        let r = call(|m, _| document_snap(m), json!({ "pageId": "p", "stroke": stroke, "points": raw, "width": 2, "pen": [330, 310] }), &[]);
        let got = r["strokes"].as_array().unwrap_or_else(|| panic!("{r}"));
        assert_eq!(got.len(), keys.len() + 1);
        let made = &got[keys.len()]["s"];
        assert_eq!((made["id"].clone(), made["color"].clone(), made["isShape"].clone(), made["shapeKind"].clone()), (json!("s"), json!("#f00"), json!(true), json!("line")), "{made}");
        let end = made["points"].as_array().unwrap().last().unwrap().clone();
        assert!((end["x"].as_f64().unwrap() - 330.0).abs() < 1e-6, "{end}");
    }

    #[test]
    fn a_snapped_pen_stroke_made_again_by_rust_is_checked_against_the_copy() {
        use shapes::smart_pen::{adjust_snapped_shape, snap_width, SnapAdjust};
        let _l = lock();
        abc();
        // A wobbly line written left to right, held at its end, then the pen moved on to size it.
        let raw: Vec<Point> = (0..40).map(|i| Point { x: 100.0 + i as f64 * 5.0, y: 300.0 + (i as f64 * 0.7).sin(), pressure: 0.3 + 0.01 * i as f64, t: Some(i as f64 * 8.0), alt: None, az: None }).collect();
        let shape = shapes::recognition::detect_shape(&raw).expect("a line");
        let mut style: Stroke = serde_json::from_value(json!({ "id": "s", "tool": "pen", "color": "#000", "width": 2, "opacity": 1, "createdAt": 1, "points": raw })).unwrap();
        let width = snap_width(&style);
        let last = raw.last().unwrap();
        let a = SnapAdjust { kind: shape.kind, base: shape.points.clone(), closed: shape.closed, pen0: nib::geometry::XY { x: last.x, y: last.y }, regular: shape.regular.unwrap_or(false) };
        style.points = adjust_snapped_shape(&a, nib::geometry::XY { x: 330.0, y: 310.0 });
        let commit = |w: f64| {
            let mut m = json!({ "id": "s", "tool": "pen", "color": "#000", "width": w, "opacity": 1, "createdAt": 1, "isShape": true, "closed": shape.closed, "shapeKind": shape.kind, "n": style.points.len() });
            m.as_object_mut().unwrap().retain(|_, v| !v.is_null());
            let pts: Vec<f64> = style.points.iter().flat_map(|q| [q.x, q.y, q.pressure, q.t.unwrap_or(f64::NAN), q.alt.unwrap_or(f64::NAN), q.az.unwrap_or(f64::NAN)]).collect();
            (m, pts)
        };
        let check = || call(|m, _| document_snap_check(m), json!({ "pageId": "p", "id": "s", "points": raw, "width": 2, "pen": [330.0, 310.0] }), &[]);
        change("commit", json!([]), vec![(3, commit(width))]);
        assert_eq!(check()["same"], json!(true), "{}", check());
        // The page kept another width: the check names it.
        change("commit", json!([[3, "s"]]), vec![(3, commit(width * 1.1))]);
        let c = check();
        assert_eq!(c["same"], json!(false));
        assert!(c["diff"]["width"].is_object(), "{c}");
    }
}
