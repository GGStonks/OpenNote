//! Mirroring service for OpenNote (`crates/remote` integration in `crates/native`).

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use opennote_remote::{
    CameraPayload, DrawingPayload, LaserPointerPayload, MirrorBroadcaster, StrokeEndPayload, StrokeLivePayload,
    CAMERA_FLAG_CLEAN, DEFAULT_PORT, DRAWING_ID,
};

use serde::{Deserialize, Serialize};
use serde_json::json;

struct ActiveSession {
    broadcaster: MirrorBroadcaster,
    url: String,
    pin: String,
    port: u16,
    /// The URL's QR code (see `qr_svg_path`).
    qr: Option<QrPath>,
    shutdown_tx: tokio::sync::oneshot::Sender<()>,
}

/// A QR code as one SVG path: `d` draws the dark modules on a `size` x `size` grid (quiet zone not
/// included: the page adds it).
#[derive(Serialize, Clone)]
pub struct QrPath {
    pub size: usize,
    pub d: String,
}

/// The URL's QR code (medium error correction), or None if it does not fit a QR code.
pub fn qr_svg_path(text: &str) -> Option<QrPath> {
    let code = qrcode::QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M).ok()?;
    let size = code.width();
    let colors = code.to_colors();
    let mut d = String::with_capacity(size * size * 4);
    for y in 0..size {
        let mut x = 0;
        while x < size {
            if colors[y * size + x] == qrcode::Color::Dark {
                let start = x;
                while x < size && colors[y * size + x] == qrcode::Color::Dark {
                    x += 1;
                }
                d.push_str(&format!("M{start} {y}h{}v1h-{}z", x - start, x - start));
            } else {
                x += 1;
            }
        }
    }
    Some(QrPath { size, d })
}

/// True for the private IPv4 ranges a home or office Wi-Fi hands out (RFC 1918) and link-local.
fn is_lan(ip: std::net::Ipv4Addr) -> bool {
    ip.is_private() || ip.is_link_local()
}

/// This device's IPv4 address on the local network, Wi-Fi first: the interfaces' private addresses
/// (Wi-Fi `en0` / `wlan*` before others; cellular `pdp_ip*` / `rmnet*` / `ccmni*` never), else the
/// address the system routes outward from (no packet is sent).
// libc's IFF_* constants are i32 here but unsigned on other targets: the casts are needed there.
#[allow(clippy::unnecessary_cast)]
pub fn lan_ipv4() -> Option<std::net::Ipv4Addr> {
    #[cfg(all(unix, not(target_arch = "wasm32")))]
    {
        let mut best: Option<(u8, std::net::Ipv4Addr)> = None;
        // SAFETY: getifaddrs fills a linked list we only read and then free with freeifaddrs.
        unsafe {
            let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
            if libc::getifaddrs(&mut head) == 0 {
                let mut cur = head;
                while !cur.is_null() {
                    let ifa = &*cur;
                    cur = ifa.ifa_next;
                    if ifa.ifa_addr.is_null() || i32::from((*ifa.ifa_addr).sa_family) != libc::AF_INET {
                        continue;
                    }
                    let flags = ifa.ifa_flags as i32;
                    if flags & libc::IFF_UP as i32 == 0 || flags & libc::IFF_LOOPBACK as i32 != 0 {
                        continue;
                    }
                    let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if !is_lan(ip) {
                        continue;
                    }
                    let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy();
                    let rank = if name == "en0" || name.starts_with("wlan") {
                        0
                    } else if ["pdp_ip", "rmnet", "ccmni", "utun", "ipsec", "awdl", "llw"].iter().any(|p| name.starts_with(p)) {
                        continue;
                    } else if ip.is_link_local() {
                        2
                    } else {
                        1
                    };
                    if best.is_none_or(|(r, _)| rank < r) {
                        best = Some((rank, ip));
                    }
                }
                libc::freeifaddrs(head);
            }
        }
        if let Some((_, ip)) = best {
            return Some(ip);
        }
    }
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("192.0.2.1:9").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip),
        _ => None,
    }
}

static SESSION: OnceLock<Mutex<Option<ActiveSession>>> = OnceLock::new();
static PIN: OnceLock<String> = OnceLock::new();
pub static MIRROR_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn session_lock() -> &'static Mutex<Option<ActiveSession>> {
    SESSION.get_or_init(|| Mutex::new(None))
}

#[derive(Deserialize)]
struct StartReq {
    port: Option<u16>,
    pin: Option<String>,
}

#[derive(Serialize)]
pub struct MirrorStatus {
    pub active: bool,
    pub url: Option<String>,
    pub pin: Option<String>,
    pub port: Option<u16>,
    pub clients: usize,
}

/// The URL other devices on the Wi-Fi open (and the QR code carries): this device's LAN address,
/// never loopback (127.0.0.1 sent the other device to itself).
fn cast_url(port: u16, pin: &str) -> String {
    let host = lan_ipv4().map(|ip| ip.to_string()).unwrap_or_else(|| "127.0.0.1".into());
    format!("http://{host}:{port}/?pin={pin}")
}

pub fn mirror_start(meta: &str) -> Result<(String, Vec<u8>), String> {
    let req: StartReq = if meta.trim().is_empty() {
        StartReq {
            port: None,
            pin: None,
        }
    } else {
        serde_json::from_str(meta).map_err(|e| format!("mirrorStart: {e}"))?
    };

    let mut guard = session_lock().lock().unwrap();
    if let Some(s) = guard.as_ref() {
        return Ok((
            json!({
                "active": true,
                "url": s.url,
                "pin": s.pin,
                "port": s.port,
                "clients": s.broadcaster.client_count(),
                "qr": s.qr,
            })
            .to_string(),
            Vec::new(),
        ));
    }

    let initial_port = req.port.unwrap_or(DEFAULT_PORT);
    // The same PIN for every cast of the app's run: a PC's tab left open connects again by itself.
    let pin = req
        .pin
        .unwrap_or_else(|| PIN.get_or_init(MirrorBroadcaster::generate_random_pin).clone());

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| format!("failed to build tokio runtime: {e}"))?;

    let broadcaster = MirrorBroadcaster::new(&pin);
    // Each viewer is sent the note near the view, then what changes in it (crates/remote note.rs).
    broadcaster.set_note_provider(Arc::new(crate::canvas_service::cast_note));
    broadcaster.set_picture_provider(Arc::new(|key, width| crate::canvas_service::library().for_viewer(key, width)));
    let b_clone = broadcaster.clone();

    // Bind listener with automatic port fallback if busy
    let bind_addr: SocketAddr = format!("0.0.0.0:{initial_port}")
        .parse()
        .map_err(|e| format!("invalid bind addr: {e}"))?;

    let (listener, local_addr) = rt
        .block_on(MirrorBroadcaster::bind_listener(bind_addr))
        .map_err(|e| format!("failed to bind listener: {e}"))?;

    let actual_port = local_addr.port();
    let url = cast_url(actual_port, &pin);
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();

    // Spawn server in runtime
    std::thread::Builder::new()
        .name("opennote-mirror".into())
        .spawn(move || {
            rt.block_on(async move {
                tokio::select! {
                    _ = b_clone.serve_listener(listener) => {}
                    _ = &mut shutdown_rx => {}
                }
            });
        })
        .map_err(|e| format!("failed to spawn mirror thread: {e}"))?;

    let qr = qr_svg_path(&url);
    let resp = json!({
        "active": true,
        "url": url,
        "pin": pin,
        "port": actual_port,
        "clients": 0,
        "qr": qr,
    });

    // The camera, for the first viewer: a still canvas sends none. The last one sent belonged to
    // the cast before: kept, a cast started again at the same place never sent any, and the PC
    // stayed blank.
    {
        let mut last = LAST_CAMERA.lock().unwrap_or_else(|e| e.into_inner());
        *last = [f64::NAN; 3];
        if let Some([k, x, y]) = crate::canvas_service::cast_camera() {
            *last = [k, x, y];
            send_camera(&broadcaster, k, x, y);
        }
    }

    *CAST.write().unwrap_or_else(|e| e.into_inner()) = Some(broadcaster.clone());
    *guard = Some(ActiveSession {
        broadcaster,
        url,
        pin,
        port: actual_port,
        qr,
        shutdown_tx,
    });
    MIRROR_ACTIVE.store(true, std::sync::atomic::Ordering::Release);

    Ok((resp.to_string(), Vec::new()))
}

pub fn mirror_stop(_meta: &str) -> Result<(String, Vec<u8>), String> {
    let mut guard = session_lock().lock().unwrap();
    if let Some(session) = guard.take() {
        let _ = session.shutdown_tx.send(());
    }
    *CAST.write().unwrap_or_else(|e| e.into_inner()) = None;
    MIRROR_ACTIVE.store(false, std::sync::atomic::Ordering::Release);
    Ok((json!({ "active": false }).to_string(), Vec::new()))
}

/// The laser pointer (the dock's laser tool): where it is on the canvas's surface (surface px, the
/// strokes' units), `on` while the pen is down. Nothing to do without a viewer.
pub fn mirror_laser(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        x: f32,
        y: f32,
        on: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("mirrorLaser: {e}"))?;
    laser(r.x, r.y, r.on);
    Ok(("{}".into(), Vec::new()))
}

/// The laser the shells draw from their own pen samples (the page's `L` message, src/ink/nativeInk.ts):
/// a sample as the shell sends it to the page (client px) turned into page px with the page's own
/// arithmetic (CanvasPage `toPoint`: `params` left, top, w, rw, h, rh, the canvas's rect and size
/// the page measured for the gesture), then mirrored to the cast as `mirror_laser` does. Returns the
/// page point (the shell draws it through the page's transform, as the page's `d` drawing was).
pub fn laser_from_shell(params: &[f64; 6], x: f64, y: f64, on: bool) -> (f64, f64) {
    let [left, top, w, rw, h, rh] = *params;
    let px = ((x - left) * w) / rw;
    let py = ((y - top) * h) / rh;
    // As the page's number reaches mirror_laser: an f64, read as f32 (serde_json casts).
    laser(px as f32, py as f32, on);
    (px, py)
}

/// The laser to the cast's viewers (both routes): its colour, full while the pen is down.
fn laser(x: f32, y: f32, on: bool) {
    let payload = LaserPointerPayload {
        x,
        y,
        intensity: if on { 1.0 } else { 0.0 },
        color_rgba: 0xEF44_44FF,
    };
    #[cfg(test)]
    tests::LASER_SENT.with(|v| v.borrow_mut().push(payload));
    if active() {
        broadcast_laser(payload.x, payload.y, payload.intensity, payload.color_rgba);
    }
}

/// The app is in front again: the cast listens anew (server.rs `wake`).
pub fn mirror_wake(meta: &str) -> Result<(String, Vec<u8>), String> {
    if let Some(s) = session_lock().lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        s.broadcaster.wake();
    }
    mirror_status(meta)
}

pub fn mirror_status(_meta: &str) -> Result<(String, Vec<u8>), String> {
    let mut guard = session_lock().lock().unwrap();
    // The device may have joined another network since: the address shown is the one it has now.
    if let Some(s) = guard.as_mut() {
        let url = cast_url(s.port, &s.pin);
        if url != s.url {
            s.qr = qr_svg_path(&url);
            s.url = url;
        }
    }
    let resp = match guard.as_ref() {
        Some(s) => json!({
            "active": true,
            "url": s.url,
            "pin": s.pin,
            "port": s.port,
            "clients": s.broadcaster.client_count(),
            "qr": s.qr,
        }),
        None => json!({
            "active": false,
            "clients": 0,
        }),
    };
    Ok((resp.to_string(), Vec::new()))
}

/// The cast to send to, apart from SESSION: that lock is held while the address and its QR code are
/// looked up (`mirror_status`), and what the pen wrote meanwhile was not sent.
static CAST: RwLock<Option<MirrorBroadcaster>> = RwLock::new(None);

/// Runs `f` with the cast when a viewer watches it.
fn watched(f: impl FnOnce(&MirrorBroadcaster)) {
    if !active() {
        return;
    }
    if let Some(b) = CAST.read().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|b| b.receiver_count() > 0) {
        f(b);
    }
}

/// Whether a cast is on (the render thread then sends its camera each frame).
pub fn active() -> bool {
    MIRROR_ACTIVE.load(std::sync::atomic::Ordering::Relaxed)
}

/// The canvas's surface transform this frame (device px: scale, left, top), for the viewers to
/// place the note as the device's screen shows it. Nothing to do without a viewer.
pub fn broadcast_camera(k: f64, x: f64, y: f64) {
    if !active() {
        return;
    }
    let cast = CAST.read().unwrap_or_else(|e| e.into_inner());
    let Some(b) = cast.as_ref() else { return };
    // Only a camera that moved (the canvas draws more often than it moves; at rest nothing goes).
    // A viewer connecting later is sent the last one (the broadcaster keeps it).
    {
        let mut last = LAST_CAMERA.lock().unwrap_or_else(|e| e.into_inner());
        if *last == [k, x, y] {
            return;
        }
        *last = [k, x, y];
    }
    send_camera(b, k, x, y);
}

/// The last camera sent to the viewers (scale, left, top; NaN before the first).
static LAST_CAMERA: Mutex<[f64; 3]> = Mutex::new([f64::NAN; 3]);
/// Clean presentation (the cast popover's checkbox): the viewers hide their HUD. The device's own
/// UI is never changed by it.
static CLEAN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn send_camera(b: &MirrorBroadcaster, k: f64, x: f64, y: f64) {
    let clean = CLEAN.load(std::sync::atomic::Ordering::Relaxed);
    b.broadcast_camera(CameraPayload {
        timestamp_us: (crate::clock_ms() * 1000.0) as u64,
        x: x as f32,
        y: y as f32,
        zoom: k as f32,
        rotation: 0.0,
        flags: if clean { CAMERA_FLAG_CLEAN } else { 0 },
    });
}

/// Clean presentation on or off (`{ "clean": bool }`): kept for every later camera packet, and the
/// last camera sent again at once so viewers (and the one kept for late joiners) follow while the
/// note is still.
pub fn mirror_clean(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        clean: bool,
    }
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("mirrorClean: {e}"))?;
    CLEAN.store(r.clean, std::sync::atomic::Ordering::Relaxed);
    let [k, x, y] = *LAST_CAMERA.lock().unwrap_or_else(|e| e.into_inner());
    if !k.is_nan() {
        if let Some(s) = session_lock().lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            send_camera(&s.broadcaster, k, x, y);
        }
    }
    Ok(("{}".into(), Vec::new()))
}

/// A stroke's number for the viewers, and what they are told of it.
pub struct CastStroke {
    id: u32,
    color_rgba: u32,
    /// The settled points sent so far.
    settled: u32,
    lifted: bool,
}

/// Strokes of the shells' own samples have numbers below this, the page's (`mirror_ink`) from here.
const PAGE_IDS: u32 = 1 << 31;

/// The shells' strokes whose pen has lifted, until the page says their ink is in the note.
static LIFTED: Mutex<std::collections::VecDeque<u32>> = Mutex::new(std::collections::VecDeque::new());

impl CastStroke {
    pub fn new(color_rgba: u32) -> Self {
        static STROKES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
        let id = STROKES.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % (PAGE_IDS - 1) + 1;
        CastStroke { id, color_rgba, settled: 0, lifted: false }
    }

    /// The line now (`live.rs` `update`: x, y, radius in view units, the first `fresh` settled since
    /// the last time), `view` turning surface px into view units (left, top, scale).
    pub fn line(&mut self, line: &[f64], fresh: usize, view: [f64; 3]) {
        let base = self.settled;
        self.settled += fresh as u32;
        watched(|b| b.broadcast_live(live_line(self.id, self.color_rgba, false, base, fresh, line, view)));
    }

    /// The finished line, whole: shown until the note holds the stroke (`mirror_ink` "e").
    pub fn finished(&mut self, line: &[f64], view: [f64; 3]) {
        if !std::mem::replace(&mut self.lifted, true) && active() {
            let mut waiting = LIFTED.lock().unwrap_or_else(|e| e.into_inner());
            waiting.push_back(self.id);
            // The page never said of these (no cast was on, or it went): the viewers let go of them.
            while waiting.len() > 64 {
                waiting.pop_front();
            }
        }
        watched(|b| b.broadcast_live(live_line(self.id, self.color_rgba, true, 0, line.len() / 3, line, view)));
    }

    /// The note holds the stroke.
    pub fn stored(&self) {
        end(self.id, false);
    }
}

impl Drop for CastStroke {
    /// A stroke given up before its lift (cancelled, or snapped to a shape) goes at once.
    fn drop(&mut self) {
        if !self.lifted {
            end(self.id, true);
        }
    }
}

fn live_line(stroke_id: u32, color_rgba: u32, lifted: bool, base: u32, fresh: usize, line: &[f64], [ox, oy, k]: [f64; 3]) -> StrokeLivePayload {
    let points = line.chunks_exact(3).map(|p| [((p[0] - ox) / k) as f32, ((p[1] - oy) / k) as f32, (p[2] / k) as f32]).collect();
    StrokeLivePayload { stroke_id, lifted, color_rgba, base, fresh: fresh as u32, points }
}

fn end(stroke_id: u32, dropped: bool) {
    watched(|b| b.broadcast_end(StrokeEndPayload { stroke_id, dropped }));
}

/// What the page sent the shell's ink layer (src/ink/nativeInk.ts: `b`, `u`, `f`, `d`, `e`, `c`), for
/// the viewers: finger strokes, highlighters, shapes and lassos, and the ends of every stroke. `ox`,
/// `oy`, `k`: surface px to the messages' view units.
pub fn mirror_ink(meta: &str) -> Result<(String, Vec<u8>), String> {
    #[derive(Deserialize)]
    struct Req {
        ink: Vec<String>,
        ox: f64,
        oy: f64,
        k: f64,
    }
    /// The page's stroke being written: its number, colour, settled points.
    static WRITING: Mutex<(u32, u32, u32)> = Mutex::new((0, 0, 0));
    let r: Req = serde_json::from_str(meta).map_err(|e| format!("mirrorInk: {e}"))?;
    if r.k.is_nan() || r.k <= 0.0 {
        return Err("mirrorInk: no scale".into());
    }
    let view = [r.ox, r.oy, r.k];
    let mut writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    for m in &r.ink {
        let (kind, rest) = m.split_once(',').unwrap_or((m, ""));
        let numbers = || rest.split(',').map(|v| v.parse::<f64>().unwrap_or(0.0)).collect::<Vec<f64>>();
        match kind {
            // b,r,g,b,a,variable,clip x4,id
            "b" => {
                let v = numbers();
                if v.len() >= 10 {
                    let c = u32::from_be_bytes([v[0] as u8, v[1] as u8, v[2] as u8, (v[3] * 255.0).round() as u8]);
                    *writing = (PAGE_IDS + v[9] as u32, c, 0);
                }
            }
            "u" => {
                let v = numbers();
                let (id, color, base) = *writing;
                let fresh = v[0].max(0.0) as usize;
                writing.2 += fresh as u32;
                watched(|b| b.broadcast_live(live_line(id, color, false, base, fresh, &v[1..], view)));
            }
            "f" => {
                let v = numbers();
                if writing.0 == PAGE_IDS + v[0] as u32 {
                    watched(|b| b.broadcast_live(live_line(writing.0, writing.1, true, 0, v.len() / 3, &v[1..], view)));
                }
            }
            // d,clip x4,commands
            "d" => {
                let commands = rest.splitn(5, ',').nth(4).unwrap_or("").to_string();
                let [ox, oy, k] = view.map(|v| v as f32);
                watched(|b| b.broadcast_drawing(DrawingPayload { ox, oy, k, commands }));
            }
            // The note holds it: a stroke of the page's, of the shell's (`e,r`: the oldest lifted), or
            // the drawing.
            "e" if rest.is_empty() => end(DRAWING_ID, false),
            "e" if rest == "r" => {
                if let Some(id) = LIFTED.lock().unwrap_or_else(|e| e.into_inner()).pop_front() {
                    end(id, false);
                }
            }
            "e" => end(PAGE_IDS + numbers()[0] as u32, false),
            // Given up: a shell's stroke whose pen had lifted, or what the page was drawing.
            "c" if rest == "r" => {
                if let Some(id) = LIFTED.lock().unwrap_or_else(|e| e.into_inner()).pop_back() {
                    end(id, true);
                }
            }
            "c" => {
                end(DRAWING_ID, true);
                end(writing.0, true);
            }
            _ => {}
        }
    }
    Ok(("{}".into(), Vec::new()))
}

/// Broadcast laser pointer movement.
pub fn broadcast_laser(x: f32, y: f32, intensity: f32, color_rgba: u32) {
    watched(|b| b.broadcast_laser(LaserPointerPayload { x, y, intensity, color_rgba }));
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// What `laser` would broadcast, on this test's thread.
        pub(super) static LASER_SENT: std::cell::RefCell<Vec<LaserPointerPayload>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    fn laser_sent() -> Vec<LaserPointerPayload> {
        LASER_SENT.with(|v| std::mem::take(&mut *v.borrow_mut()))
    }

    /// The shells' laser (opennote_laser, the JNI `laser`) sends the cast what the page's
    /// mirrorLaser did for the same pen sample: the page's toPoint, its number through JSON.
    #[test]
    fn a_cast_started_again_at_the_same_place_sends_its_camera() {
        for _ in 0..2 {
            let (meta, _) = mirror_start(r#"{"port":39400}"#).unwrap();
            assert!(meta.contains("\"active\":true"));
            broadcast_camera(2.5, 10.0, 20.0);
            let kept = session_lock().lock().unwrap().as_ref().unwrap().broadcaster.has_camera();
            mirror_stop("").unwrap();
            assert!(kept, "the first viewer would get no camera: a blank page");
        }
    }

    #[test]
    fn the_shells_laser_mirrors_what_the_page_did() {
        // The canvas's rect and size as a zoomed, scrolled page measures them.
        let params = [12.5, -803.25, 1700.0, 2213.4, 22000.0, 28644.1];
        let samples = [(400.123, 300.456, true), (401.5, 299.0, true), (402.0, 298.25, false), (12.5, -803.25, true)];
        for &(x, y, on) in &samples {
            // The page: toPoint, then mirrorLaser's JSON (JavaScript writes the shortest form).
            let px = ((x - params[0]) * params[2]) / params[3];
            let py = ((y - params[1]) * params[4]) / params[5];
            let meta = format!(r#"{{"x":{},"y":{},"on":{on}}}"#, px, py);
            mirror_laser(&meta).unwrap();
            let page = laser_sent();
            // The shell: the C entry point (iOS; Android's JNI entry calls it too).
            let mut out = [f64::NAN; 2];
            assert!(unsafe { crate::opennote_laser(params.as_ptr(), 6, x, y, on, out.as_mut_ptr()) });
            let shell = laser_sent();
            assert_eq!(page.len(), 1);
            assert_eq!(shell, page, "sample {x}, {y}");
            assert_eq!(out, [px, py]);
            assert_eq!(shell[0].intensity, if on { 1.0 } else { 0.0 });
            assert_eq!(shell[0].color_rgba, 0xEF44_44FF);
        }
        // A bad call sends nothing.
        assert!(!unsafe { crate::opennote_laser(params.as_ptr(), 5, 1.0, 1.0, true, std::ptr::null_mut()) });
        assert!(laser_sent().is_empty());
    }

    #[test]
    fn lan_address_is_never_loopback() {
        if let Some(ip) = lan_ipv4() {
            assert!(!ip.is_loopback() && !ip.is_unspecified(), "{ip}");
        }
    }

    #[test]
    fn qr_path_covers_the_grid() {
        let qr = qr_svg_path("http://192.168.1.23:38400/?pin=123456").expect("fits a QR code");
        assert_eq!(qr.size % 4, 1, "QR sizes are 17 + 4 x version");
        assert!(qr.size >= 25);
        // The three finder patterns start with a 7-module dark run on the first row.
        assert!(qr.d.starts_with("M0 0h7v1h-7z"), "{}", &qr.d[..20]);
        if let Ok(out) = std::env::var("OPENNOTE_QR_SVG") {
            let n = qr.size + 8;
            let svg = format!(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 {n} {n}" width="{w}" height="{w}" shape-rendering="crispEdges"><rect x="-4" y="-4" width="{n}" height="{n}" fill="#fff"/><path d="{}" fill="#000"/></svg>"##, qr.d, w = n * 8);
            std::fs::write(out, svg).unwrap();
        }
    }
}
