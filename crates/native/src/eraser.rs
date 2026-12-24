//! The eraser as the page's is (CanvasPage `eraseAt`, `armHoldToSnap`, `eraseAlongSnapped`), working
//! on Rust's copy of the note: its size in page px, each sample erased as it comes, held still it
//! turns the line it drew into a clean shape and erases along that instead.
//!
//! Two callers: the native editor (editor_service.rs), and a gesture the page hands to the shell
//! whole (docs/native-editor.md S3 step 9; the `E` message, src/ink/nativeInk.ts): the page says at
//! the pen's touch which eraser it is and where its canvas lies, the shell feeds the pen's samples
//! from the first one, the canvas shows the ink going with its next frame, and the page takes the
//! one edit it made when the pen lifts (`documentTake`).

use crate::{canvas_service, document_service};
use canvas::overlay::{EraserOverlay, OverlaySpec};
use model::Point;
use nib::geometry::XY;
use serde::Deserialize;
use serde_json::json;
use shapes::smart_pen::{adjust_snapped_shape, SnapAdjust};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The eraser held still this long snaps (CanvasPage `PEN_HOLD_MS`), once it has moved `HOLD_MOVE`
/// page px from where it last did.
const HOLD: Duration = Duration::from_millis(1000);
const HOLD_MOVE: f64 = 3.0;
/// Fewer samples than this are no shape.
const HOLD_POINTS: usize = 6;
/// A sample nearer than this to the last (both ways) is the pen at rest.
const REST: f64 = 0.2;

/// The line an eraser drew, for the shape it may become.
struct Hold {
    points: Vec<Point>,
    moved_to: [f64; 2],
    /// When the eraser last moved; None: nothing to wait for.
    since: Option<Instant>,
    snapped: Option<SnapAdjust>,
    /// The shape as the pen sizes it; the band erased along it is not up to date while `sized`.
    shape: Vec<Point>,
    sized: bool,
}

/// One eraser gesture: Rust's copy is cut as it goes, one undo step at its end.
pub(crate) struct Eraser {
    page_id: String,
    radius: f64,
    mode: &'static str,
    seq: usize,
    /// The precision eraser's own pieces of a fill stay (CanvasPage `eraseMade`).
    made: HashSet<String>,
    at: [f64; 2],
    before: document_service::Before,
    /// Samples that erased something, and all of them.
    pub hits: u32,
    pub calls: u32,
    hold: Option<Hold>,
}

impl Eraser {
    /// At `at` (page px) on `page_id`, `radius` page px; None when the copy is not free for it.
    pub fn begin(page_id: &str, at: [f64; 2], radius: f64, partial: bool, hold: bool) -> Option<Self> {
        let before = document_service::native_before(page_id, true)?;
        let mut e = Self {
            page_id: page_id.into(),
            radius,
            mode: if partial { "partial" } else { "stroke" },
            seq: 0,
            made: HashSet::new(),
            at,
            before,
            hits: 0,
            calls: 0,
            hold: hold.then(|| Hold { points: vec![point(at)], moved_to: at, since: None, snapped: None, shape: Vec::new(), sized: false }),
        };
        e.erase(&[at]);
        Some(e)
    }

    pub fn page(&self) -> &str {
        &self.page_id
    }

    fn erase(&mut self, pts: &[[f64; 2]]) -> bool {
        self.calls += 1;
        let hit = document_service::erase_page_strokes_in_place(&self.page_id, self.radius, self.mode, pts, &mut self.seq, &mut self.made);
        self.hits += u32::from(hit);
        hit
    }

    /// The next sample; true when it erased something.
    pub fn moved(&mut self, to: [f64; 2]) -> bool {
        let from = self.at;
        if (to[0] - from[0]).abs() < REST && (to[1] - from[1]).abs() < REST {
            return false;
        }
        self.at = to;
        if let Some(h) = &mut self.hold {
            if let Some(a) = &h.snapped {
                h.shape = adjust_snapped_shape(a, XY { x: to[0], y: to[1] });
                h.sized = true;
                return false;
            }
            h.points.push(point(to));
            if (to[0] - h.moved_to[0]).hypot(to[1] - h.moved_to[1]) > HOLD_MOVE {
                h.moved_to = to;
                h.since = Some(Instant::now());
            }
        }
        // A fast eraser's samples lie further apart than it is wide: nothing between them stays.
        self.erase(&along(&[from, to], (self.radius * 0.45).max(1.0))[1..])
    }

    /// Once a display frame, at `now`: the hold that snaps, and the shape's band as the pen sized
    /// it. `(the ink changed, it snapped just now)`.
    pub fn frame(&mut self, now: Instant) -> (bool, bool) {
        let Some(h) = &mut self.hold else { return (false, false) };
        let mut snapped = false;
        if h.since.is_some_and(|t| now.saturating_duration_since(t) >= HOLD) {
            h.since = None;
            let shape = if h.points.len() < HOLD_POINTS { None } else { shapes::recognition::detect_shape(&h.points) };
            if let Some(s) = shape {
                h.shape = s.points.clone();
                h.snapped = Some(SnapAdjust { kind: s.kind, base: s.points, closed: s.closed, pen0: XY { x: self.at[0], y: self.at[1] }, regular: s.regular.unwrap_or(false) });
                h.sized = true;
                snapped = true;
            }
        }
        if !std::mem::take(&mut h.sized) {
            return (false, false);
        }
        // What the drawn line erased comes back, and the shape's outline is erased.
        let mut pts: Vec<[f64; 2]> = h.shape.iter().map(|p| [p.x, p.y]).collect();
        if h.snapped.as_ref().is_some_and(|a| a.closed) {
            pts.push(pts[0]);
        }
        document_service::native_restart(&self.before);
        self.made.clear();
        self.hits = 0;
        self.erase(&along(&pts, (self.radius * 0.5).max(1.0)));
        (true, snapped)
    }

    /// The eraser's ring, `k` page px per view px, and the band a snapped one erases.
    pub fn overlay(&self, k: f32) -> OverlaySpec {
        let shape = self.hold.as_ref().filter(|h| h.snapped.is_some());
        OverlaySpec {
            eraser: Some(EraserOverlay {
                x: self.at[0] as f32,
                y: self.at[1] as f32,
                r: self.radius as f32,
                k,
                band: shape.map(|h| h.shape.iter().map(|p| [p.x as f32, p.y as f32]).collect()).unwrap_or_default(),
                closed: shape.and_then(|h| h.snapped.as_ref()).is_some_and(|a| a.closed),
            }),
            ..Default::default()
        }
    }

    /// The pen lifted: one undo step, put aside for the page. False when nothing was erased.
    pub fn commit(mut self) -> bool {
        // The shape where the pen left it, though no frame came since.
        self.frame(Instant::now());
        document_service::native_commit(self.before)
    }

    /// The gesture given up: the note as it was before it.
    pub fn cancel(self) {
        document_service::native_cancel(self.before);
    }
}

fn point([x, y]: [f64; 2]) -> Point {
    Point { x, y, pressure: 0.5, t: None, alt: None, az: None }
}

/// `pts` with points at most `step` apart between them.
fn along(pts: &[[f64; 2]], step: f64) -> Vec<[f64; 2]> {
    let mut out = vec![pts[0]];
    for w in pts.windows(2) {
        let [dx, dy] = [w[1][0] - w[0][0], w[1][1] - w[0][1]];
        let n = (dx.hypot(dy) / step).ceil().clamp(1.0, 4096.0) as usize;
        out.extend((1..=n).map(|i| [w[0][0] + dx * i as f64 / n as f64, w[0][1] + dy * i as f64 / n as f64]));
    }
    out
}

// ------------------------------------------------------------------------------------------------
// The gesture the page hands to the shell.

struct ShellGesture {
    /// The page's `toPoint`: its canvas's left, top, its width in page px and on screen, its height
    /// in both.
    params: [f64; 6],
    radius: f64,
    k: f32,
    partial: bool,
    hold: bool,
    page: String,
    /// From the first sample.
    eraser: Option<Eraser>,
    /// The canvas shows it as it is; the shell has been told it snapped.
    shown: bool,
    snapped: bool,
}

static SHELL: Mutex<Option<ShellGesture>> = Mutex::new(None);
/// Whether there is one (the render thread asks each frame).
static ON: AtomicBool = AtomicBool::new(false);

fn shell() -> MutexGuard<'static, Option<ShellGesture>> {
    SHELL.lock().unwrap_or_else(|e| e.into_inner())
}

impl ShellGesture {
    fn show(&mut self) {
        let Some(e) = &self.eraser else { return };
        canvas_service::show_native_ink();
        canvas_service::set_overlay_spec(Some(&e.overlay(self.k)), None);
        self.shown = true;
    }
}

/// The page's `E,1`: the pen now down erases, `params` its canvas's left, top, w, rw, h, rh, the
/// eraser's radius (page px) and the zoom. False when Rust cannot (the page then erases itself).
pub fn shell_begin(params: [f64; 8], partial: bool, hold: bool) -> bool {
    // One whose end never came (a touch the shell lost).
    shell_end();
    let [left, top, w, rw, h, rh, radius, zoom] = params;
    let sound = params.iter().all(|v| v.is_finite()) && rw > 0.0 && rh > 0.0 && radius > 0.0;
    let Some(page) = document_service::surface_page().filter(|p| sound && document_service::native_free(p)) else {
        return false;
    };
    let k = (1.0 / zoom.max(0.3)) as f32;
    *shell() = Some(ShellGesture { params: [left, top, w, rw, h, rh], radius, k, partial, hold, page, eraser: None, shown: true, snapped: false });
    ON.store(true, Ordering::Release);
    true
}

/// A sample of that pen, as the shell sends it to the page (client px). 0: no such gesture (any
/// longer), 1: erased, 2: and the eraser has snapped to a shape since the last one.
pub fn shell_add(x: f64, y: f64) -> i32 {
    let mut g = shell();
    let Some(s) = g.as_mut() else { return 0 };
    let [left, top, w, rw, h, rh] = s.params;
    let at = [((x - left) * w) / rw, ((y - top) * h) / rh];
    match &mut s.eraser {
        Some(e) => {
            e.moved(at);
        }
        None => {
            s.eraser = Eraser::begin(&s.page, at, s.radius, s.partial, s.hold);
            if s.eraser.is_none() {
                *g = None;
                ON.store(false, Ordering::Release);
                return 0;
            }
        }
    }
    s.shown = false;
    1 + i32::from(std::mem::take(&mut s.snapped))
}

/// The pen lifted (or was taken: what is erased stays, as the page's eraser leaves it): samples and
/// those that erased something. None when there was no gesture.
pub fn shell_end() -> Option<[u32; 2]> {
    let s = shell().take()?;
    ON.store(false, Ordering::Release);
    let e = s.eraser?;
    let told = [e.calls, e.hits];
    e.commit();
    canvas_service::show_native_ink();
    canvas_service::set_overlay_spec(None, None);
    Some(told)
}

/// The render thread's, before each frame it draws: the gesture as it is by then.
pub(crate) fn frame() {
    if ON.load(Ordering::Acquire) {
        frame_at(Instant::now());
    }
}

fn frame_at(now: Instant) {
    let mut g = shell();
    let Some(s) = g.as_mut() else { return };
    let Some((changed, snapped)) = s.eraser.as_mut().map(|e| e.frame(now)) else { return };
    s.snapped |= snapped;
    if changed || !s.shown {
        s.show();
    }
}

/// `shellErase`: the shells' calls (`opennote_shell_erase_*`) for a shell that has no C ABI (the
/// PC's stand-in): `begin` (8 numbers) with `partial` and `hold`, then `at` its samples, `end`.
pub fn shell_erase(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        begin: Option<[f64; 8]>,
        #[serde(default)]
        partial: bool,
        #[serde(default)]
        hold: bool,
        #[serde(default)]
        at: Vec<[f64; 2]>,
        #[serde(default)]
        end: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("shellErase: {e}"))?;
    let began = r.begin.map(|p| shell_begin(p, r.partial, r.hold));
    let added: Vec<i32> = r.at.iter().map(|&[x, y]| shell_add(x, y)).collect();
    let ended = if r.end { shell_end() } else { None };
    Ok((json!({ "began": began, "added": added, "ended": ended }).to_string(), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use model::Stroke;
    use serde_json::Value;

    /// Horizontal lines 400 px long at these heights, their points 4 px apart.
    fn open(page: &str, ys: &[f64]) {
        let mut data = Vec::new();
        for y in ys {
            for i in 0..=100 {
                data.extend([100.0 + 4.0 * i as f64, *y, 0.5, i as f64, f64::NAN, f64::NAN].iter().flat_map(|v| v.to_le_bytes()));
            }
        }
        let strokes: Vec<Value> = (1..=ys.len()).map(|k| json!({ "id": format!("l{k}"), "v": k, "tool": "pen", "color": "#000", "width": 2, "opacity": 1, "n": 101 })).collect();
        document_service::document_page(&json!({ "only": true, "page": { "id": page, "pageNumber": 1, "strokes": strokes, "latexBlocks": [] } }).to_string(), &data).unwrap();
    }

    fn strokes(page: &str) -> Vec<Stroke> {
        document_service::page_snapshot(page).unwrap().strokes
    }

    fn spans(s: &[Stroke]) -> Vec<[f64; 3]> {
        s.iter().map(|s| [s.points[0].x, s.points.last().unwrap().x, s.points[0].y]).collect()
    }

    fn edits() -> Value {
        serde_json::from_str::<Value>(&document_service::document_take(r#"{"seq":0}"#).unwrap().0).unwrap()
    }

    /// The page's canvas at (40, -300) on the screen, at twice its size.
    const AT: [f64; 8] = [40.0, -300.0, 816.0, 1632.0, 1056.0, 2112.0, 6.0, 2.0];
    fn screen([x, y]: [f64; 2]) -> [f64; 2] {
        [40.0 + 2.0 * x, -300.0 + 2.0 * y]
    }
    fn add(p: [f64; 2]) -> i32 {
        let [x, y] = screen(p);
        shell_add(x, y)
    }

    #[test]
    fn a_gesture_the_shell_feeds_erases_what_the_page_would() {
        let _guard = document_service::test_lock();
        for partial in [true, false] {
            // Straight down through both lines, samples closer than the eraser fills in between.
            let path: Vec<[f64; 2]> = (0..60).map(|i| [250.0, 90.0 + 2.5 * i as f64]).collect();
            open("se1", &[100.0, 200.0, 600.0]);
            // The page's own, as Rust does it for the page (`documentErase`, S2 step 3).
            let mut page = strokes("se1");
            for q in &path {
                let mut n = 0;
                if partial {
                    page = ink::eraser::erase_strokes_partial(&page, q[0], q[1], 6.0, || { n += 1; format!("p{n}") }, None).0;
                } else {
                    page.retain(|s| !ink::eraser::stroke_hit_test(s, q[0], q[1], 6.0));
                }
            }
            assert!(shell_begin(AT, partial, true));
            assert!(path.iter().all(|&q| add(q) == 1));
            assert_eq!(edits()["busy"], true);
            assert_eq!(shell_end().map(|[calls, hits]| (calls, hits > 0)), Some((60, true)));
            assert_eq!(spans(&strokes("se1")), spans(&page), "partial {partial}");
            let got = edits();
            assert_eq!((got["edits"].as_array().unwrap().len(), &got["busy"]), (1, &json!(false)));
            document_service::document_take(&json!({ "seq": got["seq"] }).to_string()).unwrap();
            assert_eq!((shell_end(), add([0.0, 0.0])), (None, 0));
        }
    }

    #[test]
    fn a_fast_eraser_leaves_nothing_between_its_samples() {
        let _guard = document_service::test_lock();
        open("se2", &[100.0]);
        assert!(shell_begin(AT, true, false));
        // Along the line, two samples 200 px apart.
        add([200.0, 100.0]);
        add([400.0, 100.0]);
        shell_end();
        let left = spans(&strokes("se2"));
        assert!(left.len() == 2 && left[0][1] < 200.0 && left[1][0] > 400.0, "{left:?}");
    }

    #[test]
    fn held_still_it_erases_along_the_shape_it_drew() {
        let _guard = document_service::test_lock();
        open("se3", &[100.0, 130.0, 300.0]);
        assert!(shell_begin(AT, false, true));
        // A line between the first two, with two slips of the hand: it touches both.
        for i in 0..60 {
            let slip = match i { 20 => -9.0, 40 => 9.0, _ => 0.0 };
            add([150.0 + 4.0 * i as f64, 115.0 + slip]);
        }
        assert_eq!(strokes("se3").len(), 1);
        frame_at(Instant::now());
        assert_eq!(strokes("se3").len(), 1, "not held yet");
        // Held: the straight line touches neither, and both are back.
        frame_at(Instant::now() + HOLD * 2);
        assert_eq!(strokes("se3").len(), 3);
        // The pen sizes it on to the third line (the shell is told once, for its haptic).
        assert_eq!((add([300.0, 260.0]), add([300.0, 320.0])), (2, 1));
        shell_end();
        let left: Vec<String> = strokes("se3").into_iter().map(|s| s.id).collect();
        assert_eq!(left, ["l1"], "from the first sample to where the pen lifted");
        assert_eq!(edits()["edits"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn the_page_erases_itself_when_rust_cannot() {
        let _guard = document_service::test_lock();
        open("se4", &[100.0]);
        document_service::document_change(r#"{"kind":"begin"}"#, &[]).unwrap();
        assert!(!shell_begin(AT, true, true));
        document_service::document_change(r#"{"kind":"end"}"#, &[]).unwrap();
        let mut bad = AT;
        bad[3] = 0.0;
        assert!(!shell_begin(bad, true, true));
        // A tap on nothing: no step, nothing for the page.
        assert!(shell_begin(AT, true, true));
        add([700.0, 900.0]);
        assert_eq!(shell_end(), Some([1, 0]));
        assert_eq!(edits()["edits"], json!([]));
    }
}
