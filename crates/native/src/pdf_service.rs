//! Pure-Rust PDF page rendering via `hayro` (zero `pdf.js`, zero WebKit canvas).
//!
//! Each PDF is registered once (`pdfRegister`, raw bytes) and rendered lazily on `crates/canvas`'s
//! decode thread (`pdfPicture`, `picture::Kind::Drawn`) at the zoom band the viewport needs.

use crate::{canvas_service, pdf_annotations};
use canvas::picture::{Drawer, Level, Size};
use hayro::hayro_interpret::util::TransformExt;
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::kurbo::{Affine, Rect};
use hayro::vello_cpu::color::{palette::css::WHITE, AlphaColor, Srgb};
use hayro::vello_cpu::{Pixmap, RasterizerSettings, RenderContext, Resources, TargetInit};
use image::ImageEncoder;
use hayro::{render_into, RenderCache, RenderSettings};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

type Store = Mutex<HashMap<String, (Arc<Vec<u8>>, Arc<Pdf>)>>;

fn store() -> &'static Store {
    static STORE: OnceLock<Store> = OnceLock::new();
    STORE.get_or_init(Default::default)
}

/// The paper a page is drawn on: its `#RRGGBB`, white when not given, nothing for `none`.
fn parse_paper_bg(paper: Option<&str>) -> AlphaColor<Srgb> {
    let Some(raw) = paper.map(str::trim).filter(|s| !s.is_empty()) else {
        return WHITE;
    };
    if raw == "none" {
        return AlphaColor::TRANSPARENT;
    }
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

/// Renders 1-based page `page_num` from a parsed `Pdf` into premultiplied RGBA8 of exact `size`.
fn render_pdf_page_parsed(
    pdf: &Pdf,
    page_num: usize,
    size: Size,
    paper: Option<&str>,
    sheet: Option<[f64; 2]>,
    region: Option<[f64; 4]>,
) -> Result<Level, String> {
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

    // What hayro could not draw (a font or a picture it cannot read, an annotation's appearance it
    // cannot find): the picture fails, and the page has pdf.js draw it (PdfBackground).
    let missed = Arc::new(Mutex::new(None::<String>));
    let settings = {
        let missed = Arc::clone(&missed);
        InterpreterSettings {
            warning_sink: Arc::new(move |w| {
                missed.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| format!("{w:?}"));
            }),
            ..Default::default()
        }
    };

    let paper = parse_paper_bg(paper);
    let mut ctx = RenderContext::new(w, h);
    // The paper is painted, not only cleared to: what multiplies (highlights) needs it beneath.
    ctx.set_paint(paper);
    ctx.fill_rect(&Rect::new(0.0, 0.0, f64::from(w), f64::from(h)));
    let cache = RenderCache::new();
    render_into(page, &cache, &settings, &RenderSettings::default(), &mut ctx, transform);
    let annotations = pdf_annotations::draw(page, &mut ctx, transform);
    ctx.flush();
    if let Some(what) = missed.lock().unwrap_or_else(|e| e.into_inner()).take() {
        return Err(format!("pdf page {page_num}: {what}"));
    }
    annotations.map_err(|what| format!("pdf page {page_num}: {what}"))?;

    let mut pixmap = Pixmap::new(w, h);
    ctx.render_with(
        &mut pixmap,
        &mut Resources::default(),
        RasterizerSettings {
            target_init: TargetInit::Clear(paper),
            ..Default::default()
        },
    );
    Ok(Level {
        w: u32::from(w),
        h: u32::from(h),
        rgba: pixmap.data_as_u8_slice().to_vec(),
    })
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
    render_pdf_page_parsed(&pdf, page_num, size, paper, sheet, region)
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
                .insert(r.pdf_id, (arc, Arc::new(pdf)));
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
    let pdf = {
        let g = store().lock().unwrap_or_else(|e| e.into_inner());
        g.get(&r.pdf_id).map(|(_, p)| Arc::clone(p))
    };
    let Some(pdf) = pdf else {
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
        render_pdf_page_parsed(&pdf, page, size, paper.as_deref(), sheet, region)
    }));
    canvas_service::library().insert_drawn(r.key, r.width, r.height, hash, draw);
    Ok((json!({ "ok": true }).to_string(), Vec::new()))
}

/// `pdfImage`: a page of a registered PDF as a PNG `width` px wide, see-through where the PDF draws
/// nothing (the previews in thumbnails and the page manager, over the page's own paper).
/// Meta `{ pdfId, page, width }` (`page`: 1-based, clamped to the PDF's); replies `{ ok, width,
/// height }` with the PNG as data, `{ ok: false }` when the PDF is not registered; an error when the
/// page needs pdf.js.
pub fn pdf_image(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Req {
        pdf_id: String,
        page: usize,
        width: u32,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("pdfImage request: {e}"))?;
    let pdf = store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&r.pdf_id)
        .map(|(_, p)| Arc::clone(p));
    let Some(pdf) = pdf else {
        return Ok((json!({ "ok": false }).to_string(), Vec::new()));
    };
    let (page, (pw, ph)) = {
        let page = r.page.clamp(1, pdf.pages().len().max(1));
        let first = pdf.pages().get(page - 1).ok_or("a PDF without pages")?;
        (page, first.render_dimensions())
    };
    let w = r.width.clamp(1, 4096);
    let h = (f64::from(w) * f64::from(ph) / f64::from(pw.max(1e-3))).round().clamp(1.0, 16384.0) as u32;
    let mut lv = render_pdf_page_parsed(&pdf, page, Size { w, h }, Some("none"), None, None)?;
    // PNG keeps the colours without their alpha multiplied in.
    for p in lv.rgba.chunks_exact_mut(4).filter(|p| p[3] != 0 && p[3] != 255) {
        let a = u32::from(p[3]);
        for c in &mut p[..3] {
            *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
        }
    }
    let png = png(&lv.rgba, lv.w, lv.h)?;
    Ok((json!({ "ok": true, "width": lv.w, "height": lv.h }).to_string(), png))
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
    let pdf = {
        let mut g = store().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, existing)) = g.get(pdf_id) {
            Arc::clone(existing)
        } else {
            let a = Arc::new(raw_bytes.to_vec());
            let Ok(parsed) = Pdf::new(Arc::clone(&a)) else {
                return false;
            };
            let parsed = Arc::new(parsed);
            g.insert(pdf_id.to_string(), (a, Arc::clone(&parsed)));
            parsed
        }
    };
    let hash = {
        let mut hs = std::collections::hash_map::DefaultHasher::new();
        ("pdfPictureRaw", pdf_id, page, width, height, &paper).hash(&mut hs);
        hs.finish()
    };
    let draw = Drawer(Arc::new(move |size: Size| {
        render_pdf_page_parsed(&pdf, page, size, paper.as_deref(), sheet, None)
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
        pdf_with(w, h, "")
    }

    /// `minimal_pdf` with entries added to its page (`/Annots`…).
    fn pdf_with(w: u32, h: u32, page: &str) -> Vec<u8> {
        let content = b"1 0 0 rg 10 10 80 80 re f\n";
        let o1 = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_vec();
        let o2 = b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_vec();
        let o3 = format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Contents 4 0 R {page} >>\nendobj\n"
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

    /// The page 200 x 300 at 1x on `paper`; the pixel at user-space `(x, y)` (y up).
    fn drawn(annots: &str, paper: &str) -> Result<impl Fn(u32, u32) -> [u8; 3], String> {
        let raw = Arc::new(pdf_with(200, 300, &format!("/Annots [{annots}]")));
        let lv = render_pdf_page(raw, 1, Size { w: 200, h: 300 }, Some(paper), None, None)?;
        Ok(move |x: u32, y: u32| {
            let i = (((299 - y) * lv.w + x) * 4) as usize;
            [lv.rgba[i], lv.rgba[i + 1], lv.rgba[i + 2]]
        })
    }

    /// Annotations written without an appearance stream (a highlight as its boxes and colour
    /// alone) are drawn as pdf.js draws them; hayro leaves them out. The red box is 10..90.
    #[test]
    fn annotations_without_an_appearance_are_drawn() {
        let at = drawn(
            "<< /Type /Annot /Subtype /Highlight /Rect [50 50 190 70] /C [1 1 0] /QuadPoints [50 70 190 70 50 50 190 50] >>
             << /Type /Annot /Subtype /StrikeOut /Rect [10 200 100 210] /C [0 0 1] /QuadPoints [10 210 100 210 10 200 100 200] >>
             << /Type /Annot /Subtype /Square /Rect [10 250 60 290] /C [0 1 0] /IC [0 0 1] /BS << /W 4 >> >>
             << /Type /Annot /Subtype /Ink /Rect [100 100 190 190] /C [0 0 0] /BS << /W 6 >> /InkList [[100 150 190 150]] >>
             << /Type /Annot /Subtype /Highlight /F 2 /Rect [150 250 190 290] /QuadPoints [150 290 190 290 150 250 190 250] >>",
            "#ffffff",
        )
        .unwrap();
        assert_eq!(at(150, 60), [255, 255, 0], "the highlight on the paper");
        assert_eq!(at(70, 60), [255, 0, 0], "multiplied, so what lies under it still reads");
        assert_eq!(at(150, 80), [255, 255, 255], "nothing beside it");
        assert!(at(50, 205)[0] < 160 && at(50, 205)[2] == 255, "struck through: {:?}", at(50, 205));
        assert_eq!((at(12, 270), at(35, 270)), ([0, 255, 0], [0, 0, 255]), "a box's edge and inside");
        assert_eq!(at(145, 150), [0, 0, 0], "ink");
        assert_eq!(at(170, 270), [255, 255, 255], "a hidden annotation is not shown");
        // On coloured paper a highlight multiplies onto the paper, as over pdf.js's canvas.
        let at = drawn("<< /Subtype /Highlight /Rect [100 100 190 190] /C [1 1 0] /QuadPoints [100 190 190 190 100 100 190 100] >>", "#8080ff").unwrap();
        assert_eq!(at(150, 150), [128, 128, 0]);
    }

    /// A preview: the page's shape, see-through where the PDF draws nothing, its colours whole.
    #[test]
    fn a_pages_image_is_see_through_where_the_pdf_is_empty() {
        let raw = pdf_with(200, 300, "/Annots [<< /Subtype /Square /Rect [100 200 180 280] /C [] /BS << /W 0 >> /IC [0 0 1] /CA 0.5 >>]");
        pdf_register(&json!({ "pdfId": "preview" }).to_string(), &raw).unwrap();
        // Page 9 of a one-page PDF is its last.
        let (meta, png) = pdf_image(&json!({ "pdfId": "preview", "page": 9, "width": 100 }).to_string()).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&meta).unwrap(), json!({ "ok": true, "width": 100, "height": 150 }));
        let im = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(im.dimensions(), (100, 150));
        assert_eq!(im.get_pixel(80, 100).0[3], 0, "empty");
        assert_eq!(im.get_pixel(25, 125).0, [255, 0, 0, 255], "the red box");
        let [r, g, b, a] = im.get_pixel(70, 30).0;
        assert!((r, g) == (0, 0) && b >= 254 && (127..=128).contains(&a), "half blue: {:?}", [r, g, b, a]);
        pdf_forget(&json!({ "pdfId": "preview" }).to_string()).unwrap();
        let (gone, _) = pdf_image(&json!({ "pdfId": "preview", "page": 1, "width": 100 }).to_string()).unwrap();
        assert_eq!(gone, r#"{"ok":false}"#);
    }

    /// What Rust cannot draw fails the picture, so the page has pdf.js draw it.
    #[test]
    fn a_page_only_pdf_js_can_draw_fails() {
        let e = drawn("<< /Subtype /FreeText /Rect [10 100 90 190] /Contents (a note) /DA (/Helv 12 Tf) >>", "#ffffff").err();
        assert!(e.as_deref().is_some_and(|e| e.contains("FreeText")), "{e:?}");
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

/// RGBA (not premultiplied) as a PNG, made fast rather than small.
pub(crate) fn png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new_with_quality(
        &mut out,
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Adaptive,
    )
    .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
    .map_err(|e| format!("png: {e}"))?;
    Ok(out)
}
