//! Text boxes laid out by Rust (docs/native-editor.md S3, decision 3: cosmic-text).
//!
//! Step 1 lays a box's paragraphs out as the page's rich text does (src/editor/richText.ts
//! RICH_TEXT_CSS: `white-space: pre-wrap`, `overflow-wrap: break-word`, the line height a factor
//! of the font size) in one style for the whole box, and says where each line starts.
//!
//! cosmic-text shapes (each glyph's advance); the lines are broken here, by CSS's rules as WebKit
//! and Chromium apply them (cosmic-text's own wrapping differs: one space hangs past the edge, and
//! it breaks after '/' in a word):
//! - greedy: each line takes words up to the last break opportunity that fits;
//! - break opportunities as WebKit finds them (its `nextBreakablePosition`): after every space
//!   (whatever follows), between two printable ASCII characters by WebKit's own table
//!   (`ascii_breaks.rs`, measured from WebKit: a hyphen before a digit only after a letter or
//!   digit), and where either character is another by Unicode's rules (UAX #14, the ICU WebKit
//!   asks; unicode-linebreak), a no-break space never;
//! - spaces at the end of a line hang past it (pre-wrap): they do not count against the width;
//! - a word too long for a line of its own is broken between graphemes (break-word), as late as
//!   fits, at least one grapheme a line. The bench
//! (`--only textlayout`) compares that with where the page's own lines start, the same font file
//! given to both (the one Chromium used for the box, CSS.getPlatformFontsForNode): the layout
//! engine checked line for line before anything is drawn with it. Styled words, lists, markers
//! and the fonts on the devices come after.

use cosmic_text::{Attrs, Buffer, Family, FontSystem, Metrics, Shaping, Style, Weight, Wrap};
use unicode_linebreak::linebreaks;

mod ascii_breaks;
use unicode_segmentation::UnicodeSegmentation;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

/// One box to lay out, as the page sizes it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxText {
    /// Paragraphs separated by '\n' (TextBlock.text).
    pub text: String,
    /// The width lines wrap at (CSS px: the box less its padding).
    pub width: f32,
    pub font_size: f32,
    /// CSS line-height, a factor of the font size.
    pub line_height: f32,
    /// The font family by name (as the system's font database knows it).
    pub family: String,
    #[serde(default = "normal_weight")]
    pub weight: u16,
    #[serde(default)]
    pub italic: bool,
}

fn normal_weight() -> u16 {
    400
}

/// Where a box's lines start: per paragraph, each line's first character as a UTF-16 offset
/// into the paragraph (the DOM's units), and the font the shaper found (empty: none matched).
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Laid {
    pub lines: Vec<Vec<usize>>,
    pub font: String,
    /// Each line's width, its hanging spaces left out (CSS px): to tell a rule from a measure
    /// when a line breaks elsewhere than the page's.
    pub widths: Vec<Vec<f32>>,
}

/// The system's fonts, loaded once (scanning them takes a while).
fn fonts() -> &'static Mutex<FontSystem> {
    static FONTS: OnceLock<Mutex<FontSystem>> = OnceLock::new();
    FONTS.get_or_init(|| Mutex::new(FontSystem::new()))
}

fn utf16_offset(s: &str, byte: usize) -> usize {
    s[..byte.min(s.len())].encode_utf16().count()
}

/// Adds font files to the font database (the bench's test fonts: the very files the browsers
/// were given); each file once.
pub fn load_fonts(paths: &[String]) -> Result<(), String> {
    static LOADED: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    let mut seen = LOADED.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let mut fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    for p in paths {
        if seen.insert(p.clone()) {
            fs.db_mut().load_font_file(p).map_err(|e| format!("{p}: {e}"))?;
        }
    }
    Ok(())
}

/// Widths below this over the line's are taken as fitting (browsers lay out in 1/64 px).
const FIT_EPS: f32 = 1.0 / 128.0;

/// Whether WebKit may break between two printable ASCII characters (`last`, `c`), the one before
/// them `last_last`.
fn ascii_break(last_last: Option<char>, last: char, c: char) -> bool {
    if last == '-' && c.is_ascii_digit() {
        return last_last.is_some_and(|z| z.is_ascii() && ascii_breaks::HYPHEN_DIGIT_AFTER.contains(&(z as u8)));
    }
    ascii_breaks::ASCII_BREAKS.iter().any(|(a, bs)| *a == last as u8 && bs.contains(&(c as u8)))
}

/// A character WebKit leaves to ICU (UAX #14): not ASCII, not a no-break space.
fn needs_iterator(c: char) -> bool {
    !c.is_ascii() && c != '\u{a0}'
}

/// Where a line may end in `p` and the next start (byte offsets, ascending), as WebKit finds them:
/// after a run of spaces, between ASCII characters by the table, between other characters by
/// UAX #14; the paragraph's end.
fn opportunities(p: &str) -> Vec<usize> {
    let uax: std::collections::HashSet<usize> = linebreaks(p).map(|(at, _)| at).collect();
    let chars: Vec<(usize, char)> = p.char_indices().collect();
    let mut out = Vec::new();
    for k in 1..chars.len() {
        let (at, c) = chars[k];
        let last = chars[k - 1].1;
        let last_last = k.checked_sub(2).map(|z| chars[z].1);
        let space = |x: char| x == ' ' || x == '\t';
        let breaks = if space(last) {
            // After a run of spaces (they hang at the line's end).
            !space(c)
        } else if space(c) {
            false
        } else if ('!'..='~').contains(&last) && ('!'..='~').contains(&c) {
            ascii_break(last_last, last, c)
        } else if needs_iterator(last) || needs_iterator(c) {
            uax.contains(&at) && last != '\u{a0}' && c != '\u{a0}'
        } else {
            false
        };
        if breaks {
            out.push(at);
        }
    }
    out.push(p.len());
    out
}

/// Where a paragraph's lines start (byte offsets), given each byte boundary's x (`x_at`).
fn break_lines(p: &str, width: f32, x_at: &dyn Fn(usize) -> f32) -> (Vec<usize>, Vec<f32>) {
    let opps = opportunities(p);
    let content_end = |s: usize, o: usize| s + p[s..o].trim_end_matches([' ', '\t']).len();
    let fits = |s: usize, e: usize| x_at(e) - x_at(s) <= width + FIT_EPS;
    let mut starts = vec![0];
    let mut s = 0;
    while s < p.len() {
        // The last opportunity after `s` whose line (its trailing spaces hanging) fits.
        let mut best = None;
        for &o in opps.iter().filter(|&&o| o > s) {
            if fits(s, content_end(s, o)) {
                best = Some(o);
            } else {
                break;
            }
        }
        let next = match best {
            Some(o) => o,
            None => {
                // No word fits whole: the first one is broken between graphemes, as late as fits.
                let first = opps.iter().copied().find(|&o| o > s).unwrap_or(p.len());
                let mut cut = None;
                for (g, _) in p[s..first].grapheme_indices(true).skip(1) {
                    if fits(s, s + g) {
                        cut = Some(s + g);
                    } else {
                        break;
                    }
                }
                cut.unwrap_or_else(|| p[s..].grapheme_indices(true).nth(1).map_or(p.len(), |(g, _)| s + g))
            }
        };
        if next >= p.len() {
            break;
        }
        starts.push(next);
        s = next;
    }
    let widths = starts
        .iter()
        .enumerate()
        .map(|(k, &a)| {
            let e = starts.get(k + 1).copied().unwrap_or(p.len());
            x_at(content_end(a, e)) - x_at(a)
        })
        .collect();
    (starts, widths)
}

/// Lays `b` out (see the crate's notes).
pub fn lay_out(b: &BoxText) -> Laid {
    let mut fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    let metrics = Metrics::new(b.font_size, b.font_size * b.line_height);
    let attrs = Attrs::new()
        .family(Family::Name(&b.family))
        .weight(Weight(b.weight))
        .style(if b.italic { Style::Italic } else { Style::Normal });
    let mut lines = Vec::new();
    let mut widths = Vec::new();
    let mut font = String::new();
    for p in b.text.split('\n') {
        // Shaped on one line (no wrapping): each glyph's place along it.
        let mut buf = Buffer::new(&mut fs, metrics);
        buf.set_wrap(Wrap::None);
        buf.set_size(None, None);
        buf.set_text(p, &attrs, Shaping::Advanced, None);
        buf.shape_until_scroll(&mut fs, false);
        let mut glyphs: Vec<(usize, f32, f32)> = Vec::new();
        for run in buf.layout_runs() {
            for g in run.glyphs.iter() {
                glyphs.push((g.start, g.x, g.x + g.w));
                if font.is_empty() {
                    if let Some(face) = fs.db().face(g.font_id) {
                        font = face.families.first().map(|f| f.0.clone()).unwrap_or_default();
                    }
                }
            }
        }
        glyphs.sort_by(|a, c| a.0.cmp(&c.0).then(a.1.total_cmp(&c.1)));
        let end = glyphs.iter().map(|g| g.2).fold(0.0f32, f32::max);
        // A boundary's x: where the first glyph at or after it starts (the line's end past them).
        let x_at = |at: usize| -> f32 {
            let i = glyphs.partition_point(|g| g.0 < at);
            glyphs.get(i).map_or(end, |g| g.1)
        };
        let (starts, w) = break_lines(p, b.width.max(1.0), &x_at);
        lines.push(starts.into_iter().map(|o| utf16_offset(p, o)).collect());
        widths.push(w);
    }
    Laid { lines, font, widths }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn family() -> String {
        // Any sans the system has (the test only checks wrapping behaviour, not a font).
        let fs = fonts().lock().unwrap();
        let names: Vec<String> = fs.db().faces().flat_map(|f| f.families.iter().map(|x| x.0.clone())).collect();
        ["DejaVu Sans", "Noto Sans", "Liberation Sans", "Cantarell"].iter().find(|n| names.iter().any(|x| x == *n)).map(|s| s.to_string()).unwrap_or_else(|| names.first().cloned().unwrap_or_default())
    }

    #[test]
    fn wraps_at_spaces_breaks_long_words_and_keeps_paragraphs() {
        let f = family();
        let b = BoxText { text: "one two three four five six seven\n\nsupercalifragilisticexpialidocious".into(), width: 80.0, font_size: 16.0, line_height: 1.35, family: f, weight: 400, italic: false };
        let l = lay_out(&b);
        assert_eq!(l.lines.len(), 3, "{l:?}");
        assert!(l.lines[0].len() >= 3, "wrapped at spaces: {l:?}");
        assert!(l.lines[0].windows(2).all(|w| w[0] < w[1]));
        // Every wrapped line of the first paragraph starts at a word.
        let p0 = "one two three four five six seven";
        assert!(l.lines[0][1..].iter().all(|&i| p0.as_bytes()[i - 1] == b' '), "{l:?}");
        assert_eq!(l.lines[1], vec![0]);
        // A word longer than the line is broken (overflow-wrap: break-word).
        assert!(l.lines[2].len() >= 2, "{l:?}");
        assert!(!l.font.is_empty());
    }
}
