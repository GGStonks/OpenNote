//! Each gesture's frames (docs/rust-native-canvas.md N5): from the second finger down until the
//! camera rests (fingers up, momentum and the pull's release done), the render thread's ticks
//! and the frames it drew. Summarised for the crash report's `pinch` entry (`gl: 'rust'`, as
//! useViewport's logPinch), with the display's best rate beside the rate achieved.

use serde::Serialize;

/// A gesture's frames as the crash report shows them.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GestureSummary {
    /// Counts the gestures of the run.
    pub id: u64,
    /// From the second finger to rest.
    pub ms: f64,
    /// Display ticks (intervals measured) and frames the canvas drew in them.
    pub frames: usize,
    pub drawn: u64,
    /// Ticks per second achieved, and the display's best rate.
    pub fps: f64,
    pub hz: f64,
    /// Tick intervals (ms): median, 95th percentile, longest; intervals over 1.5 frames of the
    /// display's best rate.
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
    pub slow: usize,
    /// Finger events, rebases, the zoom at the start and at rest, whether it glided.
    pub events: u64,
    pub rebases: u64,
    pub z0: f64,
    pub z: f64,
    pub glide: bool,
    /// How far behind the newest camera the drawn one was (ms of camera time: the page's DOM
    /// latency the canvas matches), p50 and max, and the ticks the canvas went on alone because
    /// the page's DOM had fallen further behind (docs/rust-native-canvas.md, "One piece").
    pub trail_p50: f64,
    pub trail_max: f64,
    pub alone: usize,
    /// The display link as the shell last saw it: its interval, and how far ahead of the frame's
    /// presentation the tick ran (ms; 0 when the shell does not say).
    pub link_ms: f64,
    pub lead_ms: f64,
    /// Where the render thread's ticks went (ms): the whole tick (camera, uploads, the draw and
    /// its wait for a drawable), p95 and longest; the camera's own step (its lock included) and
    /// the scene uploads, longest. A tick over a frame misses the display's next refresh.
    pub work_p95: f64,
    pub work_max: f64,
    pub camera_max: f64,
    pub upload_max: f64,
    /// The longest wait for a drawable (ms; the display's, not the CPU's), the ticks skipped
    /// because the GPU had not finished the previous frame (`gpuLate`) or to drain frames queued
    /// ahead of the display (`drained`), and the longest display-link interval seen (`linkMax`:
    /// over `linkMs` the display ran slower than asked).
    pub acquire_max: f64,
    pub gpu_late: u64,
    pub drained: u64,
    pub link_max: f64,
    /// The longest wait for the canvas's lock (ms; held by the page's calls).
    pub lock_max: f64,
    /// Frames the canvas drew per second (`drawn` over the gesture's time): `fps` is the display
    /// link's ticks, drawn or not.
    pub drawn_fps: f64,
    /// Ticks where the camera moved but the canvas's camera did not (it waits for the page's DOM,
    /// ADR-008): a refresh shown twice while the fingers move. The other ticks not `drawn` had
    /// nothing new (fingers down before a pinch engages, the end of a glide).
    pub held: u64,
    /// Where the gesture's frames dropped: the frames drawn per second over its first 200 ms
    /// (`startFps`) and over its worst 100 ms of movement (`worstFps`, `worstAt` ms into it:
    /// windows where the camera moved or a moving finger's samples were late on at least four
    /// ticks in five, the rate over those ticks' time; a finger resting mid-gesture is not a
    /// drop, and a gesture with no such window has none, `null`); how long the
    /// display link took to reach the display's best rate (`rampMs`: 0 when it was there from the
    /// start); ticks in the first 200 ms where the canvas waited for the page (`heldStart`).
    /// "Everything at 60 fps as a movement starts" shows as a low `startFps` with a long `rampMs`
    /// (the display link) or many `heldStart` (the page's DOM).
    pub start_fps: f64,
    pub worst_fps: Option<f64>,
    pub worst_at: f64,
    pub ramp_ms: f64,
    pub held_start: u64,
    /// The most fingers down at once: 1 a scroll or a fling, 2 a pinch.
    pub fingers: usize,
    /// Ticks where the newest camera moved (`moving`), and the share of them the canvas drew
    /// (`movingDrawnPct`): the frames that matter. A tick where the camera stood still has nothing
    /// to draw; one where it moved and nothing was drawn is a refresh shown twice.
    pub moving: u64,
    pub moving_drawn_pct: f64,
    /// Ticks where a moving finger's newest sample was over three sampling intervals old and the
    /// samples that came next showed it had gone on moving (over 0.06 px/ms): the camera held it
    /// still meanwhile (samples reach Rust through the main thread). A finger at rest sends none
    /// and is not counted. `arriveP50` / `arriveMax`: how long the fingers' samples took from
    /// their own time to Rust (ms).
    pub stalled: u64,
    pub arrive_p50: f64,
    pub arrive_max: f64,
    /// Whether the page followed the camera at any tick (Layout `follow`: it shows something the
    /// canvas does not draw, so the canvas waits for its DOM), and the DOM cameras it reported per
    /// second meanwhile (`pageFps`: its own frame rate in the gesture; 0 when it did not follow).
    pub follow: bool,
    pub page_fps: f64,
    /// The waits for a drawable over the ticks that drew (ms): median (`acquireP50`), and the
    /// ticks that waited over half a display frame (`acquireSlow`). A gesture whose every frame
    /// waited (the system taking the canvas's frames at 60 Hz or less) shows a high median and
    /// `acquireSlow` near `drawn`; a single stall shows only in `acquireMax`.
    pub acquire_p50: f64,
    pub acquire_slow: u64,
    /// The pen and the gesture (set by the service): ms from the pen's last lift to the gesture's
    /// start (`penMs`, null when no pen has touched this run), and whether the pen's touch stopped
    /// it (`penStopped`, `Viewport::pen`). A one-finger scroll starting soon after a lift and
    /// stopped by the pen is a palm taken for a scroll.
    pub pen_ms: Option<f64>,
    pub pen_stopped: bool,
}

/// One gesture being recorded.
#[derive(Clone, Debug)]
pub struct GestureRecorder {
    start: f64,
    ticks: Vec<f64>,
    /// Each tick: drawn, held, the display link's interval then (ms), active (the camera moved,
    /// or a moving finger's samples were late).
    per_tick: Vec<(bool, bool, f64, bool)>,
    cur_link: f64,
    max_fingers: usize,
    drawn: u64,
    z0: f64,
    events0: u64,
    rebases0: u64,
    glide: bool,
    hz: f64,
    trail: Vec<f64>,
    alone: usize,
    work: Vec<f64>,
    camera_max: f64,
    upload_max: f64,
    acquire_max: f64,
    gpu_late: u64,
    drained: u64,
    link_max: f64,
    lock_max: f64,
    held: u64,
    /// Ticks the newest camera moved, and those of them the canvas drew.
    moving: u64,
    moving_drawn: u64,
    moved_now: bool,
    stalled: u64,
    arrive: Vec<f64>,
    follow: bool,
    page_frames: u64,
    acquire: Vec<f64>,
    acquire_slow: u64,
    /// The camera at the first tick (content corner in view px, scale) and whether it has since
    /// moved past `MOVE_SLOP` (`moved`).
    from: Option<(f64, f64, f64)>,
    moved: bool,
}

/// A gesture whose camera moved less than this (view px; the zoom by less than this over the
/// view's ~1000 px) was a touch, not a scroll or a pinch: it is not recorded.
pub const MOVE_SLOP: f64 = 3.0;

impl GestureRecorder {
    /// Starts at `t_ms`, the zoom then `z0`; `events` / `rebases`: the viewport's counters now;
    /// `hz`: the display's best rate (0 when the shell did not say).
    pub fn new(t_ms: f64, z0: f64, events: u64, rebases: u64, hz: f64) -> Self {
        GestureRecorder {
            start: t_ms,
            // Sized for a long gesture at 120 Hz: no allocation on the render thread's ticks.
            ticks: Vec::with_capacity(4096),
            per_tick: Vec::with_capacity(4096),
            cur_link: 0.0,
            max_fingers: 0,
            drawn: 0,
            z0,
            events0: events,
            rebases0: rebases,
            glide: false,
            hz,
            trail: Vec::with_capacity(4096),
            alone: 0,
            work: Vec::with_capacity(4096),
            camera_max: 0.0,
            upload_max: 0.0,
            acquire_max: 0.0,
            gpu_late: 0,
            drained: 0,
            link_max: 0.0,
            lock_max: 0.0,
            held: 0,
            moving: 0,
            moving_drawn: 0,
            moved_now: false,
            stalled: 0,
            arrive: Vec::with_capacity(4096),
            follow: false,
            page_frames: 0,
            acquire: Vec::with_capacity(4096),
            acquire_slow: 0,
            from: None,
            moved: false,
        }
    }

    /// The camera moved this tick but the canvas's did not.
    pub fn held(&mut self, held: bool) {
        self.held += u64::from(held);
        if let Some(t) = self.per_tick.last_mut() {
            t.1 |= held;
        }
    }

    /// What the tick drew: `trail_ms` behind the newest camera, `alone` when the page's DOM was
    /// too far behind to be followed.
    pub fn placed(&mut self, trail_ms: f64, alone: bool) {
        if trail_ms.is_finite() {
            self.trail.push(trail_ms.max(0.0));
        }
        self.alone += usize::from(alone);
    }

    /// A display tick at `t_ms`; `drawn`: the canvas drew a frame in it.
    pub fn tick(&mut self, t_ms: f64, drawn: bool) {
        self.ticks.push(t_ms);
        self.per_tick.push((drawn, false, self.cur_link, false));
        if drawn {
            self.drawn += 1;
        }
    }

    /// The last tick's time on the render thread (ms): all of it, the camera's step, the uploads.
    pub fn work(&mut self, total: f64, camera: f64, upload: f64) {
        if total.is_finite() {
            self.work.push(total.max(0.0));
        }
        self.camera_max = self.camera_max.max(camera);
        self.upload_max = self.upload_max.max(upload);
    }

    /// How the tick's draw was paced: its wait for the canvas's lock and for a drawable (ms),
    /// skipped because the GPU was still on the previous frame, skipped to drain the display's
    /// queue.
    pub fn pace(&mut self, lock_ms: f64, acquire_ms: f64, gpu_late: bool, drained: bool) {
        if lock_ms.is_finite() {
            self.lock_max = self.lock_max.max(lock_ms);
        }
        if acquire_ms.is_finite() {
            self.acquire_max = self.acquire_max.max(acquire_ms);
            // 0: the tick asked for no drawable (nothing to draw, or skipped).
            if acquire_ms > 0.0 {
                self.acquire.push(acquire_ms);
                let frame = if self.cur_link > 0.0 {
                    self.cur_link
                } else if self.hz > 0.0 {
                    1000.0 / self.hz
                } else {
                    1000.0 / 60.0
                };
                self.acquire_slow += u64::from(acquire_ms > frame / 2.0);
            }
        }
        self.gpu_late += u64::from(gpu_late);
        self.drained += u64::from(drained);
    }

    /// The display link's interval at a tick (ms).
    pub fn link(&mut self, duration_ms: f64) {
        if duration_ms.is_finite() {
            self.link_max = self.link_max.max(duration_ms);
            self.cur_link = duration_ms;
        }
    }

    /// Fingers down at a tick.
    pub fn fingers(&mut self, n: usize) {
        self.max_fingers = self.max_fingers.max(n);
    }

    /// The canvas drew a frame in the last tick.
    pub fn drew(&mut self) {
        self.drawn += 1;
        if let Some(t) = self.per_tick.last_mut() {
            t.0 = true;
        }
        if self.moved_now {
            self.moving_drawn += 1;
        }
    }

    /// The newest camera moved this tick (before `drew`).
    pub fn camera_moved(&mut self, moved: bool) {
        self.moved_now = moved;
        self.moving += u64::from(moved);
        if let Some(t) = self.per_tick.last_mut() {
            t.3 |= moved;
        }
    }

    /// A finger's sample reached Rust `late_ms` after its own time.
    pub fn arrived(&mut self, late_ms: f64) {
        if late_ms.is_finite() {
            self.arrive.push(late_ms.max(0.0));
        }
    }

    /// A moving finger waited for its samples from tick `from` (`ticks_len` then) to the last
    /// tick: those ticks were stalled.
    pub fn stalled_since(&mut self, from: usize) {
        for t in self.per_tick.iter_mut().skip(from) {
            self.stalled += u64::from(!t.3);
            t.3 = true;
        }
    }

    /// Whether the page followed the camera at this tick, and whether it reported a new DOM
    /// camera since the last one.
    pub fn page(&mut self, follow: bool, fresh: bool) {
        self.follow |= follow;
        self.page_frames += u64::from(follow && fresh);
    }

    /// `startFps`, `worstFps`, `worstAt`, `rampMs`, `heldStart` (GestureSummary) for a display of
    /// `frame` ms.
    fn drops(&self, frame: f64) -> (f64, Option<f64>, f64, f64, u64) {
        let (t, p) = (&self.ticks, &self.per_tick);
        let Some(&t0) = t.first() else {
            return (0.0, None, 0.0, 0.0, 0);
        };
        let last = *t.last().unwrap_or(&t0);
        let in_start = |i: usize| t[i] < t0 + 200.0;
        let start_n = (0..t.len()).filter(|&i| in_start(i) && p[i].0).count();
        let start_span = (last - t0 + frame).clamp(frame, 200.0);
        let start_fps = start_n as f64 * 1000.0 / start_span;
        let held_start = (0..t.len()).filter(|&i| in_start(i) && p[i].1).count() as u64;
        // The worst 100 ms of movement: each window of ticks starting at a tick (the last ones as
        // long as the gesture lets them be) where at least four ticks in five were active, its
        // rate over the active ticks' share of its time (a finger resting is not a drop).
        let (mut worst, mut worst_at) = (f64::INFINITY, 0.0);
        let mut j = 0;
        let (mut drawn, mut active, mut n) = (0usize, 0usize, 0usize);
        for i in 0..t.len() {
            while j < t.len() && t[j] - t[i] < 100.0 {
                drawn += usize::from(p[j].0 && p[j].3);
                active += usize::from(p[j].3);
                n += 1;
                j += 1;
            }
            if (i == 0 || t[i] + 100.0 <= last + frame) && active * 5 >= n * 4 {
                let span = (t[j - 1] - t[i] + frame).clamp(frame, 100.0) * active as f64 / n as f64;
                let fps = drawn as f64 * 1000.0 / span;
                if fps < worst {
                    worst = fps;
                    worst_at = t[i] - t0;
                }
            }
            drawn -= usize::from(p[i].0 && p[i].3);
            active -= usize::from(p[i].3);
            n -= 1;
        }
        // The link at the display's best rate: six ticks in a row within a quarter of its frame.
        let ok = |i: usize| p[i].2 > 0.0 && p[i].2 <= frame * 1.25;
        // No interval from the shell at all (an old shell, the bench's stand-in): nothing to say.
        let ramp = if p.iter().all(|x| x.2 <= 0.0) {
            0.0
        } else {
            (0..t.len())
                .find(|&i| (i..(i + 6).min(t.len())).all(ok))
                .map_or(last - t0, |i| t[i] - t0)
        };
        (start_fps, worst.is_finite().then_some(worst), worst_at, ramp, held_start)
    }

    /// The camera glided after the fingers lifted.
    pub fn glided(&mut self) {
        self.glide = true;
    }

    pub fn events0(&self) -> u64 {
        self.events0
    }

    pub fn ticks_len(&self) -> usize {
        self.ticks.len()
    }

    /// The camera at a tick: its content corner (view px) and scale.
    pub fn camera(&mut self, x: f64, y: f64, ez: f64) {
        if !(x.is_finite() && y.is_finite() && ez.is_finite() && ez > 0.0) {
            return;
        }
        match self.from {
            None => self.from = Some((x, y, ez)),
            Some((x0, y0, z0)) => {
                if (x - x0).abs() > MOVE_SLOP
                    || (y - y0).abs() > MOVE_SLOP
                    || (ez / z0 - 1.0).abs() * 1000.0 > MOVE_SLOP
                {
                    self.moved = true;
                }
            }
        }
    }

    /// Whether the camera moved past `MOVE_SLOP` during the gesture.
    pub fn moved(&self) -> bool {
        self.moved
    }

    /// The summary at rest (`t_ms`), zoom `z`, the viewport's counters then.
    pub fn finish(&self, id: u64, t_ms: f64, z: f64, events: u64, rebases: u64) -> GestureSummary {
        let mut gaps: Vec<f64> = self.ticks.windows(2).map(|w| w[1] - w[0]).collect();
        gaps.sort_by(|a, b| a.total_cmp(b));
        let span = match (self.ticks.first(), self.ticks.last()) {
            (Some(a), Some(b)) if b > a => b - a,
            _ => 0.0,
        };
        let r = |v: f64| (v * 10.0).round() / 10.0;
        let at = |q: f64| {
            gaps.get(((gaps.len() as f64) * q) as usize)
                .copied()
                .unwrap_or(0.0)
        };
        let mut trail = self.trail.clone();
        trail.sort_by(|a, b| a.total_cmp(b));
        let trail_at = |q: f64| {
            trail
                .get((((trail.len() as f64) * q) as usize).min(trail.len().saturating_sub(1)))
                .copied()
                .unwrap_or(0.0)
        };
        let mut work = self.work.clone();
        work.sort_by(|a, b| a.total_cmp(b));
        let work_at = |q: f64| {
            work.get((((work.len() as f64) * q) as usize).min(work.len().saturating_sub(1)))
                .copied()
                .unwrap_or(0.0)
        };
        let frame = if self.hz > 0.0 {
            1000.0 / self.hz
        } else {
            1000.0 / 60.0
        };
        let (start_fps, worst_fps, worst_at, ramp_ms, held_start) = self.drops(frame);
        let mut acquire = self.acquire.clone();
        acquire.sort_by(|a, b| a.total_cmp(b));
        let mut arrive = self.arrive.clone();
        arrive.sort_by(|a, b| a.total_cmp(b));
        GestureSummary {
            id,
            start_fps: r(start_fps),
            worst_fps: worst_fps.map(r),
            worst_at: r(worst_at),
            ramp_ms: r(ramp_ms),
            held_start,
            fingers: self.max_fingers,
            moving: self.moving,
            moving_drawn_pct: if self.moving > 0 {
                (self.moving_drawn as f64 * 1000.0 / self.moving as f64).round() / 10.0
            } else {
                0.0
            },
            stalled: self.stalled,
            arrive_p50: r(arrive.get(arrive.len() / 2).copied().unwrap_or(0.0)),
            arrive_max: r(arrive.last().copied().unwrap_or(0.0)),
            follow: self.follow,
            page_fps: if t_ms > self.start {
                r(self.page_frames as f64 * 1000.0 / (t_ms - self.start))
            } else {
                0.0
            },
            acquire_p50: (acquire.get(acquire.len() / 2).copied().unwrap_or(0.0) * 100.0).round()
                / 100.0,
            acquire_slow: self.acquire_slow,
            pen_ms: None,
            pen_stopped: false,
            ms: r(t_ms - self.start),
            frames: gaps.len(),
            drawn: self.drawn,
            fps: if span > 0.0 {
                r(gaps.len() as f64 * 1000.0 / span)
            } else {
                0.0
            },
            hz: self.hz,
            p50: r(gaps.get(gaps.len() / 2).copied().unwrap_or(0.0)),
            p95: r(at(0.95)),
            max: r(gaps.last().copied().unwrap_or(0.0)),
            slow: gaps.iter().filter(|g| **g > frame * 1.5).count(),
            events: events.saturating_sub(self.events0),
            rebases: rebases.saturating_sub(self.rebases0),
            z0: (self.z0 * 100.0).round() / 100.0,
            z: (z * 100.0).round() / 100.0,
            glide: self.glide,
            trail_p50: r(trail_at(0.5)),
            trail_max: r(trail_at(1.0)),
            alone: self.alone,
            link_ms: 0.0,
            lead_ms: 0.0,
            work_p95: r(work_at(0.95)),
            work_max: r(work_at(1.0)),
            camera_max: r(self.camera_max),
            upload_max: r(self.upload_max),
            acquire_max: r(self.acquire_max),
            gpu_late: self.gpu_late,
            drained: self.drained,
            link_max: r(self.link_max),
            lock_max: r(self.lock_max),
            held: self.held,
            drawn_fps: if t_ms > self.start {
                ((self.drawn as f64 / ((t_ms - self.start) / 1000.0)) * 10.0).round() / 10.0
            } else {
                0.0
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_120_hz_gesture_with_one_dropped_frame() {
        let mut r = GestureRecorder::new(0.0, 1.0, 10, 0, 120.0);
        let mut t = 0.0;
        for i in 0..121 {
            r.tick(t, i % 2 == 0);
            t += if i == 60 {
                2.0 * 1000.0 / 120.0
            } else {
                1000.0 / 120.0
            };
        }
        let s = r.finish(3, 1000.0, 2.0, 30, 1);
        assert_eq!(s.frames, 120);
        assert_eq!(s.drawn, 61);
        assert!((s.fps - 119.0).abs() < 1.0, "{}", s.fps);
        assert_eq!(s.p50, 8.3);
        assert_eq!(s.max, 16.7);
        assert_eq!(s.slow, 1);
        assert_eq!((s.events, s.rebases, s.z0, s.z, s.id), (20, 1, 1.0, 2.0, 3));
    }

    #[test]
    fn where_the_ticks_waited() {
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        r.pace(0.1, 0.02, false, false);
        r.pace(0.3, 8.41, false, false);
        r.pace(0.0, 0.0, false, true);
        r.pace(0.0, 0.0, true, false);
        r.link(8.33);
        r.link(16.67);
        r.held(true);
        r.held(false);
        r.tick(0.0, true);
        r.tick(8.3, false);
        let s = r.finish(1, 20.0, 1.0, 2, 0);
        assert_eq!((s.acquire_max, s.lock_max, s.link_max), (8.4, 0.3, 16.7));
        assert_eq!((s.gpu_late, s.drained, s.held), (1, 1, 1));
    }

    #[test]
    fn a_movement_starting_at_60_fps_shows_where() {
        // 120 Hz display; the link at 16.7 ms for the first 100 ms (6 ticks), then 8.3 ms for
        // 400 ms; every tick drawn, one finger.
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        let mut t = 0.0;
        for i in 0..54 {
            let slow = i < 6;
            r.link(if slow { 16.67 } else { 8.33 });
            r.tick(t, false);
            r.camera_moved(true);
            r.held(false);
            r.fingers(1);
            r.drew();
            t += if slow { 16.67 } else { 8.33 };
        }
        let s = r.finish(1, t, 1.0, 10, 0);
        assert_eq!(s.fingers, 1);
        assert!((s.ramp_ms - 100.0).abs() < 1.0, "ramp {}", s.ramp_ms);
        let worst = s.worst_fps.expect("a window of movement");
        assert!(worst < 70.0 && s.worst_at < 1.0, "worst {} at {}", worst, s.worst_at);
        assert!(s.start_fps > 70.0 && s.start_fps < 100.0, "start {}", s.start_fps);
    }

    #[test]
    fn drawable_waits_and_the_page_frames_are_counted() {
        // 120 Hz, one second: the page follows and reports every other tick; every drawn tick
        // waits 6 ms for a drawable (the system taking frames at 60 Hz), one tick draws nothing.
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        for k in 0..120 {
            r.link(1000.0 / 120.0);
            r.tick(k as f64 * 1000.0 / 120.0, false);
            r.page(true, k % 2 == 0);
            r.pace(0.0, if k == 7 { 0.0 } else { 6.0 }, false, false);
        }
        let s = r.finish(1, 1000.0, 1.0, 0, 0);
        assert!(s.follow);
        assert_eq!(
            (s.page_fps, s.acquire_p50, s.acquire_slow),
            (60.0, 6.0, 119)
        );
        // A page that does not follow reports no frames; one stall is no median.
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        for k in 0..120 {
            r.tick(k as f64 * 1000.0 / 120.0, false);
            r.page(false, true);
            r.pace(0.0, if k == 60 { 30.0 } else { 0.4 }, false, false);
        }
        let s = r.finish(1, 1000.0, 1.0, 0, 0);
        assert!(!s.follow);
        assert_eq!(
            (s.page_fps, s.acquire_p50, s.acquire_slow, s.acquire_max),
            (0.0, 0.4, 1, 30.0)
        );
    }

    #[test]
    fn no_ticks_no_numbers() {
        let s = GestureRecorder::new(5.0, 1.0, 0, 0, 0.0).finish(1, 10.0, 1.0, 0, 0);
        assert_eq!((s.frames, s.fps, s.p95, s.ms), (0, 0.0, 0.0, 5.0));
    }

    #[test]
    fn a_finger_resting_is_no_drop_and_late_samples_are() {
        // 120 Hz, every tick drawn while the camera moves: 300 ms of movement, 300 ms of a finger
        // resting (nothing to draw), 300 ms of movement.
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        let dt = 1000.0 / 120.0;
        for k in 0..108 {
            let moving = !(36..72).contains(&k);
            r.link(dt);
            r.tick(k as f64 * dt, false);
            r.camera_moved(moving);
            if moving {
                r.drew();
            }
        }
        let s = r.finish(1, 108.0 * dt, 1.0, 10, 0);
        let worst = s.worst_fps.expect("windows of movement");
        assert!(worst > 115.0, "a rest counted as a drop: {worst}");
        assert_eq!(s.stalled, 0);
        // The same, but the 300 ms were a moving finger whose samples came late: a drop.
        let mut r = GestureRecorder::new(0.0, 1.0, 0, 0, 120.0);
        for k in 0..108 {
            let moving = !(36..72).contains(&k);
            if k == 72 {
                r.stalled_since(36);
            }
            r.link(dt);
            r.tick(k as f64 * dt, false);
            r.camera_moved(moving);
            if moving {
                r.drew();
            }
        }
        for late in [8.0, 9.0, 300.0] {
            r.arrived(late);
        }
        let s = r.finish(1, 108.0 * dt, 1.0, 10, 0);
        assert_eq!(s.stalled, 36);
        assert_eq!(s.worst_fps, Some(0.0));
        assert_eq!((s.arrive_p50, s.arrive_max), (9.0, 300.0));
    }
}
