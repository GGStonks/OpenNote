//! Work shared among the device's cores: the lines of a sheet's strokes, which a slow tablet took
//! over a second to make on one (a page of 54,000 points, 1.7 s on a Galaxy Tab A8).

use std::sync::atomic::{AtomicUsize, Ordering};

/// Points worth a thread of its own (a few ms of a slow tablet's core; starting one costs ~0.1).
const POINTS_PER_THREAD: usize = 4000;
/// At most this many threads, and half the cores: the page and the render thread keep the others.
const MAX_THREADS: usize = 4;

/// `f` of every item, in order. `points`: how much work an item is (its points).
pub(crate) fn map<T: Sync, R: Send>(items: &[T], points: impl Fn(&T) -> usize, f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let total: usize = items.iter().map(points).sum();
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let threads = (total / POINTS_PER_THREAD).min(cores / 2).min(MAX_THREADS).min(items.len());
    if threads < 2 {
        return items.iter().map(f).collect();
    }
    // Each takes the next item left: strokes differ in length a hundredfold.
    let next = AtomicUsize::new(0);
    let work = || {
        let mut out = Vec::new();
        while let Some((i, x)) = Some(next.fetch_add(1, Ordering::Relaxed)).and_then(|i| Some((i, items.get(i)?))) {
            out.push((i, f(x)));
        }
        out
    };
    let mut done: Vec<(usize, R)> = std::thread::scope(|s| {
        let others: Vec<_> = (1..threads).map(|_| s.spawn(work)).collect();
        let mut out = work();
        for t in others {
            out.extend(t.join().unwrap_or_else(|e| std::panic::resume_unwind(e)));
        }
        out
    });
    done.sort_unstable_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, r)| r).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_item_once_and_in_order() {
        let items: Vec<usize> = (0..5000).collect();
        for points in [0, 10] {
            assert_eq!(super::map(&items, |_| points, |x| x * 2), items.iter().map(|x| x * 2).collect::<Vec<_>>());
        }
        assert!(super::map(&[] as &[usize], |_| 1, |x| *x).is_empty());
    }
}
