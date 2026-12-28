//! The glass of the page's floating bars (its tool dock, top bar, zoom pill), drawn by the canvas.
//!
//! The ink lies under the see-through web view, where the page's own backdrop blur cannot reach it,
//! and the system's glass (`UIVisualEffectView`) laid between the two came out solid black on an
//! iPad Pro (iPadOS 27). The canvas has what is under each bar: while there are bars the frame is
//! drawn into a picture of our own (`frame`), the bars' places blurred from it at a quarter of the
//! size, then the picture and the bars drawn on the screen in one pass (glass.wgsl).
//!
//! The screen's own image is never read: on that iPad (M4, 2064 x 2752) a copy from the drawable
//! came back solid magenta below row 2064, whatever was asked for (test build 271).

/// The bars' places (device px: x, y, w, h), the device px per CSS px, and the theme.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GlassSpec {
    pub bars: Vec<[f32; 4]>,
    pub scale: f32,
    pub dark: bool,
}

/// At most this many bars (the editor has four).
const MAX_BARS: usize = 8;
/// The blur (CSS px) and how far beyond a bar it reads.
const SIGMA: f32 = 3.5;
const SMALL: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct Inst {
    bar: [f32; 4],
    src: [f32; 4],
    misc: [f32; 4],
    size: [f32; 4],
}

struct Atlas {
    size: (u32, u32),
    a: wgpu::TextureView,
    a_bg: wgpu::BindGroup,
    b: wgpu::TextureView,
    b_bg: wgpu::BindGroup,
}

pub(crate) struct Glass {
    format: wgpu::TextureFormat,
    bgl: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    down: wgpu::RenderPipeline,
    h: wgpu::RenderPipeline,
    v: wgpu::RenderPipeline,
    bar: wgpu::RenderPipeline,
    blit: wgpu::RenderPipeline,
    insts: wgpu::Buffer,
    atlas: Option<Atlas>,
    /// The frame under the bars: its size, view and binding.
    frame: Option<((u32, u32), wgpu::TextureView, wgpu::BindGroup)>,
}

/// The part of a `w` x `h` target copied for a bar: the bar and `pad` around it, on whole px, its
/// sides multiples of 4 (the atlas is drawn at a quarter). None when it lies off the target.
fn region(bar: &[f32; 4], pad: f32, w: u32, h: u32) -> Option<[u32; 4]> {
    if !bar.iter().all(|v| v.is_finite()) || bar[2] < 1.0 || bar[3] < 1.0 {
        return None;
    }
    let side = |a: f32, len: f32, max: u32| {
        let lo = (a - pad).floor().clamp(0.0, max as f32) as u32;
        let hi = (a + len + pad).ceil().clamp(0.0, max as f32) as u32;
        (lo, (hi - lo) / 4 * 4)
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
        let inst_layout = [wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<Inst>() as u64,
            step_mode: wgpu::VertexStepMode::Instance,
            attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Float32x4, 3 => Float32x4],
        }];
        let make = |label: &str, vs: &str, fs: &str, format, blend| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some(vs),
                    buffers: if vs == "vs_frame" { &[] } else { &inst_layout },
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some(fs),
                    targets: &[Some(wgpu::ColorTargetState {
                        format,
                        blend,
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
            })
        };
        Glass {
            format,
            down: make("glass down", "vs_atlas", "fs_down", SMALL, None),
            h: make("glass h", "vs_atlas", "fs_h", SMALL, None),
            v: make("glass v", "vs_atlas", "fs_v", SMALL, None),
            blit: make("glass frame", "vs_frame", "fs_frame", format, None),
            bar: make(
                "glass bar",
                "vs_bar",
                "fs_glass",
                format,
                Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
            ),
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
            atlas: None,
            frame: None,
        }
    }

    fn texture(device: &wgpu::Device, label: &str, (w, h): (u32, u32), format: wgpu::TextureFormat) -> wgpu::TextureView {
        device
            .create_texture(&wgpu::TextureDescriptor {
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
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            })
            .create_view(&Default::default())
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

    /// Where the frame is drawn while there are bars, `w` x `h`: then `draw` shows it.
    pub(crate) fn frame(&mut self, device: &wgpu::Device, w: u32, h: u32) -> wgpu::TextureView {
        if self.frame.as_ref().is_none_or(|f| f.0 != (w, h)) {
            let view = Self::texture(device, "glass frame", (w, h), self.format);
            let bg = self.bind(device, &view);
            self.frame = Some(((w, h), view, bg));
        }
        self.frame.as_ref().expect("made above").1.clone()
    }

    /// The atlas, at least `w` x `h` (kept while it is large enough: a dragged bar changes no size).
    fn atlas(&mut self, device: &wgpu::Device, w: u32, h: u32) {
        let fits = self
            .atlas
            .as_ref()
            .is_some_and(|a| a.size.0 >= w && a.size.1 >= h);
        if !fits {
            let old = self.atlas.as_ref().map_or((0, 0), |a| a.size);
            let max = device.limits().max_texture_dimension_2d / 4 * 4;
            let size = (
                w.max(old.0).next_multiple_of(64).min(max),
                h.max(old.1).next_multiple_of(64).min(max),
            );
            let small = (size.0 / 4, size.1 / 4);
            let a = Self::texture(device, "glass a", small, SMALL);
            let b = Self::texture(device, "glass b", small, SMALL);
            self.atlas = Some(Atlas {
                size,
                a_bg: self.bind(device, &a),
                a,
                b_bg: self.bind(device, &b),
                b,
            });
        }
    }

    /// The frame just drawn into `frame`'s view, and the bars of `spec` over it, onto `view`.
    pub(crate) fn draw(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        view: &wgpu::TextureView,
        spec: &GlassSpec,
    ) {
        let Some(((tw, th), _, frame_bg)) = self.frame.clone() else {
            return;
        };
        let s = spec.scale.clamp(0.5, 8.0);
        // The rim looks inwards: only the blur reads past a bar.
        let pad = SIGMA * s * 2.5;
        let mut rows = 0;
        let mut width = 0;
        let mut parts: Vec<([f32; 4], [u32; 4], u32)> = Vec::with_capacity(MAX_BARS);
        for bar in spec.bars.iter().take(MAX_BARS) {
            if let Some(r) = region(bar, pad, tw, th) {
                parts.push((*bar, r, rows));
                rows += r[3];
                width = width.max(r[2]);
            }
        }
        let max = device.limits().max_texture_dimension_2d / 4 * 4;
        if rows > max || width > max {
            parts.clear();
        }
        self.atlas(device, width.clamp(4, max), rows.clamp(4, max));
        let atlas = self.atlas.as_ref().expect("made above");
        let insts: Vec<Inst> = parts
            .iter()
            .map(|(bar, r, row)| Inst {
                bar: *bar,
                src: r.map(|v| v as f32),
                misc: [*row as f32, s, if spec.dark { 1.0 } else { 0.0 }, SIGMA * s],
                size: [tw as f32, th as f32, atlas.size.0 as f32, atlas.size.1 as f32],
            })
            .collect();
        queue.write_buffer(&self.insts, 0, bytemuck::cast_slice(&insts));
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("glass"),
        });
        let n = insts.len() as u32;
        for (to, pipeline, from) in [
            (&atlas.a, &self.down, &frame_bg),
            (&atlas.b, &self.h, &atlas.a_bg),
            (&atlas.a, &self.v, &atlas.b_bg),
            (view, &self.bar, &atlas.a_bg),
        ] {
            let last = std::ptr::eq(to, view);
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("glass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: to,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            if last {
                pass.set_pipeline(&self.blit);
                pass.set_bind_group(0, &frame_bg, &[]);
                pass.draw(0..3, 0..1);
            }
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, from, &[]);
            pass.set_vertex_buffer(0, self.insts.slice(..));
            pass.draw(0..4, 0..n);
        }
        queue.submit([enc.finish()]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_region_stays_on_the_target() {
        assert_eq!(region(&[100.0, 50.0, 200.0, 40.0], 10.0, 1000, 800), Some([90, 40, 220, 60]));
        assert_eq!(region(&[-20.0, 780.0, 100.0, 40.0], 10.0, 1000, 800), Some([0, 770, 88, 28]));
        assert_eq!(region(&[2000.0, 0.0, 100.0, 40.0], 10.0, 1000, 800), None);
        assert_eq!(region(&[f32::NAN, 0.0, 100.0, 40.0], 10.0, 1000, 800), None);
    }
}
