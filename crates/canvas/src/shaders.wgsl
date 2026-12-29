// The page's ink on the GPU: the shaders of src/ink/glInk.ts, in WGSL.
//
// Page px go to device px through `m` and `t` (d = m * p + t); `px` is device px per page px.
// Capsules are drawn as instanced quads around each capsule, their coverage from the exact signed
// distance (the canvas renderer's sdPiece, in the capsule's own axes), either into the coverage
// texture (`fs_cov`: the union of a colour run by max blend, composited once) or straight to the
// target (`fs_caps`: hatches).

struct Uniforms {
  // The matrix's two columns. Not a mat2x2: GLES lays one out in 32 bytes (std140), not these 16,
  // and every field after it was read from the wrong place (nothing drawn on a Mali-G52).
  m: vec4<f32>,
  t: vec2<f32>,
  size: vec2<f32>,
  px: f32,
  glow: f32,
  glow_pad: f32,
  pad: u32,
  col: vec4<f32>,
  // Paper (fs_paper): the app's paperBackground (src/components/CanvasPage.tsx) in page px.
  p_style: u32,
  p_lw: f32,
  p_origin: vec2<f32>,
  p_size: vec2<f32>,
  p_pad: vec2<f32>,
  p_base: vec4<f32>,
  p_line: vec4<f32>,
  p_margin: vec4<f32>,
  p_grid: vec4<f32>,
  p_major: vec4<f32>,
  p_minor: vec4<f32>,
  p_dot: vec4<f32>,
  // A picture (fs_pic): its box (x, y, w, h page px), the file's part shown (u0, v0, u1, v1),
  // (cos, sin) of its clockwise turn, its opacity, one device px in page px.
  i_quad: vec4<f32>,
  i_uv: vec4<f32>,
  i_rot: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var cov_tex: texture_2d<f32>;

fn turn(p: vec2<f32>) -> vec2<f32> { return u.m.xy * p.x + u.m.zw * p.y; }

fn clip(d: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(d.x / u.size.x * 2.0 - 1.0, 1.0 - d.y / u.size.y * 2.0, 0.0, 1.0);
}

// ---------------------------------------------------------------------------------- capsules

struct CapIn {
  @location(0) a: vec3<f32>,
  @location(1) b: vec3<f32>,
  @location(2) col: vec4<f32>,
};

// A capsule in its own axes: x along it from its first circle, y across. What the corners hand the
// pixels is kept to 24 bytes: a page of writing is some 80,000 capsules a frame, and a tile-based
// GPU (Mali) writes every corner to memory and reads it back.
struct Cap {
  pos: vec4<f32>,
  p: vec2<f32>,
  // (first radius, sine of the sides' slant, its tangent, length); a circle inside the other's: 0s.
  shape: vec4<f32>,
};

fn capsule(vi: u32, c: CapIn) -> Cap {
  let corner = vec2<f32>(f32(vi & 1u), f32(vi >> 1u));
  // Coverage ends half a device px outside the outline (`coverage`): 0.6 holds every pixel of it
  // (at 1.5 a page of writing cost a Mali-G52 a sixth more).
  let R = max(c.a.z, c.b.z) + (0.6 + u.glow_pad) / u.px;
  let ab = c.b.xy - c.a.xy;
  let len = length(ab);
  let dr = c.a.z - c.b.z;
  var un = vec2<f32>(1.0, 0.0);
  var at = c.a.xy;
  var shape = vec4<f32>(c.a.z, 0.0, 0.0, 0.0);
  if (len * len > dr * dr + 1e-9) {
    un = ab / len;
    let sn = dr / len;
    shape = vec4<f32>(c.a.z, sn, sn / sqrt(1.0 - sn * sn), len);
  } else if (dr < 0.0) {
    at = c.b.xy;
    shape.x = c.b.z;
  }
  var o: Cap;
  o.p = vec2<f32>(mix(-R, shape.w + R, corner.x), mix(-R, R, corner.y));
  o.shape = shape;
  o.pos = clip(turn(at + un * o.p.x + vec2<f32>(-un.y, un.x) * o.p.y) + u.t);
  return o;
}

/** The distance to the outline of the two circles and the lines tangent to both (negative inside):
    to the circle, of all those between the two, whose edge is nearest. */
fn cap_distance(p: vec2<f32>, shape: vec4<f32>) -> f32 {
  let y = abs(p.y);
  let x = clamp(p.x - y * shape.z, 0.0, shape.w);
  return length(vec2<f32>(p.x - x, y)) - shape.x + shape.y * x;
}

fn coverage(p: vec2<f32>, shape: vec4<f32>) -> f32 {
  let d = cap_distance(p, shape);
  if (u.glow > 0.0) {
    let sg = u.glow * 0.5;
    let rr = 2.0 * shape.x - shape.y * shape.w;
    return max(0.0, 1.0 / (1.0 + exp(1.702 * d / sg)) - 1.0 / (1.0 + exp(1.702 * (d + rr) / sg)));
  }
  return clamp(0.5 - d * u.px, 0.0, 1.0);
}

struct CovOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) p: vec2<f32>,
  @location(1) @interpolate(flat) shape: vec4<f32>,
};

@vertex
fn vs_cov(@builtin(vertex_index) vi: u32, c: CapIn) -> CovOut {
  let k = capsule(vi, c);
  return CovOut(k.pos, k.p, k.shape);
}

// Under MAX blend in the coverage pass, writing 0.0 is a no-op and avoids TBDR shader-kill cost.
@fragment
fn fs_cov(i: CovOut) -> @location(0) vec4<f32> {
  return vec4<f32>(coverage(i.p, i.shape), 0.0, 0.0, 1.0);
}

// Capsules in their own colours, straight onto the picture (a hatch).
struct CapOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) p: vec2<f32>,
  @location(1) @interpolate(flat) shape: vec4<f32>,
  @location(2) @interpolate(flat) col: vec4<f32>,
};

@vertex
fn vs_caps(@builtin(vertex_index) vi: u32, c: CapIn) -> CapOut {
  let k = capsule(vi, c);
  return CapOut(k.pos, k.p, k.shape, c.col);
}

@fragment
fn fs_caps(i: CapOut) -> @location(0) vec4<f32> {
  let cov = coverage(i.p, i.shape);
  if (cov <= 0.004) { discard; }
  return vec4<f32>(i.col.rgb * i.col.a * cov, i.col.a * cov);
}

// ---------------------------------------------------------------------------------- flat shapes

@vertex
fn vs_flat(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return clip(turn(pos) + u.t);
}

@fragment
fn fs_flat() -> @location(0) vec4<f32> {
  return u.col;
}

// ---------------------------------------------------------------------------------- full screen

@vertex
fn vs_full(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  // One triangle covering the clip square.
  let x = f32(i32(vi & 1u) * 4 - 1);
  let y = f32(i32(vi >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}

/** The coverage texture's run, in the run's colour (premultiplied), over the target. */
@fragment
fn fs_compose(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let cov = textureLoad(cov_tex, vec2<i32>(pos.xy), 0).r;
  return u.col * cov;
}

/** A group (`Op::Group`), drawn into a texture of its own, over the target. */
@fragment
fn fs_group(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  return textureLoad(cov_tex, vec2<i32>(pos.xy), 0);
}

/** Clears the coverage texture within the scissor. */
@fragment
fn fs_zero() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0);
}

// ---------------------------------------------------------------------------------- paper

struct PageOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) p: vec2<f32>,
};

@vertex
fn vs_page(@location(0) pos: vec2<f32>) -> PageOut {
  var o: PageOut;
  o.p = pos;
  o.pos = clip(turn(pos) + u.t);
  return o;
}

fn over(dst: vec4<f32>, src: vec4<f32>, a: f32) -> vec4<f32> {
  let sa = src.a * a;
  return vec4<f32>(src.rgb * sa + dst.rgb * (1.0 - sa), sa + dst.a * (1.0 - sa));
}

// How much of the pixel around `p` (half a pixel `h` either side, page px) the band
// [a, a + w) covers along one axis.
fn band(p: f32, a: f32, w: f32, h: f32) -> f32 {
  return clamp((min(p + h, a + w) - max(p - h, a)) / (2.0 * h), 0.0, 1.0);
}

// Lines of width `w` repeating every `step` from `phase`, along one axis.
fn lines(p: f32, phase: f32, step: f32, w: f32, h: f32) -> f32 {
  let a = phase + floor((p - phase) / step) * step;
  return min(1.0, band(p, a, w, h) + band(p, a - step, w, h) + band(p, a + step, w, h));
}

// The paper as paperBackground (CanvasPage.tsx) paints it with CSS, in page px and scaled with
// the zoom as the page's paper is: 1 px lines (ruled from 79-80 every gap under a blank 79 px top
// band, the margin at x 79-80 over all; grid and graph on the surface's lattice, `p_origin` being
// where the sheet sits on it; graph's majors over its minors), dots of radius 1.3 fading to 0 at
// 1.7 on the surface's 24 px lattice. Each pixel takes the share of it a line covers, so lines
// keep their place and weight at every zoom and sub-pixel offset. Until rs.26 this was the
// thumbnails' bitmap painter: 1 device px lines at rounded places, and only within the screen's
// size of the page's corner (the pattern vanished zoomed in).
@fragment
fn fs_paper(i: PageOut) -> @location(0) vec4<f32> {
  var c = u.p_base;
  let st = u.p_style;
  let h = 0.5 / u.px;
  let p = i.p;
  let s = i.p + u.p_origin;
  if (st >= 1u && st <= 4u) {
    let gap = select(32.0, 24.0, st == 2u || st == 4u);
    // The lines from 79 down (the blank top band covers those above).
    let a0 = 79.0 + floor((p.y - 79.0) / gap) * gap;
    var cov = 0.0;
    for (var k = -1; k <= 1; k++) {
      let a = a0 + f32(k) * gap;
      if (a >= 79.0) { cov += band(p.y, a, 1.0, h); }
    }
    c = over(c, u.p_line, min(cov, 1.0));
    if (st == 1u || st == 2u) {
      c = over(c, u.p_margin, band(p.x, 79.0, 1.0, h));
    }
  } else if (st == 5u) {
    c = over(c, u.p_grid, lines(s.y, 0.0, 24.0, 1.0, h));
    c = over(c, u.p_grid, lines(s.x, 0.0, 24.0, 1.0, h));
  } else if (st == 6u) {
    c = over(c, u.p_minor, lines(s.y, 0.0, 12.0, 1.0, h));
    c = over(c, u.p_minor, lines(s.x, 0.0, 12.0, 1.0, h));
    c = over(c, u.p_major, lines(s.y, 0.0, 60.0, 1.0, h));
    c = over(c, u.p_major, lines(s.x, 0.0, 60.0, 1.0, h));
  } else if (st == 7u) {
    let r = u.p_pad.x;
    let q = s - round(s / 24.0) * 24.0;
    let d2 = dot(q, q);
    let bound = r + 0.4 + 2.0 * h;
    if (d2 < bound * bound) {
      var a = 0.0;
      for (var k = 0u; k < 4u; k++) {
        let o = vec2<f32>(select(-0.5, 0.5, (k & 1u) != 0u), select(-0.5, 0.5, k >= 2u));
        a += clamp((r + 0.4 - length(q + o * h)) / 0.4, 0.0, 1.0);
      }
      c = over(c, u.p_dot, a * 0.25);
    }
  }
  return vec4<f32>(c.rgb * c.a, c.a);
}

/** The paper without its pattern. */
@fragment
fn fs_paper_plain() -> @location(0) vec4<f32> {
  return vec4<f32>(u.p_base.rgb * u.p_base.a, u.p_base.a);
}

struct LineOut {
  @builtin(position) pos: vec4<f32>,
  // From the line's first edge, across it (page px).
  @location(0) q: f32,
  @location(1) @interpolate(flat) col: vec4<f32>,
};

/** One line of the pattern (paper.rs `lines`: its place across, its kind) as a strip over the page,
    half a device px wider on each side for its edges' share, and never past the page. */
@vertex
fn vs_paper_line(@builtin(vertex_index) vi: u32, @location(0) line: vec2<f32>) -> LineOut {
  let along = f32(vi & 1u);
  let side = f32(vi >> 1u);
  let kind = u32(line.y);
  let down = (kind & 1u) == 1u;
  let h = 0.5 / u.px;
  let across = clamp(line.x + side + (side * 2.0 - 1.0) * h, 0.0, select(u.p_size.y, u.p_size.x, down));
  var o: LineOut;
  o.q = across - line.x;
  let what = kind >> 1u;
  if (what == 0u) { o.col = u.p_line; }
  else if (what == 1u) { o.col = u.p_margin; }
  else if (what == 2u) { o.col = u.p_grid; }
  else if (what == 3u) { o.col = u.p_minor; }
  else { o.col = u.p_major; }
  let p = select(vec2<f32>(along * u.p_size.x, across), vec2<f32>(across, along * u.p_size.y), down);
  o.pos = clip(turn(p) + u.t);
  return o;
}

/** The share of the pixel the line covers (as `band`), in its colour. */
@fragment
fn fs_paper_line(i: LineOut) -> @location(0) vec4<f32> {
  let a = i.col.a * band(i.q, 0.0, 1.0, 0.5 / u.px);
  return vec4<f32>(i.col.rgb * a, a);
}

// ---------------------------------------------------------------------------------- pictures

@group(2) @binding(0) var pic_tex: texture_2d<f32>;
@group(2) @binding(1) var pic_samp: sampler;

struct PicOut {
  @builtin(position) pos: vec4<f32>,
  // Page px from the box's top left corner, before the turn.
  @location(0) l: vec2<f32>,
};

/** The block's box (Blocks.tsx ImageBlockView: left, top, width, height, then `rotate(deg)` about
 *  its centre: clockwise on screen), one device px larger on each side for its edges' coverage. */
@vertex
fn vs_pic(@builtin(vertex_index) vi: u32) -> PicOut {
  let corner = vec2<f32>(f32(vi & 1u), f32(vi >> 1u));
  let wh = u.i_quad.zw;
  let pad = u.i_rot.w;
  let l = corner * (wh + 2.0 * pad) - pad;
  let d = l - wh * 0.5;
  let cs = u.i_rot.x;
  let sn = u.i_rot.y;
  let p = u.i_quad.xy + wh * 0.5 + vec2<f32>(d.x * cs - d.y * sn, d.x * sn + d.y * cs);
  var o: PicOut;
  o.l = l;
  o.pos = clip(turn(p) + u.t);
  return o;
}

/** The file's pixel there (premultiplied, trilinear), at the block's opacity, times the share of
 *  the device pixel inside the box (its edges antialiased as the browser draws a turned image). */
@fragment
fn fs_pic(i: PicOut) -> @location(0) vec4<f32> {
  let wh = u.i_quad.zw;
  let t = i.l / wh;
  let uv = mix(u.i_uv.xy, u.i_uv.zw, t);
  let c = textureSample(pic_tex, pic_samp, uv);
  let e = min(min(i.l.x, wh.x - i.l.x), min(i.l.y, wh.y - i.l.y)) * u.px;
  let cov = clamp(e + 0.5, 0.0, 1.0);
  return c * (u.i_rot.z * cov);
}
