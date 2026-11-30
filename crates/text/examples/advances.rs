//! Each character's advance as crates/text shapes it (a diagnostic: `cargo run -p text --example
//! advances -- <font file> <family> <size> <text>`).
use cosmic_text::{Attrs, Buffer, Family, FontSystem, Metrics, Shaping, Wrap};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let mut fs = FontSystem::new();
    fs.db_mut().load_font_file(&a[1]).unwrap();
    let size: f32 = a[3].parse().unwrap();
    let mut b = Buffer::new(&mut fs, Metrics::new(size, size * 1.35));
    b.set_wrap(Wrap::None);
    b.set_text(&a[4], &Attrs::new().family(Family::Name(&a[2])), Shaping::Advanced, None);
    b.shape_until_scroll(&mut fs, false);
    for r in b.layout_runs() {
        for g in r.glyphs.iter() {
            println!("{:?} {:.3} {:.3}", &a[4][g.start..g.end], g.x, g.w);
        }
    }
    for f in fs.db().faces() {
        println!("face {:?} {:?} {:?}", f.families, f.weight, f.style);
    }
}
