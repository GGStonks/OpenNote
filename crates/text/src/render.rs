//! A text box drawn by Rust (docs/native-editor.md S3 step 4): from its layout (lib.rs), at
//! `scale` device px per CSS px, as the page draws it (RICH_TEXT_CSS): its background with its
//! rounded corners, each paragraph's lines at their baselines, aligned, in their runs' colours;
//! list markers beside the text (a number or letter left in 1.4 em, a bullet centred in 1 em) or,
//! in a list aligned center or right, inline before it; checkboxes (a ring of max(1 px, 0.08 em),
//! filled with a white tick when checked, a checked item at 55 % opacity, struck through).
//! Underline and strike-through as WebKit draws them (measured on WebKit 26.5, every test font at
//! 12-28 px): as thick as the font size / 16 in whole device px (rounded); the underline from 1 CSS
//! px below the baseline, the strike-through's top at 0.3 of its font's ascent plus half its
//! thickness above it (rounded down: one font at one size was a row off). Glyphs rasterised by
//! swash (cosmic-text's SwashCache), shapes by zeno.

use crate::{fonts, lay_out_full, parse_color, BoxText, DrawPara, STRIKE, UNDERLINE};
use cosmic_text::{Color, LayoutGlyph, SwashCache, SwashContent};
use zeno::{Fill, Mask, Stroke, Style};

/// A box drawn: its size in device px and its pixels (RGBA, not premultiplied).
pub struct Rendered {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Pixels being drawn, premultiplied.
struct Canvas {
    w: u32,
    h: u32,
    px: Vec<f32>,
}

impl Canvas {
    /// Paints `color` at `alpha` (0..1) over pixel (x, y).
    fn blend(&mut self, x: i32, y: i32, color: Color, alpha: f32) {
        if x < 0 || y < 0 || x >= self.w as i32 || y >= self.h as i32 || alpha <= 0.0 {
            return;
        }
        let a = alpha * f32::from(color.a()) / 255.0;
        let i = ((y as u32 * self.w + x as u32) * 4) as usize;
        let src = [f32::from(color.r()) / 255.0 * a, f32::from(color.g()) / 255.0 * a, f32::from(color.b()) / 255.0 * a, a];
        for c in 0..4 {
            self.px[i + c] = src[c] + self.px[i + c] * (1.0 - a);
        }
    }

    /// A coverage mask (zeno) placed at its placement.
    fn mask(&mut self, data: &[u8], left: i32, top: i32, w: u32, h: u32, color: Color, opacity: f32) {
        for y in 0..h {
            for x in 0..w {
                let cov = f32::from(data[(y * w + x) as usize]) / 255.0;
                self.blend(left + x as i32, top + y as i32, color, cov * opacity);
            }
        }
    }

    /// An SVG path (device px) filled or stroked.
    fn path(&mut self, d: &str, style: Style, color: Color, opacity: f32) {
        let (data, p) = Mask::new(d).style(style).render();
        self.mask(&data, p.left, p.top, p.width, p.height, color, opacity);
    }
}

/// A rounded rectangle (device px) as SVG path data.
fn rounded(x: f32, y: f32, w: f32, h: f32, r: f32) -> String {
    let r = r.min(w / 2.0).min(h / 2.0).max(0.0);
    format!(
        "M{} {}H{}A{r} {r} 0 0 1 {} {}V{}A{r} {r} 0 0 1 {} {}H{}A{r} {r} 0 0 1 {} {}V{}A{r} {r} 0 0 1 {} {}Z",
        x + r, y, x + w - r, x + w, y + r, y + h - r, x + w - r, y + h, x + r, x, y + h - r, y + r, x + r, y
    )
}

/// A circle (device px) as SVG path data.
fn circle(cx: f32, cy: f32, r: f32) -> String {
    format!("M{} {cy}A{r} {r} 0 1 1 {} {cy}A{r} {r} 0 1 1 {} {cy}Z", cx - r, cx + r, cx - r)
}

/// Draws `glyphs` (shaped from x 0) with x shifted by `dx` and their baseline at `baseline` (CSS
/// px), at `scale`, the box's own corner `origin` device px (a fraction) from the canvas's pixel
/// grid as it lies on the screen.
#[allow(clippy::too_many_arguments)]
fn glyphs(cv: &mut Canvas, cache: &mut SwashCache, gl: &[&LayoutGlyph], dx: f32, baseline: f32, scale: f32, origin: (f32, f32), ink: Color, opacity: f32) {
    let mut fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    // The baseline on a whole device px of the screen, rounded as WebKit snaps it (physical()
    // would truncate).
    let base = (baseline * scale + origin.1).round();
    for g in gl {
        let p = g.physical((dx * scale + origin.0, base), scale);
        let Some(img) = cache.get_image(&mut fs, p.cache_key).as_ref() else { continue };
        let color = g.color_opt.unwrap_or(ink);
        let (l, t) = (p.x + img.placement.left, p.y - img.placement.top);
        match img.content {
            SwashContent::Mask => cv.mask(&img.data, l, t, img.placement.width, img.placement.height, color, opacity),
            SwashContent::Color | SwashContent::SubpixelMask => {
                for y in 0..img.placement.height {
                    for x in 0..img.placement.width {
                        let i = ((y * img.placement.width + x) * 4) as usize;
                        let c = Color::rgba(img.data[i], img.data[i + 1], img.data[i + 2], 255);
                        cv.blend(l + x as i32, t + y as i32, c, f32::from(img.data[i + 3]) / 255.0 * opacity);
                    }
                }
            }
        }
    }
}

/// Underlines and strikes through the decorated runs of a line's glyphs (each run of glyphs with
/// the same decorations and colour one rule, from its first glyph's left to its last's right).
#[allow(clippy::too_many_arguments)]
fn decorate(cv: &mut Canvas, gl: &[&LayoutGlyph], dx: f32, baseline: f32, scale: f32, origin: (f32, f32), ink: Color, opacity: f32, force_strike: bool) {
    let base = (baseline * scale + origin.1).round();
    let mut fs = fonts().lock().unwrap_or_else(|e| e.into_inner());
    let mut k = 0;
    while k < gl.len() {
        let deco = gl[k].metadata | if force_strike { STRIKE } else { 0 };
        let color = gl[k].color_opt.unwrap_or(ink);
        let mut e = k;
        while e + 1 < gl.len() && (gl[e + 1].metadata | if force_strike { STRIKE } else { 0 }) == deco && gl[e + 1].color_opt.unwrap_or(ink) == color && gl[e + 1].font_size == gl[k].font_size {
            e += 1;
        }
        if deco != 0 {
            let (x0, x1) = ((gl[k].x + dx) * scale + origin.0, (gl[e].x + gl[e].w + dx) * scale + origin.0);
            let size = gl[k].font_size;
            let t = (size / 16.0 * scale).round().max(1.0);
            let rect = |cv: &mut Canvas, top: f32| cv.path(&format!("M{x0} {top}H{x1}V{}H{x0}Z", top + t), Style::Fill(Fill::NonZero), color, opacity);
            if deco & UNDERLINE != 0 {
                rect(cv, base + scale.round());
            }
            if deco & STRIKE != 0 {
                let ascent = fs.get_font(gl[k].font_id, gl[k].font_weight).map_or(size * 0.9, |f| {
                    let m = f.metrics();
                    m.ascent * size / f32::from(m.units_per_em.max(1))
                });
                rect(cv, base - (0.3 * ascent * scale + t / 2.0).floor());
            }
        }
        k = e + 1;
    }
}

/// Draws a paragraph's list marker: beside the text at `x` (its box `w` wide, a bullet centred in
/// it), its baseline at `baseline`.
#[allow(clippy::too_many_arguments)]
fn marker(cv: &mut Canvas, cache: &mut SwashCache, d: &DrawPara, x: f32, w: f32, baseline: f32, scale: f32, origin: (f32, f32), ink: Color, opacity: f32) {
    let gl: Vec<&LayoutGlyph> = d.marker_glyphs.iter().collect();
    let dx = if d.list.as_deref() == Some("bullet") { x + (w - d.marker_w) / 2.0 } else { x };
    glyphs(cv, cache, &gl, dx, baseline, scale, origin, ink, opacity);
}

/// A checkbox (RICH_TEXT_CSS): its 1.1 em box at (x, y) (CSS px).
#[allow(clippy::too_many_arguments)]
fn checkbox(cv: &mut Canvas, x: f32, y: f32, em: f32, checked: bool, scale: f32, origin: (f32, f32), ink: Color, opacity: f32) {
    let size = 1.1 * em;
    let border = (0.08 * em).max(1.0);
    let (cx, cy, r) = ((x + size / 2.0) * scale + origin.0, (y + size / 2.0) * scale + origin.1, size / 2.0 * scale);
    if checked {
        cv.path(&circle(cx, cy, r), Style::Fill(Fill::NonZero), ink, opacity);
        // The tick: the 10 x 10 view box's path over the whole box.
        let k = size * scale / 10.0;
        let (ox, oy) = (x * scale + origin.0, y * scale + origin.1);
        let tick = format!("M{} {}l{} {}l{} {}", ox + 2.2 * k, oy + 5.3 * k, 1.9 * k, 1.9 * k, 3.8 * k, -4.3 * k);
        let mut st = Stroke::new(1.5 * k);
        st.cap(zeno::Cap::Round).join(zeno::Join::Round);
        cv.path(&tick, Style::Stroke(st), Color::rgb(255, 255, 255), opacity);
    } else {
        // The border inside the box (box-sizing: border-box): a ring, as wide as WebKit draws it
        // (whole device px, rounded down: 1.28 px at 2x is 2 device px).
        let bw = (border * scale).floor().max(1.0);
        let mid = r - bw / 2.0;
        cv.path(&circle(cx, cy, mid), Style::Stroke(Stroke::new(bw)), ink, opacity);
    }
}

/// Draws `b` at `scale` device px per CSS px, its corner `origin` (a fraction of a device px)
/// right and down of the bitmap's (where the box lies on the screen's pixel grid: WebKit snaps
/// baselines on the screen's, not the box's). The bitmap is one px larger for it.
pub fn render(b: &BoxText, scale: f32, origin: (f32, f32)) -> Rendered {
    let (laid, draws) = lay_out_full(b);
    let [padx, pady] = b.padding.unwrap_or([0.0, 0.0]);
    let (w_css, h_css) = (b.width + 2.0 * padx, laid.height + 2.0 * pady);
    let (w, h) = ((w_css * scale + origin.0).ceil().max(1.0) as u32, (h_css * scale + origin.1).ceil().max(1.0) as u32);
    let mut cv = Canvas { w, h, px: vec![0.0; (w * h * 4) as usize] };
    if let Some(bg) = b.background.as_deref() {
        cv.path(&rounded(origin.0, origin.1, w_css * scale, h_css * scale, b.radius.unwrap_or(0.0) * scale), Style::Fill(Fill::NonZero), parse_color(Some(bg)), 1.0);
    }
    let ink = parse_color(b.color.as_deref());
    let em = b.font_size;
    let lu = |px: f32| (px * 64.0).floor() / 64.0;
    let mut cache = SwashCache::new();
    for d in &draws {
        let check = d.list.as_deref() == Some("check");
        let opacity = if check && d.checked { 0.55 } else { 1.0 };
        let level_ind = d.pad - match d.list.as_deref() {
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
        // A marker beside the text (absolutely placed: the paragraph's own first line box).
        if d.list.is_some() && d.inline == 0.0 {
            if check {
                let top = para_top + 0.18 * em + (b.line_height * em - 1.1 * em) / 2.0;
                checkbox(&mut cv, padx + level_ind + 0.15 * em, top, em, d.checked, scale, origin, ink, opacity);
            } else {
                let w = if d.list.as_deref() == Some("bullet") { em } else { 1.4 * em };
                marker(&mut cv, &mut cache, d, padx + level_ind, w, y + d.strut.0, scale, origin, ink, opacity);
            }
        }
        // A marker alone on the line above the text.
        if let Some((up, down)) = d.marker_alone {
            let x = padx + d.pad + align_off(inline_box);
            if check {
                checkbox(&mut cv, x, y + up - 0.9 * em, em, d.checked, scale, origin, ink, opacity);
            } else {
                marker(&mut cv, &mut cache, d, x, inline_box, y + up, scale, origin, ink, opacity);
            }
            y += up + down;
        }
        for (k, line) in d.lines.iter().enumerate() {
            let baseline = y + line.up;
            let with_marker = k == 0 && d.inline > 0.0 && d.marker_alone.is_none();
            let content = line.width + if with_marker { d.inline } else { 0.0 };
            let x = padx + d.pad + align_off(content);
            if with_marker {
                if check {
                    checkbox(&mut cv, x, baseline - 0.9 * em, em, d.checked, scale, origin, ink, opacity);
                } else {
                    marker(&mut cv, &mut cache, d, x, inline_box, baseline, scale, origin, ink, opacity);
                }
            }
            let tx = x + if with_marker { d.inline } else { 0.0 } - line.x0;
            let gl: Vec<&LayoutGlyph> = d.glyphs.iter().filter(|g| g.start >= line.start && g.start < line.end).collect();
            glyphs(&mut cv, &mut cache, &gl, tx, baseline, scale, origin, ink, opacity);
            // A ticked checkbox's item is struck through (RICH_TEXT_CSS); a rule runs on over the
            // spaces a wrapped line ends with, as WebKit draws it.
            let gl_all: Vec<&LayoutGlyph> = d.glyphs.iter().filter(|g| g.start >= line.start && g.start < line.next).collect();
            decorate(&mut cv, &gl_all, tx, baseline, scale, origin, ink, opacity, check && d.checked);
            y += line.up + line.down;
        }
    }
    // Straight RGBA out.
    let rgba = cv
        .px
        .chunks_exact(4)
        .flat_map(|p| {
            let a = p[3].clamp(0.0, 1.0);
            let un = |c: f32| if a > 0.0 { (c / a * 255.0).round().clamp(0.0, 255.0) as u8 } else { 0 };
            [un(p[0]), un(p[1]), un(p[2]), (a * 255.0).round() as u8]
        })
        .collect();
    Rendered { width: w, height: h, rgba }
}
