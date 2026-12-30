//! The highlighter being drawn, shown by the canvas (docs/native-editor.md S3 step 9).
//!
//! The page drew it on a screen-sized canvas of its own, handed to the compositor every frame: on a
//! slow Android tablet each one made the web view draw the whole page again. The shells already make
//! a pen's line in Rust from their own samples (`r`, live.rs); for a highlighter (`r`'s `variable` is
//! 2) they get no points to draw, and the render thread puts the line over the notes before each
//! frame, as one see-through shape (nowhere darker where it crosses itself). At the lift it is the
//! finished line, and it goes in the very frame the scene holding its stroke comes.

use canvas::scene::{OpsLayer, Scene};
use renderer::builder::{RenderOp, RenderOpKind};
use renderer::{Capsule, Rgba};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// A lifted stroke whose scene never came goes after this (the page gives up after 0.6 s).
const UNSENT: Duration = Duration::from_millis(1500);

/// One stroke, in surface px: x, y, radius.
struct Line {
    id: u64,
    color: Rgba,
    /// Its first sample: how the stroke is known in the page's scene.
    first: Option<[f64; 2]>,
    settled: Vec<[f64; 3]>,
    rest: Vec<[f64; 3]>,
    lifted: Option<Instant>,
}

static LINES: Mutex<Vec<Line>> = Mutex::new(Vec::new());
/// The render thread has something to show or take away.
static CHANGED: AtomicBool = AtomicBool::new(false);

fn lines() -> MutexGuard<'static, Vec<Line>> {
    LINES.lock().unwrap_or_else(|e| e.into_inner())
}

/// A shell's highlighter stroke, from its `opennote_live_new` until it is freed.
pub(crate) struct Highlight(u64);

impl Highlight {
    /// `rgba`: 0xRRGGBBAA.
    pub fn new(rgba: u32) -> Self {
        static IDS: AtomicU64 = AtomicU64::new(1);
        let id = IDS.fetch_add(1, Ordering::Relaxed);
        let [r, g, b, a] = rgba.to_be_bytes().map(|v| f32::from(v) / 255.0);
        lines().push(Line { id, color: Rgba::new(r, g, b, a), first: None, settled: Vec::new(), rest: Vec::new(), lifted: None });
        Highlight(id)
    }

    fn change(&self, f: impl FnOnce(&mut Line)) {
        if let Some(l) = lines().iter_mut().find(|l| l.id == self.0 && l.lifted.is_none()) {
            f(l);
            CHANGED.store(true, Ordering::Release);
        }
    }

    /// The line now, as live.rs `update` gives it (view units, the first `fresh` settled since the
    /// last time); `view` turns surface px into them (left, top, scale), `first` the first sample.
    pub fn line(&self, out: &[f64], fresh: usize, view: [f64; 3], first: Option<[f64; 2]>) {
        self.change(|l| {
            l.first = l.first.or(first);
            l.rest.clear();
            for (i, p) in surface(out, view).enumerate() {
                if i < fresh { l.settled.push(p) } else { l.rest.push(p) }
            }
        });
    }

    /// The pen lifted: the finished line, shown until the stroke is in its scene.
    pub fn finished(&self, out: &[f64], view: [f64; 3]) {
        self.change(|l| {
            l.settled = surface(out, view).collect();
            l.rest.clear();
            l.lifted = Some(Instant::now());
        });
    }
}

impl Drop for Highlight {
    /// Given up (cancelled, or snapped to a shape the shell draws): it goes, unless it was finished.
    fn drop(&mut self) {
        let mut all = lines();
        let n = all.len();
        all.retain(|l| l.id != self.0 || l.lifted.is_some());
        if all.len() != n {
            CHANGED.store(true, Ordering::Release);
        }
    }
}

fn surface(out: &[f64], [ox, oy, k]: [f64; 3]) -> impl Iterator<Item = [f64; 3]> + '_ {
    out.as_chunks::<3>().0.iter().map(move |p| [(p[0] - ox) / k, (p[1] - oy) / k, p[2] / k])
}

/// Whether any stroke waits for its scene (`landed` is worth asking).
pub(crate) fn waiting() -> bool {
    lines().iter().any(|l| l.lifted.is_some())
}

/// A scene is about to show highlighters that begin at `firsts` (surface px): theirs go. True when
/// one went: the canvas then takes the overlay `shown` in the same frame as the scene.
pub(crate) fn landed(firsts: &[[f64; 2]]) -> bool {
    let mut all = lines();
    let n = all.len();
    all.retain(|l| !(l.lifted.is_some() && l.first.is_some_and(|a| firsts.iter().any(|b| (a[0] - b[0]).abs() < 1e-3 && (a[1] - b[1]).abs() < 1e-3))));
    all.len() != n
}

/// The strokes as the canvas shows them over the notes; None when there are none.
pub(crate) fn shown() -> Option<Scene> {
    let ops: Vec<Vec<RenderOp>> = lines()
        .iter()
        .filter_map(|l| {
            let mut pts = l.settled.iter().chain(&l.rest);
            let mut a = pts.next()?;
            let mut caps = Vec::with_capacity(l.settled.len() + l.rest.len());
            for b in pts {
                caps.push(Capsule { ax: a[0], ay: a[1], ra: a[2], bx: b[0], by: b[1], rb: b[2] });
                a = b;
            }
            if caps.is_empty() {
                caps.push(Capsule { ax: a[0], ay: a[1], ra: a[2], bx: a[0], by: a[1], rb: a[2] });
            }
            Some(vec![RenderOp { kind: RenderOpKind::Highlighter { caps }, color: l.color, z_order: 0.0 }])
        })
        .collect();
    (!ops.is_empty()).then(|| Scene::from_layers(&[OpsLayer::Ink(ops.iter().map(Vec::as_slice).collect())]))
}

/// The render thread's, before each frame: the overlay when it changed.
pub(crate) fn frame() {
    {
        // Lifted long ago and never sent (the page logs `live-unsent`).
        let mut all = lines();
        let n = all.len();
        all.retain(|l| l.lifted.is_none_or(|t| t.elapsed() < UNSENT));
        if all.len() != n {
            CHANGED.store(true, Ordering::Release);
        }
    }
    if CHANGED.swap(false, Ordering::AcqRel) {
        crate::canvas_service::set_overlay(shown());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test: the lines are global.
    #[test]
    fn a_highlight_shows_until_its_scene_comes() {
        let view = [10.0, 20.0, 2.0];
        let pen = Highlight::new(0xFFEB_3B59);
        assert!(shown().is_none(), "nothing before its first points");
        pen.line(&[10.0, 20.0, 4.0, 30.0, 20.0, 4.0, 50.0, 20.0, 4.0], 2, view, Some([0.0, 0.0]));
        pen.line(&[50.0, 22.0, 4.0, 70.0, 20.0, 4.0], 1, view, Some([0.0, 0.0]));
        {
            let all = lines();
            assert_eq!(all[0].settled, [[0.0, 0.0, 2.0], [10.0, 0.0, 2.0], [20.0, 1.0, 2.0]], "surface px, settled points kept");
            assert_eq!(all[0].rest, [[30.0, 0.0, 2.0]], "the rest replaced");
        }
        assert_eq!(shown().unwrap().caps.len(), 3);
        assert!(!waiting() && !landed(&[[0.0, 0.0]]), "not before the pen lifts");
        pen.finished(&[10.0, 20.0, 4.0, 70.0, 20.0, 4.0], view);
        pen.line(&[0.0, 0.0, 1.0], 0, view, None);
        assert_eq!(shown().unwrap().caps.len(), 1, "nothing changes the finished line");

        // The next one begins before its scene comes; the shell lets go of the first.
        let next = Highlight::new(0x00FF_0059);
        next.line(&[110.0, 20.0, 4.0], 0, view, Some([50.0, 0.0]));
        drop(pen);
        assert_eq!(shown().unwrap().caps.len(), 2, "both shown, a lone point a dot");
        assert!(!landed(&[[7.0, 0.0]]), "another stroke's scene");
        assert!(waiting() && landed(&[[7.0, 0.0], [0.0, 0.0]]) && !waiting());
        assert_eq!(shown().unwrap().caps.len(), 1);
        drop(next);
        assert!(shown().is_none(), "given up");
    }
}
