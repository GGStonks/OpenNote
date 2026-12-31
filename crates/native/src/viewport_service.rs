//! The note's camera while the native canvas draws it (rust/DECISIONS.md ADR-006, ADR-008,
//! docs/rust-native-canvas.md N5): one `viewport::Viewport` beside the page's scenes.
//!
//! - The shells hand it fingers as they arrive, each with its own time (`opennote_viewport_touches`,
//!   Android `viewportTouches`: the event's timestamp and its coalesced / historical samples, on
//!   the shells' clock, `clock_ms`); only touches that start over the note (`Layout::accepts`, in
//!   the page's client px) are taken, and the camera moves only once two fingers are down.
//! - The render thread (`canvas_service::draw_at`, at the display's rate) advances it to the
//!   frame's presentation time (`draw_tick`): the fingers are resampled at a fixed time before it
//!   (interpolated between their samples, a little extrapolated when the next is late), so the
//!   delivery's jitter never reaches the camera.
//! - One piece (ADR-008): the canvas draws the camera the page's DOM shows (the page reports the
//!   camera it put on its DOM, `viewportShown`), so text, formulas, the selection and the ink move
//!   together: the canvas draws the camera as far back as the DOM trails it (smoothed, so it moves
//!   as evenly as the camera); a DOM that stops reporting is not waited for (the trail, at most
//!   `lag_max`, is kept and the canvas goes on: no jump either way).
//! - The page sends its layout and its own views (`viewportLayout`, `viewportSet`), reads the
//!   camera (`viewportCamera`) or is sent it (`opennote_viewport_poll` after each drawn tick, which
//!   the shells evaluate in the page, one at a time), and mirrors it.
//! - Each gesture's frames go to the page's crash report as a `pinch` entry (`gl: 'rust'`) and
//!   to `canvasStats`.
//!
//! `VIEW` is a lock of its own, held only for the arithmetic: a touch never waits for a draw. The
//! tick allocates nothing: the queue, the fingers and the camera's history are made once.

use crate::clock_ms;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard};
use viewport::{
    Anchor, FitMode, GestureRecorder, GestureSummary, Layout, Phase, SavedView, Viewport,
};

/// The fingers are resampled this long before the frame's presentation time: the moment the
/// tick runs at 120 Hz (Android resamples 5 ms before its frame time).
pub const RESAMPLE_MS: f64 = 8.0;
/// How far past its last sample a finger is extrapolated when the next is late (delivered up to a
/// frame late, as the main thread allows): at most two of its sampling intervals. A finger with no
/// sample for longer has stopped (iOS sends nothing for a finger that stands still) and is held
/// where it was.
pub const PREDICT_MAX_MS: f64 = 17.0;
/// The least time between a finger's two samples to extrapolate from them.
const MIN_SAMPLE_MS: f64 = 2.0;
/// A finger faster than this (px/ms) between two samples is moving (`stalled`).
const MOVING_PX_MS: f64 = 0.06;
/// A slow finger is placed at the frame's time on the least-squares line through its last
/// `FIT_SAMPLES` samples (33 ms at 120 Hz: longer windows lag a decelerating finger, and a pinch
/// overshot its zoom): no lag at a steady speed, the samples' quantization averaged out, and a
/// position every frame (touch samples and frames beat: some frames get none, some two). It is
/// never moved back along its motion. 2.9.13 hid the beat with a filter on the canvas only (the ink
/// lagged the DOM); 3.0.2 resampled slow fingers a sampling interval in the past (+4.8 ms).
const FIT_SAMPLES: usize = 4;
/// Whether a finger stands still is read from a longer stretch (100 ms at 120 Hz): at 10 px/s its
/// quarter-pixel samples can repeat for 33 ms, and the short line took that for a stop and went
/// back. Below `STILL_PX_MS` (5 px/s) over this many samples it is still.
const STILL_SAMPLES: usize = 12;
const STILL_PX_MS: f64 = 0.005;

/// How much a finger moving at `v_ms` (px/ms) is extrapolated past its last sample: none when
/// slow (its samples' noise and quantization would show), fully from 0.25 px/ms.
fn extrapolation_weight(v_ms: f64) -> f64 {
    if v_ms < 0.06 {
        0.0
    } else if v_ms < 0.25 {
        let t = (v_ms - 0.06) / (0.25 - 0.06);
        t * t * (3.0 - 2.0 * t)
    } else {
        1.0
    }
}
/// Cameras kept to place the one the page's DOM shows (0.5 s at 120 Hz).
const HISTORY: usize = 64;
const QUEUE: usize = 512;
const FINGERS: usize = 10;
// The writing hand on the glass, by the contact's radius (view points). Recorded on an iPad Pro
// (tests/data/palm.json): fingertips 10-42, a thumb lying flat in a pinch 52-63, the hand 42-115,
// sliding up to 38 px in the 9-160 ms before iOS takes its touches back (cancelled).
/// From here on a contact is the hand: it never moves the camera.
const PALM_RADIUS: f64 = 68.0;
/// From here on it may be the hand or a flat thumb: the camera waits to take it.
const BROAD_RADIUS: f64 = 47.0;
/// A broad contact beside a finger smaller than this is a pinch's thumb.
const PARTNER_RADIUS: f64 = 36.0;
/// A broad contact alone is a thumb once down this long (iOS had taken every palm back by then).
const BROAD_WAIT_MS: f64 = 200.0;
/// Contacts landing this close before the palm are the same hand.
const HAND_MS: f64 = 100.0;
/// Ticks kept for the bench (`viewportTrace`), only while it asks.
const TRACE: usize = 8192;

#[derive(Clone, Copy, Debug)]
struct Sample {
    id: i64,
    phase: Phase,
    /// View px (the page's client px less the scroll view's corner).
    x: f64,
    y: f64,
    t: f64,
}

/// A contact on the note, whether or not the camera holds it (`View::held`).
/// What a finger drags instead of the note.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Grip {
    /// A selection or one of its handles (`Layout::on_grip`).
    Selection,
    /// The ruler lying on the screen (`View::ruler`).
    Ruler,
}

#[derive(Clone, Copy, Debug)]
struct Contact {
    id: i64,
    /// When it landed (ms).
    at: f64,
    /// Its radius (view points; 0 where the shell does not know it: taken as a fingertip).
    r: f64,
    /// It came down with the palm: never the camera's, though the palm goes first.
    refused: bool,
    /// It came down on something the page drags, and the note stays still under it, until a
    /// finger on the note itself takes over ([`park`]).
    parked: Option<Grip>,
    /// Where it is (view px).
    pos: (f64, f64),
}

#[derive(Clone, Copy, Debug, Default)]
struct Finger {
    id: i64,
    /// The last position fed to the camera (a real or a resampled one) and its time.
    fed: (f64, f64, f64),
    /// The last two real samples.
    prev: (f64, f64, f64),
    last: (f64, f64, f64),
    /// The last `STILL_SAMPLES` real samples, oldest first (`ring_n` of them).
    ring: [(f64, f64, f64); STILL_SAMPLES],
    ring_n: usize,
    /// Where the fitted line last placed it (the camera follows that path, never the raw samples
    /// between: their quantization would show).
    out: Option<(f64, f64)>,
    /// The gesture record's tick from which it has waited for samples while moving (`stalled`,
    /// once its next sample shows it went on moving).
    wait_since: Option<usize>,
}

impl Finger {
    fn remember(&mut self, s: (f64, f64, f64)) {
        if self.ring_n == STILL_SAMPLES {
            self.ring.rotate_left(1);
            self.ring_n -= 1;
        }
        self.ring[self.ring_n] = s;
        self.ring_n += 1;
    }

    /// The least-squares line through the newest `k` remembered samples and `extra` (a queued
    /// next one): its place at `t` and its velocity (px/ms). None with fewer than two samples.
    fn line_at(&self, k: usize, extra: Option<(f64, f64, f64)>, t: f64) -> Option<(f64, f64, f64, f64)> {
        let mut pts = [(0.0, 0.0, 0.0); STILL_SAMPLES + 1];
        let mut n = 0;
        let from = self.ring_n.saturating_sub(k);
        for p in self.ring[from..self.ring_n].iter().chain(extra.iter()) {
            pts[n] = *p;
            n += 1;
        }
        let pts = &pts[..n];
        if n < 2 {
            return None;
        }
        let tm = pts.iter().map(|p| p.2).sum::<f64>() / n as f64;
        let xm = pts.iter().map(|p| p.0).sum::<f64>() / n as f64;
        let ym = pts.iter().map(|p| p.1).sum::<f64>() / n as f64;
        let stt: f64 = pts.iter().map(|p| (p.2 - tm) * (p.2 - tm)).sum();
        if stt < 1e-9 {
            return None;
        }
        let vx = pts.iter().map(|p| (p.2 - tm) * (p.0 - xm)).sum::<f64>() / stt;
        let vy = pts.iter().map(|p| (p.2 - tm) * (p.1 - ym)).sum::<f64>() / stt;
        Some((xm + vx * (t - tm), ym + vy * (t - tm), vx, vy))
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct CamRec {
    seq: u64,
    t: f64,
    x: f64,
    y: f64,
    ez: f64,
}

/// One tick, for the bench (`--only cameracoherence`).
#[derive(Clone, Copy, Debug, Default)]
pub struct TraceRec {
    /// The frame's presentation time (ms, the shells' clock).
    pub t: f64,
    /// The newest camera: seq and corner / scale (view px).
    pub seq: u64,
    pub x: f64,
    pub y: f64,
    pub ez: f64,
    /// The camera drawn: its time, the seq the page said its DOM shows, corner / scale.
    pub drawn_t: f64,
    pub shown: u64,
    pub dx: f64,
    pub dy: f64,
    pub dez: f64,
    /// The surface's placement drawn (device px: scale, left, top).
    pub k: f64,
    pub sx: f64,
    pub sy: f64,
    /// The page point first under the fingers against where the newest camera puts it, from the
    /// fingers' resampled centre (view px; NaN without two fingers).
    pub under: f64,
    /// The largest gap between a sheet's paper and the ink's transform (device px, as drawn).
    pub ink_paper: f64,
    /// The canvas went on without the DOM (too far behind).
    pub alone: bool,
    pub fingers: usize,
}

/// A fit this soon after the view's new size (ms) is that change's.
const RESIZED_MS: f64 = 400.0;

struct View {
    vp: Viewport,
    /// The gesture being recorded, and those the page has not read yet.
    rec: Option<GestureRecorder>,
    unread: VecDeque<GestureSummary>,
    last: Option<GestureSummary>,
    gestures: u64,
    /// The display's best rate (the shell's), for the record.
    hz: f64,
    /// What was shown (corner, scale) before the view's size last changed, and when (ms): a fit
    /// asked for with `smooth` starts there.
    resized: Option<([f64; 3], f64)>,
    /// What the shell's push last delivered.
    pushed_seq: u64,
    /// Whether the camera last pushed was moving (a page that does not follow hears once of it).
    pushed_active: bool,
    pushed_at: f64,
    /// The zoom it showed.
    pushed_zoom: f64,
    /// The canvas's missing pages as last pushed (their generation).
    pushed_missing: u64,
    /// What lay under the glass bars, as last pushed (`glass_under`'s change count).
    pushed_under: u64,
    /// Fingers waiting for their time, and the ids taken (Began accepted, not yet ended).
    queue: VecDeque<Sample>,
    held: Vec<i64>,
    /// Everything down on the note, the hand included.
    contacts: Vec<Contact>,
    /// The ruler on the screen: a point of its middle line, its angle (degrees) and its breadth
    /// (the page's client px).
    ruler: Option<[f64; 4]>,
    fingers: Vec<Finger>,
    /// The newest cameras, by tick (a ring).
    hist: [CamRec; HISTORY],
    hist_n: usize,
    hist_head: usize,
    /// The camera the page's DOM shows (`viewportShown`) and when that arrived.
    shown: Option<(u64, f64)>,
    /// The last tick: its presentation time and the camera time it drew.
    tick_t: f64,
    drawn_t: f64,
    /// The page point under the fingers when two came down (content px at zoom 1), and how many.
    probe: Option<(f64, f64, usize)>,
    trace: Option<Vec<TraceRec>>,
    /// The display link (shell): its interval and lead (ms); when the camera last changed.
    link: (f64, f64),
    moved_at: f64,
    /// When the pen last lifted (clock_ms; None before any pen this run), and for the gesture
    /// being recorded: ms from that lift to its start, and whether the pen stopped it.
    pen_up_at: Option<f64>,
    rec_pen: (Option<f64>, bool),
    /// The DOM's trail behind the newest camera (ms, smoothed) and the seq last seen shown.
    trail: f64,
    last_shown: Option<u64>,
    /// The camera the canvas drew last (x, y, ez): the one the page's DOM shows (ADR-008). Not
    /// filtered: 2.9.13 smoothed it here (One Euro), after choosing it, so while the camera moved
    /// the ink lagged the text, formulas and selection the DOM placed (up to 47 device px through
    /// a long pinch, `--native --only cameracoherence`). Smoothness belongs to the camera itself,
    /// which the DOM and the canvas share.
    pub drawn_cam: Option<(f64, f64, f64)>,
}

impl View {
    fn reset_drawn(&mut self) {
        self.drawn_cam = None;
    }
}

static VIEW: Mutex<Option<View>> = Mutex::new(None);

fn view() -> MutexGuard<'static, Option<View>> {
    VIEW.lock().unwrap_or_else(|e| e.into_inner())
}

fn with_view<R>(f: impl FnOnce(&mut View) -> R) -> R {
    f(view().get_or_insert_with(|| View {
        vp: Viewport::new(),
        rec: None,
        unread: VecDeque::new(),
        last: None,
        gestures: 0,
        hz: 0.0,
        pushed_seq: 0,
        pushed_active: false,
        pushed_at: f64::NEG_INFINITY,
        pushed_zoom: 0.0,
        pushed_missing: 0,
        pushed_under: 0,
        queue: VecDeque::with_capacity(QUEUE),
        held: Vec::with_capacity(FINGERS),
        contacts: Vec::with_capacity(FINGERS),
        ruler: None,
        resized: None,
        fingers: Vec::with_capacity(FINGERS),
        hist: [CamRec::default(); HISTORY],
        hist_n: 0,
        hist_head: 0,
        shown: None,
        tick_t: f64::NEG_INFINITY,
        drawn_t: f64::NEG_INFINITY,
        probe: None,
        trace: None,
        link: (0.0, 0.0),
        moved_at: f64::NEG_INFINITY,
        pen_up_at: None,
        rec_pen: (None, false),
        trail: f64::NAN,
        last_shown: None,
        drawn_cam: None,
    }))
}

/// Rust places the canvas and takes fingers: the page said so and the canvas is drawing.
fn owned(v: &View) -> bool {
    v.vp.has_layout() && v.vp.layout().owned
}

// ------------------------------------------------------------------------------------------------
// The fingers.

/// A finger from the shell: `id` its own, `phase` 0 began, 1 moved, 2 ended, 3 cancelled,
/// (x, y) web view points, `t_ms` its own time on the shells' clock (None: now). True when the
/// camera holds it.
pub fn touch(id: i64, phase: i32, x: f64, y: f64, t_ms: Option<f64>) -> bool {
    touch_sized(id, phase, x, y, t_ms, 0.0)
}

/// The palm landed: what came down with it is the same hand and is let go (a finger down for longer
/// is the other hand's, and goes on), and a page still gliding stops under it.
fn palm_landed(v: &mut View, palm: i64, t: f64) {
    for i in 0..v.contacts.len() {
        let c = &mut v.contacts[i];
        if c.id != palm && t - c.at > HAND_MS {
            continue;
        }
        c.refused = true;
        let id = c.id;
        if !v.held.contains(&id) {
            continue;
        }
        v.held.retain(|h| *h != id);
        v.queue.retain(|s| s.id != id);
        if let Some((x, y, _)) = v.fingers.iter().find(|f| f.id == id).map(|f| f.fed) {
            v.queue.push_back(Sample { id, phase: Phase::Cancelled, x, y, t });
        }
    }
    if v.held.is_empty() && v.vp.moving() {
        v.vp.pen(true);
        v.vp.pen(false);
    }
}

/// Whether the camera takes contact `c` now.
fn admits(v: &View, c: &Contact, t: f64) -> bool {
    !c.refused
        && c.parked.is_none()
        && (c.r < BROAD_RADIUS
            || t - c.at >= BROAD_WAIT_MS
            || v.contacts
                .iter()
                .any(|o| o.id != c.id && !o.refused && o.r < PARTNER_RADIUS))
}

/// The ruler lies on the screen, over the note: a finger on it moves the ruler alone.
fn on_ruler(v: &View, x: f64, y: f64) -> bool {
    v.ruler.is_some_and(|[rx, ry, deg, thick]| {
        let (sin, cos) = deg.to_radians().sin_cos();
        ((y - ry) * cos - (x - rx) * sin).abs() <= thick / 2.0
    })
}

/// Fingers landing this close together are one gesture: a pinch, whatever each lands on (ms; the
/// page's Ruler.tsx `TOGETHER_MS`).
const TOGETHER_MS: f64 = 150.0;

/// What a finger landing at `pos` (view px, `ruler`: on the ruler) drags; None: it moves the note.
/// While the note is being moved everything is the note. A finger on the note then takes the ones
/// dragging along when they landed with it (a pinch) or when one finger alone does not scroll, and
/// else lets them go (the page gives their drag up: useViewport `onDown`, Ruler.tsx) and scrolls by
/// itself. Two on the selection move the note; two on the ruler turn it, and beside a finger that
/// writes it stays held.
fn park(v: &mut View, pos: (f64, f64), ruler: bool, t: f64) -> Option<Grip> {
    let cam = v.vp.camera();
    let single = v.vp.layout().single;
    // One finger on the note that writes does not move it.
    let moving = v.held.len() > usize::from(!single)
        || v.contacts.iter().any(|c| v.held.contains(&c.id) && t - c.at <= TOGETHER_MS);
    let on = if moving || (!ruler && !v.held.is_empty()) {
        None
    } else if ruler {
        Some(Grip::Ruler)
    } else if !v.vp.moving()
        && cam.ez > 0.0
        && v.vp.layout().on_grip((pos.0 - cam.x) / cam.ez, (pos.1 - cam.y) / cam.ez)
    {
        Some(Grip::Selection)
    } else {
        None
    };
    let pair = on == Some(Grip::Selection) && v.contacts.iter().any(|c| c.parked == on);
    if on.is_some() && !pair {
        return on;
    }
    for i in 0..v.contacts.len() {
        let c = v.contacts[i];
        let Some(grip) = c.parked else { continue };
        let join = pair || t - c.at <= TOGETHER_MS || (!single && grip == Grip::Selection);
        if !join && !single {
            continue;
        }
        v.contacts[i].parked = None;
        v.contacts[i].refused = !join;
        if join && admits(v, &v.contacts[i], t) {
            v.held.push(c.id);
            let (x, y) = c.pos;
            v.queue.push_back(Sample { id: c.id, phase: Phase::Began, x, y, t });
        }
    }
    None
}

/// [`touch`] with the contact's radius (view points; 0: not known, taken as a fingertip). The
/// writing hand never moves the camera ([`PALM_RADIUS`]); a contact that may be a flat thumb is
/// taken, from where it then is, once it shows it is one ([`admits`]).
pub fn touch_sized(id: i64, phase: i32, x: f64, y: f64, t_ms: Option<f64>, r: f64) -> bool {
    let Some(mut phase) = Phase::from_code(phase) else {
        return false;
    };
    if !(x.is_finite() && y.is_finite()) {
        return false;
    }
    let r = if r.is_finite() { r } else { 0.0 };
    let now = clock_ms();
    // A time from the future (another clock) or far past is not the event's.
    let t = t_ms
        .filter(|t| t.is_finite() && *t <= now + 50.0 && *t > now - 1000.0)
        .unwrap_or(now);
    with_view(|v| {
        let l = v.vp.layout();
        let (cx, cy) = l.client_of_web(x, y);
        let [vx, vy, _, _] = l.view;
        let known = v.contacts.iter().position(|c| c.id == id);
        match (phase, known) {
            (Phase::Began, None) => {
                if !(owned(v) && l.accepts(cx, cy)) || v.contacts.len() >= FINGERS || v.vp.pinned() {
                    return false;
                }
                let refused = v.contacts.iter().any(|c| c.r >= PALM_RADIUS);
                let pos = (cx - vx, cy - vy);
                let parked = if refused || r >= PALM_RADIUS {
                    None
                } else {
                    let ruler = on_ruler(v, cx, cy);
                    park(v, pos, ruler, t)
                };
                v.contacts.push(Contact { id, at: t, r, refused, parked, pos });
                if r >= PALM_RADIUS {
                    palm_landed(v, id, t);
                }
            }
            (_, None) => return false,
            (Phase::Began | Phase::Moved, Some(i)) => {
                // A palm often touches with its edge first and spreads.
                let c = &mut v.contacts[i];
                c.pos = (cx - vx, cy - vy);
                if r >= PALM_RADIUS && c.r < PALM_RADIUS && t - c.at <= HAND_MS {
                    c.r = r;
                    palm_landed(v, id, t);
                }
            }
            (Phase::Ended | Phase::Cancelled, Some(i)) => {
                v.contacts.swap_remove(i);
            }
        }
        if matches!(phase, Phase::Ended | Phase::Cancelled) {
            if !v.held.contains(&id) {
                return false;
            }
            v.held.retain(|h| *h != id);
        } else if !v.held.contains(&id) {
            if !v.contacts.iter().any(|c| c.id == id && admits(v, c, t)) {
                return false;
            }
            v.held.push(id);
            phase = Phase::Began;
        }
        // How late the sample reached Rust (the main thread's delay).
        if let (Some(rec), Some(t)) = (v.rec.as_mut(), t_ms.filter(|t| t.is_finite() && *t <= now + 50.0)) {
            rec.arrived(now - t);
        }
        let s = Sample { id, phase, x: cx - vx, y: cy - vy, t };
        if v.queue.len() >= QUEUE {
            if let Some(old) = v.queue.pop_front() {
                feed(v, old);
            }
        }
        v.queue.push_back(s);
        true
    })
}

/// The pen touched the glass (`down`) or lifted (the shells' Pencil / stylus, before the page
/// hears of it): the camera stops where it shows and takes no finger until the lift
/// (`Viewport::pen`); the fingers held and their queued samples are let go. When that changed the
/// camera, it is returned for the page at once (the shells evaluate it before the pen's samples:
/// the page places its content there before it reads where the pen is), else None.
pub fn pen(down: bool) -> Option<String> {
    with_view(|v| {
        if !down {
            if v.vp.pinned() {
                v.pen_up_at = Some(clock_ms());
            }
            v.vp.pen(false);
            return None;
        }
        if v.rec.is_some() {
            v.rec_pen.1 = true;
        }
        v.queue.clear();
        v.held.clear();
        v.contacts.clear();
        v.fingers.clear();
        let seq = v.vp.camera().seq;
        v.vp.pen(true);
        if !owned(v) || v.vp.camera().seq == seq {
            return None;
        }
        v.pushed_active = false;
        v.pushed_seq = v.vp.camera().seq;
        v.pushed_at = clock_ms();
        v.pushed_zoom = v.vp.camera().ez;
        Some(camera_value(v).to_string())
    })
}

/// One sample into the camera; the fingers' records follow it.
fn feed(v: &mut View, s: Sample) {
    let i = v.fingers.iter().position(|f| f.id == s.id);
    // Never back in time (a sample delivered after a resampled one past it).
    let t = i.map_or(s.t, |i| s.t.max(v.fingers[i].fed.2));
    // A pinch's finger lifting ends the pinch: every finger first takes its real last place (the
    // frames before were placed on their predicted lines, a little ahead), so the zoom ends where
    // the fingers did; the release's spring starts from the frame shown.
    if matches!(s.phase, Phase::Ended | Phase::Cancelled) && v.vp.fingers() >= 2 {
        for k in 0..v.fingers.len() {
            let f = v.fingers[k];
            let (x, y) = if f.id == s.id { (s.x, s.y) } else { (f.last.0, f.last.1) };
            if (f.fed.0 - x).abs() > 1e-9 || (f.fed.1 - y).abs() > 1e-9 {
                v.vp.touch(f.id, Phase::Moved, x, y, t / 1000.0);
                v.fingers[k].fed = (x, y, t);
                v.fingers[k].out = None;
            }
        }
    }
    v.vp.touch(s.id, s.phase, s.x, s.y, t / 1000.0);
    let p = (s.x, s.y, t);
    // The real samples keep their own times (the finger's velocity).
    let real = (s.x, s.y, s.t);
    match (s.phase, i) {
        (Phase::Began, None) => {
            if v.fingers.len() < FINGERS {
                let mut f = Finger {
                    id: s.id,
                    fed: p,
                    prev: real,
                    last: real,
                    ring: [(0.0, 0.0, 0.0); STILL_SAMPLES],
                    ring_n: 0,
                    out: None,
                    wait_since: None,
                };
                f.remember(real);
                v.fingers.push(f);
            }
        }
        (Phase::Began | Phase::Moved, Some(i)) => {
            let f = &mut v.fingers[i];
            if real.2 > f.last.2 {
                // The wait for this sample was a stall if the finger went on moving meanwhile (a
                // finger at rest sends none: its next sample lies where it rested).
                if let Some(from) = f.wait_since.take() {
                    let gap = (real.2 - f.last.2).max(MIN_SAMPLE_MS);
                    if (real.0 - f.last.0).hypot(real.1 - f.last.1) / gap > MOVING_PX_MS {
                        if let Some(r) = v.rec.as_mut() {
                            r.stalled_since(from);
                        }
                    }
                }
            }
            let f = &mut v.fingers[i];
            if real.2 > f.last.2 {
                f.prev = f.last;
                f.last = real;
                f.remember(real);
            }
            f.fed = p;
        }
        (Phase::Ended | Phase::Cancelled, Some(i)) => {
            v.fingers.remove(i);
        }
        _ => {}
    }
}

/// Every sample due by `upto` into the camera, then, with `resample`, each finger still down
/// placed at `upto` itself: between its last sample and the next (queued) one, or a little past
/// its last when the next is late.
fn process(v: &mut View, upto: f64, resample: bool) {
    while v.queue.front().is_some_and(|s| s.t <= upto) {
        if let Some(s) = v.queue.pop_front() {
            feed(v, s);
        }
    }
    if !resample {
        return;
    }
    for i in 0..v.fingers.len() {
        let f = v.fingers[i];
        if f.fed.2 >= upto {
            continue;
        }
        let next = v.queue.iter().find(|s| s.id == f.id).copied();
        let dt = f.last.2 - f.prev.2;
        // A finger with no sample for long has stopped (iOS sends none for a finger standing
        // still): held where it was.
        let recent = dt >= MIN_SAMPLE_MS && upto - f.last.2 > 0.0 && upto - f.last.2 <= 3.0 * dt;
        let queued = next
            .filter(|n| n.phase == Phase::Moved && n.t > f.last.2)
            .map(|n| (n.x, n.y, n.t));
        let newest = queued.map_or(f.last.2, |q| q.2);
        // Two samples ahead at most (samples reach the tick up to a frame late).
        let tp_fit = upto.min(newest + 2.0 * dt);
        let line = (dt >= MIN_SAMPLE_MS).then(|| f.line_at(FIT_SAMPLES, queued, tp_fit)).flatten();
        // How fast it moves, from the line (two quantized samples alone are noisy: one jump made
        // a slow finger "fast", unguarded).
        let speed = match line {
            Some((_, _, vx, vy)) => vx.hypot(vy),
            None if dt >= MIN_SAMPLE_MS => (f.last.0 - f.prev.0).hypot(f.last.1 - f.prev.1) / dt,
            None => 0.0,
        };
        let w = extrapolation_weight(speed);
        // Fast: between the last sample and the next (queued) one, or a little past the last
        // (two coalesced samples closer than MIN_SAMPLE_MS say little of the speed).
        let fast = match next {
            Some(n) if n.phase == Phase::Moved && n.t > f.fed.2 => {
                let u = ((upto - f.fed.2) / (n.t - f.fed.2)).clamp(0.0, 1.0);
                Some((f.fed.0 + (n.x - f.fed.0) * u, f.fed.1 + (n.y - f.fed.1) * u, upto))
            }
            Some(_) => None,
            None if recent && w > 0.0 => {
                let tp = upto.min(f.last.2 + PREDICT_MAX_MS.min(2.0 * dt));
                (tp > f.fed.2).then(|| {
                    let u = (tp - f.last.2) / dt;
                    (
                        f.last.0 + (f.last.0 - f.prev.0) * u,
                        f.last.1 + (f.last.1 - f.prev.1) * u,
                        tp,
                    )
                })
            }
            None => None,
        };
        // Slow: the fitted line at the frame's time, at most two sampling intervals past the
        // newest sample known (a stop overshoots by no more than a slow finger moves in two
        // intervals, and the line comes back to it as the stopped finger's samples arrive).
        let slow = if w < 1.0 && (recent || queued.is_some()) {
            let from = f.out.unwrap_or((f.fed.0, f.fed.1));
            // Its direction over the longer stretch (the short line can read a slow finger as
            // still), and whether it moves at all.
            let (sx, sy) = f
                .line_at(STILL_SAMPLES, queued, tp_fit)
                .map_or((0.0, 0.0), |(_, _, sx, sy)| (sx, sy));
            let moving = sx.hypot(sy) > STILL_PX_MS;
            line.map(|(x, y, _, _)| {
                // Never back while it moves (a new sample bending the line): held instead. A
                // finger slowing to a stop is followed back to where it stopped.
                if moving && (x - from.0) * sx + (y - from.1) * sy < 0.0 {
                    (from.0, from.1, tp_fit)
                } else {
                    (x, y, tp_fit)
                }
            })
        } else {
            None
        };
        let fitted = slow.is_some();
        let at = match (slow, fast) {
            (Some(s), Some(q)) => Some((
                s.0 + (q.0 - s.0) * w,
                s.1 + (q.1 - s.1) * w,
                s.2.max(q.2),
            )),
            (Some(s), None) => Some(s),
            (None, q) => q,
        };
        if let Some((x, y, t)) = at {
            v.vp.resampled = true;
            v.vp.touch(f.id, Phase::Moved, x, y, t / 1000.0);
            v.vp.resampled = false;
            v.fingers[i].fed = (x, y, t);
            v.fingers[i].out = fitted.then_some((x, y));
        }
    }
}

/// Every finger waiting, now (a read of the camera outside the ticks).
fn flush(v: &mut View) {
    process(v, f64::INFINITY, false);
}

/// The display's best rate (Hz), from the shell.
pub fn set_display_hz(hz: f64) {
    if hz.is_finite() && hz > 0.0 {
        with_view(|v| v.hz = hz);
    }
}

// ------------------------------------------------------------------------------------------------
// The ticks.

fn hist_push(v: &mut View, c: CamRec) {
    v.hist_head = (v.hist_head + 1) % HISTORY;
    v.hist[v.hist_head] = c;
    v.hist_n = (v.hist_n + 1).min(HISTORY);
}

/// The i-th newest camera (0: the newest).
fn hist_get(v: &View, i: usize) -> Option<CamRec> {
    (i < v.hist_n).then(|| v.hist[(v.hist_head + HISTORY - i) % HISTORY])
}

/// The camera at time `t` from the history (linear between ticks).
fn hist_at(v: &View, t: f64) -> Option<CamRec> {
    let newest = hist_get(v, 0)?;
    if t >= newest.t {
        return Some(newest);
    }
    let mut later = newest;
    for i in 1..v.hist_n {
        let c = hist_get(v, i)?;
        if c.t <= t {
            if later.t <= c.t {
                return Some(c);
            }
            let u = (t - c.t) / (later.t - c.t);
            return Some(CamRec {
                seq: if u < 1.0 { c.seq } else { later.seq },
                t,
                x: c.x + (later.x - c.x) * u,
                y: c.y + (later.y - c.y) * u,
                ez: c.ez + (later.ez - c.ez) * u,
            });
        }
        later = c;
    }
    Some(later)
}

/// The last time the camera was `seq` (its newest tick with it), if still in the history: a
/// camera that stood still for a while is as recent as its last tick.
fn hist_seq_time(v: &View, seq: u64) -> Option<f64> {
    for i in 0..v.hist_n {
        let c = hist_get(v, i)?;
        if c.seq == seq {
            return Some(c.t);
        }
        if c.seq < seq {
            return None;
        }
    }
    None
}

/// A gap between display frames longer than this is the app away (background, screen locked),
/// not a slow frame (ms).
const AWAY_MS: f64 = 1000.0;

/// How far the canvas may trail the newest camera to stay with the page's DOM (ms): six of the
/// page's frames (its push, its frame, its reply: two or three when it keeps up), 66 ms at
/// 120 Hz. Further behind (a page stalled by a long frame) it is not waited for.
fn lag_max(v: &View) -> f64 {
    (v.vp.layout().frame_ms * 6.0 + 16.0).clamp(50.0, 120.0)
}

/// The render thread, each display frame: the camera advanced to `t_ms`, the frame's presentation
/// time; where the page's surface is drawn (device px scale and corner), or None when the page
/// places the canvas itself.
pub(crate) fn draw_tick(t_ms: f64) -> Option<(f64, f64, f64)> {
    with_view(|v| {
        if !owned(v) {
            flush(v);
            finish(v, t_ms);
            v.tick_t = t_ms;
            return None;
        }
        // No display frames for a while (the app in the background, the screen locked): a gesture
        // still open ends at its last tick, so it does not take the time away in (a scroll logged
        // 29.6 s long).
        if v.rec.is_some() && v.tick_t > 0.0 && t_ms - v.tick_t > AWAY_MS {
            let last = v.tick_t;
            finish(v, last);
        }
        let resample_lead = if v.hz > 0.0 {
            (1000.0 / v.hz * 0.65).clamp(3.0, 8.0)
        } else {
            RESAMPLE_MS
        };
        // Fingers, momentum and animations all at one time, the resampling's: a fling goes
        // on from where the fingers left the camera, with no extra step at the release. Slow
        // fingers are placed on their fitted line at that time (no delay: `FIT_SAMPLES`).
        process(v, t_ms - resample_lead, true);
        v.vp.tick((t_ms - resample_lead) / 1000.0);
        let c = v.vp.camera().clone();
        let last = hist_get(v, 0);
        if last.is_none_or(|h| h.seq != c.seq) {
            v.moved_at = clock_ms();
        }
        // Moved: its place or zoom changed (a new seq alone may be a flag: the gesture starting,
        // the committed scroll; counted as a move, a gesture's first tick read as held).
        let moved_now = last.is_none_or(|h| h.x != c.x || h.y != c.y || h.ez != c.ez);
        // Every gesture: one finger's scrolls and flings (their glide included) as well as pinches.
        // Until 3.0.8 only two fingers started a record, so no scroll or fling was ever logged.
        if v.vp.gesture() && v.rec.is_none() && v.vp.fingers() >= 1 {
            // The zoom committed when the gesture began (a pinch commits only at its release): the
            // shown one at the first recorded tick had already moved when that tick came late.
            v.rec = Some(GestureRecorder::new(
                t_ms,
                c.zoom,
                v.vp.events,
                v.vp.rebases,
                v.hz,
            ));
            v.rec_pen = (v.pen_up_at.map(|t| (clock_ms() - t).max(0.0).round()), false);
        }
        hist_push(
            v,
            CamRec {
                seq: c.seq,
                t: t_ms,
                x: c.x,
                y: c.y,
                ez: c.ez,
            },
        );
        // The camera to draw: the one the page's DOM shows, unless it is too far behind.
        let busy = v.vp.busy();
        let lag = lag_max(v);
        let shown_t = match v.shown {
            Some((seq, at)) if clock_ms() - at < 1000.0 => {
                if seq == c.seq {
                    Some(t_ms)
                } else {
                    hist_seq_time(v, seq)
                }
            }
            _ => None,
        };
        // How far the DOM trails the newest camera, measured each time it shows a new one and
        // smoothed: the canvas draws the camera that far back, so it moves as evenly as the camera
        // itself (never in the steps of the reports' arrival) and with the DOM. A DOM that stops
        // reporting (a long page frame) is not waited for: the trail is kept and the canvas goes
        // on; one that comes back later raises the trail gradually (no jump either way).
        let dt = (t_ms - v.tick_t).clamp(0.0, 100.0);
        let fresh = v.shown.map(|s| s.0) != v.last_shown;
        v.last_shown = v.shown.map(|s| s.0);
        // A page that does not follow (Layout::follow) is not waited for: the newest camera.
        let follow = v.vp.layout().follow;
        let shown_t = if follow { shown_t } else { None };
        let alone = shown_t.is_some_and(|st| t_ms - st > lag);
        match shown_t {
            Some(st) if fresh => {
                let obs = (t_ms - st).clamp(0.0, lag);
                let alpha = if dt > 0.0 {
                    1.0 - (-dt / 80.0).exp()
                } else {
                    0.25
                };
                v.trail = if v.trail.is_finite() {
                    v.trail + (obs - v.trail) * alpha
                } else {
                    obs
                };
            }
            Some(_) => {}
            None => {
                let alpha = if dt > 0.0 {
                    1.0 - (-dt / 80.0).exp()
                } else {
                    0.25
                };
                v.trail = if v.trail.is_finite() {
                    v.trail * (1.0 - alpha)
                } else {
                    0.0
                };
            }
        }
        let (draw_cam_x, draw_cam_y, draw_cam_ez, draw_cam_t) = {
            let trail = if v.trail.is_finite() { v.trail } else { 0.0 };
            let mut draw_t = t_ms - trail;
            if dt.is_finite() && dt > 0.0 && dt < 100.0 && v.drawn_t.is_finite() {
                // Never back.
                draw_t = draw_t.max(v.drawn_t).min(t_ms);
            }
            if !follow || (!busy && shown_t.is_none_or(|st| st >= t_ms)) {
                draw_t = t_ms;
            }
            let d = hist_at(v, draw_t).unwrap_or(CamRec {
                seq: c.seq,
                t: t_ms,
                x: c.x,
                y: c.y,
                ez: c.ez,
            });
            (d.x, d.y, d.ez, draw_t)
        };
        // The camera moved but the canvas shows what it showed (waiting for the DOM): a refresh
        // repeated while the fingers move.
        let held = moved_now && v.drawn_cam == Some((draw_cam_x, draw_cam_y, draw_cam_ez));
        v.drawn_cam = Some((draw_cam_x, draw_cam_y, draw_cam_ez));
        v.tick_t = t_ms;
        v.drawn_t = draw_cam_t;
        if let Some(r) = v.rec.as_mut() {
            r.tick(t_ms, false);
            r.camera_moved(moved_now);
            r.page(follow, fresh);
            r.camera(c.x, c.y, c.ez);
            r.held(held);
            r.fingers(v.vp.fingers());
            r.placed(t_ms - draw_cam_t, alone);
            if v.vp.gliding() {
                r.glided();
            }
        }
        // The page point under the fingers (the bench's check that it stays there).
        let n = v.vp.fingers();
        let under = match (v.vp.finger_centroid(), n >= 2) {
            (Some((fx, fy)), true) if c.ez > 0.0 => {
                if v.probe.is_none_or(|p| p.2 != n) {
                    v.probe = Some(((fx - c.x) / c.ez, (fy - c.y) / c.ez, n));
                }
                let p = v.probe.unwrap_or_default();
                (c.x + p.0 * c.ez - fx).hypot(c.y + p.1 * c.ez - fy)
            }
            _ => {
                v.probe = None;
                f64::NAN
            }
        };
        let placed =
            v.vp.layout()
                .surface_at(draw_cam_x, draw_cam_y, draw_cam_ez);
        // A moving finger whose newest sample is over three intervals old (`process` holds it
        // still meanwhile) waits from this tick; its next sample tells a stall from a rest.
        let upto = t_ms - resample_lead;
        let tick_i = v.rec.as_ref().map(|r| r.ticks_len().saturating_sub(1));
        for f in v.fingers.iter_mut() {
            let dt = f.last.2 - f.prev.2;
            let speed = if dt >= MIN_SAMPLE_MS {
                (f.last.0 - f.prev.0).hypot(f.last.1 - f.prev.1) / dt
            } else {
                0.0
            };
            let waiting = speed > MOVING_PX_MS && upto - f.last.2 > 3.0 * dt;
            f.wait_since = if waiting { f.wait_since.or(tick_i) } else { None };
        }
        if let Some(tr) = v.trace.as_mut() {
            if tr.len() < TRACE {
                tr.push(TraceRec {
                    t: t_ms,
                    seq: c.seq,
                    x: c.x,
                    y: c.y,
                    ez: c.ez,
                    drawn_t: draw_cam_t,
                    shown: v.shown.map_or(0, |s| s.0),
                    dx: draw_cam_x,
                    dy: draw_cam_y,
                    dez: draw_cam_ez,
                    k: placed.0,
                    sx: placed.1,
                    sy: placed.2,
                    under,
                    ink_paper: f64::NAN,
                    alone,
                    fingers: n,
                });
            }
        }
        if !busy && v.queue.is_empty() {
            finish(v, t_ms);
        }
        Some(placed)
    })
}

/// The tick's frame was drawn; `ink_paper` the largest gap between the papers and the ink as
/// drawn (device px).
/// The tick just done on the render thread (ms): all of it, the camera's step, the uploads, the
/// wait for the canvas's lock; and how its draw was paced (canvas `Pace`).
pub(crate) fn tick_work(total: f64, camera: f64, upload: f64, lock: f64, pace: canvas::host::Pace) {
    with_view(|v| {
        if let Some(r) = v.rec.as_mut() {
            r.work(total, camera, upload);
            r.pace(lock, pace.acquire_ms, pace.gpu_late, pace.drained);
        }
    });
}

/// The display's frame interval (ms): the display link's, else the display's best rate's.
pub(crate) fn frame_ms() -> f64 {
    with_view(|v| {
        if v.link.0 > 0.0 {
            v.link.0
        } else if v.hz > 0.0 {
            1000.0 / v.hz
        } else {
            1000.0 / 60.0
        }
    })
}

/// The zoom of the camera the canvas drew last (the cast's view unit), while Rust owns it.
pub(crate) fn drawn_zoom() -> Option<f64> {
    with_view(|v| if owned(v) { v.drawn_cam.map(|c| c.2).filter(|z| *z > 0.0) } else { None })
}

pub(crate) fn drew(ink_paper: f64) {
    with_view(|v| {
        if let Some(r) = v.rec.as_mut() {
            r.drew();
        }
        if let Some(last) = v.trace.as_mut().and_then(|t| t.last_mut()) {
            last.ink_paper = ink_paper;
        }
    });
}

fn finish(v: &mut View, now_ms: f64) {
    if let Some(r) = v.rec.take() {
        let events = v.vp.events.saturating_sub(r.events0());
        // Filter phantom 1-event pinches: genuine pinches have >= 2 events and >= 2 ticks. A
        // touch that never moved the camera (a tap, a palm, a finger resting) is no gesture
        // either: those were most of `fpsDrops` (drawn 0, worstFps 0).
        if events < 2 || r.ticks_len() < 2 || !r.moved() {
            return;
        }
        v.gestures += 1;
        let mut s = r.finish(
            v.gestures,
            now_ms,
            v.vp.camera().zoom,
            v.vp.events,
            v.vp.rebases,
        );
        s.link_ms = (v.link.0 * 100.0).round() / 100.0;
        s.lead_ms = (v.link.1 * 100.0).round() / 100.0;
        (s.pen_ms, s.pen_stopped) = v.rec_pen;
        v.last = Some(s.clone());
        v.unread.push_back(s);
        while v.unread.len() > 16 {
            v.unread.pop_front();
        }
    }
}

fn camera_value(v: &mut View) -> Value {
    camera_value_with(v, true)
}

/// The camera for the page; `take_log`: the gestures recorded since are handed over (once).
fn camera_value_with(v: &mut View, take_log: bool) -> Value {
    let log: Vec<GestureSummary> = if take_log {
        v.unread.drain(..).collect()
    } else {
        Vec::new()
    };
    // The pages near the view the canvas does not have (in view first): the page sends them
    // (ADR-007). VIEW is held: the canvas service's page lock is a leaf.
    let (missing, gen) = crate::canvas_service::missing();
    v.pushed_missing = gen;
    let (glass, gen) = crate::canvas_service::glass_under();
    v.pushed_under = gen;
    json!({
        "owned": owned(v),
        "camera": v.vp.camera(),
        "view": v.vp.view_state(),
        "page": v.vp.current_sheet(),
        "fingers": v.vp.fingers(),
        "log": log,
        "missing": missing,
        "glass": glass,
    })
}

/// How often a page that does not follow hears of a changing zoom, ms.
const ZOOM_PUSH_MS: f64 = 95.0;
/// How often it hears of a page's edge moving under a glass bar, ms (told ahead: canvas `LABELS_LATE_MS`).
const UNDER_PUSH_MS: f64 = 30.0;

fn poll_ready(v: &View, now_ms: f64) -> Option<(u64, bool)> {
    if !owned(v) && v.unread.is_empty() {
        return None;
    }
    let seq = v.vp.camera().seq;
    let f = v.vp.layout().frame_ms.clamp(4.0, 100.0);
    let gap = f * 0.95;
    let missing_new = crate::canvas_service::missing().1 != v.pushed_missing;
    let under_new = crate::canvas_service::glass_under_gen() != v.pushed_under && now_ms - v.pushed_at >= UNDER_PUSH_MS;
    if (seq == v.pushed_seq && v.unread.is_empty() && !missing_new && !under_new) || now_ms - v.pushed_at < gap {
        return None;
    }
    // A page that does not follow (Layout::follow) hears of the camera once it rests, not on
    // every frame of a gesture (each push is work for the web view's main thread); pages the
    // canvas misses still go to it as they come near.
    // It is told when the camera starts moving (it hides what it shows) and when it rests, and while
    // the zoom changes ten times a second, for the figure in its zoom pill; and when an edge of a page
    // moves under a glass bar (its labels).
    let c = v.vp.camera();
    let active = c.gesture || c.moving;
    let zooms = (c.ez / v.pushed_zoom - 1.0).abs() > 0.004 && now_ms - v.pushed_at >= ZOOM_PUSH_MS;
    if !v.vp.layout().follow && active && v.pushed_active && !missing_new && !zooms && !under_new {
        return None;
    }
    Some((seq, active))
}

/// Whether [`poll`] would return a camera update right now (without advancing state).
pub fn has_push(now_ms: f64) -> bool {
    with_view(|v| poll_ready(v, now_ms).is_some())
}

/// The shells, after each tick: the camera for the page when it changed (and, 2.9.6's camera,
/// once the page's frame interval has passed since the last push), else None. The shells send
/// one at a time (the next once the page has run the last).
pub fn poll(now_ms: f64) -> Option<String> {
    with_view(|v| {
        let (seq, active) = poll_ready(v, now_ms)?;
        v.pushed_active = active;
        v.pushed_seq = seq;
        v.pushed_at = now_ms;
        v.pushed_zoom = v.vp.camera().ez;
        Some(camera_value(v).to_string())
    })
}

/// `canvasStats`' viewport part.
pub fn status() -> Value {
    with_view(|v| {
        json!({
            "owned": owned(v),
            "hz": v.hz,
            "gestures": v.gestures,
            "last": v.last,
            "camera": v.vp.camera(),
            "shown": v.shown.map(|s| s.0),
        })
    })
}

/// A point on the glass (the web view's points when `is_web`, else the page's client px) on the
/// note's surface (surface px, as its ink is stored: types.ts `NoteDocument.pages`), with the zoom.
/// `on_sheet`: None unless it is on one of the pages.
pub(crate) fn surface_point(vx: f64, vy: f64, is_web: bool, on_sheet: bool) -> Option<(f64, f64, f64)> {
    with_view(|v| {
        let lay = v.vp.layout();
        if lay.sheets.is_empty() {
            return None;
        }
        let (wx, wy) = if is_web { (vx, vy) } else { lay.web_of_client(vx, vy) };
        let cam = v.vp.camera();
        // Device px, as the canvas places the surface.
        let (scale, ox, oy) = lay.surface_at(cam.x, cam.y, cam.ez);
        let k = scale.max(1e-6);
        let (x, y) = ((wx * lay.dpr - ox) / k, (wy * lay.dpr - oy) / k);
        let inside = |s: &[f64; 4]| x >= s[0] && x <= s[0] + s[2] && y >= s[1] && y <= s[1] + s[3];
        (!on_sheet || lay.sheets.iter().any(inside)).then(|| (x, y, cam.ez.max(0.1)))
    })
}

/// Where each of the note's sheets begins on its surface (surface px), as the page laid them out.
pub(crate) fn sheet_tops() -> Vec<f64> {
    with_view(|v| v.vp.layout().sheets.iter().map(|s| s[1]).collect())
}

/// Applies a pure-Rust note layout directly (fit width, camera owned by Rust with zero DOM follow).
pub(crate) fn set_native_layout(layout: Layout) -> Value {
    with_view(|v| {
        flush(v);
        v.vp.set_layout(layout);
        v.vp.fit_width(None);
        v.reset_drawn();
        camera_value(v)
    })
}

// ------------------------------------------------------------------------------------------------
// The page's bridge methods.

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Adopt {
    zoom: f64,
    sl: f64,
    st: f64,
    #[serde(default)]
    sub: [f64; 2],
    fit: Option<FitMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayoutReq {
    layout: Layout,
    /// The page's camera as it is: taken when Rust starts owning the note's camera.
    adopt: Option<Adopt>,
}

/// `viewportLayout`: the page's layout (and, taking over, its camera).
pub fn viewport_layout(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: LayoutReq = serde_json::from_str(meta).map_err(|e| format!("viewportLayout: {e}"))?;
    let out = with_view(|v| {
        let was = owned(v);
        flush(v);
        if was && !v.vp.busy() && v.vp.layout().view != req.layout.view {
            v.resized = Some((v.vp.shown_at(), clock_ms()));
        }
        v.vp.set_layout(req.layout);
        if !owned(v) {
            v.held.clear();
            v.contacts.clear();
            v.shown = None;
        }
        if !was {
            v.reset_drawn();
        }
        if let Some(a) = req.adopt {
            if !was || !v.vp.busy() {
                v.vp.adopt(a.zoom, a.sl, a.st, (a.sub[0], a.sub[1]), a.fit);
                v.reset_drawn();
            }
        }
        camera_value(v)
    });
    Ok((out.to_string(), Vec::new()))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum SetReq {
    FitWidth {
        target: Option<[f64; 2]>,
        /// Reached on the spring from what was shown before (a panel opened beside the note).
        #[serde(default)]
        smooth: bool,
    },
    ZoomToRect {
        rect: [f64; 4],
        #[serde(default)]
        smooth: bool,
    },
    Restore {
        view: SavedView,
        target: Option<[f64; 2]>,
        /// The note moving over for a panel beside it.
        #[serde(default)]
        smooth: bool,
    },
    ZoomBy {
        f: f64,
        #[serde(default)]
        smooth: bool,
    },
    ZoomAt {
        f: f64,
        sx: f64,
        sy: f64,
    },
    SetView {
        z: f64,
        anchor: Option<[f64; 4]>,
        floor: Option<f64>,
    },
    Scroll {
        sl: f64,
        st: f64,
        #[serde(default)]
        dsl: f64,
        #[serde(default)]
        dst: f64,
    },
    ScrollTo {
        y: f64,
        #[serde(default)]
        smooth: bool,
    },
    Pull {
        d: f64,
        #[serde(default)]
        animate: bool,
    },
    Stop,
}

/// `viewportSet`: a camera change the page makes (fit to width, a saved view, a page, zooming by
/// the keyboard or the wheel, its own scroll, its own pull). Replies the camera.
pub fn viewport_set(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: SetReq = serde_json::from_str(meta).map_err(|e| format!("viewportSet: {e}"))?;
    let t = clock_ms() / 1000.0;
    let out = with_view(|v| {
        flush(v);
        let vp = &mut v.vp;
        let pair = |a: Option<[f64; 2]>| a.map(|[l, w]| (l, w));
        let reset_drawn = match req {
            SetReq::ScrollTo { smooth, .. } => !smooth,
            SetReq::Pull { animate, .. } => !animate,
            SetReq::FitWidth { smooth, .. } | SetReq::ZoomToRect { smooth, .. } | SetReq::ZoomBy { smooth, .. } | SetReq::Restore { smooth, .. } => {
                !smooth
            }
            _ => true,
        };
        let eased = matches!(
            req,
            SetReq::FitWidth { smooth: true, .. } | SetReq::ZoomToRect { smooth: true, .. } | SetReq::ZoomBy { smooth: true, .. } | SetReq::Restore { smooth: true, .. }
        );
        // What the last frame showed: before a new size of the view, when that has just come.
        let from = v.resized.take().filter(|(_, at)| t * 1000.0 - at < RESIZED_MS).map_or(vp.shown_at(), |(c, _)| c);
        match req {
            SetReq::FitWidth { target, .. } => vp.fit_width(pair(target)),
            SetReq::ZoomToRect { rect, .. } => vp.zoom_to_rect(rect),
            SetReq::Restore { view, target, .. } => vp.restore(view, pair(target)),
            SetReq::ZoomBy { f, .. } => vp.zoom_by(f),
            SetReq::ZoomAt { f, sx, sy } => vp.zoom_at(f, sx, sy),
            SetReq::SetView { z, anchor, floor } => vp.set_view(
                z,
                anchor.map(|[cx, cy, sx, sy]| Anchor { cx, cy, sx, sy }),
                floor.unwrap_or(f64::INFINITY),
            ),
            SetReq::Scroll { sl, st, dsl, dst } => vp.page_scroll(sl, st, dsl, dst),
            SetReq::ScrollTo { y, smooth } => vp.scroll_to(y, smooth, t),
            SetReq::Pull { d, animate } => vp.page_pull(d, animate, t),
            SetReq::Stop => vp.stop(),
        }
        if eased {
            vp.ease_from(from, t);
        }
        if reset_drawn {
            v.reset_drawn();
        }
        camera_value(v)
    });
    Ok((out.to_string(), Vec::new()))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CameraReq {
    /// Leave the gestures' log for the page (an observer: the PC's bench).
    keep: bool,
    /// Add the layout the page sent.
    layout: bool,
}

/// `viewportCamera`: the camera now, and the gestures recorded since the last read.
pub fn viewport_camera(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: CameraReq = serde_json::from_str(meta).unwrap_or_default();
    let out = with_view(|v| {
        // The camera as the last tick placed it (fingers are taken at the ticks' times): the
        // page shows only cameras the canvas has, so it can draw the one the page shows.
        let mut out = camera_value_with(v, !req.keep);
        if req.layout {
            out["layout"] = serde_json::to_value(v.vp.layout()).unwrap_or(Value::Null);
        }
        out
    });
    Ok((out.to_string(), Vec::new()))
}

#[derive(Deserialize)]
struct ShownReq {
    seq: u64,
}

/// `viewportShown`: the camera the page has just put on its DOM (its seq), each page frame it
/// changed. The canvas draws that one (ADR-008).
pub fn viewport_shown(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: ShownReq = serde_json::from_str(meta).map_err(|e| format!("viewportShown: {e}"))?;
    let now = clock_ms();
    with_view(|v| {
        if owned(v) {
            v.shown = Some((req.seq, now));
        }
    });
    Ok(("{}".into(), Vec::new()))
}

#[derive(Deserialize)]
struct TouchReq {
    /// [id, phase, x, y], and optionally t and the contact's radius (web view points; t ms on the
    /// shells' clock), as a shell sends them.
    touches: Vec<Vec<f64>>,
}

/// `viewportTouch`: fingers through the bridge (the PC's stand-in shell, tests).
pub fn viewport_touch(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: TouchReq = serde_json::from_str(meta).map_err(|e| format!("viewportTouch: {e}"))?;
    let taken: Vec<bool> = req
        .touches
        .iter()
        .map(|t| t.len() >= 4 && touch_sized(t[0] as i64, t[1] as i32, t[2], t[3], t.get(4).copied(), t.get(5).copied().unwrap_or(0.0)))
        .collect();
    Ok((json!({ "taken": taken }).to_string(), Vec::new()))
}

#[derive(Deserialize)]
struct PenReq {
    down: bool,
}

#[derive(Deserialize)]
struct RulerReq {
    at: Option<[f64; 4]>,
}

/// `viewportRuler`: where the ruler lies on the screen (Ruler.tsx, as it moves), None once put away.
pub fn viewport_ruler(meta: &str) -> Result<(String, Vec<u8>), String> {
    let r: RulerReq = serde_json::from_str(meta).map_err(|e| e.to_string())?;
    with_view(|v| v.ruler = r.at.filter(|a| a.iter().all(|n| n.is_finite())));
    Ok(("{}".into(), Vec::new()))
}

/// `viewportPen`: the pen down or lifted, as the shells call [`pen`] (the bench's stand-in shell).
/// Replies `{ camera }`: what the shell would give the page first, or null.
pub fn viewport_pen(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: PenReq = serde_json::from_str(meta).map_err(|e| format!("viewportPen: {e}"))?;
    let cam = pen(req.down).and_then(|s| serde_json::from_str::<Value>(&s).ok());
    Ok((json!({ "camera": cam }).to_string(), Vec::new()))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TraceReq {
    /// Start recording (clears), or stop and hand over the ticks.
    start: bool,
}

/// `viewportTrace`: the bench's record of every tick (see [`TraceRec`]).
pub fn viewport_trace(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: TraceReq = serde_json::from_str(meta).unwrap_or_default();
    let out = with_view(|v| {
        if req.start {
            v.trace = Some(Vec::with_capacity(TRACE));
            return json!({ "ticks": [] });
        }
        let ticks: Vec<Value> = v
            .trace
            .take()
            .unwrap_or_default()
            .iter()
            .map(|r| {
                let n = |x: f64| if x.is_finite() { json!(x) } else { Value::Null };
                json!([
                    r.t,
                    r.seq,
                    r.x,
                    r.y,
                    r.ez,
                    r.drawn_t,
                    r.shown,
                    r.dx,
                    r.dy,
                    r.dez,
                    r.k,
                    r.sx,
                    r.sy,
                    n(r.under),
                    n(r.ink_paper),
                    r.alone,
                    r.fingers
                ])
            })
            .collect();
        json!({ "ticks": ticks })
    });
    Ok((out.to_string(), Vec::new()))
}

/// Tests: back to a new camera.
pub fn reset() {
    with_view(|v| v.reset_drawn());
    *view() = None;
}

// ------------------------------------------------------------------------------------------------
// The shells' C ABI (iOS; Android's JNI functions in lib.rs call the same).

/// A finger (see [`touch`]), stamped now. Main thread; returns at once.
#[no_mangle]
pub extern "C" fn opennote_viewport_touch(id: i64, phase: i32, x: f64, y: f64) -> bool {
    std::panic::catch_unwind(|| touch(id, phase, x, y, None)).unwrap_or(false)
}

/// The fingers of one touch event: `n` samples of six doubles each, [id, phase, x, y, t, radius]
/// (web view points, `t` seconds on the shells' clock: `UITouch.timestamp`; the contact's radius,
/// `majorRadius`, 0 where it is not known), in time order, coalesced samples included. Returns how many the camera holds. Main thread; returns at once.
///
/// # Safety
/// `samples` must point to `6 * n` readable doubles (or be null with `n` 0).
#[no_mangle]
pub unsafe extern "C" fn opennote_viewport_touches(samples: *const f64, n: i32) -> i32 {
    if samples.is_null() || n <= 0 {
        return 0;
    }
    // SAFETY: the caller guarantees 6 * n doubles at `samples`.
    let s = unsafe { std::slice::from_raw_parts(samples, n as usize * 6) };
    std::panic::catch_unwind(|| touches(s)).unwrap_or(0)
}

/// [id, phase, x, y, t s, radius] samples (see [`opennote_viewport_touches`]).
pub fn touches(s: &[f64]) -> i32 {
    s.as_chunks::<6>()
        .0
        .iter()
        .map(|c| {
            i32::from(touch_sized(
                c[0] as i64,
                c[1] as i32,
                c[2],
                c[3],
                Some(c[4] * 1000.0),
                c[5],
            ))
        })
        .sum()
}

/// The pen down (`down` true) or lifted (see [`pen`]): the camera for the page to evaluate before
/// the pen's samples, to be freed with `opennote_viewport_free`, or null. Main thread.
#[no_mangle]
pub extern "C" fn opennote_viewport_pen(down: bool) -> *mut std::ffi::c_char {
    std::panic::catch_unwind(|| pen(down))
        .ok()
        .flatten()
        .and_then(|s| std::ffi::CString::new(s).ok())
        .map_or(std::ptr::null_mut(), std::ffi::CString::into_raw)
}

/// The display's best rate (Hz).
#[no_mangle]
pub extern "C" fn opennote_viewport_display_hz(hz: f64) {
    let _ = std::panic::catch_unwind(|| set_display_hz(hz));
}

/// Whether the camera moves (fingers, momentum, an animation) or waits for fingers: the shells
/// ask the display for its best rate then and may relax it otherwise.
#[no_mangle]
pub extern "C" fn opennote_viewport_busy() -> bool {
    std::panic::catch_unwind(busy).unwrap_or(false)
}

pub fn busy() -> bool {
    with_view(|v| {
        owned(v)
            && (v.vp.busy()
                || !v.held.is_empty()
                || !v.queue.is_empty()
                || clock_ms() - v.moved_at < 500.0)
    })
}

/// The display link's interval and how far ahead of its frame's presentation the tick ran
/// (seconds, as the shells read them), for the gestures' record.
#[no_mangle]
pub extern "C" fn opennote_viewport_link(duration: f64, lead: f64) {
    let _ = std::panic::catch_unwind(|| link(duration * 1000.0, lead * 1000.0));
}

pub fn link(duration_ms: f64, lead_ms: f64) {
    if duration_ms.is_finite() && lead_ms.is_finite() {
        with_view(|v| {
            v.link = (duration_ms, lead_ms);
            if let Some(r) = v.rec.as_mut() {
                r.link(duration_ms);
            }
        });
    }
}

/// Whether `opennote_viewport_poll` has an update waiting for the main thread.
#[no_mangle]
pub extern "C" fn opennote_viewport_has_push() -> bool {
    std::panic::catch_unwind(|| has_push(clock_ms())).unwrap_or(false)
}

/// The camera for the page when it is due (see [`poll`]): a C string the caller frees with
/// `opennote_viewport_free`, or null.
#[no_mangle]
pub extern "C" fn opennote_viewport_poll() -> *mut std::ffi::c_char {
    std::panic::catch_unwind(|| poll(clock_ms()))
        .ok()
        .flatten()
        .and_then(|s| std::ffi::CString::new(s).ok())
        .map_or(std::ptr::null_mut(), std::ffi::CString::into_raw)
}

/// Frees what `opennote_viewport_poll` returned.
///
/// # Safety
/// `p` must come from `opennote_viewport_poll` and be freed once.
#[no_mangle]
pub unsafe extern "C" fn opennote_viewport_free(p: *mut std::ffi::c_char) {
    if !p.is_null() {
        drop(std::ffi::CString::from_raw(p));
    }
}

/// The one camera every test that moves it shares.
#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> String {
        json!({
            "layout": { "view": [0, 50, 800, 1000], "content": [800, 6000], "surface": [8, 8],
                        "sheets": [[0, 0, 784, 1100]], "dpr": 2, "frameMs": 8.33, "owned": true },
            "adopt": { "zoom": 1, "sl": 0, "st": 0, "sub": [0, 0], "fit": null }
        })
        .to_string()
    }

    /// A two-finger pan at a constant 600 px/s, samples every 8.33 ms delivered 0-8 ms late,
    /// ticks at 120 Hz: the camera's position from tick to tick.
    fn pan() -> Vec<f64> {
        reset();
        viewport_layout(&layout()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        let mut seed = 7u64;
        let mut jitter = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((seed >> 33) as f64 / (1u64 << 31) as f64) * 8.0
        };
        // Samples: time, y, arrival.
        let samples: Vec<(f64, f64, f64)> = (0..90)
            .map(|i| {
                let t = t0 + i as f64 * period;
                (t, 700.0 - 0.6 * (i as f64 * period), t + jitter())
            })
            .collect();
        let mut ys = Vec::new();
        let mut next = 0;
        for k in 0..80 {
            // The tick runs a frame before its presentation time.
            let present = t0 + 20.0 + k as f64 * period;
            while next < samples.len() && samples[next].2 <= present - period {
                let (t, y, _) = samples[next];
                let phase = if next == 0 { 0 } else { 1 };
                touch(1, phase, 300.0, y + 50.0, Some(t));
                touch(2, phase, 400.0, y + 50.0, Some(t));
                next += 1;
            }
            draw_tick(present);
            with_view(|v| ys.push(v.vp.camera().y));
        }
        ys
    }

    fn worst_second_difference(ys: &[f64]) -> f64 {
        // Once the pan runs (the first few ticks start it).
        ys.windows(3)
            .skip(20)
            .take(40)
            .map(|w| (w[2] - 2.0 * w[1] + w[0]).abs())
            .fold(0.0, f64::max)
    }

    /// A two-finger pan at 120 Hz, the page showing each camera two ticks late and polling every
    /// tick: per tick whether the canvas drew the newest camera, and how many pushes the page got
    /// while the camera moved.
    fn pan_with_page(follow: bool) -> (Vec<bool>, usize) {
        reset();
        let mut l: Value = serde_json::from_str(&layout()).unwrap();
        l["layout"]["follow"] = json!(follow);
        viewport_layout(&l.to_string()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        let (mut newest, mut pushes, mut seqs) = (Vec::new(), 0, Vec::new());
        for k in 0..60 {
            let t = t0 + k as f64 * period;
            let y = 700.0 - 0.6 * (k as f64 * period);
            let phase = if k == 0 { 0 } else { 1 };
            touch(1, phase, 300.0, y + 50.0, Some(t));
            touch(2, phase, 400.0, y + 50.0, Some(t));
            draw_tick(t + period);
            let (seq, same) = with_view(|v| {
                let c = v.vp.camera();
                (c.seq, v.drawn_cam == Some((c.x, c.y, c.ez)))
            });
            seqs.push(seq);
            if k >= 2 {
                viewport_shown(&json!({ "seq": seqs[k - 2] }).to_string()).unwrap();
            }
            if k >= 4 {
                newest.push(same);
            }
            pushes += usize::from(poll(t + period).is_some());
        }
        (newest, pushes)
    }

    /// A two-finger pan, samples every 8.33 ms reaching Rust in bursts of `burst` (a main thread
    /// busy for that many intervals), then the lift and a second at rest: the gesture's record.
    fn pan_in_bursts(burst: usize) -> GestureSummary {
        reset();
        viewport_layout(&layout()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        let mut queued: Vec<(i32, f64, f64)> = Vec::new();
        // The pan, then the glide after the lift until it rests (the record ends then).
        for k in 0..800 {
            let t = t0 + k as f64 * period;
            let phase = if k == 0 { 0 } else if k == 90 { 2 } else { 1 };
            if k <= 90 {
                queued.push((phase, 700.0 - 0.6 * (k as f64 * period), t));
            }
            if queued.len() >= burst || k >= 90 {
                for (phase, y, ts) in queued.drain(..) {
                    touch(1, phase, 300.0, y + 50.0, Some(ts));
                    touch(2, phase, 400.0, y + 50.0, Some(ts));
                }
            }
            draw_tick(t + period);
        }
        with_view(|v| v.last.clone()).expect("a gesture recorded")
    }

    #[test]
    fn late_finger_samples_show_in_the_gesture_record() {
        let _lock = TEST_LOCK.lock().unwrap();
        let on_time = pan_in_bursts(1);
        assert_eq!(on_time.stalled, 0, "{on_time:?}");
        assert!(on_time.moving > 60, "{on_time:?}");
        // Four intervals at a time (33 ms): the camera waits for them, and the record says so.
        let late = pan_in_bursts(4);
        assert!(late.stalled > 5, "{late:?}");
        reset();
    }

    #[test]
    fn a_finger_resting_mid_pan_is_neither_a_stall_nor_a_drop() {
        let _lock = TEST_LOCK.lock().unwrap();
        reset();
        viewport_layout(&layout()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        // 300 ms of pan, 300 ms resting (iOS sends no samples for a finger standing still), 300
        // ms of pan, the lift, then rest until the record ends.
        let mut y = 700.0;
        for k in 0..600 {
            let t = t0 + k as f64 * period;
            let rest = (36..72).contains(&k);
            if k <= 108 && !rest {
                if k > 0 {
                    y -= 5.0;
                }
                let phase = if k == 0 { 0 } else if k == 108 { 2 } else { 1 };
                touch(1, phase, 300.0, y + 50.0, Some(t));
                touch(2, phase, 400.0, y + 50.0, Some(t));
            }
            draw_tick(t + period);
        }
        let s = with_view(|v| v.last.clone()).expect("a gesture recorded");
        assert_eq!(s.stalled, 0, "{s:?}");
        assert!(s.moving > 60, "{s:?}");
        reset();
    }

    #[test]
    fn a_page_that_does_not_follow_is_neither_waited_for_nor_pushed_each_frame() {
        let _lock = TEST_LOCK.lock().unwrap();
        // The page follows (text on it): the canvas draws the camera the page shows, behind.
        let (newest, pushes) = pan_with_page(true);
        assert!(newest.iter().filter(|n| !**n).count() > newest.len() / 2, "{newest:?}");
        assert!(pushes > 40, "{pushes} pushes");
        // It does not: the newest camera every tick, and one push when the camera starts moving.
        let (newest, pushes) = pan_with_page(false);
        assert!(newest.iter().all(|n| *n), "{newest:?}");
        assert!(pushes <= 2, "{pushes} pushes");
        // A pinch: its zoom about ten times a second, for the page's figure, and the last at rest.
        reset();
        let mut l: Value = serde_json::from_str(&layout()).unwrap();
        l["layout"]["follow"] = json!(false);
        viewport_layout(&l.to_string()).unwrap();
        let (t0, period) = (clock_ms() - 900.0, 1000.0 / 120.0);
        let mut zooms = Vec::new();
        for k in 0..150 {
            let t = t0 + k as f64 * period;
            let d = 2.0 * k.min(60) as f64;
            if k <= 60 {
                let phase = if k == 0 { 0 } else if k == 60 { 2 } else { 1 };
                touch(1, phase, 300.0 - d, 600.0, Some(t));
                touch(2, phase, 420.0 + d, 600.0, Some(t));
            }
            draw_tick(t + period);
            if let Some(p) = poll(t + period) {
                let p: Value = serde_json::from_str(&p).unwrap();
                zooms.push(p["camera"]["ez"].as_f64().unwrap());
            }
        }
        let end = with_view(|v| v.vp.camera().ez);
        assert!((5..=12).contains(&zooms.len()) && zooms.windows(2).all(|z| z[1] >= z[0] * 0.999), "{zooms:?}");
        assert_eq!(zooms.last(), Some(&end), "{zooms:?}");
        reset();
    }

    /// Touches recorded on an iPad Pro (tests/data/palm.json: [ms, finger, phase, x, y, radius]), one
    /// finger scrolling: how far the camera went (view px at the zoom shown) and the zoom's change.
    fn replay(landing: &Value) -> (f64, f64) {
        reset();
        let mut l: Value = serde_json::from_str(&layout()).unwrap();
        l["layout"]["view"] = json!([0, 0, 1032, 1376]);
        l["layout"]["content"] = json!([1032, 6000]);
        l["layout"]["follow"] = json!(false);
        l["layout"]["single"] = json!(true);
        l["adopt"] = json!({ "zoom": 2, "sl": 500, "st": 2000, "sub": [0, 0], "fit": null });
        viewport_layout(&l.to_string()).unwrap();
        let cam = || with_view(|v| (v.vp.camera().x, v.vp.camera().y, v.vp.camera().ez));
        let start = cam();
        let t0 = clock_ms() - 900.0;
        let touches: Vec<Vec<f64>> = serde_json::from_value(landing["touches"].clone()).unwrap();
        let (mut next, mut k, mut far, mut zoom) = (0, 0, 0f64, 0f64);
        while next < touches.len() || k * 8 < touches.last().unwrap()[0] as usize + 200 {
            let now = k as f64 * 8.0;
            while next < touches.len() && touches[next][0] <= now {
                let s = &touches[next];
                touch_sized(s[1] as i64, s[2] as i32, s[3], s[4], Some(t0 + s[0]), s[5]);
                next += 1;
            }
            draw_tick(t0 + now + 8.0);
            let c = cam();
            far = far.max((c.0 - start.0).hypot(c.1 - start.1));
            zoom = zoom.max((c.2 / start.2 - 1.0).abs());
            k += 1;
        }
        (far, zoom)
    }

    #[test]
    fn a_hand_resting_to_write_leaves_the_page_still_and_fingers_move_it() {
        let _lock = TEST_LOCK.lock().unwrap();
        let rec: Value = serde_json::from_str(include_str!("../tests/data/palm.json")).unwrap();
        let run = |kind: &str| -> Vec<(f64, f64, f64)> {
            rec[kind].as_array().unwrap().iter().map(|g| {
                let (far, zoom) = replay(g);
                (g["at"].as_f64().unwrap(), far, zoom)
            }).collect()
        };
        let palm = run("palm");
        let fingers = run("finger");
        reset();
        assert!(fingers.iter().all(|f| f.1 > 60.0), "fingers that did not move the page: {fingers:?}");
        let moved: Vec<_> = palm.iter().filter(|p| p.1 > 0.0 || p.2 > 0.0).collect();
        assert!(moved.is_empty(), "{} of {} landings moved the page: {moved:?}", moved.len(), palm.len());
    }

    #[test]
    fn a_palm_stops_a_glide_leaves_the_other_hands_finger_and_a_flat_thumb_scrolls() {
        let _lock = TEST_LOCK.lock().unwrap();
        let period = 1000.0 / 120.0;
        let y = || with_view(|v| v.vp.camera().y);
        let start = || {
            reset();
            let mut l: Value = serde_json::from_str(&layout()).unwrap();
            l["layout"]["follow"] = json!(false);
            l["layout"]["single"] = json!(true);
            viewport_layout(&l.to_string()).unwrap();
            clock_ms() - 900.0
        };
        // One finger of radius `r` going up `n` samples at 8 px each, from sample `from` on.
        let drag = |t0: f64, r: f64, from: usize, n: usize| {
            for i in from..from + n {
                let t = t0 + i as f64 * period;
                touch_sized(1, i32::from(i > 0), 300.0, 900.0 - 8.0 * i as f64, Some(t), r);
                draw_tick(t + period);
            }
        };
        // A fling: the hand landing stops it, and moves nothing itself.
        let t0 = start();
        drag(t0, 20.0, 0, 20);
        let mut t = t0 + 20.0 * period;
        touch_sized(1, 2, 300.0, 748.0, Some(t), 20.0);
        draw_tick(t + period);
        assert!(with_view(|v| v.vp.moving()), "no glide to stop");
        assert!(!touch_sized(2, 0, 700.0, 600.0, Some(t + period), 83.0));
        let at = y();
        for i in 2..30 {
            t += period;
            touch_sized(2, 1, 700.0 + i as f64, 600.0, Some(t), 83.0);
            draw_tick(t + period);
        }
        assert_eq!(y(), at, "the page went on under the hand");
        // A finger scrolling when the hand lands beside it goes on.
        let t0 = start();
        drag(t0, 20.0, 0, 20);
        let at = y();
        assert!(!touch_sized(2, 0, 700.0, 600.0, Some(t0 + 20.0 * period), 94.0));
        drag(t0, 20.0, 20, 20);
        assert!(at - y() > 140.0, "the other hand's scroll stopped: {}", at - y());
        // A flat thumb alone scrolls once down longer than any palm iOS let through, without a jump.
        let t0 = start();
        drag(t0, 52.0, 0, 24);
        assert_eq!(y(), 0.0, "taken before it could be told from a palm");
        drag(t0, 52.0, 24, 36);
        assert!((-300.0..-240.0).contains(&y()), "{}", y());
        reset();
    }

    #[test]
    fn a_finger_on_a_handle_leaves_the_note_still_until_another_moves_it() {
        let _lock = TEST_LOCK.lock().unwrap();
        let period = 1000.0 / 120.0;
        let y = || with_view(|v| v.vp.camera().y);
        // A handle about (300, 700) of the web view, one finger scrolling the note or not.
        let start = |single: bool| {
            reset();
            let mut l: Value = serde_json::from_str(&layout()).unwrap();
            l["layout"]["follow"] = json!(false);
            l["layout"]["single"] = json!(single);
            viewport_layout(&l.to_string()).unwrap();
            let (cx, cy) = with_view(|v| {
                let (c, view) = (v.vp.camera(), v.vp.layout().view);
                ((300.0 - view[0] - c.x) / c.ez, (700.0 - view[1] - c.y) / c.ez)
            });
            l["layout"]["grips"] = json!([[cx - 18.0, cy - 18.0, 36.0, 36.0]]);
            l["layout"]["gripLine"] = json!([cx, cy, cx + 300.0, cy + 300.0, 12.0]);
            viewport_layout(&l.to_string()).unwrap();
            clock_ms() - 900.0
        };
        let drag = |id: i64, t0: f64, from: (f64, f64), k: usize, n: usize| {
            for i in 0..n {
                let t = t0 + (k + i) as f64 * period;
                touch(id, i32::from(i > 0), from.0, from.1 - 6.0 * i as f64, Some(t));
                draw_tick(t + period);
            }
        };
        let t0 = start(true);
        drag(1, t0, (300.0, 700.0), 0, 20);
        assert_eq!(y(), 0.0, "the note moved under a finger dragging a handle");
        // Another finger on the note scrolls it alone; the first, still down, no longer counts.
        drag(2, t0, (600.0, 700.0), 20, 20);
        let at = y();
        assert!((-116.0..-100.0).contains(&at), "{at}");
        assert_eq!(with_view(|v| v.held.clone()), [2]);
        // Beside the line's own reach, in the box around it, the note scrolls.
        let t0 = start(true);
        drag(1, t0, (450.0, 760.0), 0, 20);
        assert!(y() < -90.0, "{}", y());
        // Where one finger draws, the two move the note together.
        let t0 = start(false);
        drag(1, t0, (300.0, 700.0), 0, 10);
        for i in 0..20 {
            let t = t0 + (10 + i) as f64 * period;
            touch(2, i32::from(i > 0), 500.0, 646.0 - 6.0 * i as f64, Some(t));
            touch(1, 1, 300.0, 646.0 - 6.0 * i as f64, Some(t));
            draw_tick(t + period);
        }
        assert!((-116.0..-90.0).contains(&y()), "{}", y());
        // The ruler: its fingers are not the note's, one or two of them. Another on the note
        // scrolls it alone.
        let held = || with_view(|v| v.held.clone());
        let ruled = |single: bool| {
            let t0 = start(single);
            viewport_ruler(r#"{"at":[400,400,45,92]}"#).unwrap();
            t0
        };
        let t0 = ruled(true);
        assert!(!touch(1, 0, 500.0, 500.0, Some(t0)));
        assert!(!touch(2, 0, 300.0, 300.0, Some(t0 + 20.0)));
        assert!(touch(3, 0, 500.0, 300.0, Some(t0 + 400.0)));
        assert_eq!(held(), [3]);
        // The note already being moved: a finger landing on the ruler is the pinch's second.
        let t0 = ruled(true);
        assert!(touch(1, 0, 500.0, 300.0, Some(t0)));
        assert!(touch(2, 0, 500.0, 500.0, Some(t0 + 400.0)));
        // Both landing together, one of them on the ruler: a pinch too.
        let t0 = ruled(true);
        assert!(!touch(1, 0, 500.0, 500.0, Some(t0)));
        assert!(touch(2, 0, 500.0, 300.0, Some(t0 + 30.0)));
        assert_eq!(held(), [1, 2]);
        // Where fingers write, one writes along the ruler another holds.
        let t0 = ruled(false);
        assert!(!touch(1, 0, 500.0, 500.0, Some(t0)));
        assert!(touch(2, 0, 500.0, 300.0, Some(t0 + 400.0)));
        assert_eq!(held(), [2]);
        // And one takes the ruler while another writes.
        let t0 = ruled(false);
        assert!(touch(1, 0, 500.0, 300.0, Some(t0)));
        assert!(!touch(2, 0, 500.0, 500.0, Some(t0 + 400.0)));
        viewport_ruler(r#"{"at":null}"#).unwrap();
        reset();
    }

    #[test]
    fn the_pen_pins_a_moving_camera_and_the_page_hears_of_it_first() {
        let _lock = TEST_LOCK.lock().unwrap();
        reset();
        let mut l: Value = serde_json::from_str(&layout()).unwrap();
        l["layout"]["follow"] = json!(false);
        // Stylus only: one finger scrolls (where a palm is taken for a scroll).
        l["layout"]["single"] = json!(true);
        viewport_layout(&l.to_string()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        let mut k = 0;
        let step = |k: usize, fingers: bool| {
            let t = t0 + k as f64 * period;
            if fingers {
                let y = 700.0 - 0.6 * (k as f64 * period);
                let phase = if k == 0 { 0 } else { 1 };
                touch(1, phase, 300.0, y + 50.0, Some(t));
                touch(2, phase, 400.0, y + 50.0, Some(t));
            }
            draw_tick(t + period);
            poll(t + period);
        };
        while k < 30 {
            step(k, true);
            k += 1;
        }
        let shown = with_view(|v| {
            let c = v.vp.camera();
            (c.x, c.y, c.ez)
        });
        // The pen lands: the camera, at rest where it showed, for the page at once.
        let cam: Value = serde_json::from_str(&pen(true).expect("the camera for the page")).unwrap();
        assert_eq!(cam["camera"]["moving"], json!(false));
        assert_eq!(cam["camera"]["gesture"], json!(false));
        assert_eq!((cam["camera"]["y"].as_f64().unwrap()), shown.1);
        // The fingers go on (a palm), then a new one lands: the camera stays.
        while k < 90 {
            step(k, true);
            k += 1;
        }
        assert!(!touch(3, 0, 300.0, 500.0, None), "a finger taken while the pen is down");
        let after = with_view(|v| {
            let c = v.vp.camera();
            (c.x, c.y, c.ez)
        });
        assert_eq!(after, shown);
        // The pinch's record says the pen stopped it; no pen had lifted before it.
        let rec = with_view(|v| v.last.clone()).expect("the pinch recorded");
        assert!(rec.pen_stopped, "penStopped");
        assert_eq!(rec.pen_ms, None);
        assert!(pen(false).is_none());
        // A finger scrolling after the lift: its record says how soon after the lift it began.
        let mut t = clock_ms();
        assert!(touch(3, 0, 300.0, 500.0, Some(t)), "a finger after the lift");
        for i in 1..=20 {
            t += period;
            touch(3, 1, 300.0, 500.0 - 4.0 * i as f64, Some(t));
            draw_tick(t + period);
        }
        touch(3, 2, 300.0, 420.0, Some(t));
        for _ in 0..2000 {
            t += period;
            draw_tick(t);
            if !with_view(|v| v.vp.gesture() || v.vp.moving()) {
                break;
            }
        }
        draw_tick(t + period);
        let rec = with_view(|v| v.last.clone()).expect("the scroll recorded");
        assert_eq!(rec.fingers, 1);
        assert!(!rec.pen_stopped);
        let ms = rec.pen_ms.expect("penMs after a lift");
        assert!((0.0..1000.0).contains(&ms), "penMs {ms}");
        // A pen at rest changes nothing and sends nothing.
        assert!(pen(true).is_none());
        pen(false);
        reset();
    }

    #[test]
    fn resampled_fingers_pan_evenly_despite_late_delivery() {
        let _lock = TEST_LOCK.lock().unwrap();
        let ys = pan();
        let new = worst_second_difference(&ys);
        assert!(new < 0.05, "resampled: worst second difference {new}");
    }

    /// A slow two-finger pan as an iPad gives it: 120 Hz touches (hardware times jittered by
    /// +-1.5 ms, positions with +-`noise` px of their own) delivered 0-8 ms late, ticks at 120 Hz.
    /// Per tick: the camera's y and where the finger really was at the camera's time.
    fn slow_pan_120hz(speed: f64, noise: f64) -> Vec<(f64, f64)> {
        reset();
        viewport_layout(&layout()).unwrap();
        let t0 = clock_ms() - 900.0;
        let period = 1000.0 / 120.0;
        let mut seed = 11u64;
        let mut rnd = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as f64 / (1u64 << 31) as f64
        };
        let finger = |t: f64| 700.0 - speed * (t - t0);
        let samples: Vec<(f64, f64, f64)> = (0..100)
            .map(|i| {
                let t = t0 + 3.1 + i as f64 * period + (rnd() - 0.5) * 3.0;
                let n = (rnd() - 0.5) * 2.0 * noise;
                (t, finger(t) + n, t + rnd() * 8.0)
            })
            .collect();
        let lead = RESAMPLE_MS;
        let mut out = Vec::new();
        let mut next = 0;
        for k in 0..90 {
            let present = t0 + 20.0 + k as f64 * period;
            while next < samples.len() && samples[next].2 <= present - period {
                let (t, y, _) = samples[next];
                let phase = if next == 0 { 0 } else { 1 };
                touch(1, phase, 300.0, y + 50.0, Some(t));
                touch(2, phase, 400.0, y + 50.0, Some(t));
                next += 1;
            }
            draw_tick(present);
            let y = with_view(|v| v.vp.camera().y);
            out.push((y, finger(present - lead)));
        }
        out
    }

    #[test]
    fn a_slow_pan_on_120hz_touches_steps_evenly_without_lag() {
        let _lock = TEST_LOCK.lock().unwrap();
        // Per speed (px/ms): the most the per-frame steps may spread (standard deviation, px).
        // 2.9.13's resampling (slow fingers held between samples, two-sample extrapolation) on
        // the same input: 0.052 (and a step backwards), 0.124, 0.111, 0.156.
        for (speed, spread) in [(0.01, 0.045), (0.03, 0.06), (0.08, 0.095), (0.15, 0.15)] {
            let run = slow_pan_120hz(speed, 0.05);
            let (y0, f0) = run[20];
            let steps: Vec<f64> = (21..80).map(|i| run[i].0 - run[i - 1].0).collect();
            let mean = steps.iter().sum::<f64>() / steps.len() as f64;
            // Moving up the screen: never a step back.
            for (i, d) in steps.iter().enumerate() {
                assert!(*d <= 1e-6, "{speed} px/ms: step back at {}: {d}", i + 21);
            }
            let sd = (steps.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / steps.len() as f64).sqrt();
            assert!(sd <= spread, "{speed} px/ms: steps spread {sd} px (mean {mean})");
            // No lag: the camera moved as far as the finger had by the camera's time.
            let lag = (21..80).map(|i| (run[i].0 - y0) - (run[i].1 - f0)).sum::<f64>() / 59.0;
            assert!(lag.abs() < 0.1, "{speed} px/ms: lag {lag} px");
        }
    }

    #[test]
    fn micro_movement_pan_is_subpixel_smooth() {
        let _lock = TEST_LOCK.lock().unwrap();
        reset();
        viewport_layout(&layout()).unwrap();
        let t0 = clock_ms() - 900.0;
        let period = 1000.0 / 120.0; // ~8.333 ms

        // Super-slow two-finger pan at 18 px/s (0.15 px/frame at 120 Hz)
        // Hardware touch samples arrive every ~28 ms quantized to 0.5 px steps.
        let mut touch_samples = Vec::new();
        let mut cur_t = t0;
        let stop_t = t0 + 720.0;
        while cur_t <= stop_t {
            let elapsed_ms = cur_t - t0;
            let continuous_y = 700.0 - (18.0 * elapsed_ms / 1000.0);
            let quantized_y = (continuous_y * 2.0).round() / 2.0;
            touch_samples.push((cur_t, quantized_y));
            cur_t += 28.0;
        }

        let mut ys = Vec::new();
        let mut sample_idx = 0;
        for k in 0..120 {
            let present = t0 + 20.0 + k as f64 * period;
            while sample_idx < touch_samples.len()
                && touch_samples[sample_idx].0 <= present - period
            {
                let (t, y) = touch_samples[sample_idx];
                let phase = if sample_idx == 0 { 0 } else { 1 };
                touch(1, phase, 300.0, y + 50.0, Some(t));
                touch(2, phase, 400.0, y + 50.0, Some(t));
                sample_idx += 1;
            }
            draw_tick(present);
            let cam_y = with_view(|v| v.drawn_cam.map(|c| c.1).unwrap_or(v.vp.camera().y));
            ys.push(cam_y);
        }

        // 1. Zero backward reversals (dy never flips sign during steady slow forward motion)
        for i in 10..80 {
            let dy = ys[i] - ys[i - 1];
            assert!(
                dy <= 1e-4,
                "backward reversal at frame {i}: step={dy} (prev={}, curr={})",
                ys[i - 1],
                ys[i]
            );
        }

        // 2. Max single-frame velocity spike < 2.0x mean step
        let delta_total = (ys[80] - ys[20]).abs();
        let mean_step = delta_total / 60.0;
        assert!(
            mean_step > 0.05,
            "mean step should be non-trivial: {mean_step}"
        );
        for i in 20..80 {
            let step = (ys[i] - ys[i - 1]).abs();
            assert!(
                step < 2.0 * mean_step,
                "velocity spike at frame {i}: step={step}, mean={mean_step}"
            );
        }

        // 3. Continuous non-zero sub-pixel progression on > 90% of frames during slow move
        let moving_frames = (20..80)
            .filter(|&i| (ys[i] - ys[i - 1]).abs() >= 0.03)
            .count();
        let ratio = moving_frames as f64 / 60.0;
        assert!(
            ratio > 0.90,
            "continuous progression on {moving_frames}/60 frames ({:.1}%)",
            ratio * 100.0
        );

        // 4. Final resting position converges within < 0.05 px of true finger position
        let final_raw_cam = with_view(|v| v.vp.camera().y);
        let final_filtered = *ys.last().unwrap();
        assert!(
            (final_filtered - final_raw_cam).abs() < 0.05,
            "final position did not converge: filtered={final_filtered}, target={final_raw_cam}"
        );
    }

    #[test]
    fn the_history_gives_the_camera_at_a_time() {
        let _lock = TEST_LOCK.lock().unwrap();
        reset();
        with_view(|v| {
            for i in 0..5 {
                hist_push(
                    v,
                    CamRec {
                        seq: i,
                        t: i as f64 * 10.0,
                        x: i as f64 * 2.0,
                        y: 0.0,
                        ez: 1.0,
                    },
                );
            }
            let c = hist_at(v, 25.0).unwrap();
            assert!((c.x - 5.0).abs() < 1e-12, "{c:?}");
            assert_eq!(hist_seq_time(v, 3), Some(30.0));
            assert_eq!(hist_at(v, 99.0).unwrap().seq, 4);
        });
    }

    #[test]
    fn a_page_that_does_not_follow_holds_no_frame() {
        let _lock = TEST_LOCK.lock().unwrap();
        reset();
        let mut l: Value = serde_json::from_str(&layout()).unwrap();
        l["layout"]["follow"] = json!(false);
        viewport_layout(&l.to_string()).unwrap();
        let t0 = clock_ms() - 800.0;
        let period = 1000.0 / 120.0;
        // Fingers down and still for 50 ms (the gesture starts: flags change, nothing moves),
        // then a pan, the lift, and rest until the record ends.
        for k in 0..400 {
            let t = t0 + k as f64 * period;
            if k <= 60 {
                // A pinch: one finger, then the second, still a moment, then spreading.
                let d = if k < 6 { 0.0 } else { 2.0 * (k - 6) as f64 };
                let end = k == 60;
                touch(1, if k == 0 { 0 } else if end { 2 } else { 1 }, 300.0 - d, 600.0, Some(t));
                if k >= 3 {
                    touch(2, if k == 3 { 0 } else if end { 2 } else { 1 }, 400.0 + d, 600.0, Some(t));
                }
            }
            draw_tick(t + period);
        }
        let s = with_view(|v| v.last.clone()).expect("a gesture recorded");
        assert!(!s.follow, "{s:?}");
        assert_eq!((s.held, s.held_start), (0, 0), "{s:?}");
        assert!(s.moving > 40, "{s:?}");
        reset();
    }
}
