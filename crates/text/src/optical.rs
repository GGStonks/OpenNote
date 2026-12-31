//! Fonts drawn for the size they are set at. A web view sets a font with an optical size axis
//! (`opsz`) at the size of the text (CSS `font-optical-sizing: auto`), and Apple's CoreText spaces
//! its letters by the font's own table for that size (`trak`): San Francisco, the system font of
//! every iPad, has both. cosmic-text knows neither (it shapes every size at the axis's default and
//! with the tracking of 12 pt), so San Francisco came out some 2 % wider in the canvas than in the
//! page: a text box picked up with the lasso (then the page's) shrank, and grew again as it was put
//! down. The shaped glyphs are corrected here, and drawn at their size's outlines.

use cosmic_text::fontdb::{self, Weight};
use cosmic_text::skrifa::instance::{Location, Size};
use cosmic_text::skrifa::raw::tables::trak::Trak;
use cosmic_text::skrifa::raw::{FontRef, TableProvider};
use cosmic_text::skrifa::{GlyphId, MetadataProvider, Tag};
use cosmic_text::{CacheKey, CacheKeyFlags, Font, FontSystem, LayoutGlyph, SwashImage};
use std::collections::HashMap;
use swash::scale::{Render, ScaleContext, Source, StrikeWith};
use swash::zeno::{Angle, Format, Transform, Vector};

/// The size cosmic-text's shaper takes the tracking of (harfrust's `ptem` when none is given).
const SHAPED_PTEM: f32 = 12.0;

/// A font set at a size, against what cosmic-text shaped.
struct Tuning {
    shaped: Location,
    sized: Location,
    /// More space after each letter (px).
    tracking: f32,
    /// Each glyph's own change (px).
    glyphs: HashMap<u16, f32>,
}

/// The fonts met so far at their sizes (None: a font the same at every size).
#[derive(Default)]
pub(crate) struct Tunings(HashMap<(fontdb::ID, u16, u32), Option<Tuning>>);

fn opsz_at(font: &FontRef, size: f32) -> Option<f32> {
    let axis = font.axes().iter().find(|a| a.tag() == Tag::new(b"opsz"))?;
    Some(size.clamp(axis.min_value(), axis.max_value()))
}

/// The font's normal tracking at `ptem` (font units), as CoreText reads it: between two sizes of
/// its table in proportion, beyond them the nearest's.
fn tracking(trak: &Trak, ptem: f32) -> f32 {
    let Some(Ok(h)) = trak.horiz() else { return 0.0 };
    let (Ok(sizes), Some(track)) = (h.size_table(trak.offset_data()), h.track_table().iter().find(|t| t.track().to_f32() == 0.0)) else {
        return 0.0;
    };
    let Ok(values) = track.per_size_values(trak.offset_data(), sizes.len() as u16) else { return 0.0 };
    let at = |i: usize| (sizes[i].get().to_f32(), f32::from(values[i].get()));
    let n = sizes.len().min(values.len());
    match (0..n).find(|&i| at(i).0 >= ptem) {
        _ if n == 0 => 0.0,
        Some(0) => at(0).1,
        None => at(n - 1).1,
        Some(i) => {
            let ((s0, v0), (s1, v1)) = (at(i - 1), at(i));
            v0 + (v1 - v0) * (ptem - s0) / (s1 - s0).max(f32::EPSILON)
        }
    }
}

fn tune(f: &Font, db: &fontdb::Database, id: fontdb::ID, weight: Weight, size: f32) -> Option<Tuning> {
    let font = FontRef::from_index(f.data(), db.face(id)?.index).ok()?;
    let opsz = opsz_at(&font, size);
    let upem = f32::from(f.metrics().units_per_em.max(1));
    // The shaper tracks only fonts with a `STAT` table; so does CoreText.
    let track = match font.trak() {
        Ok(t) if font.stat().is_ok() => (tracking(&t, size) - tracking(&t, SHAPED_PTEM).round()) * size / upem,
        _ => 0.0,
    };
    if opsz.is_none() && track == 0.0 {
        return None;
    }
    let wght = (Tag::new(b"wght"), f32::from(weight.0));
    let shaped = font.axes().location([wght]);
    let sized = match opsz {
        Some(o) => font.axes().location([wght, (Tag::new(b"opsz"), o)]),
        None => font.axes().location([wght]),
    };
    Some(Tuning { shaped, sized, tracking: track, glyphs: HashMap::new() })
}

/// Sets one line's shaped glyphs (in the order they lie) at the widths their size gives them.
pub(crate) fn fit(fs: &mut FontSystem, known: &mut Tunings, glyphs: &mut [LayoutGlyph]) {
    let mut shift = 0.0;
    let mut last = usize::MAX;
    for g in glyphs {
        g.x += shift;
        let key = (g.font_id, g.font_weight.0, g.font_size.to_bits());
        let (id, weight, size) = (g.font_id, g.font_weight, g.font_size);
        let tuning = known.0.entry(key).or_insert_with(|| {
            let font = fs.get_font(id, weight)?;
            tune(&font, fs.db(), id, weight, size)
        });
        let first = std::mem::replace(&mut last, g.start) != g.start;
        let Some(t) = tuning else { continue };
        let own = match t.glyphs.get(&g.glyph_id) {
            Some(w) => *w,
            None => {
                let w = fs.get_font(id, weight).map_or(0.0, |f| {
                    let Some(font) = fs.db().face(id).and_then(|i| FontRef::from_index(f.data(), i.index).ok()) else { return 0.0 };
                    let wide = |l: &Location| font.glyph_metrics(Size::new(size), l).advance_width(GlyphId::new(u32::from(g.glyph_id))).unwrap_or(0.0);
                    wide(&t.sized) - wide(&t.shaped)
                });
                t.glyphs.insert(g.glyph_id, w);
                w
            }
        };
        // Tracking goes between letters: once for the glyphs one letter is made of.
        let more = own + if first { t.tracking } else { 0.0 };
        g.w += more;
        shift += more;
    }
}

/// Glyphs drawn at their size's outlines, for the fonts that have them (cosmic-text's own cache
/// draws every size at the axis's default).
pub(crate) struct Outlines {
    context: ScaleContext,
    images: HashMap<CacheKey, Option<SwashImage>>,
    sized: HashMap<fontdb::ID, bool>,
}

impl Outlines {
    pub(crate) fn new() -> Self {
        Self { context: ScaleContext::new(), images: HashMap::new(), sized: HashMap::new() }
    }

    /// Whether a font has an optical size axis: its glyphs are then drawn here.
    pub(crate) fn has(&mut self, fs: &mut FontSystem, id: fontdb::ID, weight: Weight) -> bool {
        *self.sized.entry(id).or_insert_with(|| {
            fs.get_font(id, weight).is_some_and(|f| f.as_swash().variations().find_by_tag(swash::tag_from_bytes(b"opsz")).is_some())
        })
    }

    /// The glyph `key` of text set at `size` CSS px.
    pub(crate) fn image(&mut self, fs: &mut FontSystem, key: CacheKey, size: f32) -> Option<&SwashImage> {
        let context = &mut self.context;
        self.images
            .entry(key)
            .or_insert_with(|| {
                let font = fs.get_font(key.font_id, key.font_weight)?;
                let face = font.as_swash();
                let at = |tag: &[u8; 4], v: f32| {
                    let tag = swash::tag_from_bytes(tag);
                    face.variations().find_by_tag(tag).map(|a| (tag, v.clamp(a.min_value(), a.max_value())))
                };
                let axes = [at(b"wght", f32::from(key.font_weight.0)), at(b"opsz", size)];
                let mut scaler = context
                    .builder(face)
                    .size(f32::from_bits(key.font_size_bits))
                    .hint(!key.flags.contains(CacheKeyFlags::DISABLE_HINTING))
                    .normalized_coords(face.variations().normalized_coords(axes.into_iter().flatten()))
                    .build();
                let skew = key.flags.contains(CacheKeyFlags::FAKE_ITALIC).then(|| Transform::skew(Angle::from_degrees(14.0), Angle::from_degrees(0.0)));
                Render::new(&[Source::ColorOutline(0), Source::ColorBitmap(StrikeWith::BestFit), Source::Outline])
                    .format(Format::Alpha)
                    .offset(Vector::new(key.x_bin.as_float(), key.y_bin.as_float()))
                    .transform(skew)
                    .render(&mut scaler, key.glyph_id)
            })
            .as_ref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cosmic_text::skrifa::raw::FontRead;

    #[test]
    fn tracking_is_read_between_the_tables_sizes() {
        // A `trak` table as San Francisco's is built: tight at 17-20 pt, open at 28.
        let mut t: Vec<u8> = Vec::new();
        let w = |t: &mut Vec<u8>, v: u16| t.extend(v.to_be_bytes());
        t.extend(0x0001_0000u32.to_be_bytes());
        for v in [0, 12, 0, 0] {
            w(&mut t, v); // format, horizOffset, vertOffset, reserved
        }
        w(&mut t, 1); // one track
        w(&mut t, 3); // three sizes
        t.extend(28u32.to_be_bytes());
        t.extend(0u32.to_be_bytes()); // track 0 (normal)
        w(&mut t, 256);
        w(&mut t, 40);
        for size in [12u32, 20, 28] {
            t.extend((size << 16).to_be_bytes());
        }
        for v in [0i16, -46, 28] {
            t.extend(v.to_be_bytes());
        }
        let trak = Trak::read(t.as_slice().into()).expect("a trak table");
        for (pt, want) in [(8.0, 0.0), (12.0, 0.0), (16.0, -23.0), (20.0, -46.0), (24.0, -9.0), (40.0, 28.0)] {
            assert!((tracking(&trak, pt) - want).abs() < 1e-3, "{pt} pt: {}", tracking(&trak, pt));
        }
    }
}
