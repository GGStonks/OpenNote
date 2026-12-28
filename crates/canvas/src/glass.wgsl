// The glass of the page's floating bars (glass.rs): what the canvas drew under each, blurred, bent
// at the rim as a lens bends it, with light along the edge.

struct Inst {
    @location(0) bar: vec4<f32>,   // x, y, w, h on the target
    @location(1) src: vec4<f32>,   // the part of the frame blurred for it: x, y, w, h
    @location(2) misc: vec4<f32>,  // its first row in the atlas; device px per CSS px; dark; sigma
    @location(3) size: vec4<f32>,  // the target's size, the atlas's
};
struct V {
    @builtin(position) pos: vec4<f32>,
    @location(0) p: vec2<f32>,
    @location(1) @interpolate(flat) bar: vec4<f32>,
    @location(2) @interpolate(flat) src: vec4<f32>,
    @location(3) @interpolate(flat) misc: vec4<f32>,
    @location(4) @interpolate(flat) size: vec4<f32>,
};

@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;

fn corner(i: u32) -> vec2<f32> {
    return vec2<f32>(f32(i & 1u), f32((i >> 1u) & 1u));
}
fn ndc(p: vec2<f32>, size: vec2<f32>) -> vec4<f32> {
    return vec4<f32>(p.x / size.x * 2.0 - 1.0, 1.0 - p.y / size.y * 2.0, 0.0, 1.0);
}

// A bar's part of the atlas, onto a target laid out as the atlas (a quarter of its size).
@vertex
fn vs_atlas(@builtin(vertex_index) i: u32, in: Inst) -> V {
    let p = vec2<f32>(0.0, in.misc.x) + corner(i) * in.src.zw;
    return V(ndc(p, in.size.zw), p, in.bar, in.src, in.misc, in.size);
}
// The bar itself, on the frame.
@vertex
fn vs_bar(@builtin(vertex_index) i: u32, in: Inst) -> V {
    let p = in.bar.xy - 1.0 + corner(i) * (in.bar.zw + 2.0);
    return V(ndc(p, in.size.xy), p, in.bar, in.src, in.misc, in.size);
}

// The atlas at `p` (its px), never reading the next bar's rows; `m` keeps clear of the edges.
fn at(v: V, p: vec2<f32>, m: f32) -> vec3<f32> {
    let lo = vec2<f32>(m, v.misc.x + m);
    let hi = vec2<f32>(v.src.z - m, v.misc.x + v.src.w - m);
    return textureSampleLevel(tex, smp, clamp(p, lo, hi) / v.size.zw, 0.0).rgb;
}

// The frame under the bar, down to the atlas (each px of it 4 x 4 of the frame).
@fragment
fn fs_down(v: V) -> @location(0) vec4<f32> {
    let p = v.src.xy + v.p - vec2<f32>(0.0, v.misc.x);
    let hi = v.size.xy - 0.5;
    var c = vec3<f32>(0.0);
    for (var i = 0u; i < 4u; i = i + 1u) {
        c = c + textureSampleLevel(tex, smp, clamp(p + corner(i) * 2.0 - 1.0, vec2<f32>(0.5), hi) / v.size.xy, 0.0).rgb;
    }
    return vec4<f32>(c * 0.25, 1.0);
}

// The frame itself onto the screen, px for px.
@vertex
fn vs_frame(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(corner(i) * 4.0 - 1.0, 0.0, 1.0);
}
@fragment
fn fs_frame(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    return textureLoad(tex, vec2<i32>(p.xy), 0);
}

fn blur(v: V, dir: vec2<f32>) -> vec4<f32> {
    let s = v.misc.w / 4.0;
    var sum = vec3<f32>(0.0);
    var w = 0.0;
    for (var i = -8; i <= 8; i = i + 1) {
        let x = f32(i);
        let g = exp(-x * x / (2.0 * s * s));
        sum = sum + at(v, v.p + dir * x * 4.0, 2.0) * g;
        w = w + g;
    }
    return vec4<f32>(sum / w, 1.0);
}
@fragment
fn fs_h(v: V) -> @location(0) vec4<f32> { return blur(v, vec2<f32>(1.0, 0.0)); }
@fragment
fn fs_v(v: V) -> @location(0) vec4<f32> { return blur(v, vec2<f32>(0.0, 1.0)); }

@fragment
fn fs_glass(v: V) -> @location(0) vec4<f32> {
    let s = v.misc.y;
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
    // The rim's lens: the nearer the edge, the further in it looks.
    let t = clamp(1.0 + d / min(11.0 * s, r), 0.0, 1.0);
    let p = v.p - n * t * t * t * 16.0 * s;
    var c = at(v, p - v.src.xy + vec2<f32>(0.0, v.misc.x), 2.0);
    // Livelier colours, as light gathered by glass.
    let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
    c = clamp(mix(vec3<f32>(l), c, 1.35), vec3<f32>(0.0), vec3<f32>(1.0));
    // Lifted a little off the page under it: lighter on dark paper, brighter on light.
    let dark = v.misc.z;
    c = mix(c, vec3<f32>(1.0), mix(0.10, 0.05, dark));
    // Light along the edge, strongest at the upper left and lower right.
    let facing = abs(dot(n, normalize(vec2<f32>(-0.6, -0.8))));
    let rim = smoothstep(-1.6 * s, -0.2 * s, d) * (0.25 + 0.75 * facing * facing);
    c = mix(c, vec3<f32>(1.0), rim * mix(0.85, 0.42, dark));
    c = c + vec3<f32>(t * t * mix(0.02, 0.035, dark));
    return vec4<f32>(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)) * cover, cover);
}
