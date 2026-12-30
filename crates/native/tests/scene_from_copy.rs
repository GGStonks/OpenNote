//! A scene naming strokes by their keys alone, their points already in Rust's copy of the note
//! (`documentPage`): drawn as when the page sends the points, however many cores make the lines; a
//! key neither the canvas nor the copy has is `missing`, and nothing changes.
//! One test: the library's canvas and copy are global.
use opennote_native::canvas_service::{attach_offscreen, draw_active, offscreen_pixels};
use opennote_native::{call_framed, frame, unframe};
use serde_json::{json, Value};

fn call(method: &str, meta: Value, data: &[f64]) -> Value {
    let bytes: Vec<u8> = data.iter().flat_map(|v| v.to_le_bytes()).collect();
    let reply = call_framed(method, &frame(&meta.to_string(), &bytes));
    serde_json::from_str(unframe(&reply).unwrap().0).unwrap()
}

/// The picture of the scene `id` alone on white paper.
fn picture(id: &str) -> Vec<u8> {
    call("canvasFrame", json!({ "clear": [1, 1, 1, 1], "pages": [{ "page": id, "tf": [0.5, 0, 0, 0.5, 0, 0] }] }), &[]);
    draw_active();
    offscreen_pixels()
}

#[test]
fn a_scene_takes_the_notes_strokes_from_rusts_copy() {
    assert!(attach_offscreen(420, 600), "a GPU on the PC");
    // 200 strokes of 60 points: enough for several threads. In the copy with their tilt.
    let fields = |i: usize| json!({ "id": format!("s{i}"), "createdAt": i, "tool": if i % 9 == 0 { "highlighter" } else { "pen" }, "color": "#103080", "width": 2 + i % 3, "opacity": 1, "penStyle": "fountain" });
    let point = |i: usize, j: usize| [40.0 + (i % 10) as f64 * 78.0 + j as f64, 50.0 + (i / 10) as f64 * 55.0 + 14.0 * (j as f64 / (4 + i % 5) as f64).sin(), 0.3 + 0.005 * j as f64, 4.0 * j as f64];
    let (mut sent, mut kept, mut four, mut six) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for i in 0..200 {
        sent.push(json!({ "k": i + 1, "n": 60, "s": fields(i) }));
        let mut f = fields(i);
        f["n"] = json!(60);
        f["v"] = json!(i + 1);
        kept.push(f);
        for j in 0..60 {
            four.extend(point(i, j));
            six.extend(point(i, j).into_iter().chain([1.1, 0.4]));
        }
    }
    let r = call("canvasSceneBin", json!({ "page": "sent", "strokes": sent }), &four);
    assert_eq!((&r["strokes"], &r["built"]), (&json!(200), &json!(200)), "{r}");

    let keys: Vec<Value> = (1..=200).map(|k| json!({ "k": k })).collect();
    let r = call("canvasSceneBin", json!({ "page": "keys", "strokes": keys }), &[]);
    assert_eq!(r["missing"].as_array().map(Vec::len), Some(200), "nobody has them yet: {r}");

    let r = call("documentPage", json!({ "page": { "id": "p", "pageNumber": 1, "strokes": kept, "latexBlocks": [] }, "only": true }), &six);
    assert!(r.get("error").is_none(), "{r}");
    let r = call("canvasSceneBin", json!({ "page": "keys", "strokes": keys }), &[]);
    assert_eq!((&r["strokes"], &r["built"]), (&json!(200), &json!(200)), "{r}");
    let (a, b) = (picture("sent"), picture("keys"));
    assert!(a.iter().filter(|v| **v < 128).count() > 5000, "ink drawn");
    assert!(a == b, "the same picture");

    // One the copy never had among them.
    let mut more = keys.clone();
    more.push(json!({ "k": 999 }));
    let r = call("canvasSceneBin", json!({ "page": "keys", "strokes": more }), &[]);
    assert_eq!(r["missing"], json!([999]), "{r}");
    assert!(picture("keys") == b, "nothing changed");
}
