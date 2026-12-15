//! Text hit-testing, caret positioning, selection rectangles, cursor navigation, and rich-text
//! editing over `crates/text`'s WebKit-exact layout (`docs/native-editor.md` S3).
//!
//! Coordinates returned here are CSS pixels relative to the box's top-left corner `(0, 0)`
//! (including padding), sharing exact line baselines and checkbox bounds with `render.rs`.

use crate::{byte_offset, lay_out_full, utf16_offset, BoxText, DrawPara, ParaStyle};
use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;

/// A placed visual line inside a paragraph (CSS px relative to the box top-left `(0, 0)`).
pub(crate) struct PlacedLine {
    pub start: usize,
    pub end: usize,
    pub next: usize,
    /// Paragraph-local x added to shaped glyph x (`x_text + glyph_x = box-local CSS x`).
    pub tx: f32,
    pub content_x: f32,
    pub top: f32,
    pub up: f32,
    pub down: f32,
    pub baseline: f32,
    pub with_inline_marker: bool,
}

/// Visual and hit geometry for one paragraph, shared by `render.rs` and `cursor.rs`.
pub(crate) struct PlacedPara {
    pub para_top: f32,
    pub check: bool,
    pub opacity: f32,
    pub level_ind: f32,
    pub inline_box: f32,
    pub align_off_inline: f32,
    /// Visual checkbox rectangle `[x, y, size, size]`, when `list == "check"`.
    pub checkbox_visual: Option<[f32; 4]>,
    /// Pointer checkbox hitbox `[x0, y0, x1, y1]` matching DOM `checkboxAt`, when `list == "check"`.
    pub checkbox_hit: Option<[f32; 4]>,
    pub lines: Vec<PlacedLine>,
}

pub(crate) fn placed_para(b: &BoxText, d: &DrawPara) -> PlacedPara {
    let [padx, pady] = b.padding.unwrap_or([0.0, 0.0]);
    let em = b.font_size;
    let lu = |px: f32| (px * 64.0).floor() / 64.0;
    let check = d.list.as_deref() == Some("check");
    let opacity = if check && d.checked { 0.55 } else { 1.0 };
    let level_ind = d.pad
        - match d.list.as_deref() {
            None => 0.0,
            _ if d.inline > 0.0 => 0.0,
            Some("bullet") => 1.25 * em,
            Some(_) => 1.7 * em,
        };
    let para_top = pady + d.top;
    let mut y = para_top + if check { lu(0.18 * em) } else { 0.0 };
    let room = b.width - d.pad;
    let align_off = |content: f32| match d.align.as_deref() {
        Some("center") => (room - content) / 2.0,
        Some("right") => room - content,
        _ => 0.0,
    };
    let inline_box = d.inline - 0.45 * em;
    let align_off_inline = align_off(inline_box);

    let mut checkbox_visual = None;
    let mut checkbox_hit = None;
    let cb_size = 1.1 * em;
    if d.list.is_some() && d.inline == 0.0 && check {
        let top = para_top + 0.18 * em + (b.line_height * em - cb_size) / 2.0;
        let cx = padx + level_ind + 0.15 * em;
        checkbox_visual = Some([cx, top, cb_size, cb_size]);
        checkbox_hit = Some([
            padx + level_ind - 4.0,
            para_top,
            padx + d.pad + 2.0,
            para_top + d.height,
        ]);
    }

    if let Some((up, down)) = d.marker_alone {
        if check {
            let cx = padx + d.pad + align_off_inline;
            let cy = y + up - 0.9 * em;
            checkbox_visual = Some([cx, cy, cb_size, cb_size]);
            checkbox_hit = Some([
                cx - 4.0,
                y - 2.0,
                cx + d.inline + 4.0,
                y + up + down + 2.0,
            ]);
        }
        y += up + down;
    }

    let mut lines = Vec::with_capacity(d.lines.len());
    for (k, line) in d.lines.iter().enumerate() {
        let baseline = y + line.up;
        let with_inline_marker = k == 0 && d.inline > 0.0 && d.marker_alone.is_none();
        let content = line.width + if with_inline_marker { d.inline } else { 0.0 };
        let x = padx + d.pad + align_off(content);
        if with_inline_marker && check {
            let cy = baseline - 0.9 * em;
            checkbox_visual = Some([x, cy, cb_size, cb_size]);
            checkbox_hit = Some([
                x - 4.0,
                y - 2.0,
                x + d.inline + 4.0,
                y + line.up + line.down + 2.0,
            ]);
        }
        let content_x = x + if with_inline_marker { d.inline } else { 0.0 };
        let tx = content_x - line.x0;
        lines.push(PlacedLine {
            start: line.start,
            end: line.end,
            next: line.next,
            tx,
            content_x,
            top: y,
            up: line.up,
            down: line.down,
            baseline,
            with_inline_marker,
        });
        y += line.up + line.down;
    }

    PlacedPara {
        para_top,
        check,
        opacity,
        level_ind,
        inline_box,
        align_off_inline,
        checkbox_visual,
        checkbox_hit,
        lines,
    }
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HitResult {
    pub offset: usize,
    pub para: usize,
    pub line: usize,
    pub trailing: bool,
    pub checkbox_para: Option<usize>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaretRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub para: usize,
    pub line: usize,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SelRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MoveDir {
    Left,
    Right,
    Up,
    Down,
    LineStart,
    LineEnd,
    DocStart,
    DocEnd,
}

/// UTF-16 offset where paragraph `pi` begins inside `text`.
fn para_start_u16(text: &str, pi: usize) -> usize {
    let mut off = 0usize;
    for (idx, p) in text.split('\n').enumerate() {
        if idx == pi {
            return off;
        }
        off += p.encode_utf16().count() + 1;
    }
    off
}

fn total_u16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Visual line lookup helper: `(para_idx, line_idx, placed_line_ref)` ordered top-to-bottom.
fn hit_line_in_para<'a>(p_str: &str, pp: &'a PlacedPara, d: &DrawPara, li: usize, x: f32) -> (usize, bool) {
    let Some(pl) = pp.lines.get(li) else {
        return (0, false);
    };
    if pl.start >= pl.end {
        return (pl.start, false);
    }
    let slice = &p_str[pl.start..pl.end];
    let mut prev_g_start = pl.start;
    for (rel, _) in slice.grapheme_indices(true) {
        let gs = pl.start + rel;
        let ge = slice[rel..]
            .grapheme_indices(true)
            .nth(1)
            .map_or(pl.end, |(n, _)| pl.start + rel + n);
        let x0 = pl.tx + d.x_at(gs);
        let x1 = pl.tx + d.x_at(ge);
        if x <= (x0 + x1) * 0.5 {
            return (gs, false);
        }
        prev_g_start = ge;
    }
    (prev_g_start, pl.end < p_str.len())
}

/// Hit-tests CSS point `(x, y)` (box-local, relative to top-left `(0, 0)`) against `b`.
pub fn hit_test(b: &BoxText, x: f32, y: f32) -> HitResult {
    let (_, draws) = lay_out_full(b);
    let placed: Vec<PlacedPara> = draws.iter().map(|d| placed_para(b, d)).collect();
    let paras: Vec<&str> = b.text.split('\n').collect();

    let mut checkbox_para = None;
    for (pi, pp) in placed.iter().enumerate() {
        if let Some([x0, y0, x1, y1]) = pp.checkbox_hit {
            if x >= x0 && x <= x1 && y >= y0 && y <= y1 {
                checkbox_para = Some(pi);
                break;
            }
        }
    }

    if draws.is_empty() {
        return HitResult { checkbox_para, ..Default::default() };
    }

    // Flatten visual lines top-to-bottom so we pick exact nearest line even between paragraphs.
    let mut best_pi = 0usize;
    let mut best_li = 0usize;
    let mut best_dist = f32::INFINITY;
    for (pi, pp) in placed.iter().enumerate() {
        for (li, pl) in pp.lines.iter().enumerate() {
            let bot = pl.top + pl.up + pl.down;
            let dist = if y < pl.top {
                pl.top - y
            } else if y > bot {
                y - bot
            } else {
                0.0
            };
            if dist < best_dist {
                best_dist = dist;
                best_pi = pi;
                best_li = li;
            }
        }
    }

    let p_str = paras.get(best_pi).copied().unwrap_or("");
    let (byte_pos, trailing) = hit_line_in_para(p_str, &placed[best_pi], &draws[best_pi], best_li, x);
    let offset = para_start_u16(&b.text, best_pi) + utf16_offset(p_str, byte_pos);
    HitResult {
        offset,
        para: best_pi,
        line: best_li,
        trailing,
        checkbox_para,
    }
}

/// Locates `(para_idx, byte_in_para, line_idx)` for UTF-16 offset `offset16`.
fn locate_u16(b: &BoxText, placed: &[PlacedPara], offset16: usize) -> (usize, usize, usize) {
    let clamped = offset16.min(total_u16(&b.text));
    let mut at16 = 0usize;
    let paras: Vec<&str> = b.text.split('\n').collect();
    for (pi, p_str) in paras.iter().enumerate() {
        let p16 = p_str.encode_utf16().count();
        if clamped <= at16 + p16 || pi + 1 == paras.len() {
            let rel16 = clamped.saturating_sub(at16).min(p16);
            let byte_pos = byte_offset(p_str, rel16);
            let lines = &placed[pi].lines;
            let mut li = lines.len().saturating_sub(1);
            for (k, pl) in lines.iter().enumerate() {
                if byte_pos < pl.next || k + 1 == lines.len() {
                    li = k;
                    break;
                }
            }
            return (pi, byte_pos, li);
        }
        at16 += p16 + 1;
    }
    (0, 0, 0)
}

/// Exact caret rectangle (CSS px inside box) for UTF-16 offset `offset16`.
pub fn caret_rect(b: &BoxText, offset16: usize) -> CaretRect {
    let (_, draws) = lay_out_full(b);
    let placed: Vec<PlacedPara> = draws.iter().map(|d| placed_para(b, d)).collect();
    if placed.is_empty() || placed[0].lines.is_empty() {
        let [padx, pady] = b.padding.unwrap_or([0.0, 0.0]);
        return CaretRect { x: padx, y: pady, width: 2.0, height: b.font_size * b.line_height, para: 0, line: 0 };
    }
    let (pi, byte_pos, li) = locate_u16(b, &placed, offset16);
    let pl = &placed[pi].lines[li];
    let raw_x = pl.tx + draws[pi].x_at(byte_pos.min(pl.end));
    let [padx, _] = b.padding.unwrap_or([0.0, 0.0]);
    let x = raw_x.clamp(0.0, (b.width + 2.0 * padx).max(2.0));
    CaretRect {
        x,
        y: pl.top,
        width: 2.0,
        height: pl.up + pl.down,
        para: pi,
        line: li,
    }
}

/// Multi-line selection highlight rectangles (CSS px inside box) for UTF-16 range `a16..b16`.
pub fn selection_rects(b: &BoxText, a16: usize, b16: usize) -> Vec<SelRect> {
    let total = total_u16(&b.text);
    let lo = a16.min(b16).min(total);
    let hi = a16.max(b16).min(total);
    if lo == hi {
        return Vec::new();
    }
    let (_, draws) = lay_out_full(b);
    let placed: Vec<PlacedPara> = draws.iter().map(|d| placed_para(b, d)).collect();
    let mut out = Vec::new();
    let mut at16 = 0usize;
    for (pi, p_str) in b.text.split('\n').enumerate() {
        let p16 = p_str.encode_utf16().count();
        let para_end16 = at16 + p16;
        if hi >= at16 && lo <= para_end16 {
            for (li, pl) in placed[pi].lines.iter().enumerate() {
                let ls16 = at16 + utf16_offset(p_str, pl.start);
                let le16 = at16 + utf16_offset(p_str, pl.next);
                let is_last_line = li + 1 == placed[pi].lines.len();
                let line_max16 = if is_last_line && hi > para_end16 { para_end16 + 1 } else { le16 };
                let s0 = lo.max(ls16);
                let s1 = hi.min(line_max16);
                if s1 < s0 || (s1 == s0 && !(s0 == ls16 && is_last_line && hi > para_end16)) {
                    continue;
                }
                let b0 = byte_offset(p_str, s0.saturating_sub(at16)).min(pl.end);
                let b1 = byte_offset(p_str, s1.saturating_sub(at16).min(p16)).min(pl.end);
                let x0 = pl.tx + draws[pi].x_at(b0);
                let mut x1 = pl.tx + draws[pi].x_at(b1);
                if is_last_line && hi > para_end16 {
                    x1 = x1.max(x0 + 0.35 * b.font_size);
                }
                if x1 > x0 {
                    out.push(SelRect {
                        x: x0,
                        y: pl.top,
                        width: x1 - x0,
                        height: pl.up + pl.down,
                    });
                }
            }
        }
        at16 += p16 + 1;
    }
    out
}

/// Moves the caret from `offset16` in `dir`, preserving `goal_x` across Up/Down steps.
pub fn move_caret(b: &BoxText, offset16: usize, dir: MoveDir, goal_x: Option<f32>) -> (usize, Option<f32>) {
    let total = total_u16(&b.text);
    let cur = offset16.min(total);
    match dir {
        MoveDir::DocStart => (0, None),
        MoveDir::DocEnd => (total, None),
        MoveDir::Left => {
            if cur == 0 {
                return (0, None);
            }
            let bpos = byte_offset(&b.text, cur);
            let prev = b.text[..bpos].grapheme_indices(true).next_back().map_or(0, |(g, _)| g);
            (utf16_offset(&b.text, prev), None)
        }
        MoveDir::Right => {
            if cur >= total {
                return (total, None);
            }
            let bpos = byte_offset(&b.text, cur);
            let next = b.text[bpos..].grapheme_indices(true).nth(1).map_or(b.text.len(), |(g, _)| bpos + g);
            (utf16_offset(&b.text, next), None)
        }
        MoveDir::LineStart | MoveDir::LineEnd => {
            let (_, draws) = lay_out_full(b);
            let placed: Vec<PlacedPara> = draws.iter().map(|d| placed_para(b, d)).collect();
            let (pi, _, li) = locate_u16(b, &placed, cur);
            let Some(pl) = placed.get(pi).and_then(|pp| pp.lines.get(li)) else {
                return (cur, None);
            };
            let p_str = b.text.split('\n').nth(pi).unwrap_or("");
            let byte = if dir == MoveDir::LineStart { pl.start } else { pl.end };
            (para_start_u16(&b.text, pi) + utf16_offset(p_str, byte), None)
        }
        MoveDir::Up | MoveDir::Down => {
            let (_, draws) = lay_out_full(b);
            let placed: Vec<PlacedPara> = draws.iter().map(|d| placed_para(b, d)).collect();
            let (pi, byte_pos, li) = locate_u16(b, &placed, cur);
            let cur_pl = &placed[pi].lines[li];
            let gx = goal_x.unwrap_or_else(|| cur_pl.tx + draws[pi].x_at(byte_pos.min(cur_pl.end)));
            let (t_pi, t_li) = if dir == MoveDir::Up {
                if li > 0 {
                    (pi, li - 1)
                } else if pi > 0 {
                    (pi - 1, placed[pi - 1].lines.len().saturating_sub(1))
                } else {
                    return (0, Some(gx));
                }
            } else if li + 1 < placed[pi].lines.len() {
                (pi, li + 1)
            } else if pi + 1 < placed.len() {
                (pi + 1, 0)
            } else {
                return (total, Some(gx));
            };
            let p_str = b.text.split('\n').nth(t_pi).unwrap_or("");
            let (bpos, _) = hit_line_in_para(p_str, &placed[t_pi], &draws[t_pi], t_li, gx);
            (para_start_u16(&b.text, t_pi) + utf16_offset(p_str, bpos), Some(gx))
        }
    }
}

/// Replaces UTF-16 range `start16..end16` in `b` with `insert`, adjusting `spans` and `paras` to
/// match OpenNote rich-text semantics. Returns the new UTF-16 caret offset after `insert`.
pub fn replace_range(b: &mut BoxText, start16: usize, end16: usize, insert: &str) -> usize {
    let old_total = total_u16(&b.text);
    let lo = start16.min(end16).min(old_total);
    let hi = start16.max(end16).min(old_total);
    let insert16 = insert.encode_utf16().count();

    // Locate paragraph indices spanning `lo..hi` before mutating text.
    let p_count_before = b.text.split('\n').count();
    let mut paras: Vec<ParaStyle> = (0..p_count_before)
        .map(|i| b.paras.get(i).cloned().unwrap_or_default())
        .collect();
    let para_at = |text: &str, u16_pos: usize| -> usize {
        let mut at = 0usize;
        let mut last = 0usize;
        for (i, p) in text.split('\n').enumerate() {
            last = i;
            let len = p.encode_utf16().count();
            if u16_pos <= at + len {
                return i;
            }
            at += len + 1;
        }
        last
    };
    let p_lo = para_at(&b.text, lo);
    let p_hi = para_at(&b.text, hi);

    // Splice text.
    let b_lo = byte_offset(&b.text, lo);
    let b_hi = byte_offset(&b.text, hi);
    let mut next_text = String::with_capacity(b.text.len() - (b_hi - b_lo) + insert.len());
    next_text.push_str(&b.text[..b_lo]);
    next_text.push_str(insert);
    next_text.push_str(&b.text[b_hi..]);

    // Shift/clamp spans cleanly.
    let delta = insert16 as isize - (hi - lo) as isize;
    b.spans = b
        .spans
        .drain(..)
        .filter_map(|mut sp| {
            if sp.end <= lo {
                Some(sp)
            } else if sp.start >= hi {
                sp.start = (sp.start as isize + delta).max(0) as usize;
                sp.end = (sp.end as isize + delta).max(0) as usize;
                (sp.end > sp.start).then_some(sp)
            } else {
                let new_start = if sp.start <= lo { sp.start } else { lo + insert16 };
                let new_end = if sp.end >= hi {
                    (sp.end as isize + delta).max(0) as usize
                } else {
                    lo
                };
                sp.start = new_start;
                sp.end = new_end;
                (sp.end > sp.start).then_some(sp)
            }
        })
        .collect();

    // Update paragraph styles across merged and inserted newlines.
    if p_hi > p_lo {
        let lo_empty = b.text.split('\n').nth(p_lo).is_some_and(str::is_empty);
        if lo_empty && paras.get(p_hi).and_then(|p| p.list.as_ref()).is_some() {
            paras[p_lo] = paras[p_hi].clone();
        }
        paras.drain((p_lo + 1)..=p_hi);
    }
    let ins_newlines = insert.matches('\n').count();
    if ins_newlines > 0 {
        let cur_line_empty = insert == "\n"
            && lo == hi
            && b.text.split('\n').nth(p_lo).is_some_and(str::is_empty);
        if cur_line_empty && paras[p_lo].list.is_some() {
            // Pressing Return on an empty list item exits the list without adding a bullet.
            paras[p_lo].list = None;
            paras[p_lo].level = None;
            paras[p_lo].checked = None;
            paras[p_lo].num = None;
            next_text = b.text.clone();
            b.paras = paras;
            b.text = next_text;
            return lo;
        }
        let template = ParaStyle {
            list: paras[p_lo].list.clone(),
            level: paras[p_lo].level,
            checked: if paras[p_lo].list.as_deref() == Some("check") {
                Some(false)
            } else {
                None
            },
            num: None,
            align: paras[p_lo].align.clone(),
        };
        for k in 1..=ins_newlines {
            paras.insert(p_lo + k, template.clone());
        }
    }

    b.text = next_text;
    b.paras = paras;
    lo + insert16
}

/// Toggles checkbox paragraph `para` in `b`, returning true if toggled.
pub fn toggle_checkbox(b: &mut BoxText, para: usize) -> bool {
    let n = b.text.split('\n').count();
    if para >= n {
        return false;
    }
    if b.paras.len() < n {
        b.paras.resize_with(n, ParaStyle::default);
    }
    if b.paras[para].list.as_deref() != Some("check") {
        return false;
    }
    let next = !b.paras[para].checked.unwrap_or(false);
    b.paras[para].checked = Some(next);
    true
}
