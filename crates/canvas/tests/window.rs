//! The canvas on a window of its own, as the app attaches it: a driver can draw offscreen and fail here.
#![cfg(target_os = "android")]
use canvas::wgpu::{self, rwh};
use canvas::host::CanvasHost;
use std::ffi::c_void;
use std::ptr::{null_mut, NonNull};

#[link(name = "mediandk")]
unsafe extern "C" {
    fn AImageReader_newWithUsage(w: i32, h: i32, format: i32, usage: u64, most: i32, out: *mut *mut c_void) -> i32;
    fn AImageReader_getWindow(reader: *mut c_void, out: *mut *mut c_void) -> i32;
}

/// A window whose pictures the CPU may read, on no display.
fn window(w: i32, h: i32) -> NonNull<c_void> {
    let (mut reader, mut win) = (null_mut(), null_mut());
    // SAFETY: both calls write one pointer; the reader is kept (leaked) for the window's life.
    unsafe {
        assert_eq!(AImageReader_newWithUsage(w, h, 1, 0x3 | 0x100 | 0x200, 4, &mut reader), 0);
        assert_eq!(AImageReader_getWindow(reader, &mut win), 0);
    }
    NonNull::new(win).expect("a window")
}

#[test]
fn the_canvas_attaches_to_a_window_on_both_backends() {
    let mut bad = Vec::new();
    for backends in [wgpu::Backends::GL, wgpu::Backends::VULKAN] {
        let target = wgpu::SurfaceTargetUnsafe::RawHandle {
            raw_display_handle: rwh::RawDisplayHandle::Android(rwh::AndroidDisplayHandle::new()),
            raw_window_handle: rwh::RawWindowHandle::AndroidNdk(rwh::AndroidNdkWindowHandle::new(window(720, 1600))),
        };
        // SAFETY: the window is never released.
        match unsafe { CanvasHost::attach(target, 720, 1600, backends) } {
            Ok((_, name)) => println!("{backends:?}: {name}"),
            Err(e) => bad.push(format!("{backends:?}: {e}")),
        }
    }
    assert!(bad.is_empty(), "{bad:#?}");
}
