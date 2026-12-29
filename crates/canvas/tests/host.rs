//! The host's pipeline (from the review of the native canvas, 2.9.4-rs.19, `fixes.rs` until the
//! parallel engine went): a sheet's paper is drawn without a scene of its own, each frame the page
//! sends is drawn as sent, and what the page sends that cannot be drawn is left out without a
//! panic, the device's errors recorded instead.

use canvas::host::{CanvasHost, DragTransform, FrameSpec, PagePlacement};
use canvas::{ImageItem, OpsLayer, OverlaySpec, Paper, Scene, Transform};
use model::{Point, Stroke};
use renderer::color::Rgba;

fn line(id: &str, x0: f64, y: f64, x1: f64, width: f64) -> Stroke {
    let points = (0..=20)
        .map(|i| Point {
            x: x0 + (x1 - x0) * i as f64 / 20.0,
            y,
            pressure: 0.5,
            t: Some(i as f64 * 8.0),
            ..Default::default()
        })
        .collect();
    Stroke {
        id: id.into(),
        tool: "pen".into(),
        color: "#000000".into(),
        width,
        opacity: 1.0,
        points,
        ..Default::default()
    }
}

#[test]
fn paper_is_drawn_for_a_sheet_without_a_scene() {
    let (mut host, _) = CanvasHost::offscreen(200, 200).expect("GPU");
    host.set_scene("ink", &[line("a", 20.0, 150.0, 180.0, 4.0)]);
    let paper = Paper {
        width: 100.0,
        height: 100.0,
        style: 0,
        base: [1.0, 0.0, 0.0, 1.0],
        dark: false,
        pattern: None,
        origin: [0.0, 0.0],
    };
    host.set_frame(FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![
            // A sheet: paper only, its ink is the scene placed below.
            PagePlacement {
                page: String::new(),
                tf: Transform::scale(1.0, 0.0, 0.0),
                paper: Some(paper),
                at: None,
                bx: None,
            },
            PagePlacement {
                page: "ink".into(),
                tf: Transform::scale(1.0, 0.0, 0.0),
                paper: None,
                at: None,
                bx: None,
            },
        ],
    });
    assert!(host.draw().unwrap());
    let px = host.pixels();
    let at = |x: usize, y: usize| &px[(y * 200 + x) * 4..(y * 200 + x) * 4 + 3];
    assert_eq!(at(50, 50), &[255, 0, 0], "the sheet's red paper");
    assert_eq!(at(150, 50), &[255, 255, 255], "the desk beside it");
    assert!(at(100, 150)[0] < 60, "the ink of the scene");
}

#[test]
fn the_pages_frame_always_places_the_canvas() {
    // The page is the camera's one source: each frame it sends is drawn as sent (rs.21-25 kept
    // the shells' own pinch transform instead while their recognisers ran).
    let (mut host, _) = CanvasHost::offscreen(400, 400).expect("GPU host");
    let at = |k: f32, ox: f32, oy: f32| FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![PagePlacement {
            page: "p1".into(),
            tf: Transform::scale(k, ox, oy),
            paper: None,
            at: None,
            bx: None,
        }],
    };
    host.set_frame(at(1.0, 10.0, 20.0));
    assert!(host.draw().unwrap());
    assert!(!host.draw().unwrap(), "nothing changed: nothing drawn");
    host.set_frame(at(1.0, 10.0, 20.0));
    assert!(!host.draw().unwrap(), "the same frame again: nothing drawn");
    host.set_frame(at(2.5, -40.0, 7.0));
    assert!(host.draw().unwrap(), "a new placement is drawn at once");
}

#[test]
fn placements_that_cannot_be_drawn_are_left_out() {
    let (mut host, _) = CanvasHost::offscreen(200, 200).expect("GPU host");
    host.set_scene("ink", &[line("a", 20.0, 100.0, 180.0, 4.0)]);
    let paper = |w: f32| {
        Some(Paper {
            width: w,
            height: 100.0,
            style: 5,
            base: [1.0, 0.0, 0.0, 1.0],
            dark: false,
            pattern: None,
            origin: [0.0, 0.0],
        })
    };
    let bad = [f32::NAN, f32::INFINITY, 0.0, 1e9, -1e-9];
    let mut pages: Vec<PagePlacement> = bad
        .iter()
        .map(|&k| PagePlacement {
            page: "ink".into(),
            tf: Transform::scale(k, 0.0, 0.0),
            paper: paper(100.0),
            at: None,
            bx: None,
        })
        .collect();
    pages.push(PagePlacement {
        page: String::new(),
        tf: Transform::scale(1.0, f32::NAN, 0.0),
        paper: paper(100.0),
        at: None,
        bx: None,
    });
    pages.push(PagePlacement {
        page: String::new(),
        tf: Transform::scale(1.0, 0.0, 0.0),
        paper: paper(f32::NAN),
        at: None,
        bx: None,
    });
    pages.push(PagePlacement {
        page: String::new(),
        tf: Transform::scale(1.0, 0.0, 0.0),
        paper: paper(-5.0),
        at: None,
        bx: None,
    });
    pages.push(PagePlacement {
        page: "ink".into(),
        tf: Transform::scale(1.0, 0.0, 0.0),
        paper: None,
        at: None,
        bx: None,
    });
    host.set_frame(FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba {
            r: f32::NAN,
            g: 2.0,
            b: -1.0,
            a: 1.0,
        }),
        pages,
    });
    assert!(host.draw().unwrap(), "the drawable placement is drawn");
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
    assert_eq!(host.stats().skipped_pages, 6);
    let px = host.pixels();
    let at = |x: usize, y: usize| &px[(y * 200 + x) * 4..(y * 200 + x) * 4 + 3];
    assert_eq!(at(10, 10), &[0, 255, 0], "the desk colour clamped");
    assert!(at(100, 100)[0] < 60, "the ink");
    // Zoomed far in and far out, the page far off the surface: drawn without an error.
    for (k, ox, oy) in [
        (60.0, -5000.0, -3000.0),
        (0.05, 0.0, 0.0),
        (180.0, -1e7, 1e7),
        (3.0, 1e6, -1e6),
    ] {
        host.set_frame(FrameSpec {
            surface: None,
            placed: None,
            clear: Some(Rgba::WHITE),
            pages: vec![PagePlacement {
                page: "ink".into(),
                tf: Transform::scale(k, ox, oy),
                paper: paper(100.0),
                at: None,
                bx: None,
            }],
        });
        assert!(host.draw().unwrap());
    }
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
}

#[test]
fn sizes_stay_within_the_device() {
    assert!(CanvasHost::offscreen(0, 10).is_err());
    assert!(CanvasHost::offscreen(1 << 20, 10).is_err());
    let (mut host, _) = CanvasHost::offscreen(64, 64).expect("GPU host");
    host.resize(1 << 20, 0);
    let s = host.stats();
    assert!(s.width >= 1 && s.width <= 1 << 15 && s.height == 1, "{s:?}");
    host.set_frame(FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![],
    });
    assert!(host.draw().unwrap());
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
}

#[test]
fn erase_shrinking_and_empty_scene_gpu_lifecycle() {
    let (mut host, _) = CanvasHost::offscreen(300, 300).expect("GPU host");

    // 1. Draw 10 strokes on page "p"
    let strokes: Vec<Stroke> = (0..10)
        .map(|i| line(&format!("s{i}"), 20.0, 25.0 + i as f64 * 25.0, 280.0, 4.0))
        .collect();
    host.set_scene("p", &strokes);
    host.set_frame(FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![PagePlacement {
            page: "p".into(),
            tf: Transform::scale(1.0, 0.0, 0.0),
            paper: None,
            at: None,
            bx: None,
        }],
    });
    assert!(host.draw().unwrap());
    let px1 = host.pixels();
    let at = |px: &[u8], x: usize, y: usize| -> [u8; 3] {
        let o = (y * 300 + x) * 4;
        [px[o], px[o + 1], px[o + 2]]
    };
    // Verify non-blank pixels for stroke 0 (y=25) and stroke 9 (y=250)
    assert!(at(&px1, 150, 25)[0] < 60, "stroke 0 present on GPU");
    assert!(at(&px1, 150, 250)[0] < 60, "stroke 9 present on GPU");

    // 2. Erase 5 strokes: keep only strokes 5..10 (y=150..250). Shrinking scene.
    let remaining = &strokes[5..];
    let scene5 = std::sync::Arc::new(canvas::Scene::build(&[remaining]));
    host.put_scene_arc("p", scene5);
    assert!(host.draw().unwrap());
    let px2 = host.pixels();
    // Stroke 0 (y=25) must now be clean white paper (255, 255, 255)
    assert_eq!(at(&px2, 150, 25), [255, 255, 255], "erased stroke 0 is completely gone from GPU");
    // Stroke 9 (y=250) must remain intact
    assert!(at(&px2, 150, 250)[0] < 60, "remaining stroke 9 intact on GPU");

    // 3. Erase all remaining strokes (empty scene)
    host.put_scene_arc("p", std::sync::Arc::new(canvas::Scene::default()));
    assert!(host.draw().unwrap());
    let px3 = host.pixels();
    // All ink pixels must be gone (clean white paper)
    for i in 0..10 {
        let y = 25 + i * 25;
        assert_eq!(at(&px3, 150, y), [255, 255, 255], "stroke {i} cleared on empty scene");
    }

    // 4. Run 60 frames of pan/zoom with a tight GPU budget (verify visible page ink never disappears)
    host.set_gpu_budget(50 * 1024); // 50 KB tight budget
    host.put_scene_arc("p", std::sync::Arc::new(canvas::Scene::build(&[&strokes])));
    for f in 0..60 {
        let k = 1.0 + 0.01 * (f as f32).sin();
        let ox = (f as f32) * 0.5;
        let oy = (f as f32) * 0.3;
        host.set_frame(FrameSpec {
            surface: None,
            placed: None,
            clear: Some(Rgba::WHITE),
            pages: vec![PagePlacement {
                page: "p".into(),
                tf: Transform::scale(k, ox, oy),
                paper: None,
                at: None,
                bx: None,
            }],
        });
        assert!(host.draw().unwrap());
        let s = host.stats();
        assert_eq!(s.pages.visible_missing, 0, "frame {f}: visible page missing");
        assert!(s.pages.drawn_caps > 0, "frame {f}: no capsules drawn");
    }
}

#[test]
fn a_paced_host_draws_again_once_the_gpu_is_done() {
    // A tick whose previous frame the GPU has not finished draws nothing (3.0.3's queued frames
    // on the iPad); the GPU's completion is seen by the next tick's non-blocking poll, so the
    // canvas never stays stopped, and a light frame is done well within a 120 Hz tick.
    let (mut host, _) = CanvasHost::offscreen(400, 400).expect("GPU host");
    host.set_paced(true);
    let at = |k: f32| FrameSpec {
        surface: None,
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![PagePlacement {
            page: "p1".into(),
            tf: Transform::scale(k, 0.0, 0.0),
            paper: None,
            at: None,
            bx: None,
        }],
    };
    let mut late = 0;
    for i in 0..30 {
        host.set_frame(at(1.0 + i as f32 * 0.01));
        let t = std::time::Instant::now();
        while !host.draw().unwrap() {
            assert!(host.pace.gpu_late, "skipped only for the GPU: {:?}", host.pace);
            late += 1;
            assert!(
                t.elapsed() < std::time::Duration::from_millis(60),
                "the GPU's completion was never seen"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    assert!(late <= 3, "a light frame was still on the GPU a tick later {late} times");
}

#[test]
fn chunked_dense_ink_and_cross_page_batch_render_exact_pixels() {
    // 300 strokes (> 256 capsules, split into spatial CapChunks) across y=20..6600,
    // plus a second adjacent sheet drawn side-by-side to exercise cross-page coverage batching.
    let (mut host, _) = CanvasHost::offscreen(400, 400).expect("GPU host");
    let mut strokes = Vec::with_capacity(300);
    for i in 0..300 {
        strokes.push(line(
            &format!("c{i}"),
            10.0,
            20.0 + i as f64 * 22.0,
            90.0,
            4.0,
        ));
    }
    let scene = canvas::Scene::build(&[&strokes]);
    assert!(scene.caps.len() > 256, "expected chunked Op::See run, got {}", scene.caps.len());
    let right_strokes = vec![line("r0", 20.0, 40.0, 70.0, 4.0)];
    host.set_scene("left", &strokes);
    host.set_scene("right", &right_strokes);

    let paper_l = Paper {
        width: 100.0,
        height: 7000.0,
        style: 0,
        base: [1.0, 1.0, 1.0, 1.0],
        dark: false,
        pattern: None,
        origin: [0.0, 0.0],
    };
    let paper_r = Paper {
        width: 90.0,
        height: 2400.0,
        ..paper_l
    };
    // Zoom 2x at y=480: early and late chunks on left are off-screen while middle chunks draw
    // alongside the adjacent "right" page (screen x=220..400, non-overlapping coverage batch).
    host.set_frame(FrameSpec {
        surface: Some([2.0, 0.0, -960.0]),
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![
            PagePlacement {
                page: "left".into(),
                tf: Transform::scale(1.0, 0.0, 0.0),
                paper: Some(paper_l),
                at: Some([0.0, 0.0]),
                bx: Some([0.0, 0.0, 100.0, 7000.0]),
            },
            PagePlacement {
                page: "right".into(),
                tf: Transform::scale(1.0, 0.0, 0.0),
                paper: Some(paper_r),
                at: Some([110.0, 460.0]),
                bx: Some([0.0, 0.0, 90.0, 2400.0]),
            },
        ],
    });
    assert!(host.draw().unwrap());
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
    let px = host.pixels();
    let at = |x: usize, y: usize| -> [u8; 3] {
        let o = (y * 400 + x) * 4;
        [px[o], px[o + 1], px[o + 2]]
    };
    // Stroke 22 on left is at y = 20 + 22*22 = 504 -> screen y = (504*2 - 960) = 48 px.
    assert!(at(100, 48)[0] < 60, "chunk in view on left sheet was culled");
    // Right page's stroke is at y = 460 + 40 = 500 -> screen y = 40 px, x = (110 + 40)*2 = 300 px.
    assert!(at(300, 40)[0] < 60, "adjacent batched sheet ink missing");
    assert_eq!(at(100, 12), [255, 255, 255], "gap between strokes should be white");
}

#[test]
fn selection_glow_and_drag_transform_render_cleanly_on_gpu() {
    let (mut host, _) = CanvasHost::offscreen(240, 240).expect("GPU host");
    let st = line("s0", 40.0, 60.0, 140.0, 4.0);
    host.set_scene_layers("page", &[&[st.clone()]]);
    let paper = Paper {
        width: 240.0,
        height: 240.0,
        style: 0,
        base: [1.0, 1.0, 1.0, 1.0],
        dark: false,
        pattern: None,
        origin: [0.0, 0.0],
    };
    host.set_frame(FrameSpec {
        surface: Some([1.0, 0.0, 0.0]),
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![PagePlacement {
            page: "page".into(),
            tf: Transform::scale(1.0, 0.0, 0.0),
            paper: Some(paper),
            at: Some([0.0, 0.0]),
            bx: Some([0.0, 0.0, 240.0, 240.0]),
        }],
    });

    // 1. Idle selection glow rendered directly beneath page ink
    let glow_col = Rgba::parse("#2563EB", 0.9);
    let glow_ops = renderer::builder::build_glow_ops(std::slice::from_ref(&st), 7.0, glow_col);
    let glow_scene = Scene::from_layers(&[OpsLayer::Ink(vec![glow_ops.as_slice()])]);
    host.set_underlay(Some(&glow_scene));
    assert!(host.draw().unwrap());
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
    let px = host.pixels();
    let at = |buf: &[u8], x: usize, y: usize| -> [u8; 3] {
        let o = (y * 240 + x) * 4;
        [buf[o], buf[o + 1], buf[o + 2]]
    };
    // Stroke center is still dark ink; 6 px above stroke shows blue glow halo over white paper
    assert!(at(&px, 90, 60)[0] < 40, "ink should sit crisp on top of glow");
    let halo = at(&px, 90, 54);
    assert!(halo[2] > halo[0] + 15 && halo[0] < 245, "expected blue glow halo, got {halo:?}");

    // 2. Live floating drag transform (moved down by +90 px) with zero buffer rebuild
    let mut drag_layers = vec![glow_ops];
    drag_layers.push(renderer::builder::build_stroke_ops(&st));
    let refs: Vec<&[renderer::builder::RenderOp]> = drag_layers.iter().map(Vec::as_slice).collect();
    let drag_scene = Scene::from_layers(&[OpsLayer::Ink(refs)]);
    host.set_scene_layers("page", &[]); // hidden during drag
    host.set_drag_layer(
        Some(&drag_scene),
        Some(DragTransform {
            bounds: [38.0, 58.0, 104.0, 4.0],
            dx: 0.0,
            dy: 90.0,
            fx: 1.0,
            fy: 1.0,
            rot: 0.0,
        }),
    );
    assert!(host.draw().unwrap());
    let px2 = host.pixels();
    assert_eq!(at(&px2, 90, 60), [255, 255, 255], "original hidden position must be paper");
    assert!(at(&px2, 90, 150)[0] < 40, "dragged stroke missing at new y=150");
    let moved_halo = at(&px2, 90, 144);
    assert!(moved_halo[2] > moved_halo[0] + 15, "dragged glow halo missing at y=144: {moved_halo:?}");
}

#[test]
fn overlay_spec_renders_dashed_lasso_guides_and_glowing_laser() {
    let (mut host, _) = CanvasHost::offscreen(240, 240).expect("GPU host");
    let spec = OverlaySpec::parse(
        r##"{
            "lasso": { "rect": [20, 20, 100, 80], "k": 1.0 },
            "guides": [{ "a": [20, 130], "b": [140, 130], "k": 1.0 }],
            "snapDots": [{ "x": 140, "y": 130, "k": 1.0, "locked": true }],
            "laser": { "points": [[40, 180], [120, 180]], "down": true, "k": 1.0 }
        }"##,
    )
    .expect("valid OverlaySpec JSON");
    host.set_overlay(Some(&spec.build_scene()));
    host.set_frame(FrameSpec {
        surface: Some([1.0, 0.0, 0.0]),
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: Vec::new(),
    });
    assert!(host.draw().unwrap());
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
    let px = host.pixels();
    let at = |x: usize, y: usize| -> [u8; 3] {
        let o = (y * 240 + x) * 4;
        [px[o], px[o + 1], px[o + 2]]
    };
    // Interior of lasso has subtle blue fill tint (#3B82F6 @ 0.07 over white -> ~[241, 246, 254])
    let inside = at(70, 60);
    assert!(inside[2] >= 250 && inside[0] < 245 && inside[2] > inside[0], "expected subtle blue marquee fill, got {inside:?}");
    // Laser head at (120, 180) is bright red, with soft red glow halo outside head radius (>7px away)
    let core = at(120, 180);
    assert!(core[0] > 200 && core[1] < 100 && core[2] < 100, "laser head core: {core:?}");
    let halo = at(120, 170);
    assert!(halo[0] > halo[1] + 20 && halo[2] < 245, "laser analytical halo at +10px: {halo:?}");
}

#[test]
fn overlay_spec_renders_rects_handles_and_caret() {
    let (mut host, _) = CanvasHost::offscreen(240, 240).expect("GPU host");
    let spec = OverlaySpec::parse(
        r##"{
            "rects": [
                { "x": 30, "y": 40, "w": 120, "h": 80, "stroke": "#3B82F6", "fill": "#3B82F6", "fillAlpha": 0.15, "strokeWidth": 2.0 },
                { "x": 45, "y": 60, "w": 60, "h": 18, "fill": "#10B981", "fillAlpha": 0.4 }
            ],
            "handles": [
                { "x": 30, "y": 40, "r": 6.0, "square": false },
                { "x": 90, "y": 18, "r": 6.0, "stemTo": [90, 40] }
            ],
            "caret": { "x": 180, "y": 50, "h": 30, "color": "#EF4444" }
        }"##,
    )
    .expect("valid extended OverlaySpec JSON");
    host.set_overlay(Some(&spec.build_scene()));
    host.set_frame(FrameSpec {
        surface: Some([1.0, 0.0, 0.0]),
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: Vec::new(),
    });
    assert!(host.draw().unwrap());
    assert_eq!(host.errors(), 0, "{:?}", host.last_error());
    let px = host.pixels();
    let at = |x: usize, y: usize| -> [u8; 3] {
        let o = (y * 240 + x) * 4;
        [px[o], px[o + 1], px[o + 2]]
    };
    // Green text selection highlight quad over light-blue box interior: green channel wins over red.
    let sel = at(70, 69);
    assert!(sel[1] > sel[0] + 20, "expected green highlight pixel, got {sel:?}");
    // Top-left handle center filled white (#FFFFFF), stem top blue (#3B82F6).
    let center = at(30, 40);
    assert!(center[0] > 240 && center[1] > 240 && center[2] > 240, "handle center fill: {center:?}");
    let stem = at(90, 30);
    assert!(stem[2] > stem[0] + 40, "rotation knob stem: {stem:?}");
    // Red caret bar at x=180, y=65.
    let caret = at(180, 65);
    assert!(caret[0] > caret[1] + 50 && caret[0] > caret[2] + 50, "caret red bar: {caret:?}");
}

#[test]
fn raw_rgba_pictures_upload_multiple_in_one_frame() {
    let (mut host, _) = CanvasHost::offscreen(200, 120).expect("GPU host");
    let make_raw = |w: u32, h: u32, rgba: [u8; 4]| -> Vec<u8> {
        let mut out = Vec::with_capacity(17 + (w * h * 4) as usize);
        out.extend_from_slice(b"ONRGBA01");
        out.extend_from_slice(&w.to_le_bytes());
        out.extend_from_slice(&h.to_le_bytes());
        out.push(2); // opaque flag
        for _ in 0..(w * h) {
            out.extend_from_slice(&rgba);
        }
        out
    };
    let lib = host.library().clone();
    let s1 = lib.insert(101, &make_raw(32, 32, [220, 40, 40, 255])).expect("raw1");
    let s2 = lib.insert(102, &make_raw(32, 32, [40, 200, 60, 255])).expect("raw2");
    assert_eq!((s1.width, s1.height), (32, 32));
    assert_eq!((s2.width, s2.height), (32, 32));

    let scene = Scene::from_layers(&[
        OpsLayer::Image(ImageItem::new(101, 20.0, 20.0, 40.0, 40.0)),
        OpsLayer::Image(ImageItem::new(102, 100.0, 20.0, 40.0, 40.0)),
    ]);
    host.put_scene("p", &scene);
    host.set_frame(FrameSpec {
        surface: Some([1.0, 0.0, 0.0]),
        placed: None,
        clear: Some(Rgba::WHITE),
        pages: vec![PagePlacement {
            page: "p".into(),
            tf: Transform::scale(1.0, 0.0, 0.0),
            paper: None,
            at: Some([0.0, 0.0]),
            bx: Some([0.0, 0.0, 200.0, 120.0]),
        }],
    });
    assert!(host.draw_settled(2).unwrap());
    let px = host.pixels();
    let at = |x: usize, y: usize| -> [u8; 3] {
        let o = (y * 200 + x) * 4;
        [px[o], px[o + 1], px[o + 2]]
    };
    let c1 = at(40, 40);
    let c2 = at(120, 40);
    assert!(c1[0] > 190 && c1[1] < 80, "first raw RGBA texture: {c1:?}");
    assert!(c2[1] > 170 && c2[0] < 80, "second raw RGBA texture: {c2:?}");
}

/// The pattern drawn as strips over a plain paper (`Paper::lines`) is the one `fs_paper` works out
/// for every pixel (still used for a page turned ever so little: here by nothing anyone could see).
#[test]
fn a_papers_lines_are_the_pattern_worked_out_for_every_pixel() {
    let (w, h) = (300u32, 260u32);
    let (mut host, _) = CanvasHost::offscreen(w, h).expect("GPU");
    let mut draw = |style: &str, dark: bool, k: f32, at: [f32; 2], turned: f32| {
        host.set_frame(FrameSpec {
            clear: Some(Rgba::parse("#808080", 1.0)),
            pages: vec![PagePlacement {
                page: "none".into(),
                tf: Transform { b: turned, ..Transform::scale(k, at[0], at[1]) },
                paper: Some(Paper {
                    width: 210.0,
                    height: 230.5,
                    style: Paper::style_code(style),
                    base: if dark { [0.1, 0.1, 0.12, 1.0] } else { [1.0, 0.98, 0.94, 1.0] },
                    dark,
                    pattern: None,
                    origin: [7.25, 1056.0],
                }),
                at: None,
                bx: None,
            }],
            surface: None,
            placed: None,
        });
        host.draw().expect("draw");
        host.pixels()
    };
    for style in ["blank", "ruled", "narrow", "lines", "narrowLines", "grid", "graph", "dots"] {
        for (k, at) in [(0.4, [20.3, 11.8]), (1.0, [0.0, 0.0]), (1.47, [-33.4, -80.6]), (2.0, [-20.0, 14.5]), (7.5, [-600.2, -590.7])] {
            for dark in [false, true] {
                let (strips, pixels) = (draw(style, dark, k, at, 0.0), draw(style, dark, k, at, 1e-9));
                let worst = strips.iter().zip(&pixels).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
                assert!(worst <= 2, "{style} at {k}: {worst} levels apart");
            }
        }
    }
}

/// The page's bars as glass: nothing changes outside them, what is under them stays sharp and in its
/// place (the paper's grid a little fainter), under light labels bright paper steps back, and a bar
/// looks the same whether its part of the frame is drawn by itself or with its neighbour's.
#[test]
fn glass_changes_only_what_is_under_its_bars() {
    let (w, h) = (640u32, 420u32);
    let (mut host, _) = CanvasHost::offscreen(w, h).expect("GPU");
    let mut draw = |bars: &[[f32; 4]], x: f32| {
        host.set_glass(&canvas::glass::GlassSpec { bars: bars.to_vec(), scale: 1.5, id: 0 });
        host.set_frame(FrameSpec {
            clear: Some(Rgba::parse("#101010", 1.0)),
            pages: vec![PagePlacement {
                page: "none".into(),
                tf: Transform::scale(1.3, x, 30.5),
                paper: Some(Paper {
                    width: 816.0,
                    height: 1056.0,
                    style: Paper::style_code("grid"),
                    base: [1.0; 4],
                    dark: false,
                    pattern: Some([0.1, 0.2, 0.6]),
                    origin: [0.0; 2],
                }),
                at: None,
                bx: None,
            }],
            surface: None,
            placed: None,
        });
        host.draw().expect("draw");
        host.pixels()
    };
    let (left, right, dock) = ([20.0, 60.0, 280.0, 75.0], [330.0, 60.0, 290.0, 75.0], [150.0, 320.0, 340.0, 88.0]);
    let bare = draw(&[], -20.0);
    let all = draw(&[left, right, dock], -20.0);
    let alone = draw(&[left], -20.0);
    // The page's left edge under the dock: white on its right, the dark desk on its left.
    let (edge, edge_bare) = (draw(&[dock], 320.0), draw(&[], 320.0));
    let px = |p: &[u8], x: u32, y: u32| -> [u8; 4] {
        let i = ((y * w + x) * 4) as usize;
        p[i..i + 4].try_into().unwrap()
    };
    let within = |b: [f32; 4], x: u32, y: u32, by: f32| {
        let (x, y) = (x as f32, y as f32);
        x >= b[0] - by && x < b[0] + b[2] + by && y >= b[1] - by && y < b[1] + b[3] + by
    };
    let (mut glass, mut sharp, mut both, mut darker, mut desk) = (0i64, 0i64, 0i64, 0u8, 0u8);
    for y in 0..h {
        for x in 0..w - 1 {
            if ![left, right, dock].iter().any(|b| within(*b, x, y, 1.0)) {
                assert_eq!(px(&bare, x, y), px(&all, x, y), "outside the bars at {x},{y}");
            }
            if within(left, x, y, 0.0) {
                let (a, b) = (px(&all, x, y), px(&alone, x, y));
                assert!(a.iter().zip(b).all(|(a, b)| a.abs_diff(b) <= 2), "{a:?} {b:?} at {x},{y}");
            }
            if within(dock, x, y, -30.0) {
                let step = |p: &[u8]| px(p, x, y)[0] as i64 - px(p, x + 1, y)[0] as i64;
                glass += step(&all).abs();
                sharp += step(&bare).abs();
                // A step where the frame has one, and the same way.
                both += if step(&all) * step(&bare) > 0 { step(&all).abs() } else { 0 };
                // Each keeps its shade up to the edge (no grey slab).
                if x > 322 {
                    darker = darker.max(px(&edge_bare, x, y)[0].saturating_sub(px(&edge, x, y)[0]));
                } else if x < 318 {
                    desk = desk.max(px(&edge, x, y)[0]);
                }
            }
        }
    }
    assert!(sharp > 0 && glass * 2 > sharp && both * 100 >= glass * 98, "steps {glass} under the glass ({both} in place), {sharp} bare");
    assert!(darker <= 2 && desk < 40, "beside the page's edge: the paper {darker} darker, the desk {desk}");
}
