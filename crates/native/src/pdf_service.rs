//! Pure-Rust PDF page rendering via `hayro` (zero `pdf.js`, zero WebKit canvas).
//!
//! Each PDF is registered once (`pdfRegister`, raw bytes) and rendered lazily on `crates/canvas`'s
//! decode thread (`pdfPicture`, `picture::Kind::Drawn`) at the zoom band the viewport needs.

use crate::canvas_service;
use canvas::picture::{Drawer, Level, Size};
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::kurbo::Affine;
use hayro::vello_cpu::color::{palette::css::WHITE, AlphaColor, Srgb};
use hayro::vello_cpu::{Pixmap, RasterizerSettings, RenderContext, Resources, TargetInit};
use hayro::{render_into, RenderCache, RenderSettings};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

type Store = Mutex<HashMap<String, Arc<Vec<u8>>>>;

fn store() -> &'static Store {
    static STORE: OnceLock<Store> = OnceLock::new();
    STORE.get_or_init(Default::default)
}

fn parse_paper_bg(paper: Option<&str>) -> AlphaColor<Srgb> {
    let Some(raw) = paper.map(str::trim).filter(|s| !s.is_empty()) else {
        return WHITE;
    };
    let h = raw.trim_start_matches('#');
    let byte = |s: &str| u8::from_str_radix(s, 16).ok();
    match h.len() {
        6 => {
            if let (Some(r), Some(g), Some(b)) = (byte(&h[0..2]), byte(&h[2..4]), byte(&h[4..6])) {
                return AlphaColor::from_rgb8(r, g, b);
            }
        }
        3 => {
            if let (Some(r), Some(g), Some(b)) = (byte(&h[0..1]), byte(&h[1..2]), byte(&h[2..3])) {
                return AlphaColor::from_rgb8(r * 17, g * 17, b * 17);
            }
        }
        _ => {}
    }
    WHITE
}

/// Renders 1-based page `page_num` from `pdf_bytes` into premultiplied RGBA8 of exact `size`.
/// When `sheet` `[sw, sh]` and `region` `[x0, y0, x1, y1]` (in sheet coords) are supplied, the
/// page is fitted cleanly into `sheet` (centered, preserving aspect) and only `region` is drawn.
pub fn render_pdf_page(
    pdf_bytes: Arc<Vec<u8>>,
    page_num: usize,
    size: Size,
    paper: Option<&str>,
    sheet: Option<[f64; 2]>,
    region: Option<[f64; 4]>,
) -> Result<Level, String> {
    let pdf = Pdf::new(pdf_bytes).map_err(|e| format!("pdf parse: {e:?}"))?;
    let idx = page_num
        .checked_sub(1)
        .filter(|&i| i < pdf.pages().len())
        .ok_or_else(|| format!("pdf page {page_num} out of range (pages: {})", pdf.pages().len()))?;
    let page = &pdf.pages()[idx];
    let w = u16::try_from(size.w.max(1)).map_err(|_| format!("pdf width {} > u16::MAX", size.w))?;
    let h = u16::try_from(size.h.max(1)).map_err(|_| format!("pdf height {} > u16::MAX", size.h))?;
    let (pw, ph) = page.render_dimensions();
    let (pw, ph) = (f64::from(pw.max(1e-3)), f64::from(ph.max(1e-3)));
    let [sw, sh] = sheet.unwrap_or([pw, ph]);
    let [rx0, ry0, rx1, ry1] = region.unwrap_or([0.0, 0.0, sw, sh]);
    let k = (sw / pw).min(sh / ph);
    let fit_x = (sw - pw * k) * 0.5;
    let fit_y = (sh - ph * k) * 0.5;
    let sx = f64::from(w) / (rx1 - rx0).max(1e-6);
    let sy = f64::from(h) / (ry1 - ry0).max(1e-6);
    let transform = Affine::translate(((fit_x - rx0) * sx, (fit_y - ry0) * sy))
        * Affine::scale_non_uniform(k * sx, k * sy)
        * page.initial_transform(true).to_kurbo();

    let mut ctx = RenderContext::new(w, h);
    let cache = RenderCache::new();
    render_into(
        page,
        &cache,
        &InterpreterSettings::default(),
        &RenderSettings::default(),
        &mut ctx,
        transform,
    );
    ctx.flush();

    let mut pixmap = Pixmap::new(w, h);
    ctx.render_with(
        &mut pixmap,
        &mut Resources::default(),
        RasterizerSettings {
            target_init: TargetInit::Clear(parse_paper_bg(paper)),
            ..Default::default()
        },
    );
    Ok(Level {
        w: u32::from(w),
        h: u32::from(h),
        rgba: pixmap.data_as_u8_slice().to_vec(),
    })
}

/// `pdfRegister`: validates and stores raw PDF bytes for `pdfId`.
/// Meta `{ pdfId }`, binary `data`: raw PDF bytes.
/// Replies `{ ok, numPages }` or `{ ok: false, encrypted, error }`.
pub fn pdf_register(meta: &str, data: &[u8]) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        pdf_id: String,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("pdfRegister request: {e}"))?;
    if data.is_empty() {
        return Ok((
            json!({ "ok": false, "encrypted": false, "error": "empty pdf bytes" }).to_string(),
            Vec::new(),
        ));
    }
    let arc = Arc::new(data.to_vec());
    match Pdf::new(Arc::clone(&arc)) {
        Ok(pdf) => {
            let num_pages = pdf.pages().len();
            store()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(r.pdf_id, arc);
            Ok((json!({ "ok": true, "numPages": num_pages }).to_string(), Vec::new()))
        }
        Err(LoadPdfError::Decryption(e)) => Ok((
            json!({ "ok": false, "encrypted": true, "error": format!("{e:?}") }).to_string(),
            Vec::new(),
        )),
        Err(LoadPdfError::Invalid) => Ok((
            json!({ "ok": false, "encrypted": false, "error": "invalid or unsupported pdf" }).to_string(),
            Vec::new(),
        )),
    }
}

/// `pdfPicture`: registers a lazy `Kind::Drawn` canvas picture for one page (or region) of a registered PDF.
/// Meta `{ key, pdfId, page, width, height, paper?, sheet?, region? }` (`page`: 1-based).
pub fn pdf_picture(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        key: u64,
        pdf_id: String,
        page: usize,
        width: u32,
        height: u32,
        #[serde(default)]
        paper: Option<String>,
        #[serde(default)]
        sheet: Option<[f64; 2]>,
        #[serde(default)]
        region: Option<[f64; 4]>,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("pdfPicture request: {e}"))?;
    if !(r.width >= 1 && r.height >= 1) {
        return Err(format!("pdfPicture: invalid size {} x {}", r.width, r.height));
    }
    let bytes = {
        let g = store().lock().unwrap_or_else(|e| e.into_inner());
        g.get(&r.pdf_id).cloned()
    };
    let Some(bytes) = bytes else {
        return Ok((json!({ "ok": false }).to_string(), Vec::new()));
    };
    let (page, paper, sheet, region) = (r.page, r.paper.clone(), r.sheet, r.region);
    let hash = {
        let mut hs = std::collections::hash_map::DefaultHasher::new();
        (
            "pdfPicture",
            &r.pdf_id,
            r.page,
            r.width,
            r.height,
            &r.paper,
            r.sheet.map(|v| v.map(f64::to_bits)),
            r.region.map(|v| v.map(f64::to_bits)),
        )
            .hash(&mut hs);
        hs.finish()
    };
    let draw = Drawer(Arc::new(move |size: Size| {
        render_pdf_page(Arc::clone(&bytes), page, size, paper.as_deref(), sheet, region)
    }));
    canvas_service::library().insert_drawn(r.key, r.width, r.height, hash, draw);
    Ok((json!({ "ok": true }).to_string(), Vec::new()))
}

/// Registers raw PDF bytes directly from SQLite and schedules a full-page `Kind::Drawn` canvas picture.
pub(crate) fn register_and_insert_picture(
    key: u64,
    pdf_id: &str,
    raw_bytes: &[u8],
    page: usize,
    width: u32,
    height: u32,
    paper: Option<String>,
    sheet: Option<[f64; 2]>,
) -> bool {
    let arc = {
        let mut g = store().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = g.get(pdf_id) {
            Arc::clone(existing)
        } else {
            let a = Arc::new(raw_bytes.to_vec());
            if Pdf::new(Arc::clone(&a)).is_err() {
                return false;
            }
            g.insert(pdf_id.to_string(), Arc::clone(&a));
            a
        }
    };
    let hash = {
        let mut hs = std::collections::hash_map::DefaultHasher::new();
        ("pdfPictureRaw", pdf_id, page, width, height, &paper).hash(&mut hs);
        hs.finish()
    };
    let draw = Drawer(Arc::new(move |size: Size| {
        render_pdf_page(Arc::clone(&arc), page, size, paper.as_deref(), sheet, None)
    }));
    canvas_service::library().insert_drawn(key, width.max(1), height.max(1), hash, draw);
    true
}

/// `pdfForget`: drops cached raw bytes for `pdfId`. Meta `{ pdfId }`.
pub fn pdf_forget(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        pdf_id: String,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("pdfForget request: {e}"))?;
    store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&r.pdf_id);
    Ok((json!({ "ok": true }).to_string(), Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canvas_service;

    fn minimal_pdf(w: u32, h: u32) -> Vec<u8> {
        let content = b"1 0 0 rg 10 10 80 80 re f\n";
        let o1 = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_vec();
        let o2 = b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_vec();
        let o3 = format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Contents 4 0 R >>\nendobj\n"
        )
        .into_bytes();
        let mut o4 = format!("4 0 obj\n<< /Length {} >>\nstream\n", content.len()).into_bytes();
        o4.extend_from_slice(content);
        o4.extend_from_slice(b"endstream\nendobj\n");

        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for obj in [o1, o2, o3, o4] {
            offsets.push(pdf.len());
            pdf.extend_from_slice(&obj);
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes());
        for &off in &offsets[1..] {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n", offsets.len())
                .as_bytes(),
        );
        pdf
    }

    #[test]
    fn hayro_renders_registered_pdf_page_into_canvas_library() {
        let raw = minimal_pdf(200, 300);
        let (reg_meta, _) = pdf_register(&json!({ "pdfId": "test-pdf-1" }).to_string(), &raw).unwrap();
        let reg: serde_json::Value = serde_json::from_str(&reg_meta).unwrap();
        assert_eq!(reg["ok"], true, "{reg}");
        assert_eq!(reg["numPages"], 1);

        let (pic_meta, _) = pdf_picture(
            &json!({ "key": 912345u64, "pdfId": "test-pdf-1", "page": 1, "width": 200, "height": 300, "paper": "#ffffff" })
                .to_string(),
        )
        .unwrap();
        let pic: serde_json::Value = serde_json::from_str(&pic_meta).unwrap();
        assert_eq!(pic["ok"], true);

        let lib = canvas_service::library();
        let src = lib.source(912345).expect("pdf picture registered");
        let lv = &canvas::picture::decode(&src, Size { w: 400, h: 600 }).unwrap()[0];
        assert_eq!((lv.w, lv.h), (400, 600));
        // Confirm the red rectangle (10..90 in PDF coords, Y inverted -> bottom-left at 2x scale) painted red pixels.
        let red_pixels = lv
            .rgba
            .chunks_exact(4)
            .filter(|p| p[0] > 200 && p[1] < 40 && p[2] < 40 && p[3] == 255)
            .count();
        assert!(red_pixels > 5000, "expected rendered red PDF pixels, got {red_pixels}");

        // Region crop covering only the red box [10, 210, 90, 290] in Y-down sheet [200, 300] fills the crop red.
        let (crop_meta, _) = pdf_picture(
            &json!({
                "key": 912346u64,
                "pdfId": "test-pdf-1",
                "page": 1,
                "width": 80,
                "height": 80,
                "paper": "#ffffff",
                "sheet": [200.0, 300.0],
                "region": [10.0, 210.0, 90.0, 290.0]
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&crop_meta).unwrap()["ok"], true);
        let crop_src = lib.source(912346).expect("cropped pdf picture registered");
        let crop_lv = &canvas::picture::decode(&crop_src, Size { w: 80, h: 80 }).unwrap()[0];
        let crop_red = crop_lv
            .rgba
            .chunks_exact(4)
            .filter(|p| p[0] > 200 && p[1] < 40 && p[2] < 40 && p[3] == 255)
            .count();
        assert!(crop_red > 6000, "expected full cropped region red, got {crop_red}");

        let _ = pdf_forget(&json!({ "pdfId": "test-pdf-1" }).to_string());
    }
}
