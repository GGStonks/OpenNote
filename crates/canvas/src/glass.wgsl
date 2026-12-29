// The glass of the page's floating bars (glass.rs): clear all the way through, what the canvas drew
// under each sharp behind the labels, bent by the bevel at the rim as a lens bends it, with light
// along the edge.

struct Inst {
    @location(0) bar: vec4<f32>,   // x, y, w, h on the target
    @location(1) part: vec4<f32>,  // the part of the frame drawn for it: its corner, its picture's size
    @location(2) misc: vec4<f32>,  // device px per CSS px; the shades (glass.rs `Under::code`); the target's size
    @location(3) paper: vec4<f32>, // the paper under it: left, top, right, bottom
};
struct V {
    @builtin(position) pos: vec4<f32>,
    @location(0) p: vec2<f32>,
    @location(1) @interpolate(flat) bar: vec4<f32>,
    @location(2) @interpolate(flat) part: vec4<f32>,
    @location(3) @interpolate(flat) misc: vec4<f32>,
    @location(4) @interpolate(flat) paper: vec4<f32>,
};

@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;

@vertex
fn vs_bar(@builtin(vertex_index) i: u32, in: Inst) -> V {
    let corner = vec2<f32>(f32(i & 1u), f32((i >> 1u) & 1u));
    let p = in.bar.xy - 1.0 + corner * (in.bar.zw + 2.0);
    let size = in.misc.zw;
    let at = vec4<f32>(p.x / size.x * 2.0 - 1.0, 1.0 - p.y / size.y * 2.0, 0.0, 1.0);
    return V(at, p, in.bar, in.part, in.misc, in.paper);
}

// The frame `bend` further in than this px.
fn under(v: V, bend: vec2<f32>) -> vec3<f32> {
    let p = clamp(v.p - bend, vec2<f32>(0.5), v.misc.zw - 0.5) - v.part.xy;
    return textureSampleLevel(tex, smp, p / v.part.zw, 0.0).rgb;
}

@fragment
fn fs_glass(v: V) -> @location(0) vec4<f32> {
    let s = v.misc.x;
    let hf = v.bar.zw * 0.5;
    let q = v.p - v.bar.xy - hf;
    let r = min(hf.x, hf.y);
    // A capsule: its distance and outward normal come from its middle segment.
    let seg = hf - vec2<f32>(r);
    let e = q - clamp(q, -seg, seg);
    let len = max(length(e), 1e-4);
    let n = e / len;
    let d = len - r;
    let cover = clamp(0.5 - d, 0.0, 1.0);
    if (cover <= 0.0) { discard; }
    // The rim is a rounded bevel: the nearer the edge, the further in it looks, so what lies there is
    // drawn out towards the edge. Never so steep that it turns back (0.38 < half a band): a line at the
    // rim then showed twice, as a ring. The middle is flat: what lies there shows where it is.
    let band = min(13.0 * s, r * 0.62);
    let t = clamp(1.0 + d / band, 0.0, 1.0);
    let bend = n * band * 0.38 * t * t;
    var c = under(v, bend);
    // The glass has no colour of its own: it only steps back what is of the labels' own shade, the
    // ink, and the labels take the shade that reads on what is under each (nativeGlass.ts). Light
    // paper and a dark desk under one bar each keep theirs, to the px: one tone for the whole bar made
    // half of it a grey slab, and the page, told of the camera late, chose the wrong one while it moved.
    let g = v.p - bend;
    let on = clamp(min(min(g.x - v.paper.x, v.paper.z - g.x), min(g.y - v.paper.y, v.paper.w - g.y)) + 0.5, 0.0, 1.0);
    let inside = v.misc.y % 2.0;
    let light = 1.0 - mix(floor(v.misc.y * 0.5), inside, on);
    let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
    let up = 0.5 - 0.5 * q.y / hf.y;
    c = mix(mix(c, vec3<f32>(1.0), 0.6 * (1.0 - l)), c * (1.0 - 0.42 * l) + 0.035 + 0.025 * up, light);
    // The bevel's shade, which white paper needs to show an edge at all, and its glow on dark.
    c = c * (1.0 - mix(0.12, 0.0, light) * t * t * (1.0 - 0.5 * up));
    c = c + vec3<f32>(0.05 * light * t * t);
    // Light caught along the edge: all of it at the upper left, part at the lower right.
    let facing = dot(n, vec2<f32>(-0.5524, -0.8336));
    let caught = 0.18 + facing * facing * select(-0.5 * facing, 0.82, facing > 0.0);
    let rim = smoothstep(-1.9 * s, -0.7 * s, d) * caught;
    c = mix(c, vec3<f32>(1.0), rim * mix(0.95, 0.5, light));
    // On light paper the light at the edge does not show: a hairline round it does.
    c = c * (1.0 - 0.2 * (1.0 - light) * smoothstep(-1.1 * s, -0.3 * s, d));
    return vec4<f32>(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)) * cover, cover);
}
