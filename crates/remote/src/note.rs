//! The note as one viewer holds it, and what to send it when the note changes.
//!
//! Until 3.2.4 every change sent every page near the view again (half a megabyte for each short
//! stroke on an ordinary page), and the pen's next points waited behind it on a slow Wi-Fi. Each
//! connection now keeps the pages it has sent, and sends a page's bytes only where they differ: a
//! stroke written adds its own capsules, whatever else is on the page.
//!
//! ```text
//! u32 MAGIC, u32 VERSION, the note's head (crates/canvas cast.rs `head`)
//! u8 more (1: some pages below are not up to date yet, another message follows)
//! u32 pages, each:
//!   u32 key (this viewer's name for the page), its place (cast.rs `place`)
//!   u8 0: its ink as the viewer has it (none, for a new key)
//!      1: its ink changed: for each of its PARTS parts (cast.rs `ink`), u32 bytes kept from the
//!         start, u32 bytes kept from the end, u32 count and the bytes between them
//! ```
//! A page not listed is gone.

use std::collections::HashMap;
use std::sync::Arc;

pub const NOTE_MAGIC: u32 = 0x4443_4E4F; // "ONCD"
pub const NOTE_VERSION: u32 = 3;
/// The parts of a page's ink: capsules, flat vertices, the drawing's steps.
pub const PARTS: usize = 3;
/// The bytes of the head: the device's screen (3 f32), the desk's colour (4 f32).
const HEAD_LEN: usize = 28;
/// About how much ink one message carries (a page is never split): the pen and the camera go
/// between two messages.
const MESSAGE_BYTES: usize = 128 * 1024;

/// Makes a page's ink. Kept by the viewers that have it: `NotePage::version` may be an address, which
/// must not name another scene while a viewer remembers it.
pub type Ink = Arc<dyn Fn() -> [Vec<u8>; PARTS] + Send + Sync>;

#[derive(Clone)]
pub struct NotePage {
    pub id: String,
    pub place: Vec<u8>,
    pub version: u64,
    pub ink: Ink,
}

#[derive(Clone)]
pub struct Note {
    pub head: Vec<u8>,
    pub pages: Vec<NotePage>,
}

struct Held {
    key: u32,
    /// What the viewer has: nothing for a page named but not sent yet.
    has: Option<(u64, Ink)>,
    parts: [Vec<u8>; PARTS],
}

#[derive(Default)]
pub struct NoteState {
    held: HashMap<String, Held>,
    keys: u32,
    /// The last message's head and places.
    outline: Vec<u8>,
}

impl NoteState {
    /// The next message that brings the viewer to `note` (None: it is there), and whether more
    /// must follow. With no note yet the first message says so: a viewer let in hears something.
    pub fn next(&mut self, note: Option<Note>) -> (Option<Vec<u8>>, bool) {
        let note = match note {
            Some(n) => n,
            None if self.outline.is_empty() => Note { head: vec![0; HEAD_LEN], pages: Vec::new() },
            None => return (None, false),
        };
        let mut out = Vec::new();
        out.extend(NOTE_MAGIC.to_le_bytes());
        out.extend(NOTE_VERSION.to_le_bytes());
        out.extend(&note.head);
        let more_at = out.len();
        out.push(0);
        out.extend((note.pages.len() as u32).to_le_bytes());
        let mut outline = out.clone();
        let (mut sent, mut more) = (0usize, false);
        let mut old = std::mem::take(&mut self.held);
        for page in &note.pages {
            // The same id placed twice (a sheet's paper and its ink): by its order.
            let id = (0..).map(|n| format!("{}#{n}", page.id)).find(|id| !self.held.contains_key(id)).unwrap_or_default();
            let mut held = old.remove(&id).unwrap_or_else(|| {
                self.keys += 1;
                Held { key: self.keys, has: None, parts: Default::default() }
            });
            for to in [&mut out, &mut outline] {
                to.extend(held.key.to_le_bytes());
                to.extend(&page.place);
            }
            let same = held.has.as_ref().is_some_and(|(v, _)| *v == page.version);
            if same || sent >= MESSAGE_BYTES {
                more |= !same;
                out.push(0);
            } else {
                out.push(1);
                let parts = (page.ink)();
                for (was, is) in held.parts.iter().zip(&parts) {
                    sent += patch(was, is, &mut out);
                }
                held.parts = parts;
                held.has = Some((page.version, page.ink.clone()));
                // Something to send, though the places are the same.
                self.outline.clear();
            }
            self.held.insert(id, held);
        }
        out[more_at] = more as u8;
        if outline == self.outline {
            return (None, more);
        }
        self.outline = outline;
        (Some(out), more)
    }
}

/// `is` written as what changed from `was`; the bytes written between the kept ends.
fn patch(was: &[u8], is: &[u8], out: &mut Vec<u8>) -> usize {
    let start = was.iter().zip(is).take_while(|(a, b)| a == b).count();
    let end = was[start..].iter().rev().zip(is[start..].iter().rev()).take_while(|(a, b)| a == b).count();
    let between = &is[start..is.len() - end];
    for v in [start, end, between.len()] {
        out.extend((v as u32).to_le_bytes());
    }
    out.extend(between);
    between.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLACE: usize = 2;

    fn page(id: &str, version: u64, caps: Vec<u8>) -> NotePage {
        NotePage { id: id.into(), place: vec![7; PLACE], version, ink: Arc::new(move || [caps.clone(), Vec::new(), vec![9; 5]]) }
    }

    fn note(pages: Vec<NotePage>) -> Option<Note> {
        Some(Note { head: vec![1; HEAD_LEN], pages })
    }

    /// A viewer: its pages' capsules by key, as viewer.html keeps them.
    #[derive(Default)]
    struct Viewer(HashMap<u32, [Vec<u8>; PARTS]>);

    impl Viewer {
        fn read(&mut self, m: &[u8]) -> Vec<Vec<u8>> {
            let u = |i: usize| u32::from_le_bytes(m[i..i + 4].try_into().unwrap()) as usize;
            assert_eq!((u(0) as u32, u(4) as u32), (NOTE_MAGIC, NOTE_VERSION));
            let mut o = 8 + HEAD_LEN + 1;
            let n = u(o);
            o += 4;
            let mut now = HashMap::new();
            let mut shown = Vec::new();
            for _ in 0..n {
                let key = u(o) as u32;
                o += 4 + PLACE;
                let mut parts = self.0.remove(&key).unwrap_or_default();
                let changed = m[o] == 1;
                o += 1;
                if changed {
                    for p in &mut parts {
                        let (a, b, c) = (u(o), u(o + 4), u(o + 8));
                        o += 12;
                        let end = p[p.len() - b..].to_vec();
                        p.truncate(a);
                        p.extend(&m[o..o + c]);
                        p.extend(end);
                        o += c;
                    }
                }
                shown.push(parts[0].clone());
                now.insert(key, parts);
            }
            assert_eq!(o, m.len());
            self.0 = now;
            shown
        }
    }

    #[test]
    fn a_viewer_gets_what_changed_and_holds_the_note() {
        let (mut s, mut v) = (NoteState::default(), Viewer::default());
        let ink: Vec<u8> = (0..100_000u32).map(|i| (i * 7 % 251) as u8).collect();
        let (m, more) = s.next(note(vec![page("a", 1, ink.clone()), page("b", 2, vec![1, 2, 3])]));
        assert!(!more);
        assert_eq!(v.read(&m.unwrap()), [ink.clone(), vec![1, 2, 3]]);
        // Nothing changed: nothing is sent.
        assert_eq!(s.next(note(vec![page("a", 1, ink.clone()), page("b", 2, vec![1, 2, 3])])), (None, false));
        // A stroke added: its bytes, not the page's.
        let mut longer = ink.clone();
        longer.extend([5; 240]);
        let m = s.next(note(vec![page("a", 3, longer.clone()), page("b", 2, vec![1, 2, 3])])).0.unwrap();
        assert!(m.len() < 500, "{} bytes for 240 new", m.len());
        assert_eq!(v.read(&m), [longer.clone(), vec![1, 2, 3]]);
        // One erased from its middle, and the other page gone.
        let mut cut = longer.clone();
        cut.drain(5000..5240);
        let m = s.next(note(vec![page("a", 4, cut.clone())])).0.unwrap();
        assert!(m.len() < 500, "{} bytes for an erased stroke", m.len());
        assert_eq!(v.read(&m), [cut]);
        // All of it erased.
        let m = s.next(note(vec![page("a", 5, Vec::new())])).0.unwrap();
        assert_eq!(v.read(&m), [Vec::<u8>::new()]);
    }

    #[test]
    fn a_large_note_goes_a_page_at_a_time_and_the_newest_wins() {
        let (mut s, mut v) = (NoteState::default(), Viewer::default());
        let big = |x: u8| vec![x; MESSAGE_BYTES];
        let (m, more) = s.next(note(vec![page("a", 1, big(1)), page("a", 2, big(2)), page("c", 3, big(3))]));
        assert!(more);
        assert_eq!(v.read(&m.unwrap()), [big(1), vec![], vec![]]);
        // The first changed while the second waited.
        let now = || note(vec![page("a", 9, big(4)), page("a", 2, big(2)), page("c", 3, big(3))]);
        assert_eq!(v.read(&s.next(now()).0.unwrap()), [big(4), vec![], vec![]]);
        assert_eq!(v.read(&s.next(now()).0.unwrap()), [big(4), big(2), vec![]]);
        let (m, more) = s.next(now());
        assert!(!more);
        assert_eq!(v.read(&m.unwrap()), [big(4), big(2), big(3)]);
        assert_eq!(s.next(now()), (None, false));
    }

    #[test]
    fn a_viewer_before_any_note_hears_so_once() {
        let mut s = NoteState::default();
        assert_eq!(Viewer::default().read(&s.next(None).0.unwrap()), Vec::<Vec<u8>>::new());
        assert_eq!(s.next(None), (None, false));
    }
}
