//! 120 Hz Synthetic Apple Pencil & Camera Generator for OpenNote Mirroring.
//!
//! Run with: `cargo run -p opennote-remote --example sim_120hz --release`

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use opennote_remote::{
    CameraPayload, LaserPointerPayload, MirrorBroadcaster, StrokeEndPayload, StrokeLivePayload,
    DEFAULT_PORT,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pin = std::env::var("OPENNOTE_PIN").unwrap_or_else(|_| "8492".to_string());
    let requested_port: u16 = std::env::var("OPENNOTE_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(DEFAULT_PORT);

    let bind_addr: SocketAddr = format!("0.0.0.0:{requested_port}").parse()?;
    let (listener, local_addr) = MirrorBroadcaster::bind_listener(bind_addr).await?;
    let port = local_addr.port();

    let broadcaster = MirrorBroadcaster::new(&pin);

    let broadcaster_clone = broadcaster.clone();

    println!("\n╔═══════════════════════════════════════════════════════════════════════════════╗");
    println!("║                   OpenNote 120 Hz Vector Mirror Simulator                    ║");
    println!("╠═══════════════════════════════════════════════════════════════════════════════╣");
    println!(
        "║  Local Web Viewer:   http://127.0.0.1:{port}/?pin={pin:<35} ║",
        port = port,
        pin = pin
    );
    println!(
        "║  LAN Web Viewer:     http://<your-ip>:{port}/?pin={pin:<35} ║",
        port = port,
        pin = pin
    );
    println!(
        "║  WebSocket Target:   ws://127.0.0.1:{port}/ws                                 ║",
        port = port
    );
    println!(
        "║  PIN Hash (128-bit): {:<48} ║",
        format!("{:02X?}", &broadcaster.expected_hash()[..6])
    );
    println!("║                                                                               ║");
    println!("║  Wired USB Fallback:                                                          ║");
    println!(
        "║    Android: adb forward tcp:{port} tcp:{port}                                    ║",
        port = port
    );
    println!(
        "║    iOS:     iproxy {port} {port}                                                 ║",
        port = port
    );
    println!("╚═══════════════════════════════════════════════════════════════════════════════╝\n");

    // Spawn server task
    tokio::spawn(async move {
        if let Err(e) = broadcaster_clone.serve_listener(listener).await {
            eprintln!("Mirror server error: {e}");
        }
    });

    // 120 Hz generator loop: 8333.33 microseconds per tick
    let mut interval = tokio::time::interval(Duration::from_micros(8333));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let start_time = Instant::now();
    let mut stroke_id: u32 = 1;
    let mut points = 0u32;
    let mut last_commit = Instant::now();

    println!("Streaming synthetic 120 Hz vector events... (Press Ctrl+C to stop)");

    loop {
        interval.tick().await;

        let elapsed_s = start_time.elapsed().as_secs_f32();
        let timestamp_us = (start_time.elapsed().as_micros()) as u64;

        // 1. Smooth Lissajous curve for Apple Pencil simulation:
        // Center around (400, 500) inside standard 816 x 1056 page
        let a = 2.0;
        let b = 3.0;
        let delta = std::f32::consts::FRAC_PI_2;
        let t_param = elapsed_s * 1.8;

        let pen_x = 408.0 + 260.0 * (a * t_param + delta).sin();
        let pen_y = 528.0 + 320.0 * (b * t_param).sin();

        // Pressure modulated smoothly between 0.25 and 0.95
        let pressure = 0.6 + 0.35 * (elapsed_s * 4.0).sin();

        broadcaster.broadcast_live(StrokeLivePayload {
            stroke_id,
            lifted: false,
            color_rgba: 0x2563EBFF, // Blue
            base: points,
            fresh: 1,
            points: vec![[pen_x, pen_y, 1.75 * pressure]],
        });
        points += 1;

        // 2. Gentle camera motion (slow breathing pan and subtle zoom)
        let cam_x = 408.0 + 30.0 * (elapsed_s * 0.4).cos();
        let cam_y = 528.0 + 40.0 * (elapsed_s * 0.3).sin();
        let cam_zoom = 1.0 + 0.08 * (elapsed_s * 0.5).sin();

        broadcaster.broadcast_camera(CameraPayload {
            timestamp_us,
            x: cam_x,
            y: cam_y,
            zoom: cam_zoom,
            rotation: 0.0,
            flags: 1, // IsInMotion
        });

        // 3. Laser pointer moving ahead of the pen like a presenter tool
        let laser_x = pen_x + 50.0 * (elapsed_s * 3.0).cos();
        let laser_y = pen_y + 50.0 * (elapsed_s * 3.0).sin();
        broadcaster.broadcast_laser(LaserPointerPayload {
            x: laser_x,
            y: laser_y,
            intensity: 0.95,
            color_rgba: 0xEF4444FF, // Red glow
        });

        // 4. A new stroke every 3 seconds
        if last_commit.elapsed() >= Duration::from_secs(3) {
            broadcaster.broadcast_end(StrokeEndPayload { stroke_id, dropped: false });
            stroke_id += 1;
            points = 0;
            last_commit = Instant::now();
        }
    }
}
