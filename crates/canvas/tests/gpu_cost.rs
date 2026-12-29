//! What a frame costs the GPU, part by part, on the machine or device it runs on: paper patterns,
//! ink, both, at the fitted zoom and zoomed in, at the screen of a Galaxy Tab A8 (1200 x 1920).
//! A measurement, not a check: `cargo test --release -p canvas --test gpu_cost -- --ignored
//! --nocapture` (on a device: CLAUDE.md, the GLES tests).

use canvas::host::{CanvasHost, FrameSpec, PagePlacement};
use canvas::{Paper, Scene, Transform};
use model::{Point, Stroke};
use renderer::color::Rgba;
use std::time::Instant;

const W: u32 = 1200;
const H: u32 = 1920;
const PAGE: (f32, f32) = (816.0, 1056.0);

/// Lines of joined loops, `n` strokes over the page.
fn writing(n: usize, colors: &[&str]) -> Vec<Stroke> {
    (0..n)
        .map(|k| {
            let (cx, cy) = (60.0 + (k % 6) as f64 * 120.0, 60.0 + (k / 6) as f64 * 40.0);
            Stroke {
                id: format!("s{k}"),
                tool: "pen".into(),
                color: colors[k % colors.len()].into(),
                width: 2.4,
                opacity: 1.0,
                points: (0..80)
                    .map(|i| {
                        let a = i as f64 * 0.45;
                        Point {
                            x: cx + i as f64 * 1.2 + 6.0 * a.cos(),
                            y: cy + 11.0 * a.sin(),
                            pressure: 0.4 + 0.2 * (a * 0.3).sin(),
                            t: Some(i as f64 * 8.0),
                            ..Default::default()
                        }
                    })
                    .collect(),
                ..Default::default()
            }
        })
        .collect()
}

/// The recorded handwriting of `bench/rust-ref/ink.json` (`RUST_REF` on a device) at its own size, a
/// dense page of it; None without the file.
fn recorded() -> Option<Vec<Stroke>> {
    let path = std::env::var("RUST_REF").unwrap_or_else(|_| {
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../bench/rust-ref/ink.json").into()
    });
    let refs: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let strokes = refs["strokes"].as_array()?;
    let mut out = Vec::new();
    for (k, r) in strokes.iter().cycle().take(500).enumerate() {
        let at = |p: &serde_json::Value, i: usize| p[i].as_f64().unwrap_or(0.0);
        let pts = r["points"].as_array()?;
        let x0 = pts.iter().map(|p| at(p, 0)).fold(f64::INFINITY, f64::min);
        let y0 = pts.iter().map(|p| at(p, 1)).fold(f64::INFINITY, f64::min);
        let (ox, oy) = (20.0 + (k % 25) as f64 * 31.0, 20.0 + (k / 25) as f64 * 50.0);
        out.push(Stroke {
            id: format!("r{k}"),
            tool: "pen".into(),
            color: "#1a1a1a".into(),
            width: r["width"].as_f64()?,
            opacity: 1.0,
            points: pts
                .iter()
                .map(|p| Point {
                    x: ox + at(p, 0) - x0,
                    y: oy + at(p, 1) - y0,
                    pressure: at(p, 3),
                    t: Some(at(p, 2)),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        });
    }
    Some(out)
}

/// Milliseconds of GPU work per frame, the camera moving a little each frame.
fn cost(host: &mut CanvasHost, style: Option<&str>, scene: &str, scale: f32) -> f64 {
    let paper = style.map(|s| Paper {
        width: PAGE.0,
        height: PAGE.1,
        style: Paper::style_code(s),
        base: [1.0; 4],
        dark: false,
        pattern: None,
        origin: [0.0; 2],
    });
    let mut run = |n: u32| {
        let t = Instant::now();
        for f in 0..n {
            let pages = (0..2)
                .map(|p| PagePlacement {
                    page: scene.into(),
                    tf: Transform::scale(
                        scale,
                        -(f as f32),
                        p as f32 * (PAGE.1 + 24.0) * scale - f as f32,
                    ),
                    paper,
                    at: None,
                    bx: None,
                })
                .collect();
            host.set_frame(FrameSpec {
                clear: Some(Rgba::parse("#808080", 1.0)),
                pages,
                surface: None,
                placed: None,
            });
            host.draw().expect("draw");
        }
        host.wait_gpu();
        t.elapsed().as_secs_f64() * 1000.0 / n as f64
    };
    run(5);
    let mut times: Vec<f64> = (0..5).map(|_| run(24)).collect();
    times.sort_by(f64::total_cmp);
    times[2]
}

#[test]
#[ignore = "a measurement"]
fn what_a_frame_costs() {
    let mut host = CanvasHost::offscreen(W, H).expect("GPU").0;
    host.set_paced(false);
    host.set_scene("none", &[]);
    host.set_scene("ink", &writing(120, &["#1a1a1a"]));
    host.set_scene("one stroke", &writing(1, &["#1a1a1a"]));
    host.set_scene("half", &writing(60, &["#1a1a1a"]));
    host.set_scene("colours", &writing(120, &["#1a1a1a", "#c02020", "#2040c0"]));
    let ink = Scene::build(&[&writing(120, &["#1a1a1a"])]);
    let len = |c: &canvas::CapInst| {
        let (a, b) = c.ends();
        (a[0] - b[0]).hypot(a[1] - b[1]) as f64
    };
    println!(
        "cost ink: {} capsules ({} far), {:.2} page px long on average",
        ink.caps.len(),
        ink.far.len(),
        ink.caps.iter().map(len).sum::<f64>() / ink.caps.len() as f64
    );
    let hand = recorded().unwrap_or_default();
    host.set_scene("hand", &hand);
    for (what, strokes) in [("loops", writing(120, &["#1a1a1a"])), ("handwriting", hand)] {
        let sc = Scene::build(&[&strokes]);
        let mut tiers = canvas::scene::Far::default().map(|_| 0);
        for op in &sc.ops {
            if let canvas::scene::Op::See { count, far, .. } = op {
                for (n, f) in tiers.iter_mut().zip(far) {
                    *n += if f.1 > 0 { f.1 } else { *count };
                }
            }
        }
        println!("cost tiers of {what}: {} capsules, {tiers:?}", sc.caps.len());
    }
    // The page's scene made again from its strokes' lines, as after each stroke (on the CPU).
    let ops: Vec<_> = writing(120, &["#1a1a1a"])
        .iter()
        .map(renderer::builder::build_stroke_ops)
        .collect();
    let t = Instant::now();
    for _ in 0..20 {
        let layer = ops.iter().map(|o| o.as_slice()).collect();
        assert!(!Scene::from_ops(&[layer]).caps.is_empty());
    }
    println!(
        "cost scene made again: {:.2} ms (CPU)",
        t.elapsed().as_secs_f64() * 50.0
    );
    let fit = W as f32 / PAGE.0;
    for (what, style, scene, scale) in [
        ("desk only", None, "none", fit),
        ("blank paper", Some("blank"), "none", fit),
        ("ruled paper", Some("ruled"), "none", fit),
        ("grid paper", Some("grid"), "none", fit),
        ("graph paper", Some("graph"), "none", fit),
        ("dots paper", Some("dots"), "none", fit),
        ("one stroke on blank", Some("blank"), "one stroke", fit),
        ("half the ink on blank", Some("blank"), "half", fit),
        ("ink on blank", Some("blank"), "ink", fit),
        ("ink on blank, half size", Some("blank"), "ink", fit * 0.5),
        ("ink on ruled", Some("ruled"), "ink", fit),
        ("ink on ruled, 4x", Some("ruled"), "ink", fit * 4.0),
        ("3 colours on blank", Some("blank"), "colours", fit),
        ("handwriting on ruled, half size", Some("ruled"), "hand", fit * 0.5),
        ("handwriting on ruled", Some("ruled"), "hand", fit),
        ("handwriting on ruled, 1.6x", Some("ruled"), "hand", fit * 1.6),
        ("handwriting on ruled, 2.5x", Some("ruled"), "hand", fit * 2.5),
        ("handwriting on ruled, 4x", Some("ruled"), "hand", fit * 4.0),
    ] {
        println!(
            "cost {what}: {:.2} ms",
            cost(&mut host, style, scene, scale)
        );
    }
    // The page's four bars as glass, as on the tablet (CSS px, 1.5 device px each).
    let bars = [[12.0, 12.0, 349.0, 50.0], [450.0, 12.0, 338.0, 50.0], [177.0, 1206.0, 446.0, 60.0], [636.0, 1146.0, 152.0, 38.0]];
    let glass = canvas::glass::GlassSpec {
        bars: bars.iter().map(|b| b.map(|v: f32| v * 1.5)).collect(),
        scale: 1.5,
        id: 0,
    };
    // Each scene without and with, in turn. Most of the difference on a Mali is the copy from the
    // frame, which waits for its ink to be done, not the bars: 1 ms of 4.5.
    for (what, scene) in [("ruled paper", "none"), ("ink on ruled", "ink"), ("handwriting on ruled", "hand")] {
        let mut ms = [0.0; 2];
        for _ in 0..2 {
            for (ms, spec) in ms.iter_mut().zip([&Default::default(), &glass]) {
                host.set_glass(spec);
                *ms += cost(&mut host, Some("ruled"), scene, fit) / 2.0;
            }
        }
        println!("cost {what}, without and with glass: {:.2}, {:.2} ms", ms[0], ms[1]);
    }
}
