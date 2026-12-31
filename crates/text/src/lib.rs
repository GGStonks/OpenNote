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

mod optical;
mod ascii_breaks;
mod cursor;
mod render;
pub use cursor::{
    caret_rect, hit_test, move_caret, replace_range, selection_rects, toggle_checkbox, CaretRect,
    HitResult, MoveDir, SelRect,
};
pub use render::{render, Rendered};
use unicode_segmentation::UnicodeSegmentation;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

/// One box to lay out, as the page sizes it.
/// A run of the text with its own style (TextSpan: offsets in UTF-16 code units of the box's
/// text, as the page counts them; the typeface already resolved to a family name).
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanStyle {
    pub start: usize,
    pub end: usize,
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub size: Option<f32>,
    pub family: Option<String>,
    /// CSS colour (#rgb / #rrggbb).
    pub color: Option<String>,
    pub underline: Option<bool>,
    pub strike: Option<bool>,
}

/// A paragraph's list and alignment (TextPara).
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParaStyle {
    /// bullet, number, letter, check.
    pub list: Option<String>,
    pub level: Option<u8>,
    pub checked: Option<bool>,
    pub num: Option<u32>,
    pub align: Option<String>,
}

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
    /// The box's alignment (its paragraphs' unless their own).
    #[serde(default)]
    pub align: Option<String>,
    #[serde(default)]
    pub paras: Vec<ParaStyle>,
    #[serde(default)]
    pub spans: Vec<SpanStyle>,
    /// The ink's colour (#rgb / #rrggbb), the box's background, its corner radius and padding
    /// (x, y: CSS px): for drawing it (render.rs).
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub radius: Option<f32>,
    #[serde(default)]
    pub padding: Option<[f32; 2]>,
    /// The height the box was given with its handles, its padding in it (CSS min-height): its
    /// background reaches as far, however little is written in it.
    #[serde(default)]
    pub min_height: f32,
    /// The box's own underline and strike-through (its runs may override them).
    #[serde(default)]
    pub underline: bool,
    #[serde(default)]
    pub strike: bool,
}

/// A glyph's decorations, in its `metadata` (LayoutGlyph): bit 0 underline, bit 1 strike-through.
pub(crate) const UNDERLINE: usize = 1;
pub(crate) const STRIKE: usize = 2;

fn normal_weight() -> u16 {
    400
}

/// Where a box's lines start: per paragraph, each line's first character as a UTF-16 offset
/// into the paragraph (the DOM's units), and the font the shaper found (empty: none matched).
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Laid {
    pub lines: Vec<Vec<usize>>,
    /// Each paragraph's list marker (richText.ts listMarkers: '' for none and for checkboxes).
    pub markers: Vec<String>,
    /// Paragraphs whose inline marker (a list aligned center or right) stands alone on the line
    /// above their text: their first word did not fit beside it.
    pub marker_alone: Vec<bool>,
    pub font: String,
    /// Each line's width, its hanging spaces left out (CSS px): to tell a rule from a measure
    /// when a line breaks elsewhere than the page's.
    pub widths: Vec<Vec<f32>>,
    /// Each paragraph's height and the box's (its paragraphs', CSS px): each line as tall as the
    /// inline boxes on it stand around their common baseline (each its font's ascent and descent
    /// with half its leading above and below: the line height a factor of its size), the
    /// paragraph's own (its strut) among them; a checkbox paragraph 0.18 em more above and below.
    pub heights: Vec<f32>,
    pub height: f32,
}

/// The system's fonts, loaded once (scanning them takes a while). On iOS and Android fontdb finds
/// none by itself: the folders the devices' font census found readable are loaded instead, with
/// the generic families their web views resolve (docs/native-editor.md S3 step 3).
fn fonts() -> &'static Mutex<FontSystem> {
    static FONTS: OnceLock<Mutex<FontSystem>> = OnceLock::new();
    FONTS.get_or_init(|| {
        #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(unused_mut))]
        let mut fs = FontSystem::new();
        #[cfg(target_os = "ios")]
        let ui = use_platform_fonts(fs.db_mut(), &IOS_FONTS);
        #[cfg(target_os = "android")]
        let ui = use_platform_fonts(fs.db_mut(), &ANDROID_FONTS);
        #[cfg(any(target_os = "ios", target_os = "android"))]
        if let Some(f) = ui {
            let _ = SYSTEM_UI.set(f);
        }
        Mutex::new(fs)
    })
}

/// A platform's font folders and the families its web view gives each generic name, each list
/// in order of preference (the first the database holds is taken).
pub struct PlatformFonts {
    pub dirs: &'static [&'static str],
    /// `system-ui`, `-apple-system`, `ui-sans-serif`.
    pub system_ui: &'static [&'static str],
    pub sans_serif: &'static [&'static str],
    pub serif: &'static [&'static str],
    pub monospace: &'static [&'static str],
    pub cursive: &'static [&'static str],
    pub fantasy: &'static [&'static str],
}

/// iOS (WebKit): the system UI font is San Francisco, kept under a hidden name (a leading dot);
/// `sans-serif` Helvetica, `serif` Times, `monospace` Courier (the font census of 3.1.1: 263 files
/// in /System/Library/Fonts, PingFang in FontServices.framework).
pub const IOS_FONTS: PlatformFonts = PlatformFonts {
    dirs: &["/System/Library/Fonts", "/System/Library/PrivateFrameworks/FontServices.framework"],
    system_ui: &[".SF UI", ".SF UI Text", ".SFUI", ".SF NS", "SF Pro", "SF Pro Text", "System Font", "Helvetica Neue"],
    sans_serif: &["Helvetica", "Helvetica Neue"],
    serif: &["Times New Roman", "Times"],
    monospace: &["Courier", "Courier New"],
    cursive: &["Snell Roundhand"],
    fantasy: &["Papyrus"],
};

/// Android (Chromium): Roboto for the system UI font and `sans-serif`, Noto Serif, Droid Sans
/// Mono (fonts.xml's families).
pub const ANDROID_FONTS: PlatformFonts = PlatformFonts {
    dirs: &["/system/fonts", "/product/fonts"],
    system_ui: &["Roboto", "Roboto Flex"],
    sans_serif: &["Roboto", "Roboto Flex"],
    serif: &["Noto Serif", "Droid Serif"],
    monospace: &["Droid Sans Mono", "Cutive Mono", "Noto Sans Mono"],
    cursive: &["Dancing Script", "Coming Soon"],
    fantasy: &["Carrois Gothic SC"],
};

/// The family `system-ui` resolves to where a platform's fonts were loaded (none: `sans-serif`'s).
static SYSTEM_UI: OnceLock<String> = OnceLock::new();

/// Loads a platform's font folders (each walked, files mapped, not read) and sets its generic
/// families: the first of each list the database holds (a face whose family starts with a hidden
/// name's prefix counts for it). Returns the family `system-ui` takes. Public for the tests,
/// which give a Linux folder.
pub fn use_platform_fonts(db: &mut cosmic_text::fontdb::Database, p: &PlatformFonts) -> Option<String> {
    for d in p.dirs {
        db.load_fonts_dir(d);
    }
    let pick = |db: &cosmic_text::fontdb::Database, names: &[&str]| -> Option<String> {
        names.iter().find_map(|n| {
            db.faces().flat_map(|f| f.families.iter()).find(|(f, _)| f.eq_ignore_ascii_case(n) || (n.starts_with('.') && f.starts_with(n))).map(|(f, _)| f.clone())
        })
    };
    if let Some(f) = pick(db, p.sans_serif) {
        db.set_sans_serif_family(f);
    }
    if let Some(f) = pick(db, p.serif) {
        db.set_serif_family(f);
    }
    if let Some(f) = pick(db, p.monospace) {
        db.set_monospace_family(f);
    }
    if let Some(f) = pick(db, p.cursive) {
        db.set_cursive_family(f);
    }
    if let Some(f) = pick(db, p.fantasy) {
        db.set_fantasy_family(f);
    }
    pick(db, p.system_ui)
}

/// The family a CSS font stack (`font-family`, as the page's TEXT_FONTS give it) resolves to in
/// the font database, as a browser picks it: the first named family the database holds, a
/// generic one (`sans-serif`, `serif`, `monospace`, `cursive`, `fantasy`; the system's UI font
/// names count as sans-serif) as the database's own choice for it. None found: its sans-serif.
pub fn resolve_family(css: &str) -> String {
    use cosmic_text::fontdb::Family as F;
    let fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    let db = fs.db();
    for name in css.split(',') {
        let name = name.trim().trim_matches(|c| c == '"' || c == '\'');
        let lower = name.to_ascii_lowercase();
        if matches!(lower.as_str(), "system-ui" | "-apple-system" | "blinkmacsystemfont" | "ui-sans-serif") {
            if let Some(f) = SYSTEM_UI.get() {
                return f.clone();
            }
        }
        let generic = match lower.as_str() {
            "sans-serif" | "system-ui" | "-apple-system" | "blinkmacsystemfont" | "ui-sans-serif" => Some(F::SansSerif),
            "serif" | "ui-serif" => Some(F::Serif),
            "monospace" | "ui-monospace" => Some(F::Monospace),
            "cursive" => Some(F::Cursive),
            "fantasy" => Some(F::Fantasy),
            _ => None,
        };
        if let Some(g) = generic {
            return db.family_name(&g).to_string();
        }
        if let Some(found) = db.faces().flat_map(|f| f.families.iter()).find(|(n, _)| n.eq_ignore_ascii_case(name)) {
            return found.0.clone();
        }
    }
    db.family_name(&F::SansSerif).to_string()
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

fn letters(mut n: u32, upper: bool) -> String {
    let mut s = Vec::new();
    while n > 0 {
        s.push(char::from(if upper { b'A' } else { b'a' } + ((n - 1) % 26) as u8));
        n = (n - 1) / 26;
    }
    s.iter().rev().collect()
}

/// Each paragraph's list marker, as richText.ts `listMarkers` numbers them: bullets by level
/// (• ◦ ▪), numbers counting up within a list (1. at the first level, A. and a. indented), letters
/// (a.), checkboxes '' (drawn); a paragraph out of any list ends the list.
pub fn list_markers(paras: &[ParaStyle]) -> Vec<String> {
    let mut counters: Vec<u32> = Vec::new();
    paras
        .iter()
        .map(|p| {
            let level = p.level.unwrap_or(0).min(8) as usize;
            let Some(list) = p.list.as_deref() else {
                counters.clear();
                return String::new();
            };
            match list {
                "bullet" => ["•", "◦", "▪"][level % 3].to_string(),
                "check" => String::new(),
                _ => {
                    counters.resize(level + 1, 0);
                    counters[level] = p.num.unwrap_or(counters[level] + 1);
                    let n = counters[level];
                    if list == "letter" {
                        format!("{}.", letters(n, false))
                    } else {
                        match level % 3 {
                            0 => format!("{n}."),
                            1 => format!("{}.", letters(n, true)),
                            _ => format!("{}.", letters(n, false)),
                        }
                    }
                }
            }
        })
        .collect()
}

/// Where a paragraph's text starts and how its marker sits (RICH_TEXT_CSS): its left padding
/// (2.1 em a level; a list's marker 1.7 em, a bullet's 1.25 em, beside the text), or, in a list
/// aligned center or right, the marker inline before the text: (padding, inline marker width).
fn para_geometry(p: &ParaStyle, box_align: Option<&str>, em: f32, marker_w: f32) -> (f32, f32) {
    let ind = 2.1 * em * f32::from(p.level.unwrap_or(0).min(8));
    let Some(list) = p.list.as_deref() else {
        return (ind, 0.0);
    };
    let own = p.align.as_deref();
    let inline = matches!(own, Some("center") | Some("right")) || (own != Some("left") && matches!(box_align, Some("center") | Some("right")));
    if inline {
        let w = if list == "check" { 1.1 * em } else { marker_w.max(em) };
        return (ind, w + 0.45 * em);
    }
    (ind + if list == "bullet" { 1.25 * em } else { 1.7 * em }, 0.0)
}

/// Where a paragraph's lines start (byte offsets), given each byte boundary's x (`x_at`).
/// A paragraph's lines: where each starts (bytes), each one's width, and whether an inline marker
/// stands on a line of its own above them.
struct Broken {
    starts: Vec<usize>,
    widths: Vec<f32>,
    marker_alone: bool,
}

fn break_lines(p: &str, width: f32, first_less: f32, x_at: &dyn Fn(usize) -> f32) -> Broken {
    let opps = opportunities(p);
    let content_end = |s: usize, o: usize| s + p[s..o].trim_end_matches([' ', '\t']).len();
    // An inline marker (an atomic inline) may be broken after: when the text's first word does not
    // fit beside it, the marker keeps the first line to itself and the text starts full width
    // below (rather than breaking the word to fit).
    let first_word = opps.first().copied().unwrap_or(p.len());
    let marker_alone = first_less > 0.0 && !p.is_empty() && x_at(content_end(0, first_word)) - x_at(0) > width - first_less + FIT_EPS;
    let first_less = if marker_alone { 0.0 } else { first_less };
    // The first line shares its width with an inline marker.
    let fits = |s: usize, e: usize| x_at(e) - x_at(s) <= width - if s == 0 { first_less } else { 0.0 } + FIT_EPS;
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
    Broken { starts, widths, marker_alone }
}

/// A shaped glyph: where its text starts (bytes), its x and right edge, its font, size, weight.
type Glyph = (usize, f32, f32, cosmic_text::fontdb::ID, f32, Weight);

/// The extent of an inline box of `font` at `size` around the baseline (above, below: CSS px):
/// its ascent and descent, half its leading (line height `lh` x size, less both) on each side.
///
/// In WebKit's units, as it lays lines out: lengths in 1/64 px (`LayoutUnit`), the line height
/// truncated to them, the font's ascent and descent rounded to whole px (`FontMetrics::ascent`),
/// half the leading the rest divided (truncated); the box's bottom what the line height leaves.
fn inline_extent(fs: &mut FontSystem, font: cosmic_text::fontdb::ID, weight: Weight, size: f32, lh: f32) -> (f32, f32) {
    let lu = |px: f32| (px * 64.0).floor() as i64;
    let line = lu(lh * size);
    let Some(f) = fs.get_font(font, weight) else {
        return ((line / 2) as f32 / 64.0, (line - line / 2) as f32 / 64.0);
    };
    let m = f.metrics();
    let upem = f32::from(m.units_per_em.max(1));
    let (a, d) = ((m.ascent * size / upem).round() as i64 * 64, (-m.descent * size / upem).round() as i64 * 64);
    let half = (line - (a + d)) / 2;
    let up = a + half;
    (up as f32 / 64.0, (line - up) as f32 / 64.0)
}

/// The first font a run's style finds (its family, weight and slant): its inline box's metrics.
fn primary_font(fs: &mut FontSystem, attrs: &Attrs, cache: &mut Vec<(String, (cosmic_text::fontdb::ID, Weight))>) -> Option<(cosmic_text::fontdb::ID, Weight)> {
    let key = format!("{:?}|{:?}|{:?}", attrs.family, attrs.weight, attrs.style);
    if let Some((_, f)) = cache.iter().find(|(k, _)| *k == key) {
        return Some(*f);
    }
    let mut buf = Buffer::new(fs, Metrics::new(16.0, 16.0));
    buf.set_text("x", attrs, Shaping::Advanced, None);
    buf.shape_until_scroll(fs, false);
    let f = buf.layout_runs().next().and_then(|r| r.glyphs.first().map(|g| (g.font_id, g.font_weight)))?;
    cache.push((key, f));
    Some(f)
}

/// UTF-16 offset to byte offset in `s` (clamped).
fn byte_offset(s: &str, u16: usize) -> usize {
    let mut n = 0;
    for (b, c) in s.char_indices() {
        if n >= u16 {
            return b;
        }
        n += c.len_utf16();
    }
    s.len()
}

/// One line as drawn: its text (bytes of its paragraph), where it starts along the paragraph's
/// one shaped line, its width (hanging spaces out), and its extent around its baseline.
#[derive(Clone, Debug)]
pub(crate) struct DrawLine {
    pub start: usize,
    pub end: usize,
    /// Where the next line starts (the spaces it ends with included).
    pub next: usize,
    pub x0: f32,
    pub width: f32,
    pub up: f32,
    pub down: f32,
}

/// What drawing a paragraph needs (render.rs).
pub(crate) struct DrawPara {
    /// Shaped on one line (no wrapping): x from the paragraph's start.
    pub glyphs: Vec<cosmic_text::LayoutGlyph>,
    /// Sorted `(byte_start, x)` boundaries from shaping + paragraph `end` x.
    pub x_breaks: Vec<(usize, f32)>,
    pub end_x: f32,
    pub lines: Vec<DrawLine>,
    /// Left padding (indent, a list's marker room) and an inline marker's share of the first line.
    pub pad: f32,
    pub inline: f32,
    pub marker_glyphs: Vec<cosmic_text::LayoutGlyph>,
    pub marker_w: f32,
    pub marker_alone: Option<(f32, f32)>,
    pub list: Option<String>,
    pub checked: bool,
    /// The paragraph's alignment (its own, else the box's).
    pub align: Option<String>,
    pub strut: (f32, f32),
    /// Its top in the box's content (a checkbox paragraph's padding inside it).
    pub top: f32,
    pub height: f32,
}

impl DrawPara {
    pub(crate) fn x_at(&self, byte_at: usize) -> f32 {
        let k = self.x_breaks.partition_point(|g| g.0 < byte_at);
        self.x_breaks.get(k).map_or(self.end_x, |g| g.1)
    }
}

/// A CSS colour: #rgb, #rrggbb (else black).
pub(crate) fn parse_color(c: Option<&str>) -> cosmic_text::Color {
    let h = c.unwrap_or("#000").trim_start_matches('#');
    let v = |s: &str| u8::from_str_radix(s, 16).unwrap_or(0);
    match h.len() {
        3 => cosmic_text::Color::rgb(v(&h[0..1]) * 17, v(&h[1..2]) * 17, v(&h[2..3]) * 17),
        6 | 8 => cosmic_text::Color::rgb(v(&h[0..2]), v(&h[2..4]), v(&h[4..6])),
        _ => cosmic_text::Color::rgb(0, 0, 0),
    }
}

/// Lays `b` out (see the crate's notes).
pub fn lay_out(b: &BoxText) -> Laid {
    lay_out_full(b).0
}

pub(crate) fn lay_out_full(b: &BoxText) -> (Laid, Vec<DrawPara>) {
    let mut fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    let metrics = Metrics::new(b.font_size, b.font_size * b.line_height);
    let base = Attrs::new()
        .family(Family::Name(&b.family))
        .weight(Weight(b.weight))
        .style(if b.italic { Style::Italic } else { Style::Normal })
        .color(parse_color(b.color.as_deref()))
        .metadata(if b.underline { UNDERLINE } else { 0 } | if b.strike { STRIKE } else { 0 });
    let n_paras = b.text.split('\n').count();
    let paras: Vec<ParaStyle> = (0..n_paras).map(|i| b.paras.get(i).cloned().unwrap_or_default()).collect();
    let markers = list_markers(&paras);
    let tunings = std::cell::RefCell::new(optical::Tunings::default());
    // Shapes one line's text in runs (no wrapping): each glyph's (start, x, x + w, ...), the
    // line's end, and the glyphs themselves (to draw).
    let shape = |fs: &mut FontSystem, runs: &[(&str, Attrs)], font: &mut String| -> (Vec<Glyph>, f32, Vec<cosmic_text::LayoutGlyph>) {
        let mut buf = Buffer::new(fs, metrics);
        buf.set_wrap(Wrap::None);
        buf.set_size(None, None);
        buf.set_rich_text(runs.iter().map(|(t, a)| (*t, a.clone())), &base, Shaping::Advanced, None);
        buf.shape_until_scroll(fs, false);
        let mut glyphs: Vec<Glyph> = Vec::new();
        let mut laid: Vec<cosmic_text::LayoutGlyph> = Vec::new();
        for run in buf.layout_runs() {
            let from = laid.len();
            laid.extend(run.glyphs.iter().cloned());
            optical::fit(fs, &mut tunings.borrow_mut(), &mut laid[from..]);
            for g in &laid[from..] {
                glyphs.push((g.start, g.x, g.x + g.w, g.font_id, g.font_size, g.font_weight));
                if font.is_empty() {
                    if let Some(face) = fs.db().face(g.font_id) {
                        *font = face.families.first().map(|f| f.0.clone()).unwrap_or_default();
                    }
                }
            }
        }
        glyphs.sort_by(|a, c| a.0.cmp(&c.0).then(a.1.total_cmp(&c.1)));
        let end = glyphs.iter().map(|g| g.2).fold(0.0f32, f32::max);
        (glyphs, end, laid)
    };
    let mut lines = Vec::new();
    let mut widths = Vec::new();
    let mut marker_alone = Vec::new();
    let mut heights = Vec::new();
    let mut draws = Vec::new();
    let mut strut_font: Option<Option<(cosmic_text::fontdb::ID, Weight)>> = None;
    let mut primaries = Vec::new();
    let mut font = String::new();
    let mut at16 = 0usize;
    let mut top = 0.0f32;
    for (i, p) in b.text.split('\n').enumerate() {
        let p16 = p.encode_utf16().count();
        // The paragraph's runs: its slices of the spans, each with the box's style overridden.
        let mut cuts = vec![0, p.len()];
        for sp in &b.spans {
            for o in [sp.start, sp.end] {
                if o > at16 && o < at16 + p16 {
                    cuts.push(byte_offset(p, o - at16));
                }
            }
        }
        cuts.sort_unstable();
        cuts.dedup();
        // Each run's size when it lies in a span (an inline element of its own), None in the
        // paragraph's own text (its strut stands for it).
        let mut run_sizes: Vec<Option<f32>> = Vec::new();
        let runs: Vec<(&str, Attrs)> = cuts
            .windows(2)
            .map(|w| {
                let mid16 = at16 + utf16_offset(p, w[0]);
                let mut a = base.clone();
                let mut size = None;
                // Later spans over earlier ones (the page nests them in their order).
                for sp in b.spans.iter().filter(|sp| sp.start <= mid16 && mid16 < sp.end) {
                    if let Some(bold) = sp.bold {
                        a = a.weight(Weight(if bold { 700 } else { 400 }));
                    }
                    if let Some(it) = sp.italic {
                        a = a.style(if it { Style::Italic } else { Style::Normal });
                    }
                    if let Some(z) = sp.size {
                        a = a.metrics(Metrics::new(z, z * b.line_height));
                    }
                    size = Some(sp.size.unwrap_or(size.unwrap_or(b.font_size)));
                    if let Some(f) = &sp.family {
                        a = a.family(Family::Name(f));
                    }
                    if sp.color.is_some() {
                        a = a.color(parse_color(sp.color.as_deref()));
                    }
                    if sp.underline.is_some() || sp.strike.is_some() {
                        let mut m = a.metadata;
                        if let Some(u) = sp.underline {
                            m = if u { m | UNDERLINE } else { m & !UNDERLINE };
                        }
                        if let Some(st) = sp.strike {
                            m = if st { m | STRIKE } else { m & !STRIKE };
                        }
                        a = a.metadata(m);
                    }
                }
                run_sizes.push(size);
                (&p[w[0]..w[1]], a)
            })
            .collect();
        let (glyphs, end, laid) = shape(&mut fs, &runs, &mut font);
        let x_at = |at: usize| -> f32 {
            let k = glyphs.partition_point(|g| g.0 < at);
            glyphs.get(k).map_or(end, |g| g.1)
        };
        // The paragraph's strut: its own font (the box's style) at the box's size.
        let strut = strut_font.get_or_insert_with(|| {
            let (g, _, _) = shape(&mut fs, &[("x", base.clone())], &mut String::new());
            g.first().map(|g| (g.3, g.5))
        });
        let (marker_w, marker_glyphs) = if markers[i].is_empty() {
            (0.0, Vec::new())
        } else {
            let (_, w, g) = shape(&mut fs, &[(&markers[i], base.clone())], &mut String::new());
            (w, g)
        };
        let (pad, inline) = para_geometry(&paras[i], b.align.as_deref(), b.font_size, marker_w);
        let br = break_lines(p, (b.width - pad).max(1.0), inline, &x_at);
        // Each line's height: the inline boxes on it (the strut and each run's font and size).
        let lh = b.line_height;
        let strut_ext = strut.map_or((lh * b.font_size / 2.0, lh * b.font_size / 2.0), |(id, w)| inline_extent(&mut fs, id, w, b.font_size, lh));
        let lu = |px: f32| (px * 64.0).floor() / 64.0;
        let check = paras[i].list.as_deref() == Some("check");
        let mut para_h = 0.0;
        let mut dlines = Vec::new();
        for (k, &a) in br.starts.iter().enumerate() {
            let e = br.starts.get(k + 1).copied().unwrap_or(p.len());
            // The runs on the line, each an inline box of its first font (a glyph another font
            // stands in for does not make its line taller: CSS, the line height being set).
            let (mut up, mut down) = strut_ext;
            for (k2, w) in cuts.windows(2).enumerate() {
                if w[1] <= a || w[0] >= e || run_sizes[k2].is_none() {
                    continue;
                }
                let (size, attrs) = (run_sizes[k2].unwrap_or(b.font_size), &runs[k2].1);
                let primary = primary_font(&mut fs, attrs, &mut primaries);
                if let Some((id, wt)) = primary {
                    let (u, d) = inline_extent(&mut fs, id, wt, size, lh);
                    up = up.max(u);
                    down = down.max(d);
                }
            }
            para_h += up + down;
            let ce = a + p[a..e].trim_end_matches([' ', '\t']).len();
            dlines.push(DrawLine { start: a, end: ce, next: e, x0: x_at(a), width: br.widths[k], up, down });
        }
        let mut alone = None;
        if br.marker_alone {
            // The marker's own line: as tall as the strut (a checkbox: its 1.1 em box lowered 0.2 em).
            let (mut up, mut down) = strut_ext;
            if check {
                up = up.max(0.9 * b.font_size);
                down = down.max(0.2 * b.font_size);
            }
            para_h += up + down;
            alone = Some((up, down));
        }
        // A paragraph is at least one line high (an empty one holds a line break); lengths in
        // WebKit's 1/64 px (truncated).
        para_h = para_h.max(lu(lh * b.font_size));
        if check {
            para_h += 2.0 * lu(0.18 * b.font_size);
        }
        heights.push(para_h);
        let x_breaks = glyphs.iter().map(|g| (g.0, g.1)).collect();
        draws.push(DrawPara {
            glyphs: laid,
            x_breaks,
            end_x: end,
            lines: dlines,
            pad,
            inline,
            marker_glyphs,
            marker_w,
            marker_alone: alone,
            list: paras[i].list.clone(),
            checked: paras[i].checked.unwrap_or(false),
            align: paras[i].align.clone().or_else(|| b.align.clone()),
            strut: strut_ext,
            top,
            height: para_h,
        });
        top += para_h;
        lines.push(br.starts.into_iter().map(|o| utf16_offset(p, o)).collect());
        widths.push(br.widths);
        marker_alone.push(br.marker_alone);
        at16 += p16 + 1;
    }
    let height = heights.iter().sum();
    (Laid { lines, markers, marker_alone, font, widths, heights, height }, draws)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A platform's folders walked and its generic families set from its lists: the first family
    /// the folders hold, names missing skipped, a hidden name's prefix matching (iOS's `.SF UI`).
    #[test]
    fn platform_fonts_set_the_generic_families_from_their_folders() {
        const TEST: PlatformFonts = PlatformFonts {
            dirs: &["/usr/share/fonts/TTF", "/usr/share/fonts/liberation", "/usr/share/fonts/noto"],
            system_ui: &["No Such Font", "DejaVu Sans"],
            sans_serif: &["Not Installed", "Liberation Sans", "DejaVu Sans"],
            serif: &["DejaVu Serif"],
            monospace: &["Liberation Mono"],
            cursive: &["Missing"],
            fantasy: &[],
        };
        let mut db = cosmic_text::fontdb::Database::new();
        let ui = use_platform_fonts(&mut db, &TEST);
        if db.is_empty() {
            return; // no such folders here
        }
        assert_eq!(ui.as_deref(), Some("DejaVu Sans"));
        use cosmic_text::fontdb::Family as F;
        let has = |n: &str| db.faces().any(|f| f.families.iter().any(|(x, _)| x == n));
        if has("Liberation Sans") {
            assert_eq!(db.family_name(&F::SansSerif), "Liberation Sans");
        }
        if has("Liberation Mono") {
            assert_eq!(db.family_name(&F::Monospace), "Liberation Mono");
        }
        // Cursive had no family installed: fontdb's own default is kept.
        assert_eq!(db.family_name(&F::Cursive), cosmic_text::fontdb::Database::new().family_name(&F::Cursive));
    }

    fn family() -> String {
        // Any sans the system has (the test only checks wrapping behaviour, not a font).
        let fs = fonts().lock().unwrap();
        let names: Vec<String> = fs.db().faces().flat_map(|f| f.families.iter().map(|x| x.0.clone())).collect();
        ["DejaVu Sans", "Noto Sans", "Liberation Sans", "Cantarell"].iter().find(|n| names.iter().any(|x| x == *n)).map(|s| s.to_string()).unwrap_or_else(|| names.first().cloned().unwrap_or_default())
    }

    #[test]
    fn wraps_at_spaces_breaks_long_words_and_keeps_paragraphs() {
        let f = family();
        let b = BoxText { text: "one two three four five six seven\n\nsupercalifragilisticexpialidocious".into(), width: 80.0, font_size: 16.0, line_height: 1.35, family: f, weight: 400, italic: false, align: None, paras: vec![], spans: vec![], color: None, background: None, radius: None, padding: None, min_height: 0.0, underline: false, strike: false };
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

    #[test]
    fn markers_number_as_the_page_does() {
        let p = |list: Option<&str>, level: u8| ParaStyle { list: list.map(Into::into), level: Some(level), ..Default::default() };
        let paras = vec![p(Some("number"), 0), p(Some("number"), 1), p(Some("number"), 1), p(Some("number"), 2), p(Some("number"), 0), p(Some("bullet"), 1), p(Some("check"), 0), p(None, 0), p(Some("number"), 0), p(Some("letter"), 0)];
        assert_eq!(list_markers(&paras), ["1.", "A.", "B.", "a.", "2.", "◦", "", "", "1.", "b."]);
        assert_eq!(letters(27, true), "AA");
    }

    #[test]
    fn font_stacks_resolve_as_a_browser_picks() {
        let f = family();
        // A family the system lacks is skipped; the first it holds is taken, by its own name.
        assert_eq!(resolve_family(&format!("\"No Such Font\", '{}', serif", f.to_lowercase())), f);
        // Generic and UI names: the database's choices, never empty.
        let sans = resolve_family("-apple-system, system-ui, sans-serif");
        assert!(!sans.is_empty());
        assert_eq!(resolve_family("\"Nothing Here\""), sans);
        assert!(!resolve_family("Nothing, monospace").is_empty());
    }

    #[test]
    fn cursor_hit_test_caret_selection_and_edit_roundtrip() {
        let f = family();
        let mut b = BoxText {
            text: "Hello world\nFirst check\nSecond item".into(),
            width: 140.0,
            font_size: 16.0,
            line_height: 1.35,
            family: f,
            weight: 400,
            italic: false,
            align: None,
            paras: vec![
                ParaStyle::default(),
                ParaStyle { list: Some("check".into()), checked: Some(false), ..Default::default() },
                ParaStyle { list: Some("check".into()), checked: Some(true), ..Default::default() },
            ],
            spans: vec![SpanStyle { start: 0, end: 5, bold: Some(true), ..Default::default() }],
            color: Some("#111827".into()),
            background: None,
            radius: None,
            padding: Some([8.0, 6.0]), min_height: 0.0,
            underline: false,
            strike: false,
        };

        // 1. Checkbox hit test vs text area
        let pp1 = cursor::placed_para(&b, &lay_out_full(&b).1[1]);
        let [cb_x0, cb_y0, cb_x1, cb_y1] = pp1.checkbox_hit.expect("checkbox hitbox");
        let cb_hit = hit_test(&b, (cb_x0 + cb_x1) * 0.5, (cb_y0 + cb_y1) * 0.5);
        assert_eq!(cb_hit.checkbox_para, Some(1), "{cb_hit:?}");
        assert!(toggle_checkbox(&mut b, 1));
        assert_eq!(b.paras[1].checked, Some(true));

        // 2. Caret round-trip via hit_test(caret_rect)
        let cr = caret_rect(&b, 6); // 'w' in "Hello world"
        let hit = hit_test(&b, cr.x, cr.y + cr.height * 0.5);
        assert_eq!(hit.offset, 6, "caret/hit round-trip mismatch: {cr:?} -> {hit:?}");

        // 3. Multi-line selection rects
        let sels = selection_rects(&b, 2, 17);
        assert!(sels.len() >= 2, "expected selection spanning multiple lines/paras: {sels:?}");

        // 4. Cursor movement Up/Down preserving goal_x, and Left/Right
        let (down_off, gx) = move_caret(&b, 6, MoveDir::Down, None);
        assert!(down_off > 6 && gx.is_some());
        let (up_off, _) = move_caret(&b, down_off, MoveDir::Up, gx);
        assert!(up_off <= 11);

        // 5. Rich edit preserving/shifting spans & inheriting checklist para
        let caret = replace_range(&mut b, 5, 5, "\nnext");
        assert_eq!(caret, 10);
        assert_eq!(b.spans[0].start, 0);
        assert_eq!(b.spans[0].end, 5);
        assert!(b.text.starts_with("Hello\nnext world"));
    }

    /// A box the page made taller than its text keeps that height: its background was drawn short.
    #[test]
    fn a_box_is_as_tall_as_the_page_made_it() {
        let b = |min_height: f32| -> BoxText {
            serde_json::from_value(serde_json::json!({
                "text": "one", "width": 100.0, "fontSize": 16.0, "lineHeight": 1.35, "family": "sans-serif",
                "background": "#dddddd", "minHeight": min_height,
            })).unwrap()
        };
        let (own, taller) = (render(&b(0.0), 1.0, (0.0, 0.0)), render(&b(90.0), 1.0, (0.0, 0.0)));
        assert!(own.height < 40 && taller.height == 90, "{} {}", own.height, taller.height);
    }
}
