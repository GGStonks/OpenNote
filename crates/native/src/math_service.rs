//! Pure-Rust LaTeX math formula parser, box layout, and GPU `Kind::Drawn` rasterizer.
//!
//! Renders `LatexBlock` formulas crisply at any zoom using system fonts via `crates/text`
//! (`feature = "text"`) plus anti-aliased vector bars/delimiters with zero KaTeX / WebKit DOM.

use crate::canvas_service;
use canvas::picture::{Drawer, Level, Size};
use renderer::color::Rgba;
use serde::Deserialize;
use serde_json::json;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

#[cfg_attr(not(feature = "text"), allow(dead_code))]
#[derive(Clone, Debug)]
enum MathNode {
    Row(Vec<MathNode>),
    Atom(String),
    Frac(Box<MathNode>, Box<MathNode>),
    Sqrt(Option<Box<MathNode>>, Box<MathNode>),
    Script {
        base: Box<MathNode>,
        sup: Option<Box<MathNode>>,
        sub: Option<Box<MathNode>>,
    },
    Matrix {
        left: char,
        right: char,
        rows: Vec<Vec<MathNode>>,
    },
}

fn tex_command_glyph(cmd: &str) -> Option<&'static str> {
    Some(match cmd {
        "alpha" => "α", "beta" => "β", "gamma" => "γ", "delta" => "δ", "epsilon" | "varepsilon" => "ε",
        "zeta" => "ζ", "eta" => "η", "theta" | "vartheta" => "θ", "iota" => "ι", "kappa" => "κ",
        "lambda" => "λ", "mu" => "μ", "nu" => "ν", "xi" => "ξ", "pi" => "π", "rho" => "ρ",
        "sigma" => "σ", "tau" => "τ", "upsilon" => "υ", "phi" | "varphi" => "φ", "chi" => "χ",
        "psi" => "ψ", "omega" => "ω",
        "Gamma" => "Γ", "Delta" => "Δ", "Theta" => "Θ", "Lambda" => "Λ", "Xi" => "Ξ",
        "Pi" => "Π", "Sigma" => "Σ", "Phi" => "Φ", "Psi" => "Ψ", "Omega" => "Ω",
        "int" => "∫", "iint" => "∬", "oint" => "∮", "sum" => "∑", "prod" => "∏",
        "infty" => "∞", "partial" => "∂", "nabla" => "∇", "pm" => "±", "mp" => "∓",
        "times" => "×", "div" => "÷", "cdot" => "·", "leq" | "le" => "≤", "geq" | "ge" => "≥",
        "neq" | "ne" => "≠", "approx" => "≈", "equiv" => "≡", "sim" => "∼", "propto" => "∝",
        "in" => "∈", "notin" => "∉", "subset" => "⊂", "subseteq" => "⊆", "supset" => "⊃",
        "cup" => "∪", "cap" => "∩", "forall" => "∀", "exists" => "∃", "emptyset" => "∅",
        "to" | "rightarrow" => "→", "leftarrow" => "←", "leftrightarrow" => "↔",
        "Rightarrow" | "implies" => "⇒", "iff" => "⇔", "ell" => "ℓ", "hbar" => "ℏ",
        "sin" => "sin", "cos" => "cos", "tan" => "tan", "log" => "log", "ln" => "ln",
        "exp" => "exp", "lim" => "lim", "max" => "max", "min" => "min", "sup" => "sup",
        "inf" => "inf", "det" => "det", "dim" => "dim", "ker" => "ker",
        "quad" => "  ", "qquad" => "    ", "," | ";" | ":" => " ",
        _ => return None,
    })
}

fn black_board_glyph(s: &str) -> Option<&'static str> {
    Some(match s.trim() {
        "R" => "ℝ", "N" => "ℕ", "Z" => "ℤ", "Q" => "ℚ", "C" => "ℂ", "P" => "ℙ", "E" => "𝔼",
        _ => return None,
    })
}

struct Parser<'a> {
    s: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self { s: input.as_bytes(), pos: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.s.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn starts_with(&self, pat: &str) -> bool {
        self.s[self.pos..].starts_with(pat.as_bytes())
    }

    fn parse_group(&mut self) -> MathNode {
        self.skip_ws();
        if self.peek() == Some(b'{') {
            self.pos += 1;
            let inner = self.parse_until(Some(b'}'));
            if self.peek() == Some(b'}') {
                self.pos += 1;
            }
            inner
        } else {
            self.parse_atom().unwrap_or_else(|| MathNode::Atom(String::new()))
        }
    }

    fn parse_bracket(&mut self) -> Option<MathNode> {
        self.skip_ws();
        if self.peek() != Some(b'[') {
            return None;
        }
        self.pos += 1;
        let inner = self.parse_until(Some(b']'));
        if self.peek() == Some(b']') {
            self.pos += 1;
        }
        Some(inner)
    }

    fn parse_raw_braced(&mut self) -> String {
        self.skip_ws();
        if self.peek() != Some(b'{') {
            return String::new();
        }
        self.pos += 1;
        let start = self.pos;
        let mut depth = 1usize;
        while self.pos < self.s.len() && depth > 0 {
            match self.s[self.pos] {
                b'{' => depth += 1,
                b'}' => depth -= 1,
                _ => {}
            }
            if depth > 0 {
                self.pos += 1;
            }
        }
        let res = String::from_utf8_lossy(&self.s[start..self.pos]).to_string();
        if self.peek() == Some(b'}') {
            self.pos += 1;
        }
        res
    }

    fn parse_command_name(&mut self) -> String {
        let start = self.pos;
        while let Some(c) = self.peek() {
            if c.is_ascii_alphabetic() {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start && self.pos < self.s.len() {
            self.pos += 1;
        }
        String::from_utf8_lossy(&self.s[start..self.pos]).to_string()
    }

    fn parse_until(&mut self, stop: Option<u8>) -> MathNode {
        let mut items = Vec::new();
        loop {
            self.skip_ws();
            match self.peek() {
                None => break,
                Some(b) if Some(b) == stop => break,
                Some(b'}') | Some(b'&') => break,
                _ if self.starts_with(r"\\") || self.starts_with(r"\end{") || self.starts_with(r"\right") => break,
                _ => {}
            }
            let Some(mut node) = self.parse_atom() else { break; };
            loop {
                self.skip_ws();
                match self.peek() {
                    Some(b'^') => {
                        self.pos += 1;
                        let sup = self.parse_group();
                        node = match node {
                            MathNode::Script { base, sup: None, sub } => MathNode::Script { base, sup: Some(Box::new(sup)), sub },
                            other => MathNode::Script { base: Box::new(other), sup: Some(Box::new(sup)), sub: None },
                        };
                    }
                    Some(b'_') => {
                        self.pos += 1;
                        let sub = self.parse_group();
                        node = match node {
                            MathNode::Script { base, sup, sub: None } => MathNode::Script { base, sup, sub: Some(Box::new(sub)) },
                            other => MathNode::Script { base: Box::new(other), sup: None, sub: Some(Box::new(sub)) },
                        };
                    }
                    _ => break,
                }
            }
            items.push(node);
        }
        if items.len() == 1 {
            items.pop().unwrap()
        } else {
            MathNode::Row(items)
        }
    }

    fn parse_atom(&mut self) -> Option<MathNode> {
        self.skip_ws();
        let b = self.peek()?;
        match b {
            b'{' => {
                self.pos += 1;
                let n = self.parse_until(Some(b'}'));
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                }
                Some(n)
            }
            b'\\' => {
                self.pos += 1;
                let cmd = self.parse_command_name();
                match cmd.as_str() {
                    "frac" | "dfrac" | "tfrac" => {
                        let num = self.parse_group();
                        let den = self.parse_group();
                        Some(MathNode::Frac(Box::new(num), Box::new(den)))
                    }
                    "sqrt" => {
                        let idx = self.parse_bracket().map(Box::new);
                        let inner = self.parse_group();
                        Some(MathNode::Sqrt(idx, Box::new(inner)))
                    }
                    "mathbb" => {
                        let arg = self.parse_raw_braced();
                        Some(MathNode::Atom(black_board_glyph(&arg).unwrap_or(&arg).to_string()))
                    }
                    "text" | "mathrm" | "mathbf" | "mathit" | "operatorname" => {
                        Some(MathNode::Atom(self.parse_raw_braced()))
                    }
                    "left" => {
                        self.skip_ws();
                        let open = self.peek().map(char::from).unwrap_or('(');
                        if self.pos < self.s.len() {
                            self.pos += 1;
                        }
                        let inner = self.parse_until(None);
                        if self.starts_with(r"\right") {
                            self.pos += 6;
                            self.skip_ws();
                            let close = self.peek().map(char::from).unwrap_or(')');
                            if self.pos < self.s.len() {
                                self.pos += 1;
                            }
                            let mut row = Vec::new();
                            if open != '.' {
                                row.push(MathNode::Atom(open.to_string()));
                            }
                            row.push(inner);
                            if close != '.' {
                                row.push(MathNode::Atom(close.to_string()));
                            }
                            return Some(MathNode::Row(row));
                        }
                        Some(inner)
                    }
                    "begin" => {
                        let env = self.parse_raw_braced();
                        let (left, right) = match env.as_str() {
                            "bmatrix" => ('[', ']'),
                            "vmatrix" | "Vmatrix" => ('|', '|'),
                            "Bmatrix" => ('{', '}'),
                            "cases" => ('{', ' '),
                            _ => ('(', ')'),
                        };
                        let mut rows = Vec::new();
                        loop {
                            let mut row = Vec::new();
                            loop {
                                row.push(self.parse_until(None));
                                self.skip_ws();
                                if self.peek() == Some(b'&') {
                                    self.pos += 1;
                                } else {
                                    break;
                                }
                            }
                            rows.push(row);
                            if self.starts_with(r"\\") {
                                self.pos += 2;
                            } else {
                                break;
                            }
                        }
                        if self.starts_with(r"\end{") {
                            self.pos += 4;
                            let _ = self.parse_raw_braced();
                        }
                        Some(MathNode::Matrix { left, right, rows })
                    }
                    "{" => Some(MathNode::Atom("{".into())),
                    "}" => Some(MathNode::Atom("}".into())),
                    "|" => Some(MathNode::Atom("‖".into())),
                    _ => Some(MathNode::Atom(
                        tex_command_glyph(&cmd).unwrap_or(&cmd).to_string(),
                    )),
                }
            }
            b'^' | b'_' => Some(MathNode::Atom(String::new())),
            _ => {
                let start = self.pos;
                self.pos += 1;
                while let Some(c) = self.peek() {
                    if c.is_ascii_alphanumeric() || c == b'.' {
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                let tok = String::from_utf8_lossy(&self.s[start..self.pos])
                    .replace('-', "−");
                Some(MathNode::Atom(tok))
            }
        }
    }
}

fn parse_math(latex: &str) -> MathNode {
    let trimmed = latex.trim().trim_matches('$').trim();
    Parser::new(trimmed).parse_until(None)
}

#[cfg(feature = "text")]
mod raster {
    use super::*;

    struct Canvas {
        w: u32,
        h: u32,
        rgba: Vec<u8>,
        baseline: f32,
    }

    impl Canvas {
        fn new(w: u32, h: u32, baseline: f32) -> Self {
            Self {
                w: w.max(1),
                h: h.max(1),
                rgba: vec![0u8; (w.max(1) * h.max(1) * 4) as usize],
                baseline,
            }
        }

        fn blit(&mut self, src: &Canvas, dx: i32, dy: i32) {
            for sy in 0..src.h as i32 {
                let ty = dy + sy;
                if ty < 0 || ty >= self.h as i32 {
                    continue;
                }
                for sx in 0..src.w as i32 {
                    let tx = dx + sx;
                    if tx < 0 || tx >= self.w as i32 {
                        continue;
                    }
                    let si = ((sy as u32 * src.w + sx as u32) * 4) as usize;
                    let ti = ((ty as u32 * self.w + tx as u32) * 4) as usize;
                    let sa = src.rgba[si + 3] as u16;
                    if sa == 0 {
                        continue;
                    }
                    let inv = 255 - sa;
                    for c in 0..3 {
                        self.rgba[ti + c] =
                            ((src.rgba[si + c] as u16 * sa + self.rgba[ti + c] as u16 * inv + 127) / 255) as u8;
                    }
                    self.rgba[ti + 3] = ((sa * 255 + self.rgba[ti + 3] as u16 * inv + 127) / 255) as u8;
                }
            }
        }

        fn fill_rect(&mut self, x: f32, y: f32, w: f32, h: f32, col: [u8; 4]) {
            let x0 = x.floor().max(0.0) as u32;
            let y0 = y.floor().max(0.0) as u32;
            let x1 = (x + w).ceil().min(self.w as f32).max(0.0) as u32;
            let y1 = (y + h).ceil().min(self.h as f32).max(0.0) as u32;
            let a = col[3] as u16;
            for py in y0..y1 {
                for px in x0..x1 {
                    let i = ((py * self.w + px) * 4) as usize;
                    self.rgba[i] = ((col[0] as u16 * a + 127) / 255) as u8;
                    self.rgba[i + 1] = ((col[1] as u16 * a + 127) / 255) as u8;
                    self.rgba[i + 2] = ((col[2] as u16 * a + 127) / 255) as u8;
                    self.rgba[i + 3] = col[3];
                }
            }
        }
    }

    fn text_canvas(s: &str, font_px: f32, color_hex: &str) -> Canvas {
        if s.is_empty() {
            return Canvas::new(1, (font_px * 1.1).ceil() as u32, font_px * 0.85);
        }
        let b = text::BoxText {
            text: s.to_string(),
            width: 4096.0,
            font_size: font_px.max(6.0),
            line_height: 1.18,
            family: text::resolve_family("serif"),
            weight: 400,
            italic: s.len() == 1 && s.chars().all(|c| c.is_ascii_alphabetic()),
            align: None,
            paras: Vec::new(),
            spans: vec![text::SpanStyle {
                start: 0,
                end: s.encode_utf16().count(),
                bold: None,
                italic: None,
                size: Some(font_px.max(6.0)),
                family: None,
                color: Some(color_hex.to_string()),
                underline: None,
                strike: None,
            }],
            color: Some(color_hex.to_string()),
            background: None,
            radius: None,
            padding: None,
            min_height: 0.0,
            underline: false,
            strike: false,
        };
        let img = text::render(&b, 1.0, (0.0, 0.0));
        let mut x0 = img.width;
        let mut y0 = img.height;
        let mut x1 = 0u32;
        let mut y1 = 0u32;
        for py in 0..img.height {
            for px in 0..img.width {
                let a = img.rgba[((py * img.width + px) * 4 + 3) as usize];
                if a > 4 {
                    x0 = x0.min(px);
                    y0 = y0.min(py);
                    x1 = x1.max(px + 1);
                    y1 = y1.max(py + 1);
                }
            }
        }
        if x1 <= x0 || y1 <= y0 {
            let cw = ((font_px * 0.45).round() as u32).max(2);
            return Canvas::new(cw, img.height.max(1), font_px * 0.78);
        }
        let cw = x1 - x0;
        let ch = y1 - y0;
        let mut tight = vec![0u8; (cw * ch * 4) as usize];
        for py in 0..ch {
            for px in 0..cw {
                let si = (((y0 + py) * img.width + (x0 + px)) * 4) as usize;
                let ti = ((py * cw + px) * 4) as usize;
                tight[ti..ti + 4].copy_from_slice(&img.rgba[si..si + 4]);
            }
        }
        Canvas {
            w: cw,
            h: ch,
            rgba: tight,
            baseline: (img.height as f32 * 0.78 - y0 as f32).clamp(2.0, ch as f32),
        }
    }

    fn col_u8(hex: &str) -> [u8; 4] {
        let c = Rgba::parse(hex, 1.0);
        [
            (c.r * 255.0).round() as u8,
            (c.g * 255.0).round() as u8,
            (c.b * 255.0).round() as u8,
            255,
        ]
    }

    fn layout_node(node: &MathNode, font_px: f32, color: &str) -> Canvas {
        let col = col_u8(color);
        let stroke = (font_px * 0.065).max(1.2);
        match node {
            MathNode::Atom(s) => text_canvas(s, font_px, color),
            MathNode::Row(items) => {
                if items.is_empty() {
                    return Canvas::new(1, font_px as u32, font_px * 0.8);
                }
                let kids: Vec<Canvas> = items.iter().map(|n| layout_node(n, font_px, color)).collect();
                let max_asc = kids.iter().map(|k| k.baseline).fold(0.0f32, f32::max);
                let max_desc = kids.iter().map(|k| k.h as f32 - k.baseline).fold(0.0f32, f32::max);
                let gap = (font_px * 0.08).round() as u32;
                let w: u32 = kids.iter().map(|k| k.w).sum::<u32>() + gap * (kids.len().saturating_sub(1) as u32);
                let mut out = Canvas::new(w, (max_asc + max_desc).ceil() as u32, max_asc);
                let mut x = 0i32;
                for k in &kids {
                    let y = (max_asc - k.baseline).round() as i32;
                    out.blit(k, x, y);
                    x += k.w as i32 + gap as i32;
                }
                out
            }
            MathNode::Frac(num, den) => {
                let n_c = layout_node(num, font_px * 0.84, color);
                let d_c = layout_node(den, font_px * 0.84, color);
                let w = n_c.w.max(d_c.w) + (font_px * 0.25).ceil() as u32;
                let pad = (font_px * 0.14).max(2.0);
                let h = n_c.h + d_c.h + (pad * 2.0 + stroke).ceil() as u32;
                let bar_y = n_c.h as f32 + pad;
                let mut out = Canvas::new(w, h, bar_y + font_px * 0.24);
                out.blit(&n_c, ((w - n_c.w) / 2) as i32, 0);
                out.fill_rect(1.0, bar_y, (w - 2) as f32, stroke, col);
                out.blit(&d_c, ((w - d_c.w) / 2) as i32, (bar_y + pad + stroke).round() as i32);
                out
            }
            MathNode::Sqrt(idx, inner) => {
                let c = layout_node(inner, font_px, color);
                let idx_c = idx.as_ref().map(|i| layout_node(i, font_px * 0.58, color));
                let lead = (font_px * 0.55).max(idx_c.as_ref().map_or(0.0, |ic| ic.w as f32 + 2.0));
                let top_pad = stroke * 2.2;
                let w = lead.ceil() as u32 + c.w + 3;
                let h = c.h + top_pad.ceil() as u32;
                let mut out = Canvas::new(w, h, c.baseline + top_pad);
                if let Some(ic) = &idx_c {
                    out.blit(ic, 0, 0);
                }
                // Horizontal overbar & vertical stem of radical
                out.fill_rect(lead - 2.0, 1.0, c.w as f32 + 4.0, stroke, col);
                out.fill_rect(lead - 2.0, 1.0, stroke, h as f32 - 2.0, col);
                out.fill_rect((lead - font_px * 0.25).max(0.0), h as f32 * 0.58, font_px * 0.22, stroke, col);
                out.blit(&c, lead.ceil() as i32 + 1, top_pad.ceil() as i32);
                out
            }
            MathNode::Script { base, sup, sub } => {
                let b_c = layout_node(base, font_px, color);
                let sup_c = sup.as_ref().map(|n| layout_node(n, font_px * 0.68, color));
                let sub_c = sub.as_ref().map(|n| layout_node(n, font_px * 0.68, color));
                let ext_w = sup_c.as_ref().map_or(0, |c| c.w).max(sub_c.as_ref().map_or(0, |c| c.w));
                let sup_raise = sup_c.as_ref().map_or(0.0, |c| c.h as f32 * 0.55);
                let sub_drop = sub_c.as_ref().map_or(0.0, |c| c.h as f32 * 0.45);
                let h = (b_c.h as f32 + sup_raise + sub_drop).ceil() as u32;
                let mut out = Canvas::new(b_c.w + ext_w + 2, h, sup_raise + b_c.baseline);
                out.blit(&b_c, 0, sup_raise.round() as i32);
                if let Some(sc) = &sup_c {
                    out.blit(sc, b_c.w as i32 + 1, 0);
                }
                if let Some(sc) = &sub_c {
                    out.blit(sc, b_c.w as i32 + 1, (h.saturating_sub(sc.h)) as i32);
                }
                out
            }
            MathNode::Matrix { left, right, rows } => {
                let grid: Vec<Vec<Canvas>> = rows
                    .iter()
                    .map(|r| r.iter().map(|n| layout_node(n, font_px * 0.9, color)).collect())
                    .collect();
                let cols = grid.iter().map(Vec::len).max().unwrap_or(0);
                let mut col_w = vec![0u32; cols];
                for r in &grid {
                    for (ci, cell) in r.iter().enumerate() {
                        col_w[ci] = col_w[ci].max(cell.w);
                    }
                }
                let pad_x = (font_px * 0.45).round() as u32;
                let pad_y = (font_px * 0.25).round() as u32;
                let delim_w = (font_px * 0.35).ceil() as u32;
                let row_h: Vec<u32> = grid.iter().map(|r| r.iter().map(|c| c.h).max().unwrap_or(font_px as u32)).collect();
                let inner_w: u32 = col_w.iter().sum::<u32>() + pad_x * cols.saturating_sub(1) as u32;
                let total_h: u32 = row_h.iter().sum::<u32>() + pad_y * rows.len().saturating_sub(1) as u32 + 4;
                let total_w = inner_w + delim_w * 2 + 8;
                let mut out = Canvas::new(total_w, total_h, total_h as f32 * 0.55);
                if *left != ' ' {
                    out.fill_rect(2.0, 2.0, stroke, total_h as f32 - 4.0, col);
                    out.fill_rect(2.0, 2.0, font_px * 0.25, stroke, col);
                    out.fill_rect(2.0, total_h as f32 - 2.0 - stroke, font_px * 0.25, stroke, col);
                }
                if *right != ' ' {
                    let rx = (total_w - 2) as f32 - stroke;
                    out.fill_rect(rx, 2.0, stroke, total_h as f32 - 4.0, col);
                    out.fill_rect(rx - font_px * 0.2, 2.0, font_px * 0.2 + stroke, stroke, col);
                    out.fill_rect(rx - font_px * 0.2, total_h as f32 - 2.0 - stroke, font_px * 0.2 + stroke, stroke, col);
                }
                let mut cy = 2i32;
                for (ri, r) in grid.iter().enumerate() {
                    let mut cx = (delim_w + 4) as i32;
                    for (ci, cell) in r.iter().enumerate() {
                        out.blit(cell, cx + ((col_w[ci] - cell.w) / 2) as i32, cy + ((row_h[ri] - cell.h) / 2) as i32);
                        cx += (col_w[ci] + pad_x) as i32;
                    }
                    cy += (row_h[ri] + pad_y) as i32;
                }
                out
            }
        }
    }

    pub fn render_math_rgba(latex: &str, color: &str, size: Size) -> Result<Level, String> {
        let node = parse_math(latex);
        let init_font = (size.h.max(1) as f32 * 0.52).clamp(16.0, 96.0);
        let first = layout_node(&node, init_font, color);
        let sx = size.w as f32 / first.w.max(1) as f32;
        let sy = size.h as f32 / first.h.max(1) as f32;
        let scale = sx.min(sy);
        // Rasterize once at final pixel font size when scale differs meaningfully for sharp native glyphs.
        let src = if (scale - 1.0).abs() > 0.12 {
            let scaled_font = (init_font * scale).clamp(10.0, 220.0);
            layout_node(&node, scaled_font, color)
        } else {
            first
        };
        let mut rgba = vec![0u8; (size.w * size.h * 4) as usize];
        let copy_w = src.w.min(size.w);
        let copy_h = src.h.min(size.h);
        let ox = (size.w.saturating_sub(copy_w)) / 2;
        let oy = (size.h.saturating_sub(copy_h)) / 2;
        for py in 0..copy_h {
            let s_row = (py * src.w * 4) as usize;
            let t_row = (((oy + py) * size.w + ox) * 4) as usize;
            rgba[t_row..t_row + (copy_w * 4) as usize]
                .copy_from_slice(&src.rgba[s_row..s_row + (copy_w * 4) as usize]);
        }
        Ok(Level { w: size.w, h: size.h, rgba })
    }
}

#[cfg(not(feature = "text"))]
mod raster {
    use super::*;
    pub fn render_math_rgba(_latex: &str, color: &str, size: Size) -> Result<Level, String> {
        let c = Rgba::parse(color, 1.0);
        let mut rgba = vec![0u8; (size.w * size.h * 4) as usize];
        let cy = (size.h / 2) as usize;
        for x in 0..size.w as usize {
            let i = (cy * size.w as usize + x) * 4;
            if i + 3 < rgba.len() {
                rgba[i] = (c.r * 255.0) as u8;
                rgba[i + 1] = (c.g * 255.0) as u8;
                rgba[i + 2] = (c.b * 255.0) as u8;
                rgba[i + 3] = 255;
            }
        }
        Ok(Level { w: size.w, h: size.h, rgba })
    }
}

/// Registers a lazy `Kind::Drawn` picture for a LaTeX math block.
pub(crate) fn insert_math_picture(
    key: u64,
    latex: &str,
    color: &str,
    width: u32,
    height: u32,
) {
    let tex = latex.to_string();
    let col = color.to_string();
    let hash = {
        let mut hs = std::collections::hash_map::DefaultHasher::new();
        ("mathPicture", &tex, &col, width, height).hash(&mut hs);
        hs.finish()
    };
    let draw = Drawer(Arc::new(move |size: Size| raster::render_math_rgba(&tex, &col, size)));
    canvas_service::library().insert_drawn(key, width.max(1), height.max(1), hash, draw);
}

/// `mathPicture`: `{ key, latex, color?, width, height }`.
pub fn math_picture(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        key: u64,
        latex: String,
        #[serde(default = "default_ink")]
        color: String,
        width: u32,
        height: u32,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("mathPicture: {e}"))?;
    insert_math_picture(r.key, &r.latex, &r.color, r.width, r.height);
    let _ = parse_math(&r.latex);
    Ok((json!({ "ok": true }).to_string(), Vec::new()))
}

fn default_ink() -> String {
    "#1D1D1F".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_renders_complex_latex_formula() {
        let (meta, _) = math_picture(
            &json!({
                "key": 774411u64,
                "latex": r"\int_0^\infty \frac{e^{-x^2}}{\sqrt{\pi}} dx = \begin{pmatrix} a & b \\ c & d \end{pmatrix}",
                "color": "#1D1D1F",
                "width": 260,
                "height": 90
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&meta).unwrap()["ok"], true);
        let lib = canvas_service::library();
        let src = lib.source(774411).expect("math picture registered");
        let lv = &canvas::picture::decode(&src, Size { w: 260, h: 90 }).unwrap()[0];
        let ink_px = lv.rgba.chunks_exact(4).filter(|p| p[3] > 60).count();
        assert!(ink_px > 50, "expected rendered math glyphs/rules, got {ink_px}");
    }
}
