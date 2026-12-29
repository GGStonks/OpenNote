//! The glass of the page's floating bars (its tool dock, top bar, zoom pill), drawn by the canvas.
//!
//! The ink lies under the see-through web view, where the page's own backdrop blur cannot reach it,
//! and the system's glass (`UIVisualEffectView`) laid between the two came out solid black on an
//! iPad Pro (iPadOS 27). The canvas has what is under each bar: the small parts of the frame there
//! are drawn a second time, into pictures of our own, and the bars go over the frame reading them
//! (glass.wgsl): sharp behind the labels, bent at the rim. The frame goes straight to the screen:
//! through a picture of the whole screen a Mali-G52 (Galaxy Tab A8) spent 6.6 ms a frame on the
//! glass. On GLES the parts are copied from the frame (`copy`; drawing dense ink again cost that
//! Mali 8 ms). Until 2026-12-28 the middle was frosted, three more passes: the owner wants it clear.
//!
//! On Metal and Vulkan the screen's own image is never read: on that iPad (M4, 2064 x 2752) a copy from the drawable
//! came back solid magenta below row 2064, whatever was asked for (test build 271).

/// The bars' places (device px: x, y, w, h) and the device px per CSS px. `id`: which of the page's
/// lists this is, given back with what lies under its bars (`Under`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GlassSpec {
    pub bars: Vec<[f32; 4]>,
    pub scale: f32,
    pub id: u64,
}

/// What lies under a bar: the paper there (device px: left, top, right, bottom), whether it is light,
/// and whether what is beside it is (the desk, or paper of the other shade).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Under {
    pub paper: [f32; 4],
    pub light: bool,
    pub beside: bool,
}

impl Under {
    /// Under `bar`, of a frame's papers (each its box and whether it is light) on a desk.
    pub(crate) fn of(bar: &[f32; 4], papers: &[([f32; 4], bool)], desk: bool) -> Self {
        let edges = [bar[0], bar[1], bar[0] + bar[2], bar[1] + bar[3]];
        let mut share = [0.0f32; 2];
        let mut boxes: [Option<[f32; 4]>; 2] = [None; 2];
        for (b, light) in papers {
            let (w, h) = (b[2].min(edges[2]) - b[0].max(edges[0]), b[3].min(edges[3]) - b[1].max(edges[1]));
            if w <= 0.0 || h <= 0.0 {
                continue;
            }
            let i = usize::from(*light);
            share[i] += w * h;
            boxes[i] = Some(boxes[i].map_or(*b, |a| [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]));
        }
        let light = share[1] >= share[0];
        match boxes[usize::from(light)] {
            Some(paper) => Under {
                paper,
                light,
                beside: if boxes[usize::from(!light)].is_some() { !light } else { desk },
            },
            None => Under { paper: [0.0; 4], light: desk, beside: desk },
        }
    }

    /// Its left and right edges `n` times as far on as they came since `before`.
    pub(crate) fn led(&self, before: &Under, n: f32) -> Self {
        let mut u = *self;
        if (self.light, self.beside) == (before.light, before.beside) {
            for i in [0, 2] {
                let step = self.paper[i] - before.paper[i];
                // A jump is another page's edge, not this one's way.
                if step.abs() < 100.0 {
                    u.paper[i] += (step * n).clamp(-200.0, 200.0);
                }
            }
        }
        u
    }

    fn code(&self) -> f32 {
        f32::from(u8::from(self.light)) + 2.0 * f32::from(u8::from(self.beside))
    }

    /// For the page's labels (CSS px at `scale` device px each): `[left, top, right, bottom, light,
    /// beside]`, the box cut at the bar's edges, and none where the bar is over one shade: the same
    /// numbers until an edge moves under the bar.
    pub fn for_labels(&self, bar: &[f32; 4], scale: f32) -> [f32; 6] {
        let [l, t, r, b] = self.paper;
        let edges = [bar[0], bar[1], bar[0] + bar[2], bar[1] + bar[3]];
        let flag = |v: bool| f32::from(u8::from(v));
        let whole = l <= edges[0] && t <= edges[1] && r >= edges[2] && b >= edges[3];
        if whole || self.light == self.beside {
            return [0.0, 0.0, 0.0, 0.0, flag(self.light), flag(self.light)];
        }
        let at = |v: f32, i: usize| (v.clamp(edges[i % 2], edges[i % 2 + 2]) / scale * 2.0).round() / 2.0;
        [at(l, 0), at(t, 1), at(r, 2), at(b, 3), flag(self.light), flag(self.beside)]
    }
}

/// At most this many bars (the editor has four).
const MAX_BARS: usize = 8;
#[repr(C)]
#[derive(Clone, Copy, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
struct Inst {
    bar: [f32; 4],
    part: [f32; 4],
    misc: [f32; 4],
    paper: [f32; 4],
}

/// A picture of a part of the frame.
struct Picture {
    tex: wgpu::Texture,
    view: wgpu::TextureView,
    bg: wgpu::BindGroup,
}

/// A part of the frame to fill in: its place there (x, y, w, h) and its picture.
pub(crate) struct Part {
    pub at: [u32; 4],
    pub tex: wgpu::Texture,
    pub view: wgpu::TextureView,
}

pub(crate) struct Glass {
    format: wgpu::TextureFormat,
    bgl: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    bar: wgpu::RenderPipeline,
    insts: wgpu::Buffer,
    /// The parts of the frame under the bars, all of one size: their pictures, kept.
    pictures: Vec<Picture>,
    size: (u32, u32),
    /// The bars of each part (a range of `insts`), in the order of `pictures`.
    ranges: Vec<std::ops::Range<u32>>,
    placed: Vec<Inst>,
    /// What `insts` holds.
    sent: Vec<Inst>,
}

/// The bars' regions gathered into parts to draw: near ones (the two top bars) in one, where that
/// draws little more than each by itself. Each with the bars in it (indices).
fn gather(regions: &[[u32; 4]]) -> Vec<([u32; 4], Vec<usize>)> {
    let area = |r: &[u32; 4]| r[2] as u64 * r[3] as u64;
    let mut parts: Vec<([u32; 4], Vec<usize>)> = Vec::with_capacity(regions.len());
    for (i, r) in regions.iter().enumerate() {
        let near = parts.iter_mut().find_map(|(p, bars)| {
            let (x, y) = (p[0].min(r[0]), p[1].min(r[1]));
            let (x1, y1) = ((p[0] + p[2]).max(r[0] + r[2]), (p[1] + p[3]).max(r[1] + r[3]));
            let both = [x, y, x1 - x, y1 - y];
            (area(&both) * 4 <= (area(p) + area(r)) * 5).then_some((p, bars, both))
        });
        match near {
            Some((p, bars, both)) => {
                *p = both;
                bars.push(i);
            }
            None => parts.push((*r, vec![i])),
        }
    }
    parts
}

/// The part of a `w` x `h` target under a bar, on whole px (the rim looks inwards: nothing past the
/// bar is read). None when it lies off the target.
fn region(bar: &[f32; 4], w: u32, h: u32) -> Option<[u32; 4]> {
    if !bar.iter().all(|v| v.is_finite()) || bar[2] < 1.0 || bar[3] < 1.0 {
        return None;
    }
    let side = |a: f32, len: f32, max: u32| {
        let lo = (a - 1.0).floor().clamp(0.0, max as f32) as u32;
        let hi = (a + len + 1.0).ceil().clamp(0.0, max as f32) as u32;
        (lo, hi - lo)
    };
    let (x, rw) = side(bar[0], bar[2], w);
    let (y, rh) = side(bar[1], bar[3], h);
    (rw > 0 && rh > 0).then_some([x, y, rw, rh])
}

impl Glass {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("glass"),
            source: wgpu::ShaderSource::Wgsl(include_str!("glass.wgsl").into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("glass"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("glass"),
            bind_group_layouts: &[&bgl],
            push_constant_ranges: &[],
        });
        let bar = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("glass"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_bar"),
                buffers: &[wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Inst>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Float32x4, 3 => Float32x4],
                }],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_glass"),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleStrip,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        Glass {
            format,
            bar,
            bgl,
            sampler: device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("glass"),
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            insts: device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("glass"),
                size: (MAX_BARS * std::mem::size_of::<Inst>()) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            pictures: Vec::new(),
            size: (0, 0),
            ranges: Vec::new(),
            placed: Vec::new(),
            sent: Vec::new(),
        }
    }

    fn texture(device: &wgpu::Device, label: &str, (w, h): (u32, u32), format: wgpu::TextureFormat) -> wgpu::Texture {
        device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            })
    }

    fn bind(&self, device: &wgpu::Device, view: &wgpu::TextureView) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("glass"),
            layout: &self.bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        })
    }

    /// The parts of a `w` x `h` frame the bars of `spec` need, to be filled in (their pictures all of
    /// the size given). Then `draw`.
    pub(crate) fn parts(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        spec: &GlassSpec,
        under: &[Under],
        w: u32,
        h: u32,
    ) -> ((u32, u32), Vec<Part>) {
        let s = spec.scale.clamp(0.5, 8.0);
        let max = device.limits().max_texture_dimension_2d;
        let ((bars, unders), regions): ((Vec<_>, Vec<_>), Vec<_>) = spec
            .bars
            .iter()
            .enumerate()
            .filter_map(|(i, b)| region(b, w, h).map(|r| ((*b, under.get(i).copied().unwrap_or_default()), r)))
            .take(MAX_BARS)
            .unzip();
        let parts = gather(&regions);
        let side = |i: usize| {
            let most = parts.iter().map(|p| p.0[i]).max().unwrap_or(1);
            most.next_multiple_of(64).min(max)
        };
        let size = (side(2), side(3));
        if self.size != size {
            self.pictures.clear();
            self.size = size;
        }
        self.pictures.truncate(parts.len());
        while self.pictures.len() < parts.len() {
            let tex = Self::texture(device, "glass part", size, self.format);
            let view = tex.create_view(&Default::default());
            let bg = self.bind(device, &view);
            // Written once by wgpu, which else clears it before its first use, after `copy` filled it.
            let mut enc = device.create_command_encoder(&Default::default());
            drop(Self::pass(&mut enc, &view, wgpu::LoadOp::Clear(wgpu::Color::BLACK)));
            queue.submit([enc.finish()]);
            self.pictures.push(Picture { tex, view, bg });
        }
        self.placed.clear();
        self.ranges.clear();
        for (p, of) in &parts {
            let first = self.placed.len() as u32;
            for &i in of {
                self.placed.push(Inst {
                    bar: bars[i],
                    part: [p[0] as f32, p[1] as f32, size.0 as f32, size.1 as f32],
                    misc: [s, unders[i].code(), w as f32, h as f32],
                    paper: unders[i].paper,
                });
            }
            self.ranges.push(first..self.placed.len() as u32);
        }
        let pictures = self.pictures.iter().map(|p| (p.tex.clone(), p.view.clone()));
        let part = |((at, _), (tex, view))| Part { at, tex, view };
        (size, parts.into_iter().zip(pictures).map(part).collect())
    }

    /// The bars over the frame drawn on `view`, their parts filled in.
    pub(crate) fn draw(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, view: &wgpu::TextureView) {
        if self.placed.is_empty() {
            return;
        }
        if self.sent != self.placed {
            queue.write_buffer(&self.insts, 0, bytemuck::cast_slice(&self.placed));
            self.sent.clone_from(&self.placed);
        }
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("glass"),
        });
        let mut pass = Self::pass(&mut enc, view, wgpu::LoadOp::Load);
        pass.set_pipeline(&self.bar);
        pass.set_vertex_buffer(0, self.insts.slice(..));
        for (part, bars) in self.pictures.iter().zip(&self.ranges) {
            pass.set_bind_group(0, &part.bg, &[]);
            pass.draw(0..4, bars.clone());
        }
        drop(pass);
        queue.submit([enc.finish()]);
    }

    fn pass<'a>(
        enc: &'a mut wgpu::CommandEncoder,
        to: &wgpu::TextureView,
        load: wgpu::LoadOp<wgpu::Color>,
    ) -> wgpu::RenderPass<'a> {
        enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("glass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: to,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load,
                    store: wgpu::StoreOp::Store,
                },
            })],
            ..Default::default()
        })
    }
}

/// The parts copied from the frame just drawn on `screen`: a texture of ours, or on GLES the window's
/// picture, which wgpu keeps in a renderbuffer until it is presented and has no copy for. False when
/// it cannot be.
pub(crate) fn copy(device: &wgpu::Device, queue: &wgpu::Queue, screen: &wgpu::Texture, parts: &[Part]) -> bool {
    if screen.usage().contains(wgpu::TextureUsages::COPY_SRC) {
        let mut enc = device.create_command_encoder(&Default::default());
        for p in parts {
            let mut from = screen.as_image_copy();
            from.origin = wgpu::Origin3d { x: p.at[0], y: p.at[1], z: 0 };
            let size = wgpu::Extent3d { width: p.at[2], height: p.at[3], depth_or_array_layers: 1 };
            enc.copy_texture_to_texture(from, p.tex.as_image_copy(), size);
        }
        queue.submit([enc.finish()]);
        return true;
    }
    copy_window(device, screen, parts)
}

#[cfg(not(any(target_os = "android", target_os = "linux")))]
fn copy_window(_: &wgpu::Device, _: &wgpu::Texture, _: &[Part]) -> bool {
    false
}

#[cfg(any(target_os = "android", target_os = "linux"))]
fn copy_window(device: &wgpu::Device, screen: &wgpu::Texture, parts: &[Part]) -> bool {
    use glow::HasContext;
    use wgpu::hal::{api::Gles, gles::TextureInner};
    // SAFETY: the handles are only used here, while wgpu's own textures are alive; the raw calls run
    // with wgpu's context locked and current, between two submits (it binds all it uses in each), and
    // leave the read framebuffer and the texture unbound as they were.
    unsafe {
        let from = match screen.as_hal::<Gles>().map(|t| match t.inner {
            TextureInner::Renderbuffer { raw } => Some(raw),
            _ => None,
        }) {
            Some(Some(raw)) => raw,
            _ => return false,
        };
        let to: Vec<_> = parts
            .iter()
            .filter_map(|p| match p.tex.as_hal::<Gles>()?.inner {
                TextureInner::Texture { raw, .. } => Some((raw, p.at)),
                _ => None,
            })
            .collect();
        let Some(dev) = device.as_hal::<Gles>().filter(|_| to.len() == parts.len()) else {
            return false;
        };
        let gl = dev.context().lock();
        let Ok(fbo) = gl.create_framebuffer() else {
            return false;
        };
        gl.bind_framebuffer(glow::READ_FRAMEBUFFER, Some(fbo));
        gl.framebuffer_renderbuffer(
            glow::READ_FRAMEBUFFER,
            glow::COLOR_ATTACHMENT0,
            glow::RENDERBUFFER,
            Some(from),
        );
        let ok = gl.check_framebuffer_status(glow::READ_FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE;
        if ok {
            gl.active_texture(glow::TEXTURE0);
            for (tex, [x, y, w, h]) in to {
                let [x, y, w, h] = [x, y, w, h].map(|v| v as i32);
                gl.bind_texture(glow::TEXTURE_2D, Some(tex));
                gl.copy_tex_sub_image_2d(glow::TEXTURE_2D, 0, 0, 0, x, y, w, h);
            }
            gl.bind_texture(glow::TEXTURE_2D, None);
        }
        gl.bind_framebuffer(glow::READ_FRAMEBUFFER, None);
        gl.delete_framebuffer(fbo);
        ok
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_region_stays_on_the_target() {
        assert_eq!(region(&[100.0, 50.0, 200.0, 40.0], 1000, 800), Some([99, 49, 202, 42]));
        assert_eq!(region(&[-20.0, 780.0, 100.0, 40.0], 1000, 800), Some([0, 779, 81, 21]));
        assert_eq!(region(&[2000.0, 0.0, 100.0, 40.0], 1000, 800), None);
        assert_eq!(region(&[f32::NAN, 0.0, 100.0, 40.0], 1000, 800), None);
    }

    #[test]
    fn what_lies_under_a_bar_is_its_paper_and_what_is_beside() {
        let bar = [100.0, 10.0, 200.0, 40.0];
        // Two light pages on a dark desk, their left edge under the bar.
        let pages = [([160.0, -900.0, 700.0, 20.0], true), ([160.0, 20.0, 700.0, 940.0], true)];
        let u = Under::of(&bar, &pages, false);
        assert_eq!((u.paper, u.light, u.beside), ([160.0, -900.0, 700.0, 940.0], true, false));
        assert_eq!(u.for_labels(&bar, 2.0), [80.0, 5.0, 150.0, 25.0, 1.0, 0.0]);
        // The bar whole on the paper: scrolled on, the page hears nothing new.
        let on = |y: f32| Under::of(&bar, &[([0.0, y, 700.0, y + 900.0], true)], false).for_labels(&bar, 2.0);
        assert_eq!(on(0.0), [0.0, 0.0, 0.0, 0.0, 1.0, 1.0]);
        assert_eq!(on(-300.0), on(0.0));
        // Moving: told as far ahead as the labels are late; a jump is not a movement.
        let later = Under { paper: [150.0, -900.0, 712.0, 940.0], ..u };
        assert_eq!(later.led(&u, 3.0).paper, [120.0, -900.0, 748.0, 940.0]);
        assert_eq!(Under { paper: [-300.0, 0.0, 700.0, 9.0], ..u }.led(&u, 3.0).paper[0], -300.0);
        // The desk alone; a dark page above a light one.
        assert_eq!(Under::of(&bar, &[], false).for_labels(&bar, 2.0), [0.0; 6]);
        let u = Under::of(&bar, &[([0.0, -9.0, 700.0, 20.0], false), ([0.0, 20.0, 700.0, 940.0], true)], true);
        assert_eq!((u.light, u.beside), (true, false));
    }

    #[test]
    fn the_two_top_bars_are_one_part_and_the_dock_another() {
        let parts = gather(&[[0, 0, 560, 116], [640, 0, 560, 116], [240, 1780, 720, 140], [930, 1690, 270, 108]]);
        let of: Vec<_> = parts.iter().map(|p| p.1.clone()).collect();
        assert_eq!(of, [vec![0, 1], vec![2], vec![3]]);
        assert_eq!(parts[0].0, [0, 0, 1200, 116]);
    }
}
