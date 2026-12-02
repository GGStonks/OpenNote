//! The Draw tool (crates/shapes `draw_tool`) against the page's own (src/editor/smartPen.ts) on
//! the recordings: `npm run bench:rustref -- bench/rust-ref/drawtool.json --module drawtool`.
//! Every sample's tick, snap dot, end and closing; the live shapes; the measure; the stored stroke.

use model::{Point, Stroke};
use serde_json::Value;
use shapes::draw_tool::{DrawOptions, DrawPen};
use std::collections::HashMap;

const TOL: f64 = 1e-6;

fn reference() -> Value {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let path = root.join("bench/rust-ref/drawtool.json");
    if !path.exists() {
        let status = std::process::Command::new("npm")
            .current_dir(&root)
            .args(["run", "bench:rustref", "--", "bench/rust-ref/drawtool.json", "--module", "drawtool"])
            .status()
            .expect("failed to execute npm run bench:rustref");
        assert!(status.success(), "bench:rustref failed with status {status}");
    }
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// JSON values equal, numbers within TOL (a field absent on one side is null there).
fn close(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() <= TOL,
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(u, v)| close(u, v)),
        (Value::Object(x), Value::Object(y)) => x.keys().chain(y.keys()).all(|k| close(x.get(k).unwrap_or(&Value::Null), y.get(k).unwrap_or(&Value::Null))),
        _ => a == b,
    }
}

fn xy(p: Option<nib::geometry::XY>) -> Value {
    p.map_or(Value::Null, |p| serde_json::json!([p.x, p.y]))
}

#[test]
fn the_draw_tool_matches_the_page() {
    let r = reference();
    let pages: HashMap<String, Vec<Stroke>> = serde_json::from_value(r["pages"].clone()).unwrap();
    let cases = r["cases"].as_array().unwrap();
    let mut failures: Vec<String> = Vec::new();
    let (mut moves, mut lives) = (0usize, 0usize);
    for (ci, c) in cases.iter().enumerate() {
        let opts: DrawOptions = serde_json::from_value(c["opts"].clone()).unwrap();
        let zoom = c["zoom"].as_f64().unwrap();
        let samples: Vec<Point> = c["samples"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| Point { x: s[0].as_f64().unwrap(), y: s[1].as_f64().unwrap(), t: s[2].as_f64(), pressure: s[3].as_f64().unwrap(), ..Point::default() })
            .collect();
        let name = format!("case {ci} ({} #{} {:?} zoom {zoom})", c["page"], c["stroke"], opts.mode);
        let mut fail = |what: String| {
            if failures.len() < 12 {
                failures.push(format!("{name}: {what}"));
            } else {
                failures.push(String::new());
            }
        };
        let mut pen = DrawPen::begin(&samples[0], &opts, &pages[c["page"].as_str().unwrap()], zoom);
        let live = c["live"].as_array().unwrap();
        let mut li = 0;
        for (i, s) in samples.iter().enumerate().skip(1) {
            let tick = pen.move_to(s);
            let got = serde_json::json!([tick, xy(pen.snap_dot), xy(pen.end), pen.closing]);
            let want = &c["moves"][i - 1];
            moves += 1;
            if !close(&got, want) {
                fail(format!("sample {i}: rust {got}, page {want}"));
                break;
            }
            if li < live.len() && live[li][0].as_u64() == Some(i as u64) {
                let want = &live[li];
                li += 1;
                lives += 1;
                let got = match pen.shape(false) {
                    Some(s) => {
                        let pts: Vec<Value> = s.points.iter().enumerate().filter(|(k, _)| k % 5 == 0 || *k == s.points.len() - 1).map(|(_, q)| serde_json::json!([q.x, q.y])).collect();
                        serde_json::json!([i, s.kind, s.closed, s.points.len(), pts])
                    }
                    None => serde_json::json!([i, null]),
                };
                if !close(&got, want) {
                    let short = |v: &Value| v.to_string().chars().take(300).collect::<String>();
                    fail(format!("live at {i}: rust {}, page {}", short(&got), short(want)));
                    break;
                }
            }
        }
        let m = pen.measure().map_or(Value::Null, |(t, at)| serde_json::json!([t, at.x, at.y]));
        if !close(&m, &c["measure"]) {
            fail(format!("measure: rust {m}, page {}", c["measure"]));
        }
        let id = format!("{}#{}", c["page"].as_str().unwrap(), c["stroke"]);
        let got = pen.stroke(&opts, &id).map_or(Value::Null, |s| serde_json::to_value(s).unwrap());
        if !close(&got, &c["result"]) {
            let short = |v: &Value| v.to_string().chars().take(400).collect::<String>();
            fail(format!("stroke: rust {}, page {}", short(&got), short(&c["result"])));
        }
    }
    let shown: Vec<&String> = failures.iter().filter(|f| !f.is_empty()).collect();
    assert!(failures.is_empty(), "{} of {} cases differ ({moves} samples, {lives} live shapes compared):\n{}", failures.len(), cases.len(), shown.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n"));
    println!("{} cases, {moves} samples, {lives} live shapes: as the page", cases.len());
}
